import { haversine } from './geo.js';

const ROAD_FACTOR = 1.3;     // straight-line -> road distance
const DEFAULT_SPEED = 5.5;   // m/s (~20 km/h urban two-wheeler)
const HANDOFF_S = 120;       // time spent at restaurant for pickup

/** ETA from live rider position + observed speed. Returns null when it can't be known (no rider yet / finished). */
export function computeEta(order, loc, now = Date.now()) {
  if (!loc || !order.rider_id || !['READY', 'PICKED_UP'].includes(order.status)) return null;
  const speed = Math.min(11, Math.max(3, loc.speed > 0.5 ? loc.speed : DEFAULT_SPEED));
  let dist; let extra = 0;
  if (order.status === 'PICKED_UP') {
    dist = haversine(loc.lat, loc.lng, order.dropoff_lat, order.dropoff_lng);
  } else {
    dist = haversine(loc.lat, loc.lng, order.pickup_lat, order.pickup_lng)
      + haversine(order.pickup_lat, order.pickup_lng, order.dropoff_lat, order.dropoff_lng);
    extra = HANDOFF_S;
  }
  const seconds = Math.ceil((dist * ROAD_FACTOR) / speed + extra);
  return { eta_seconds: seconds, eta_at: new Date(now + seconds * 1000).toISOString(), distance_m: Math.round(dist) };
}

/** SSE connection registry per order. */
export class TrackingHub {
  constructor() {
    this.subs = new Map();
    this.count = 0;
    this.timer = setInterval(() => this.#heartbeat(), 15_000);
    this.timer.unref?.();
  }
  add(orderId, reply) {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('retry: 3000\n\n');
    let set = this.subs.get(orderId);
    if (!set) { set = new Set(); this.subs.set(orderId, set); }
    set.add(res); this.count++;
    res.on('close', () => {
      const s = this.subs.get(orderId);
      if (s?.delete(res)) this.count--;
      if (s && s.size === 0) this.subs.delete(orderId);
    });
    return res;
  }
  has(orderId) { return this.subs.has(orderId); }
  send(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
  publish(orderId, event, data) {
    const s = this.subs.get(orderId);
    if (s) for (const res of s) this.send(res, event, data);
  }
  #heartbeat() { for (const s of this.subs.values()) for (const res of s) res.write(': ping\n\n'); }
  closeAll() {
    clearInterval(this.timer);
    for (const s of this.subs.values()) for (const res of s) res.end();
    this.subs.clear(); this.count = 0;
  }
}

/** Builds events from DB + location state and pushes them to subscribers. */
export class Tracker {
  constructor(ctx) { this.ctx = ctx; }

  snapshot(order) {
    const loc = order.rider_id ? this.ctx.locations.get(order.rider_id) : null;
    return {
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id ?? null,
      rider_location: loc ? { lat: loc.lat, lng: loc.lng, ts: new Date(loc.ts).toISOString(), online: this.ctx.locations.isOnline(order.rider_id) } : null,
      eta: computeEta(order, loc),
    };
  }
  /** Call after any committed status/assignment change. */
  onStatus(orderId) {
    const { store, hub } = this.ctx;
    if (!hub.has(orderId)) return;
    const o = store.get('SELECT * FROM orders WHERE id=?', orderId);
    if (!o) return;
    hub.publish(orderId, 'status', { ...this.snapshot(o), at: new Date().toISOString() });
  }
  /** Call on every rider ping: fan out location + fresh ETA to subscribers of that rider's active orders. */
  onRiderLocation(riderId) {
    const { store, hub, locations } = this.ctx;
    if (hub.count === 0) return;
    const loc = locations.get(riderId);
    for (const o of store.all(`SELECT * FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')`, riderId)) {
      if (!hub.has(o.id)) continue;
      const eta = computeEta(o, loc);
      hub.publish(o.id, 'location', { order_id: o.id, status: o.status, lat: loc.lat, lng: loc.lng, ts: new Date(loc.ts).toISOString(), eta });
    }
  }
}
