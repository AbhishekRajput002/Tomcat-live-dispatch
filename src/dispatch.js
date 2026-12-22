import { randomUUID } from 'node:crypto';
import { AppError, notFound, forbidden, conflict } from './errors.js';
import { logEvent, serializeOrder } from './orders.js';

/**
 * Queue-driven dispatch.
 *
 * Queue: `jobs` table (type=dispatch, one QUEUED row per order via a partial unique index). The HTTP request only
 * writes the row; this worker claims and processes it outside the request path.
 *
 * Safety (no double assignment / no over-capacity) rests on three layers:
 *  1. Every offer/accept/expire runs in a BEGIN IMMEDIATE transaction (serialised writers, even across processes).
 *  2. Partial unique index offers(order_id) WHERE status IN ('PENDING','ACCEPTED') => at most one live offer per order.
 *  3. Rider load = active assigned orders + live pending offers, checked when offering AND again on accept.
 */
export class Dispatcher {
  constructor(ctx) { this.ctx = ctx; this.timers = []; this.wakePending = false; this.stopped = false; }

  start() {
    const { cfg } = this.ctx;
    this.timers.push(setInterval(() => this.#safe(() => this.tick()), cfg.workerIntervalMs));
    this.timers.push(setInterval(() => this.#safe(() => this.maintenance()), cfg.sweepMs));
    this.timers.forEach((t) => t.unref?.());
  }
  stop() { this.stopped = true; this.timers.forEach(clearInterval); this.timers = []; }
  #safe(fn) { if (this.stopped) return; try { fn(); } catch (e) { console.error('[dispatcher]', e); } }

  /** Enqueue (or pull forward) a dispatch job. Safe to call inside a transaction. */
  enqueue(orderId, delayMs = 0) {
    const { store } = this.ctx;
    const at = Date.now() + delayMs;
    store.run(`INSERT OR IGNORE INTO jobs(type,order_id,run_at,status) VALUES('dispatch',?,?,'QUEUED')`, orderId, at);
    store.run(`UPDATE jobs SET run_at=MIN(run_at,?) WHERE type='dispatch' AND order_id=? AND status='QUEUED'`, at, orderId);
  }
  /** Run the worker on the next loop turn instead of waiting for the interval. */
  wake() {
    if (this.wakePending) return;
    this.wakePending = true;
    setImmediate(() => { this.wakePending = false; this.#safe(() => this.tick()); });
  }

  tick(limit = 100) {
    const { store } = this.ctx;
    const due = store.all(`SELECT id, order_id FROM jobs WHERE status='QUEUED' AND run_at<=? ORDER BY run_at, id LIMIT ?`, Date.now(), limit);
    for (const j of due) this.processJob(j);
    return due.length;
  }

  riderLoad(riderId, now) {
    return this.ctx.store.get(
      `SELECT (SELECT COUNT(*) FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP'))
            + (SELECT COUNT(*) FROM offers WHERE rider_id=? AND status='PENDING' AND expires_at>?) AS load`,
      riderId, riderId, now).load;
  }

  processJob(job) {
    const { store, cfg, locations } = this.ctx;
    const now = Date.now();
    store.tx(() => {
      // Claim: only one worker can flip QUEUED -> DONE.
      if (store.run(`UPDATE jobs SET status='DONE' WHERE id=? AND status='QUEUED'`, job.id).changes !== 1) return;
      const o = store.get('SELECT * FROM orders WHERE id=?', job.order_id);
      if (!o || o.status !== 'READY' || o.rider_id) return;
      // A live offer exists: wait for accept/decline/expiry (expiry re-enqueues).
      if (store.get(`SELECT 1 AS x FROM offers WHERE order_id=? AND status='PENDING' AND expires_at>?`, o.id, now)) return;

      const waited = now - (o.ready_at ?? o.updated_at);
      const radius = cfg.dispatchRadiusM * Math.min(3, 1 + Math.floor(waited / 60_000)); // widen search while waiting
      const recent = new Set(store.all('SELECT rider_id FROM offers WHERE order_id=? AND created_at>?', o.id, now - cfg.offerRetryCooldownMs).map((r) => r.rider_id));
      for (const c of locations.nearest(o.pickup_lat, o.pickup_lng, radius, now)) {
        if (recent.has(c.id)) continue;
        const cap = store.get(`SELECT capacity FROM users WHERE id=? AND role='rider'`, c.id)?.capacity ?? 0;
        if (this.riderLoad(c.id, now) >= cap) continue;
        const offerId = randomUUID();
        store.run(`INSERT INTO offers(id,order_id,rider_id,status,distance_m,created_at,expires_at) VALUES(?,?,?,?,?,?,?)`,
          offerId, o.id, c.id, 'PENDING', Math.round(c.distance), now, now + cfg.offerTtlMs);
        logEvent(store, o.id, 'OFFER_CREATED', { offer_id: offerId, rider_id: c.id, distance_m: Math.round(c.distance) }, now);
        return;
      }
      this.enqueue(o.id, cfg.dispatchRetryMs); // nobody eligible right now; retry shortly
    });
  }

  /** Expire stale offers, hand the order to the next rider, prune finished jobs, drop silent riders. */
  maintenance() {
    const { store, locations } = this.ctx;
    const now = Date.now();
    const expired = store.tx(() => {
      const rows = store.all(`UPDATE offers SET status='EXPIRED', responded_at=? WHERE status='PENDING' AND expires_at<=? RETURNING id, order_id, rider_id`, now, now);
      for (const r of rows) {
        logEvent(store, r.order_id, 'OFFER_EXPIRED', { offer_id: r.id, rider_id: r.rider_id }, now);
        this.enqueue(r.order_id, 0);
      }
      store.run(`DELETE FROM jobs WHERE status='DONE' AND run_at<?`, now - 60_000);
      return rows.length;
    });
    locations.sweepOffline(now);
    if (expired) this.tick();
    return expired;
  }

  listOffers(riderId) {
    const { store } = this.ctx;
    return store.all(
      `SELECT f.id AS offer_id, f.order_id, f.distance_m, f.expires_at, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total
         FROM offers f JOIN orders o ON o.id=f.order_id
        WHERE f.rider_id=? AND f.status='PENDING' AND f.expires_at>? ORDER BY f.created_at`, riderId, Date.now())
      .map((r) => ({
        offer_id: r.offer_id, order_id: r.order_id, distance_m: r.distance_m,
        expires_at: new Date(r.expires_at).toISOString(),
        pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, delivery: { lat: r.dropoff_lat, lng: r.dropoff_lng }, total: r.total,
      }));
  }

  acceptOffer(riderId, offerId) {
    const { store } = this.ctx;
    const now = Date.now();
    const result = store.tx(() => {
      const f = store.get('SELECT * FROM offers WHERE id=?', offerId);
      if (!f || f.rider_id !== riderId) throw notFound('Offer');
      if (f.status === 'ACCEPTED') return { f, o: store.get('SELECT * FROM orders WHERE id=?', f.order_id), changed: false }; // idempotent retry
      if (f.status === 'PENDING' && f.expires_at <= now) {
        // Late accept: the clock decides, even if the sweeper hasn't flipped the row yet.
        store.run(`UPDATE offers SET status='EXPIRED', responded_at=? WHERE id=? AND status='PENDING'`, now, f.id);
        logEvent(store, f.order_id, 'OFFER_EXPIRED', { offer_id: f.id, rider_id: riderId, late_accept: true }, now);
        this.enqueue(f.order_id, 0);
        return { error: new AppError(409, 'OFFER_EXPIRED', 'Offer expired before it was accepted; the order moves to the next rider') };
      }
      if (f.status === 'EXPIRED') return { error: new AppError(409, 'OFFER_EXPIRED', 'Offer expired; the order was offered to another rider') };
      if (f.status !== 'PENDING') return { error: conflict('OFFER_NOT_AVAILABLE', `Offer is ${f.status}`) };

      const o = store.get('SELECT * FROM orders WHERE id=?', f.order_id);
      if (!o || o.status !== 'READY' || o.rider_id) {
        store.run(`UPDATE offers SET status='CANCELLED', responded_at=? WHERE id=? AND status='PENDING'`, now, f.id);
        return { error: conflict('ORDER_UNAVAILABLE', 'Order is no longer available') };
      }
      const cap = store.get('SELECT capacity FROM users WHERE id=?', riderId)?.capacity ?? 0;
      const assigned = store.get(`SELECT COUNT(*) AS n FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')`, riderId).n;
      if (assigned >= cap) {
        store.run(`UPDATE offers SET status='CANCELLED', responded_at=? WHERE id=? AND status='PENDING'`, now, f.id);
        logEvent(store, o.id, 'OFFER_REJECTED_CAPACITY', { offer_id: f.id, rider_id: riderId }, now);
        this.enqueue(o.id, 0);
        return { error: conflict('CAPACITY_EXCEEDED', `Rider already carries ${assigned} of ${cap} orders`) };
      }
      if (store.run(`UPDATE offers SET status='ACCEPTED', responded_at=? WHERE id=? AND status='PENDING'`, now, f.id).changes !== 1
        || store.run(`UPDATE orders SET rider_id=?, assigned_at=?, updated_at=? WHERE id=? AND rider_id IS NULL AND status='READY'`, riderId, now, now, o.id).changes !== 1) {
        throw conflict('STATE_CHANGED', 'Order changed concurrently, retry');
      }
      logEvent(store, o.id, 'RIDER_ASSIGNED', { offer_id: f.id, rider_id: riderId }, now);
      return { f, o: store.get('SELECT * FROM orders WHERE id=?', o.id), changed: true };
    });
    if (result.error) { this.wake(); throw result.error; }
    if (result.changed) this.ctx.tracker.onStatus(result.o.id);
    return { offer_id: offerId, order_id: result.o.id, status: 'ACCEPTED', order: serializeOrder(result.o, this.ctx) };
  }

  declineOffer(riderId, offerId) {
    const { store } = this.ctx;
    const now = Date.now();
    const ok = store.tx(() => {
      const f = store.get('SELECT * FROM offers WHERE id=?', offerId);
      if (!f || f.rider_id !== riderId) throw notFound('Offer');
      if (f.status !== 'PENDING') throw conflict('OFFER_NOT_AVAILABLE', `Offer is ${f.status}`);
      store.run(`UPDATE offers SET status='DECLINED', responded_at=? WHERE id=?`, now, f.id);
      logEvent(store, f.order_id, 'OFFER_DECLINED', { offer_id: f.id, rider_id: riderId }, now);
      this.enqueue(f.order_id, 0);
      return true;
    });
    this.wake();
    return ok;
  }
}
