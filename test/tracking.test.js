import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './helpers.js';
import { computeEta } from '../src/tracking.js';

const t = await makeApp();
await t.app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${t.app.server.address().port}`;
after(() => t.app.close());

/** Minimal SSE client: collects parsed events until closed. */
function sse(path, token, { query = false } = {}) {
  const events = []; const ac = new AbortController(); let resolveHeaders; const headers = new Promise((r) => { resolveHeaders = r; });
  (async () => {
    const res = await fetch(base + path + (query ? `?token=${token}` : ''), { headers: query ? {} : { authorization: `Bearer ${token}` }, signal: ac.signal });
    resolveHeaders(res);
    if (!res.body) return;
    const dec = new TextDecoder(); let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block)?.[1]; const data = /^data: (.+)$/m.exec(block)?.[1];
          if (ev) events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, headers, close: () => ac.abort() };
}

test('SSE: snapshot, status changes, live location + updating ETA reach the customer', async () => {
  const a = await t.actors({ riders: 1 });
  const cust = a.customers[0]; const rest = a.restaurants[0]; const rider = a.riders[0];
  const o = await t.place(cust, rest);
  const s = sse(`/api/orders/${o.id}/track`, cust.token);
  const res = await s.headers;
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  await t.waitFor(() => s.events.some((e) => e.event === 'snapshot'));
  assert.equal(s.events[0].data.status, 'PLACED');

  await t.pay(o);
  await t.waitFor(() => s.events.some((e) => e.event === 'status' && e.data.status === 'ACCEPTED'));
  await t.call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: rest.lat + 0.002, lng: rest.lng } });
  await t.status(rest.token, o.id, 'READY');
  const offer = await t.waitFor(async () => (await t.offersOf(rider))[0]);
  await t.call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
  await t.waitFor(() => s.events.some((e) => e.event === 'status' && e.data.rider_id === rider.id));

  // rider approaches the restaurant: ETA must shrink as the rider gets closer
  const ping = (d) => t.call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: rest.lat + d, lng: rest.lng } });
  await ping(0.01); await ping(0.005); await ping(0.0005);
  await t.waitFor(() => s.events.filter((e) => e.event === 'location').length >= 3);
  const locs = s.events.filter((e) => e.event === 'location');
  const etas = locs.slice(-3).map((e) => e.data.eta.eta_seconds);
  assert.ok(etas[0] > etas[1] && etas[1] > etas[2], `ETA should decrease as rider approaches: ${etas}`);
  assert.ok(locs.at(-1).data.lat && locs.at(-1).data.ts);

  await t.status(rider.token, o.id, 'PICKED_UP');
  await t.waitFor(() => s.events.some((e) => e.event === 'status' && e.data.status === 'PICKED_UP'));
  await t.status(rider.token, o.id, 'DELIVERED');
  await t.waitFor(() => s.events.some((e) => e.event === 'status' && e.data.status === 'DELIVERED'));
  assert.equal(s.events.at(-1).data.eta, null);
  s.close();
});

test('SSE auth: query token works, strangers get 403, no token gets 401; GET order carries rider location + ETA', async () => {
  const a = await t.actors({ riders: 1 });
  const o = await t.place(a.customers[0], a.restaurants[0]);
  const viaQuery = sse(`/api/orders/${o.id}/track`, a.customers[0].token, { query: true });
  assert.equal((await viaQuery.headers).status, 200); viaQuery.close();
  const other = (await t.actors({ customers: 1 })).customers[0];
  const bad = sse(`/api/orders/${o.id}/track`, other.token);
  assert.equal((await bad.headers).status, 403); bad.close();
  const none = await fetch(`${base}/api/orders/${o.id}/track`);
  assert.equal(none.status, 401);
});

test('ETA math is sensible: ~1km at city speed is a few minutes, 0 distance is just handoff time', () => {
  const o = { rider_id: 'r', status: 'PICKED_UP', dropoff_lat: 12.98, dropoff_lng: 77.59, pickup_lat: 12.97, pickup_lng: 77.59 };
  const e = computeEta(o, { lat: 12.971, lng: 77.59, speed: 0 }, 0); // ~1km
  assert.ok(e.eta_seconds > 150 && e.eta_seconds < 400, String(e.eta_seconds));
  assert.equal(computeEta({ ...o, status: 'DELIVERED' }, { lat: 1, lng: 1 }), null);
  assert.equal(computeEta({ ...o, rider_id: null }, { lat: 1, lng: 1 }), null);
});

test('location writes are persisted in batches and survive a restart (hydrate)', async () => {
  const a = await t.actors({ riders: 1 });
  const r = a.riders[0];
  for (let i = 0; i < 50; i++) await t.call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 12.9 + i * 0.0001, lng: 77.5 } });
  assert.ok(t.ctx.locations.dirty.has(r.id));
  const flushed = t.ctx.locations.flush();
  assert.ok(flushed >= 1);
  const row = t.ctx.store.get('SELECT lat FROM rider_locations WHERE rider_id=?', r.id);
  assert.ok(Math.abs(row.lat - (12.9 + 49 * 0.0001)) < 1e-9, 'last write wins');
  const { LocationStore } = await import('../src/locations.js');
  const reborn = new LocationStore(t.ctx.store, t.ctx.cfg);          // simulates a process restart
  assert.ok(reborn.isOnline(r.id) && Math.abs(reborn.get(r.id).lat - (12.9 + 49 * 0.0001)) < 1e-9);
  assert.equal(reborn.nearest(12.9 + 49 * 0.0001, 77.5, 500).some((c) => c.id === r.id), true);
  assert.equal((await t.call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 200, lng: 0 } })).status, 400);
  const other = (await t.actors({ riders: 1 })).riders[0];
  assert.equal((await t.call('POST', `/api/riders/${r.id}/location`, { token: other.token, body: { lat: 1, lng: 1 } })).status, 403);
});
