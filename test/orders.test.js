import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './helpers.js';

const t = await makeApp();
after(() => t.app.close());
const { call, actors, place, pay, status } = t;
const a = await actors({ riders: 1 });
const cust = a.customers[0]; const rest = a.restaurants[0];

test('error format is consistent (401, 400, 404)', async () => {
  const r1 = await call('GET', '/api/orders/x');
  assert.equal(r1.status, 401);
  assert.equal(r1.body.error.code, 'UNAUTHORIZED');
  assert.ok(r1.body.error.request_id);
  const r2 = await call('POST', '/api/orders', { token: cust.token, headers: { 'idempotency-key': 'k' }, body: { items: [] } });
  assert.equal(r2.status, 400);
  assert.equal(r2.body.error.code, 'VALIDATION_ERROR');
  const r3 = await call('GET', '/api/orders/nope', { token: cust.token });
  assert.equal(r3.status, 404);
  assert.equal((await call('GET', '/nope')).body.error.code, 'ROUTE_NOT_FOUND');
});

test('missing Idempotency-Key is rejected; invalid JSON is a 400', async () => {
  const r = await call('POST', '/api/orders', { token: cust.token, body: { restaurant_id: rest.id, items: [{ name: 'a', qty: 1, price: 10 }] } });
  assert.equal(r.status, 400);
  const bad = await call('POST', '/api/orders', { token: cust.token, raw: '{oops', headers: { 'idempotency-key': 'z' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'INVALID_JSON');
});

test('idempotent order creation: same key+body => same order; different body => 422; concurrent => one order', async () => {
  const mk = (key, price) => call('POST', '/api/orders', { token: cust.token, headers: { 'idempotency-key': key }, body: { restaurant_id: rest.id, items: [{ name: 'a', qty: 2, price }], delivery: { lat: cust.lat, lng: cust.lng } } });
  const first = await mk('idem-1', 50);
  assert.equal(first.status, 201);
  assert.equal(first.body.status, 'PLACED');
  assert.equal(first.body.total, 100);
  const again = await mk('idem-1', 50);
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.headers['idempotent-replayed'], 'true');
  const diff = await mk('idem-1', 60);
  assert.equal(diff.status, 422);
  assert.equal(diff.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  const burst = await Promise.all(Array.from({ length: 10 }, () => mk('idem-burst', 70)));
  assert.equal(new Set(burst.map((r) => r.body.id)).size, 1);
  const count = t.ctx.store.get(`SELECT COUNT(*) AS n FROM orders WHERE total=140`).n;
  assert.equal(count, 1);
});

test('state machine: payment gate, legal path, illegal jumps rejected, roles enforced', async () => {
  const o = await place(cust, rest);
  // cannot accept before payment
  const early = await status(rest.token, o.id, 'ACCEPTED');
  assert.equal(early.status, 409); assert.equal(early.body.error.code, 'PAYMENT_REQUIRED');
  // illegal jumps
  assert.equal((await status(rest.token, o.id, 'DELIVERED')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await status(rest.token, o.id, 'READY')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await status(cust.token, o.id, 'ACCEPTED')).status, 403);
  assert.equal((await status(rest.token, o.id, 'BOGUS')).status, 400);
  // pay => ACCEPTED
  assert.equal((await pay(o)).status, 200);
  assert.equal((await call('GET', `/api/orders/${o.id}`, { token: cust.token })).body.status, 'ACCEPTED');
  // restaurant re-accept is a harmless retry
  assert.equal((await status(rest.token, o.id, 'ACCEPTED')).status, 200);
  assert.equal((await status(rest.token, o.id, 'PICKED_UP')).status, 409);
  assert.equal((await status(rest.token, o.id, 'READY')).status, 200);
  // other restaurants / customers cannot touch it
  const other = await actors({ restaurants: 1, customers: 1 });
  assert.equal((await status(other.restaurants[0].token, o.id, 'CANCELLED')).status, 403);
  assert.equal((await call('GET', `/api/orders/${o.id}`, { token: other.customers[0].token })).status, 403);
  // customer can't cancel once READY; restaurant can
  assert.equal((await status(cust.token, o.id, 'CANCELLED')).body.error.code, 'CANCELLATION_NOT_ALLOWED');
  assert.equal((await status(rest.token, o.id, 'CANCELLED')).status, 200);
  // terminal
  assert.equal((await status(rest.token, o.id, 'ACCEPTED')).body.error.code, 'ILLEGAL_TRANSITION');
});

test('customer can cancel before READY, refund flagged when paid', async () => {
  const o = await place(cust, rest);
  await pay(o);
  const c = await status(cust.token, o.id, 'CANCELLED');
  assert.equal(c.status, 200);
  assert.equal(c.body.payment_status, 'REFUND_DUE');
});

test('auth: register/login roundtrip and role guard', async () => {
  const reg = await call('POST', '/api/auth/register', { body: { email: 'a@b.co', password: 'password123', name: 'A', role: 'customer', lat: 1, lng: 1 } });
  assert.equal(reg.status, 201);
  assert.equal((await call('POST', '/api/auth/register', { body: { email: 'a@b.co', password: 'password123', name: 'A', role: 'customer' } })).status, 409);
  const login = await call('POST', '/api/auth/login', { body: { email: 'a@b.co', password: 'password123' } });
  assert.equal(login.status, 200);
  assert.equal((await call('POST', '/api/auth/login', { body: { email: 'a@b.co', password: 'wrongwrong' } })).status, 401);
  // a rider token cannot place orders
  assert.equal((await call('POST', '/api/orders', { token: a.riders[0].token, headers: { 'idempotency-key': 'r' }, body: { restaurant_id: rest.id, total: 5 } })).status, 403);
  assert.equal((await call('GET', '/docs')).status, 200);
  assert.equal((await call('GET', '/openapi.json')).body.openapi, '3.0.3');
});
