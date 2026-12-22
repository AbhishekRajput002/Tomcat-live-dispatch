import { randomUUID, createHash } from 'node:crypto';
import { AppError, notFound, forbidden, conflict } from './errors.js';
import { computeEta } from './tracking.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
export const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
const TS_COL = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

export function logEvent(store, orderId, type, data = null, at = Date.now()) {
  store.run('INSERT INTO order_events(order_id,type,data,at) VALUES(?,?,?,?)', orderId, type, data ? JSON.stringify(data) : null, at);
}

export function serializeOrder(o, ctx = null) {
  const out = {
    id: o.id,
    status: o.status,
    total: o.total,
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id ?? null,
    items: JSON.parse(o.items),
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    delivery: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    cancel_reason: o.cancel_reason ?? null,
    created_at: iso(o.created_at), updated_at: iso(o.updated_at),
    paid_at: iso(o.paid_at), accepted_at: iso(o.accepted_at), ready_at: iso(o.ready_at),
    assigned_at: iso(o.assigned_at), picked_up_at: iso(o.picked_up_at),
    delivered_at: iso(o.delivered_at), cancelled_at: iso(o.cancelled_at),
  };
  if (ctx) {
    const loc = o.rider_id ? ctx.locations.get(o.rider_id) : null;
    out.rider_location = loc && ['READY', 'PICKED_UP'].includes(o.status) ? { lat: loc.lat, lng: loc.lng, ts: iso(loc.ts) } : null;
    out.eta = computeEta(o, loc);
  }
  return out;
}

/** Stable JSON so equal bodies hash equally regardless of key order. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/**
 * Create an order idempotently. Same (user, Idempotency-Key) + same body => the original order, no duplicate.
 * Same key + different body => 422. The lookup and insert share one IMMEDIATE transaction, so two concurrent
 * requests with one key cannot both create an order (and the PK on (user_id,key) backs that up).
 */
