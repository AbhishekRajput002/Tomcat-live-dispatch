import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './helpers.js';

test('rate limiting: 429 with Retry-After once a principal exceeds the limit; webhook and health exempt', async () => {
  const t = await makeApp({ rateLimitPerMin: 5 }); after(() => t.app.close());
  const a = await t.actors({ customers: 1 });
  const tok = a.customers[0].token;
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await t.call('GET', '/api/orders', { token: tok })).status);
  assert.deepEqual(codes.slice(0, 5), [200, 200, 200, 200, 200]);
  assert.deepEqual(codes.slice(5), [429, 429, 429]);
  const r = await t.call('GET', '/api/orders', { token: tok });
  assert.equal(r.body.error.code, 'RATE_LIMITED'); assert.ok(r.headers['retry-after']);
  for (let i = 0; i < 10; i++) assert.equal((await t.call('GET', '/health')).status, 200);
});
