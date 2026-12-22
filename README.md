# Tomato Live: order dispatch and live tracking backend

Node 22 + Fastify + SQLite (`node:sqlite`). One deployable, no external services.
Orders → payment webhook → restaurant READY → **queue-driven dispatch** → rider accepts → **live SSE tracking with ETA**.

## Run
```bash
npm install
EVAL_ENABLED=true npm start        # http://localhost:3000, API docs at /docs
npm test                           # 30 tests incl. dispatch races and a 100-rider/300-order simulation
BASE_URL=http://localhost:3000 npm run simulate   # 200 orders, 100 moving riders over real HTTP
```
Docker: `docker build -t tomato . && docker run -p 3000:3000 -e EVAL_ENABLED=true -v tomato:/data tomato`. `render.yaml` is included.

### Environment
| Var | Default | Purpose |
|---|---|---|
| `EVAL_ENABLED` | false | enables `POST /api/eval/actors` and the mock charge helper |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for payment webhooks |
| `JWT_SECRET` | dev value | **set in production** |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | – | bootstraps an admin user |
| `OFFER_TTL_MS` | 30000 | offer accept window |
| `DISPATCH_RADIUS_M` | 5000 | search radius (widens up to 3x while an order waits) |
| `RIDER_OFFLINE_AFTER_MS` | 60000 | silent rider => offline |
| `RATE_LIMIT_PER_MIN` | 1200 | per token/IP, 0 disables |
| `ANTHROPIC_API_KEY` | – | optional: Claude phrases support answers via tool use |
| `DB_PATH` | `./data/tomato.db` | SQLite file (`:memory:` ok) |

## API (full spec at `/docs`, `/openapi.json`)
Auth: `Authorization: Bearer <JWT>`. Roles: customer, restaurant, rider, admin. Errors always `{"error":{"code","message","details?","request_id"}}`.

| Endpoint | Notes |
|---|---|
| `POST /api/auth/register`, `/login` | customer / restaurant (needs lat,lng) / rider; admin via env |
| `POST /api/orders` | **`Idempotency-Key` required.** Body `{restaurant_id, items:[{name,qty,price}], delivery:{lat,lng}}` |
| `GET /api/orders/:id` | includes `rider_location`, `eta`, `timeline` |
| `POST /api/orders/:id/status` | `{status}`; illegal jump → 409 `ILLEGAL_TRANSITION` |
| `POST /api/riders/:id/location` | `{lat,lng}` ping |
| `GET /api/riders/:id/offers` | `{offers:[{offer_id, order_id, ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` (`/decline`) | late → 409 `OFFER_EXPIRED` |
| `GET /api/orders/:id/track` | **SSE** (below) |
| `POST /api/payments/webhook` | signed, see below |
| `POST /api/support/ask` | `{question, order_id?}` |
| `GET /api/ops/delays` | admin: delay-reason summary of active orders |
| `POST /api/eval/actors` | test hook, exactly as in the brief (extra `lat`,`lng` fields added) |

### Order lifecycle
`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`; `CANCELLED` from PLACED/ACCEPTED/READY (customer only before READY).
ACCEPTED requires payment: a verified `payment.succeeded` webhook marks the order PAID and moves it to ACCEPTED automatically (`AUTO_ACCEPT_ON_PAYMENT`); a restaurant calling ACCEPTED before payment gets 409 `PAYMENT_REQUIRED`. Repeating a non-terminal status is a harmless 200 no-op. Cancelling a paid order flags `payment_status: REFUND_DUE`.

### Realtime tracking (SSE)
`GET /api/orders/:id/track` with a Bearer header, or `?token=` for browser `EventSource`. Events:
- `snapshot` on connect: `{order_id,status,rider_id,rider_location,eta}`
- `status` on every change (incl. rider assigned)
- `location` on every rider ping: `{lat,lng,ts,eta:{eta_seconds,eta_at,distance_m}}`
- `: ping` heartbeat every 15 s.

### Payment webhook
`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Bad signature → 401 `INVALID_SIGNATURE`; valid signature but |now−t| > 300 s → 401 `STALE_SIGNATURE`; repeated event id → 200 `{duplicate:true}` with no effect; amount ≠ order total → 422.

### AI support
`POST /api/support/ask` runs tools (`get_order_status`, `get_rider_location_and_eta`, `get_order_timeline`, `analyze_delay`, `list_recent_orders`) and answers only from their output; the response lists `tool_calls`. Unknown or someone else's order → "I couldn't find…", never a guess. With `ANTHROPIC_API_KEY` Claude drives the tool loop, and any answer that omits the true status is discarded in favour of the rule-based answer. Delay reasons: `PAYMENT_PENDING, RESTAURANT_PREP_SLOW, NO_RIDER_AVAILABLE, RIDERS_NOT_ACCEPTING, RIDER_SLOW_TO_RESTAURANT, RIDER_OFFLINE, IN_TRANSIT_SLOW, ON_TRACK`.

### Bonus implemented
Rate limiting (fixed window per token/IP, 429 + `Retry-After`).

See **ARCHITECTURE.md** for design, concurrency argument and scaling notes.
