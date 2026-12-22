import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { makeApp, SECRET } from './helpers.js';
import { signPayload } from '../src/payments.js';

const t = await makeApp();
after(() => t.app.close());
const { call, actors, place } = t;
const a = await actors();
const cust = a.customers[0]; const rest = a.restaurants[0];
const hook = (raw, sig) => call('POST', '/api/payments/webhook', { raw, headers: sig ? { 'x-signature': sig } : {} });
const body = (o, id = 'evt_1', amount = o.total) => JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: o.id, amount } });
const orderStatus = async (o) => (await call('GET', `/api/orders/${o.id}`, { token: cust.token })).body;

test('forged signatures are rejected and have no effect', async () => {
  const o = await place(cust, rest);
  const raw = body(o);
  assert.equal((await hook(raw)).status, 401);                                             // missing
  assert.equal((await hook(raw, 'garbage')).status, 401);                                  // malformed
  assert.equal((await hook(raw, signPayload('wrong_secret', raw))).status, 401);           // wrong key
  const sig = signPayload(SECRET, raw);
  assert.equal((await hook(raw.replace(String(o.total), '1'), sig)).status, 401);          // body tampered after signing
  const t0 = Math.floor(Date.now() / 1000);
  const forgedT = `t=${t0 + 1},v1=${sig.split('v1=')[1]}`;
  assert.equal((await hook(raw, forgedT)).status, 401);                                    // timestamp swapped
  assert.equal((await hook(raw, `t=${t0},v1=${'0'.repeat(64)}`)).status, 401);
  assert.equal((await hook(raw, `t=${t0},v1=zz`)).status, 401);
  const s = await orderStatus(o);
  assert.equal(s.payment_status, 'PENDING'); assert.equal(s.status, 'PLACED');
});

test('stale (replayed old capture) signature is rejected even if genuine', async () => {
  const o = await place(cust, rest);
  const raw = body(o, 'evt_old');
  const old = Math.floor(Date.now() / 1000) - 3600;
  const r = await hook(raw, signPayload(SECRET, raw, old));
  assert.equal(r.status, 401); assert.equal(r.body.error.code, 'STALE_SIGNATURE');
  assert.equal((await orderStatus(o)).payment_status, 'PENDING');
});

test('valid webhook accepts the order; replay of same event id is idempotent', async () => {
  const o = await place(cust, rest);
  const raw = body(o, 'evt_ok');
  const r1 = await hook(raw, signPayload(SECRET, raw));
  assert.equal(r1.status, 200); assert.equal(r1.body.duplicate, false);
  const s1 = await orderStatus(o);
  assert.equal(s1.status, 'ACCEPTED'); assert.equal(s1.payment_status, 'PAID');
  const r2 = await hook(raw, signPayload(SECRET, raw));
  assert.equal(r2.status, 200); assert.equal(r2.body.duplicate, true);
  // same event delivered concurrently many times: processed once
  const o2 = await place(cust, rest);
  const raw2 = body(o2, 'evt_burst');
  await Promise.all(Array.from({ length: 8 }, () => hook(raw2, signPayload(SECRET, raw2))));
  const events = t.ctx.store.all(`SELECT * FROM order_events WHERE order_id=? AND type='PAYMENT_SUCCEEDED'`, o2.id);
  assert.equal(events.length, 1);
  // a different event id for an already-paid order changes nothing
  const raw3 = body(o2, 'evt_second');
  assert.equal((await hook(raw3, signPayload(SECRET, raw3))).status, 200);
  assert.equal(t.ctx.store.all(`SELECT * FROM order_events WHERE order_id=? AND type='PAYMENT_SUCCEEDED'`, o2.id).length, 1);
});

test('amount mismatch and unknown order are refused; unrelated event types are ignored', async () => {
  const o = await place(cust, rest);
  const raw = body(o, 'evt_amt', 1);
  const r = await hook(raw, signPayload(SECRET, raw));
  assert.equal(r.status, 422); assert.equal(r.body.error.code, 'AMOUNT_MISMATCH');
  assert.equal((await orderStatus(o)).payment_status, 'PENDING');
  const ghost = JSON.stringify({ id: 'evt_ghost', type: 'payment.succeeded', data: { order_id: 'nope', amount: 1 } });
  assert.equal((await hook(ghost, signPayload(SECRET, ghost))).status, 404);
  const other = JSON.stringify({ id: 'evt_other', type: 'payment.failed', data: { order_id: o.id } });
  assert.equal((await hook(other, signPayload(SECRET, other))).status, 200);
  assert.equal((await orderStatus(o)).payment_status, 'PENDING');
});

test('signature computed independently matches the documented scheme', async () => {
  const o = await place(cust, rest);
  const raw = body(o, 'evt_indep');
  const ts = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex');
  assert.equal((await hook(raw, `t=${ts},v1=${v1}`)).status, 200);
});
