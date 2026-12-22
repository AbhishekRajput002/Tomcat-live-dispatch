// Usage: BASE_URL=http://localhost:3000 node scripts/simulate.js [--orders 200] [--riders 100] [--spawn-seconds 60] [--ping-seconds 5]
import { runSimulation } from './sim-core.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []));
const base = process.env.BASE_URL ?? 'http://localhost:3000';
const n = (k, d) => (args[k] !== undefined ? Number(args[k]) : d);

const call = async (method, path, { token, body, headers = {}, raw } = {}) => {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) { payload = raw; h['content-type'] ??= 'application/json'; }
  else if (body !== undefined) { payload = JSON.stringify(body); h['content-type'] = 'application/json'; }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  let parsed; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
};

console.log(`Simulating against ${base} ...`);
const r = await runSimulation(call, {
  riders: n('riders', 100), orders: n('orders', 200), spawnMs: n('spawn-seconds', 60) * 1000, pingMs: n('ping-seconds', 5) * 1000,
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
});
delete r.actors;
console.log(JSON.stringify(r, null, 2));
console.log(r.ok ? 'PASS: zero double assignment, zero over-capacity, all orders delivered' : 'FAIL');
process.exit(r.ok ? 0 : 1);
