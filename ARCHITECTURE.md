# Architecture

```
HTTP (Fastify)  ──►  orders / payments / riders / support routes
   │                     │ write DB + enqueue job (same transaction)
   │                     ▼
   │               SQLite (WAL)  ◄── Dispatcher worker (setInterval + wake): claims jobs, creates offers
   │                     ▲                    ▲ maintenance timer: expire offers, drop offline riders
   ▼                     │
LocationStore (in-memory grid index, write-behind flush) ──► TrackingHub (SSE) ──► customers
```
Modules: `orders.js` (state machine, idempotency) · `dispatch.js` (queue, offers, accept) · `locations.js` + `geo.js` · `tracking.js` (SSE, ETA) · `payments.js` · `support.js` + `delay.js` · `app.js` (routes, auth, errors, rate limit).

## How double assignment is prevented (3 layers)
1. **Serialised writes.** Every offer/accept/expire/cancel runs in `BEGIN IMMEDIATE`; check-then-write sequences cannot interleave, even across processes sharing the file.
2. **Schema invariant.** `UNIQUE INDEX offers(order_id) WHERE status IN ('PENDING','ACCEPTED')` allows at most one live offer per order, so a second rider is impossible even if code were wrong. Order assignment is also a compare-and-swap (`UPDATE … WHERE rider_id IS NULL AND status='READY'`).
3. **Capacity.** Rider load = assigned active orders + live pending offers. It is checked when creating an offer (so we never over-offer) and again on accept.

The dispatch job itself is claimed with `UPDATE jobs SET status='DONE' WHERE id=? AND status='QUEUED'`, so two workers cannot process the same job. HTTP handlers only write the job row; matching happens in the worker.

## Accept after timeout
Offers have `expires_at = created + 30 s`. On accept the **clock** decides, not the sweeper: if `now ≥ expires_at` the row is flipped to EXPIRED in that transaction, the order is re-enqueued, and the rider gets 409 `OFFER_EXPIRED`. The sweeper (500 ms) expires offers nobody touched and re-enqueues dispatch to the next rider; riders who already got this order within `OFFER_RETRY_COOLDOWN_MS` are skipped. Accepting twice is idempotent (200).

## Location writes at scale
A ping is O(1): update a Map and a grid-cell Set (0.02° cells ≈ 2 km); **no DB I/O in the request**. Dirty riders flush to SQLite in one transaction every 2 s (last write wins), so DB write rate is bounded by flush frequency, not ping rate. Nearest queries scan only the cells overlapping the radius, filter by liveness, sort by haversine distance. A rider silent for 60 s is offline: excluded from queries and removed from the index. On restart the index hydrates from `rider_locations`. Scaling path: shard the index per city/geo-cell, move it to Redis GEO (`GEOADD`/`GEOSEARCH`) for multi-instance, keep the same `LocationStore` interface.

## Payments
HMAC over the raw bytes (constant-time compare) → timestamp tolerance → event-id dedupe inside the same transaction as the state change → order-level guard against a second payment. Amount must equal the order total.

## Tracking and ETA
`Tracker` fans out on rider pings (only for orders with live subscribers) and on status changes. ETA = road-factor(1.3) × distance / speed, plus 2 min handoff when the rider has not picked up yet (rider→restaurant→customer). Speed is an EMA of observed ping speed, clamped to 3–11 m/s, default 5.5.

## Trade-offs and next steps
- SQLite + in-process worker keeps it one deployable; with Postgres (`SELECT … FOR UPDATE SKIP LOCKED`) and Redis GEO the same invariants hold for multiple instances. SSE would need Redis pub/sub across instances.
- Offers are polled by riders (`GET offers`); push (SSE/FCM) would cut latency.
- Not built: order batching, surge-aware assignment.
