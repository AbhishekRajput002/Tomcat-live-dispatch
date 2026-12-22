import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, NEAR } from './helpers.js';
import { runSimulation } from '../scripts/sim-core.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ping = (t, r, p = NEAR) => t.call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: p });
const accept = (t, r, offerId) => t.call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });

test('offers go to the NEAREST online rider first', async () => {
  const t = await makeApp(); after(() => t.app.close());
  const a = await t.actors({ riders: 3 });
  const rest = a.restaurants[0];
  // place riders at known distances from the restaurant
  const d = [0.02, 0.005, 0.01];
  for (let i = 0; i < 3; i++) await ping(t, a.riders[i], { lat: rest.lat + d[i], lng: rest.lng });
  await t.readyOrder(a.customers[0], rest);
  const near = a.riders[1];
  await t.waitFor(async () => (await t.offersOf(near)).length === 1);
  assert.equal((await t.offersOf(a.riders[0])).length, 0);
  assert.equal((await t.offersOf(a.riders[2])).length, 0);
});

test('offline riders (silent > threshold) are never offered work; they return on a new ping', async () => {
  const t = await makeApp({ offlineAfterMs: 300 }); after(() => t.app.close());
  const a = await t.actors({ riders: 1 });
  const r = a.riders[0];
  const info = async () => (await t.call('GET', `/api/riders/${r.id}`, { token: r.token })).body;
  assert.equal((await info()).online, true);
  await sleep(450);
  assert.equal((await info()).online, false);
  const o = await t.readyOrder(a.customers[0], a.restaurants[0]);
  await sleep(300);
  assert.equal((await t.offersOf(r)).length, 0);
  await ping(t, r, { lat: a.restaurants[0].lat, lng: a.restaurants[0].lng });
  await t.waitFor(async () => (await t.offersOf(r)).length === 1);
  assert.ok(o.id);
});

test('riders outside the radius are not offered orders', async () => {
  const t = await makeApp({ dispatchRadiusM: 1000 }); after(() => t.app.close());
  const a = await t.actors({ riders: 1 });
  await ping(t, a.riders[0], { lat: a.restaurants[0].lat + 0.2, lng: a.restaurants[0].lng }); // ~22 km
  await t.readyOrder(a.customers[0], a.restaurants[0]);
  await sleep(300);
  assert.equal((await t.offersOf(a.riders[0])).length, 0);
});

test('unaccepted offer expires and moves to the next rider; late accept is refused with 409', async () => {
  const t = await makeApp({ offerTtlMs: 300, offerRetryCooldownMs: 60_000 }); after(() => t.app.close());
  const a = await t.actors({ riders: 2 });
  const rest = a.restaurants[0];
  await ping(t, a.riders[0], { lat: rest.lat + 0.001, lng: rest.lng });
  await ping(t, a.riders[1], { lat: rest.lat + 0.004, lng: rest.lng });
  const o = await t.readyOrder(a.customers[0], rest);
  const first = (await t.waitFor(async () => (await t.offersOf(a.riders[0]))[0]));
  await sleep(450); // > TTL
  // the second rider now holds the offer
  const second = await t.waitFor(async () => (await t.offersOf(a.riders[1]))[0]);
  assert.equal(second.order_id, o.id);
  // rider 0 accepts the stale offer -> refused, order untouched
  const late = await accept(t, a.riders[0], first.offer_id);
  assert.equal(late.status, 409); assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  assert.equal((await t.call('GET', `/api/orders/${o.id}`, { token: a.customers[0].token })).body.rider_id, null);
  // rider 1 accepts in time
  const ok = await accept(t, a.riders[1], second.offer_id);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.order.rider_id, a.riders[1].id);
  // idempotent retry of accept
  assert.equal((await accept(t, a.riders[1], second.offer_id)).status, 200);
});

test('late accept is refused by the clock even before the sweeper runs', async () => {
  const t = await makeApp({ offerTtlMs: 150, startBackground: false }); after(() => t.app.close());
  const a = await t.actors({ riders: 1 });
  await t.readyOrder(a.customers[0], a.restaurants[0]);
  t.ctx.dispatcher.tick();
  const offer = (await t.offersOf(a.riders[0]))[0];
  assert.ok(offer);
  await sleep(200); // expired, but maintenance() was never called => row still PENDING
  assert.equal(t.ctx.store.get('SELECT status FROM offers WHERE id=?', offer.offer_id).status, 'PENDING');
  const r = await accept(t, a.riders[0], offer.offer_id);
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'OFFER_EXPIRED');
  assert.equal(t.ctx.store.get('SELECT status FROM offers WHERE id=?', offer.offer_id).status, 'EXPIRED');
});

