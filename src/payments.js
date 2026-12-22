import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AppError, badRequest, notFound } from './errors.js';
import { applyTransition, logEvent } from './orders.js';

/** Header format: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` */
export function signPayload(secret, rawBody, t = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verifySignature(secret, header, rawBody, toleranceSec, nowMs = Date.now()) {
  if (!header || typeof header !== 'string') return { ok: false, code: 'INVALID_SIGNATURE', reason: 'missing X-Signature' };
  const parts = Object.fromEntries(header.split(',').map((p) => { const i = p.indexOf('='); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return { ok: false, code: 'INVALID_SIGNATURE', reason: 'malformed X-Signature' };
  const want = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const got = /^[0-9a-f]+$/i.test(parts.v1) ? Buffer.from(parts.v1, 'hex') : Buffer.alloc(0);
  // Constant-time compare; length checked first because timingSafeEqual throws on mismatch.
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, code: 'INVALID_SIGNATURE', reason: 'signature mismatch' };
  // Signature is genuine; now reject stale (replayed) timestamps. Checked after the HMAC so t can't be tampered with.
  if (Math.abs(nowMs / 1000 - t) > toleranceSec) return { ok: false, code: 'STALE_SIGNATURE', reason: 'timestamp outside tolerance' };
  return { ok: true };
}

const EventSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({ order_id: z.string().min(1), amount: z.number() }).partial({ amount: true }).passthrough(),
});

/**
 * Process a webhook. Order of defences:
 *  1. HMAC over the raw bytes (forged => 401)  2. timestamp tolerance (replayed old capture => 401)
 *  3. event-id dedupe in the same transaction as the state change (replayed event => 200 duplicate, no side effects)
 *  4. order-level guard: a second *different* payment event for an already-paid order changes nothing.
 */
export function handleWebhook(ctx, rawBody, header) {
  const { cfg, store } = ctx;
  const v = verifySignature(cfg.webhookSecret, header, rawBody, cfg.webhookToleranceSec);
  if (!v.ok) throw new AppError(401, v.code, `Webhook rejected: ${v.reason}`);

  let json;
  try { json = JSON.parse(rawBody); } catch { throw badRequest('Webhook body is not valid JSON'); }
  const parsed = EventSchema.safeParse(json);
  if (!parsed.success) throw badRequest('Invalid webhook payload', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  const ev = parsed.data;
  const now = Date.now();

  const out = store.tx(() => {
    if (store.get('SELECT 1 AS x FROM payment_events WHERE id=?', ev.id)) return { duplicate: true };
    const record = (outcome) => store.run('INSERT INTO payment_events(id,order_id,type,amount,outcome,received_at) VALUES(?,?,?,?,?,?)',
      ev.id, ev.data.order_id, ev.type, ev.data.amount ?? null, outcome, now);

    if (ev.type !== 'payment.succeeded') { record('IGNORED'); return { ignored: true }; }
    const o = store.get('SELECT * FROM orders WHERE id=?', ev.data.order_id);
    if (!o) throw notFound('Order');
    if (typeof ev.data.amount !== 'number') throw badRequest('data.amount is required for payment.succeeded');
    if (cfg.strictPaymentAmount && Math.abs(ev.data.amount - o.total) > 0.005) {
      throw new AppError(422, 'AMOUNT_MISMATCH', `Paid amount ${ev.data.amount} does not match order total ${o.total}`);
    }
    if (o.payment_status !== 'PENDING') { record('DUPLICATE_PAYMENT'); return { duplicate: true }; }
    if (o.status === 'CANCELLED') {
      store.run(`UPDATE orders SET payment_status='REFUND_DUE', paid_at=?, updated_at=? WHERE id=?`, now, now, o.id);
      logEvent(store, o.id, 'PAYMENT_AFTER_CANCEL', { event_id: ev.id }, now);
      record('PAID_AFTER_CANCEL');
      return { processed: true };
    }
    store.run(`UPDATE orders SET payment_status='PAID', paid_at=?, updated_at=? WHERE id=?`, now, now, o.id);
    logEvent(store, o.id, 'PAYMENT_SUCCEEDED', { event_id: ev.id, amount: ev.data.amount }, now);
    if (cfg.autoAcceptOnPayment && o.status === 'PLACED') {
      applyTransition(ctx, { ...o, payment_status: 'PAID' }, 'ACCEPTED', now, { by: 'payment', event_id: ev.id });
    }
    record('PROCESSED');
    return { processed: true, order_id: o.id };
  });
  if (out.processed && out.order_id) ctx.tracker.onStatus(out.order_id);
  return { received: true, duplicate: !!out.duplicate };
}
