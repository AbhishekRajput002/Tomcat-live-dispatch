import { signPayload } from '../src/payments.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

/**
 * Transport-agnostic load simulation. `call(method, path, {token, body, headers})` -> {status, body}.
 * Spawns riders (moving + pinging, polling and accepting offers) and orders (create -> pay -> READY),
 * then checks the invariants: no double assignment, no rider over capacity, everything delivered.
 */
export async function runSimulation(call, o = {}) {
  const opt = {
    riders: 100, orders: 200, restaurants: 10, customers: 50, capacity: 2,
    near: { lat: 12.9716, lng: 77.5946 },
    spawnMs: 60_000, pingMs: 5_000, pollMs: 500,
    prepMs: [500, 2_000], pickupMs: [500, 2_000], driveMs: [1_000, 4_000],
    timeoutMs: 180_000, webhookSecret: 'whsec_aiopen_r2_test', log: () => {},
    ...o,
  };
  const t0 = Date.now();
  const must = async (p, what) => { const r = await p; if (r.status >= 300) throw new Error(`${what} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body; };

  const actors = await must(call('POST', '/api/eval/actors', { body: { riders: opt.riders, restaurants: opt.restaurants, customers: opt.customers, near: opt.near, rider_capacity: opt.capacity } }), 'actors');
  const stats = { created: 0, paid: 0, ready: 0, delivered: 0, accepts: 0, acceptConflicts: {}, doubleAssigned: 0, overCapacity: 0, maxLoad: 0, errors: [] };
  const acceptedBy = new Map(); // orderId -> [riderId]
  let running = true;
  let deliveredCount = 0;

  const riderLoops = actors.riders.map((r) => {
    const pos = { lat: r.lat, lng: r.lng };
    let load = 0;
    const ping = () => {
      pos.lat += rnd(-0.0004, 0.0004); pos.lng += rnd(-0.0004, 0.0004);
      return call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { ...pos } }).catch(() => {});
    };
    const work = async (orderId) => {
      try {
        await sleep(rnd(...opt.pickupMs));
        await must(call('POST', `/api/orders/${orderId}/status`, { token: r.token, body: { status: 'PICKED_UP' } }), 'pickup');
        await sleep(rnd(...opt.driveMs));
        await ping();
        await must(call('POST', `/api/orders/${orderId}/status`, { token: r.token, body: { status: 'DELIVERED' } }), 'deliver');
        stats.delivered++; deliveredCount++;
      } catch (e) { stats.errors.push(String(e.message)); }
      finally { load--; }
    };
    const poll = async () => {
      while (running) {
        const res = await call('GET', `/api/riders/${r.id}/offers`, { token: r.token }).catch(() => null);
        for (const f of res?.body?.offers ?? []) {
          const a = await call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token }).catch(() => null);
          if (a?.status === 200) {
            stats.accepts++; load++;
            stats.maxLoad = Math.max(stats.maxLoad, load);
            if (load > r.capacity) stats.overCapacity++;
            const list = acceptedBy.get(f.order_id) ?? []; list.push(r.id); acceptedBy.set(f.order_id, list);
            work(f.order_id);
          } else if (a) {
            const k = a.body?.error?.code ?? a.status; stats.acceptConflicts[k] = (stats.acceptConflicts[k] ?? 0) + 1;
          }
        }
        await sleep(opt.pollMs);
      }
    };
    ping();
    const pinger = setInterval(ping, opt.pingMs);
    return { stop: () => clearInterval(pinger), done: poll() };
  });

  const orderIds = []; const ownerToken = new Map();
  const spawn = async (i) => {
    await sleep((i / opt.orders) * opt.spawnMs);
    try {
      const c = pick(actors.customers); const rest = pick(actors.restaurants);
      const items = [{ name: 'Thali', qty: 1 + (i % 3), price: 120 + (i % 5) * 10 }];
      const body = { restaurant_id: rest.id, items, delivery: { lat: c.lat, lng: c.lng } };
      const created = await must(call('POST', '/api/orders', { token: c.token, body, headers: { 'idempotency-key': `sim-${t0}-${i}` } }), 'create');
      stats.created++; orderIds.push(created.id); ownerToken.set(created.id, c.token);
      const raw = JSON.stringify({ id: `evt_sim_${t0}_${i}`, type: 'payment.succeeded', data: { order_id: created.id, amount: created.total } });
      await must(call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': signPayload(opt.webhookSecret, raw), 'content-type': 'application/json' } }), 'webhook');
      stats.paid++;
      await sleep(rnd(...opt.prepMs));
      await must(call('POST', `/api/orders/${created.id}/status`, { token: rest.token, body: { status: 'READY' } }), 'ready');
      stats.ready++;
    } catch (e) { stats.errors.push(String(e.message)); }
  };
  const spawners = Array.from({ length: opt.orders }, (_, i) => spawn(i));
  await Promise.all(spawners);

  const deadline = Date.now() + opt.timeoutMs;
  while (deliveredCount < stats.created && Date.now() < deadline) {
    await sleep(250);
    if (stats.errors.length > 20) break;
  }
  running = false;
  riderLoops.forEach((l) => l.stop());
  await Promise.all(riderLoops.map((l) => l.done));

  // Server-side verification of the final state: the order's rider must be the single rider that accepted it.
  let mismatches = 0;
  for (const id of orderIds) {
    const { body } = await call('GET', `/api/orders/${id}`, { token: ownerToken.get(id) });
    const accepted = acceptedBy.get(id) ?? [];
    if (accepted.length > 1) stats.doubleAssigned++;
    if (body?.rider_id && accepted.length && body.rider_id !== accepted[0]) mismatches++;
  }
  const ok = mismatches === 0 && stats.doubleAssigned === 0 && stats.overCapacity === 0 && stats.delivered === stats.created && stats.errors.length === 0;
  return { ok, seconds: Math.round((Date.now() - t0) / 1000), riders: opt.riders, orders: opt.orders, mismatches, ...stats, errors: stats.errors.slice(0, 5), actors };
}