test('another rider cannot accept my offer; decline re-dispatches', async () => {
  const t = await makeApp(); after(() => t.app.close());
  const a = await t.actors({ riders: 2 });
  const rest = a.restaurants[0];
  await ping(t, a.riders[0], { lat: rest.lat + 0.001, lng: rest.lng });
  await ping(t, a.riders[1], { lat: rest.lat + 0.004, lng: rest.lng });
  await t.readyOrder(a.customers[0], rest);
  const offer = await t.waitFor(async () => (await t.offersOf(a.riders[0]))[0]);
  assert.equal((await accept(t, a.riders[1], offer.offer_id)).status, 403 === 0 ? 0 : 404); // not theirs: looks non-existent
  const dec = await t.call('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/decline`, { token: a.riders[0].token });
  assert.equal(dec.status, 200);
  await t.waitFor(async () => (await t.offersOf(a.riders[1])).length === 1);
});

test('capacity: a rider with capacity 2 never holds more than 2 orders, extra orders wait then go elsewhere', async () => {
  const t = await makeApp(); after(() => t.app.close());
  const a = await t.actors({ riders: 1, customers: 1 });
  const r = a.riders[0]; const rest = a.restaurants[0];
  const orders = [];
  for (let i = 0; i < 5; i++) orders.push(await t.readyOrder(a.customers[0], rest));
  await t.waitFor(async () => (await t.offersOf(r)).length === 2);
  await sleep(200);
  assert.equal((await t.offersOf(r)).length, 2, 'only capacity-many offers are ever outstanding');
  for (const f of await t.offersOf(r)) assert.equal((await accept(t, r, f.offer_id)).status, 200);
  await sleep(300);
  assert.equal((await t.offersOf(r)).length, 0, 'full rider receives nothing more');
  assert.equal(t.ctx.dispatcher.riderLoad(r.id, Date.now()), 2);
  // deliver one -> a slot frees up -> next order is offered
  const mine = t.ctx.store.all(`SELECT id FROM orders WHERE rider_id=?`, r.id);
  assert.equal((await t.status(r.token, mine[0].id, 'PICKED_UP')).status, 200);
  assert.equal((await t.status(r.token, mine[0].id, 'DELIVERED')).status, 200);
  await t.waitFor(async () => (await t.offersOf(r)).length === 1);
});

test('race: many riders accept/decline concurrently across many orders: never two riders per order, never over capacity', async () => {
  const t = await makeApp({ offerTtlMs: 150 }); after(() => t.app.close());
  const a = await t.actors({ riders: 30, customers: 5, restaurants: 3 });
  const orders = [];
  for (let i = 0; i < 60; i++) orders.push(await t.readyOrder(a.customers[i % 5], a.restaurants[i % 3]));
  // every rider hammers accept on every offer they see, several times in parallel, for ~1.5s
  const end = Date.now() + 1500;
  await Promise.all(a.riders.map(async (r) => {
    while (Date.now() < end) {
      const offers = await t.offersOf(r);
      await Promise.all(offers.flatMap((f) => [accept(t, r, f.offer_id), accept(t, r, f.offer_id), accept(t, r, f.offer_id)]));
      await sleep(5);
    }
  }));
  const dupes = t.ctx.store.all(`SELECT order_id, COUNT(*) n FROM offers WHERE status IN ('PENDING','ACCEPTED') GROUP BY order_id HAVING n>1`);
  assert.equal(dupes.length, 0);
  const over = t.ctx.store.all(`SELECT rider_id, COUNT(*) n FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP') GROUP BY rider_id HAVING n>2`);
  assert.equal(over.length, 0);
  const assigned = t.ctx.store.get(`SELECT COUNT(*) n FROM orders WHERE rider_id IS NOT NULL`).n;
  assert.equal(assigned, 60, 'every order got exactly one rider');
});

test('cancelling a READY order withdraws its outstanding offer', async () => {
  const t = await makeApp(); after(() => t.app.close());
  const a = await t.actors({ riders: 1 });
  const o = await t.readyOrder(a.customers[0], a.restaurants[0]);
  const f = await t.waitFor(async () => (await t.offersOf(a.riders[0]))[0]);
  assert.equal((await t.status(a.restaurants[0].token, o.id, 'CANCELLED')).status, 200);
  assert.equal((await t.offersOf(a.riders[0])).length, 0);
  const r = await accept(t, a.riders[0], f.offer_id);
  assert.equal(r.status, 409);
});

test('SIMULATION: 100 riders, 300 orders (accelerated) => zero double assignment, zero over-capacity, all delivered', { timeout: 120_000 }, async () => {
  const t = await makeApp({ offerTtlMs: 2_000 }); after(() => t.app.close());
  const res = await runSimulation(t.call, {
    riders: 100, orders: 300, restaurants: 8, customers: 40, capacity: 2,
    spawnMs: 6_000, pingMs: 1_000, pollMs: 50, prepMs: [20, 100], pickupMs: [20, 150], driveMs: [30, 200], timeoutMs: 90_000,
  });
  const { actors, ...summary } = res;
  console.log(JSON.stringify(summary));
  assert.equal(res.doubleAssigned, 0);
  assert.equal(res.overCapacity, 0);
  assert.equal(res.mismatches, 0);
  assert.deepEqual(res.errors, []);
  assert.equal(res.delivered, 300);
  const dupes = t.ctx.store.all(`SELECT order_id, COUNT(*) n FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING n>1`);
  assert.equal(dupes.length, 0);
});
