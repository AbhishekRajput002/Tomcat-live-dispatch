import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './helpers.js';
import { classifyDelay } from '../src/delay.js';

const t = await makeApp();
after(() => t.app.close());
const ask = (token, body) => t.call('POST', '/api/support/ask', { token, body });

test('"where is my order?" is answered from real data via tools, per status', async () => {
  const a = await t.actors({ riders: 1 });
  const cust = a.customers[0]; const rest = a.restaurants[0]; const rider = a.riders[0];
  const o = await t.place(cust, rest);
  let r = await ask(cust.token, { question: 'Where is my order?' });
  assert.equal(r.status, 200);
  assert.equal(r.body.order_id, o.id); assert.equal(r.body.status, 'PLACED');
  assert.match(r.body.answer, /PLACED/);
  assert.ok(r.body.tool_calls.some((c) => c.name === 'get_order_status'));
  assert.equal(r.body.grounded, true);

  await t.pay(o); await t.status(rest.token, o.id, 'READY');
  const offer = await t.waitFor(async () => (await t.offersOf(rider))[0]);
  await t.call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
  r = await ask(cust.token, { question: 'where is my order', order_id: o.id });
  assert.equal(r.body.status, 'READY');
  assert.match(r.body.answer, /READY/);
  assert.match(r.body.answer, /min/); // ETA from live data

  await t.status(rider.token, o.id, 'PICKED_UP');
  r = await ask(cust.token, { question: `Where is order ${o.id}?` });
  assert.equal(r.body.status, 'PICKED_UP');
  assert.match(r.body.answer, /PICKED_UP/);
  assert.ok(r.body.tool_calls.some((c) => c.name === 'get_rider_location_and_eta'));
});

test('never invents: unknown order, someone else\'s order, no orders, off-topic', async () => {
  const a = await t.actors({ customers: 1 });
  const fresh = a.customers[0];
  let r = await ask(fresh.token, { question: 'where is my order?' });
  assert.match(r.body.answer, /couldn't find any orders/i);
  assert.equal(r.body.status, undefined);
  const b = await t.actors({ customers: 1, restaurants: 1 });
  const theirs = await t.place(b.customers[0], b.restaurants[0]);
  r = await ask(fresh.token, { question: 'where is my order?', order_id: theirs.id });
  assert.match(r.body.answer, /couldn't find an order/i);
  assert.doesNotMatch(r.body.answer, /PLACED|ACCEPTED|READY|PICKED_UP/);
  r = await ask(fresh.token, { question: 'where is it', order_id: '00000000-0000-0000-0000-000000000000' });
  assert.match(r.body.answer, /couldn't find/i);
  r = await ask(b.customers[0].token, { question: 'tell me a joke' });
  assert.equal(r.body.intent, 'unknown');
  assert.equal((await ask(fresh.token, { question: '' })).status, 400);
  assert.equal((await ask(a.restaurants[0].token, { question: 'hi' })).status, 403);
  assert.equal((await t.call('POST', '/api/support/ask', { body: { question: 'hi' } })).status, 401);
});

test('"why is it late?" classifies the delay reason from recorded data', async () => {
  const a = await t.actors({ riders: 0, restaurants: 1, customers: 1 });
  const cust = a.customers[0]; const rest = a.restaurants[0];
  const o = await t.place(cust, rest);
  let r = await ask(cust.token, { question: 'Why is my order late?' });
  assert.equal(r.body.delay_reason, 'ON_TRACK');
  assert.match(r.body.answer, /don't see a delay/i);

  const at = (ms) => Date.now() + ms;
  const row = () => t.ctx.store.get('SELECT * FROM orders WHERE id=?', o.id);
  assert.equal(classifyDelay(t.ctx, row(), at(5 * 60_000)).delay_reason, 'PAYMENT_PENDING');

  await t.pay(o);
  assert.equal(classifyDelay(t.ctx, row(), at(40 * 60_000)).delay_reason, 'RESTAURANT_PREP_SLOW');

  await t.status(rest.token, o.id, 'READY');                       // no riders exist
  assert.equal(classifyDelay(t.ctx, row(), at(5 * 60_000)).delay_reason, 'NO_RIDER_AVAILABLE');
  t.ctx.store.run(`INSERT INTO users(id,role,name,capacity,created_at) VALUES('ghost','rider','g',2,1)`);
  t.ctx.store.run(`INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at) VALUES('o1',?, 'ghost','EXPIRED',1,2)`, o.id);
  assert.equal(classifyDelay(t.ctx, row(), at(5 * 60_000)).delay_reason, 'RIDERS_NOT_ACCEPTING');

  // simulate: rider assigned & silent
  t.ctx.store.run(`UPDATE orders SET rider_id='ghost', assigned_at=? WHERE id=?`, Date.now(), o.id);
  assert.equal(classifyDelay(t.ctx, row(), at(1000)).delay_reason, 'RIDER_OFFLINE');
  r = await ask(cust.token, { question: 'why is it late?', order_id: o.id });
  assert.equal(r.body.delay_reason, 'RIDER_OFFLINE');
  assert.match(r.body.answer, /Delay reason: RIDER_OFFLINE|RIDER_OFFLINE/);

  // ops report (admin only)
  t.ctx.store.run(`INSERT INTO users(id,role,name,email,password_hash,created_at) VALUES('adm','admin','A','adm@x.co','x',1)`);
  const { signJwt } = await import('../src/auth.js');
  const adminTok = signJwt({ sub: 'adm', role: 'admin' }, 'test-secret', 600);
  const ops = await t.call('GET', '/api/ops/delays', { token: adminTok });
  assert.equal(ops.status, 200);
  assert.ok(ops.body.summary.RIDER_OFFLINE >= 1);
  assert.equal((await t.call('GET', '/api/ops/delays', { token: cust.token })).status, 403);
});

test('LLM path: grounded answers are used, ungrounded ones fall back to rules', async () => {
  const a = await t.actors({ customers: 1, restaurants: 1 });
  const cust = a.customers[0];
  const o = await t.place(cust, a.restaurants[0]);
  const script = (finalText) => {
    let step = 0;
    return async (_url, init) => {
      const req = JSON.parse(init.body);
      assert.ok(req.tools.length >= 4);
      const content = step++ === 0
        ? [{ type: 'tool_use', id: 'tu1', name: 'get_order_status', input: { order_id: o.id } }]
        : [{ type: 'text', text: finalText }];
      return { ok: true, json: async () => ({ content }) };
    };
  };
  t.ctx.cfg.anthropicKey = 'test-key';
  t.ctx.cfg.llmFetch = script(`Your order is PLACED and awaiting payment.`);
  let r = await ask(cust.token, { question: 'where is my order?' });
  assert.equal(r.body.source, 'llm');
  assert.equal(r.body.status, 'PLACED');
  assert.equal(r.body.tool_calls[0].name, 'get_order_status');

  t.ctx.cfg.llmFetch = script(`Your order is out for delivery!`);   // omits/contradicts the real status
  r = await ask(cust.token, { question: 'where is my order?' });
  assert.equal(r.body.source, 'rules');
  assert.match(r.body.answer, /PLACED/);

  t.ctx.cfg.llmFetch = async () => ({ ok: false, status: 500 });
  r = await ask(cust.token, { question: 'where is my order?' });
  assert.equal(r.body.source, 'rules');
  t.ctx.cfg.anthropicKey = undefined; t.ctx.cfg.llmFetch = undefined;
});