export function createOrder(ctx, user, input, key) {
  const { store } = ctx;
  const hash = createHash('sha256').update(canonical(input)).digest('hex');
  const now = Date.now();
  return store.tx(() => {
    const prior = store.get('SELECT * FROM idempotency_keys WHERE user_id=? AND key=?', user.id, key);
    if (prior) {
      if (prior.request_hash !== hash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request body');
      }
      const o = store.get('SELECT * FROM orders WHERE id=?', prior.order_id);
      return { order: o, replayed: true, status: prior.status_code };
    }
    const restaurant = store.get(`SELECT * FROM users WHERE id=? AND role='restaurant'`, input.restaurant_id);
    if (!restaurant) throw notFound('Restaurant');
    if (restaurant.lat == null) throw new AppError(422, 'RESTAURANT_NO_LOCATION', 'Restaurant has no location');
    const customerId = user.role === 'admin' && input.customer_id ? input.customer_id : user.id;
    const customer = store.get('SELECT * FROM users WHERE id=?', customerId);
    const drop = input.delivery ?? (customer?.lat != null ? { lat: customer.lat, lng: customer.lng } : null);
    if (!drop) throw new AppError(422, 'DELIVERY_LOCATION_REQUIRED', 'Provide delivery {lat,lng}');

    const items = input.items ?? [];
    const computed = items.reduce((s, i) => s + i.price * i.qty, 0);
    const total = Math.round((items.length ? computed : input.total) * 100) / 100;

    const id = randomUUID();
    store.run(
      `INSERT INTO orders(id,customer_id,restaurant_id,status,payment_status,total,items,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, customerId, restaurant.id, 'PLACED', 'PENDING', total, JSON.stringify(items),
      restaurant.lat, restaurant.lng, drop.lat, drop.lng, now, now);
    store.run('INSERT INTO idempotency_keys(user_id,key,request_hash,order_id,status_code,created_at) VALUES(?,?,?,?,?,?)',
      user.id, key, hash, id, 201, now);
    logEvent(store, id, 'ORDER_PLACED', { total }, now);
    return { order: store.get('SELECT * FROM orders WHERE id=?', id), replayed: false, status: 201 };
  });
}

/** Visibility: admin, the customer, the restaurant, or the assigned rider. */
export function canView(user, o) {
  return user.role === 'admin' || o.customer_id === user.id || o.restaurant_id === user.id || o.rider_id === user.id;
}

export function getOrderRow(ctx, user, id) {
  const o = ctx.store.get('SELECT * FROM orders WHERE id=?', id);
  if (!o) throw notFound('Order');
  if (!canView(user, o)) throw forbidden('You cannot view this order');
  return o;
}

export function timeline(store, orderId) {
  return store.all('SELECT type, data, at FROM order_events WHERE order_id=? ORDER BY id', orderId)
    .map((e) => ({ type: e.type, at: iso(e.at), data: e.data ? JSON.parse(e.data) : null }));
}

/**
 * Apply a legal transition to an order row. Used by the API and by the payment webhook (system acceptance).
 * Must run inside a store.tx(). The `AND status=?` guard makes the update a compare-and-swap.
 */
export function applyTransition(ctx, o, target, now, meta = {}) {
  const { store } = ctx;
  const col = TS_COL[target];
  const res = store.run(`UPDATE orders SET status=?, updated_at=?, ${col}=? WHERE id=? AND status=?`, target, now, now, o.id, o.status);
  if (res.changes !== 1) throw conflict('STATE_CHANGED', 'Order changed concurrently, retry');
  logEvent(store, o.id, `STATUS_${target}`, { from: o.status, ...meta }, now);
  if (target === 'READY') ctx.dispatcher.enqueue(o.id, 0);
  if (target === 'CANCELLED') {
    store.run(`UPDATE offers SET status='CANCELLED', responded_at=? WHERE order_id=? AND status IN ('PENDING','ACCEPTED')`, now, o.id);
    store.run(`UPDATE jobs SET status='DONE' WHERE order_id=? AND status='QUEUED'`, o.id);
    if (o.payment_status === 'PAID') store.run(`UPDATE orders SET payment_status='REFUND_DUE' WHERE id=?`, o.id);
  }
}

export function changeStatus(ctx, user, id, target, reason) {
  const { store } = ctx;
  const now = Date.now();
  const out = store.tx(() => {
    const o = store.get('SELECT * FROM orders WHERE id=?', id);
    if (!o) throw notFound('Order');
    const isAdmin = user.role === 'admin';
    const isCust = user.role === 'customer' && o.customer_id === user.id;
    const isRest = user.role === 'restaurant' && o.restaurant_id === user.id;
    const isRider = user.role === 'rider' && o.rider_id === user.id;
    if (!(isAdmin || isCust || isRest || isRider)) throw forbidden('You are not a participant of this order');

    // Retried non-terminal status calls are idempotent no-ops (e.g. rider app retrying PICKED_UP after a timeout).
    if (o.status === target && !['DELIVERED', 'CANCELLED'].includes(target)) return { o, changed: false };

    // Legality is checked before role-vs-target permission so an impossible jump is always a 409.
    if (!TRANSITIONS[o.status].includes(target)) {
      throw conflict('ILLEGAL_TRANSITION', `Cannot move order from ${o.status} to ${target}`, { from: o.status, to: target, allowed: TRANSITIONS[o.status] });
    }
    const allowed = {
      ACCEPTED: isAdmin || isRest,
      READY: isAdmin || isRest,
      PICKED_UP: isAdmin || isRider,
      DELIVERED: isAdmin || isRider,
      CANCELLED: isAdmin || isRest || (isCust && ['PLACED', 'ACCEPTED'].includes(o.status)),
    }[target];
    if (!allowed) {
      if (target === 'CANCELLED' && isCust) throw conflict('CANCELLATION_NOT_ALLOWED', 'Customers can cancel only before the restaurant marks the order READY');
      throw forbidden(`Role ${user.role} cannot set ${target}`);
    }
    if (target === 'ACCEPTED' && o.payment_status !== 'PAID') throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted until payment succeeds');
    if (target === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider is assigned to this order');

    applyTransition(ctx, o, target, now, { by: user.id, role: user.role, ...(reason ? { reason } : {}) });
    if (target === 'CANCELLED') store.run('UPDATE orders SET cancel_reason=?, cancelled_by=? WHERE id=?', reason ?? null, user.role, o.id);
    return { o: store.get('SELECT * FROM orders WHERE id=?', id), changed: true };
  });
  if (out.changed) {
    ctx.tracker.onStatus(id);
    if (target === 'READY') ctx.dispatcher.wake();
  }
  return out.o;
}
