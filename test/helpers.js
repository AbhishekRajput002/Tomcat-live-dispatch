import { buildApp } from '../src/app.js';
import { signPayload } from '../src/payments.js';

export const SECRET = 'whsec_aiopen_r2_test';
export const NEAR = { lat: 12.9716, lng: 77.5946 };

export async function makeApp(over = {}) {
  const app = buildApp({
    dbPath: ':memory:', evalEnabled: true, rateLimitPerMin: 0, jwtSecret: 'test-secret',
    workerIntervalMs: 20, sweepMs: 20, locationFlushMs: 100, dispatchRetryMs: 50,
    ...over,
  });
  await app.ready();
  const call = async (method, url, { token, body, headers = {}, raw } = {}) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let payload;
    if (raw !== undefined) { payload = raw; h['content-type'] ??= 'application/json'; }
    else if (body !== undefined) { payload = JSON.stringify(body); h['content-type'] = 'application/json'; }
    const res = await app.inject({ method, url, headers: h, payload });
    let json; try { json = res.body ? JSON.parse(res.body) : {}; } catch { json = { raw: res.body }; }
    return { status: res.statusCode, body: json, headers: res.headers };
  };
  const actors = async (n = {}) => (await call('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2, ...n } })).body;
  const place = async (cust, rest, key = `k-${Math.random()}`, total = 200) =>
    (await call('POST', '/api/orders', { token: cust.token, headers: { 'idempotency-key': key }, body: { restaurant_id: rest.id, items: [{ name: 'x', qty: 1, price: total }], delivery: { lat: cust.lat, lng: cust.lng } } })).body;
  const pay = async (order, eventId = `evt_${Math.random()}`) => {
    const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    return call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': signPayload(SECRET, raw) } });
  };
  const status = (token, id, s) => call('POST', `/api/orders/${id}/status`, { token, body: { status: s } });
  const waitFor = async (fn, ms = 3000, step = 20) => {
    const end = Date.now() + ms;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('waitFor timeout'); await new Promise((r) => setTimeout(r, step)); }
  };
  const offersOf = async (rider) => (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers;
  /** place + pay + READY */
  const readyOrder = async (cust, rest, total = 200) => {
    const o = await place(cust, rest, undefined, total);
    await pay(o);
    const r = await status(rest.token, o.id, 'READY');
    if (r.status !== 200) throw new Error(`READY failed ${JSON.stringify(r.body)}`);
    return o;
  };
  return { app, call, actors, place, pay, status, waitFor, offersOf, readyOrder, ctx: app.tomato };
}
