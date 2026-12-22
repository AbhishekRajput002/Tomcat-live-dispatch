import { timeline } from './orders.js';

export const REASONS = {
  ON_TRACK: 'No delay detected: the order is progressing normally.',
  NOT_APPLICABLE: 'The order is finished, so there is no active delay.',
  PAYMENT_PENDING: 'Payment has not been confirmed yet, so the restaurant has not started.',
  RESTAURANT_PREP_SLOW: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is ready but no rider is available nearby yet.',
  RIDERS_NOT_ACCEPTING: 'The food is ready; nearby riders were offered the order but did not accept in time, so it is being re-offered.',
  RIDER_SLOW_TO_RESTAURANT: 'A rider accepted but is taking a long time to reach the restaurant.',
  RIDER_OFFLINE: 'We have not received a location update from the rider recently.',
  IN_TRANSIT_SLOW: 'The rider picked the order up but the trip is taking longer than usual.',
};

/**
 * Rule-based delay classifier driven only by recorded timestamps, offers and location liveness.
 * Same function backs /api/support/ask ("why is it late?") and the ops endpoint.
 */
export function classifyDelay(ctx, o, now = Date.now()) {
  const t = ctx.cfg.delay;
  const base = (reason, extra = {}) => ({ order_id: o.id, status: o.status, delay_reason: reason, is_late: !['ON_TRACK', 'NOT_APPLICABLE'].includes(reason), explanation: REASONS[reason], ...extra });
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return base('NOT_APPLICABLE');
  const riderOffline = o.rider_id && !ctx.locations.isOnline(o.rider_id, now);

  if (o.status === 'PLACED') {
    const waited = now - o.created_at;
    return waited > t.paymentWaitMs && o.payment_status !== 'PAID' ? base('PAYMENT_PENDING', { waited_seconds: Math.round(waited / 1000) }) : base('ON_TRACK');
  }
  if (o.status === 'ACCEPTED') {
    const waited = now - (o.accepted_at ?? o.created_at);
    return waited > t.prepSlowMs ? base('RESTAURANT_PREP_SLOW', { waited_seconds: Math.round(waited / 1000) }) : base('ON_TRACK');
  }
  if (o.status === 'READY' && !o.rider_id) {
    const waited = now - (o.ready_at ?? o.updated_at);
    if (waited <= t.dispatchSlowMs) return base('ON_TRACK');
    const missed = ctx.store.get(`SELECT COUNT(*) AS n FROM offers WHERE order_id=? AND status IN ('EXPIRED','DECLINED')`, o.id).n;
    return base(missed > 0 ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE', { waited_seconds: Math.round(waited / 1000), missed_offers: missed });
  }
  if (o.status === 'READY') {
    if (riderOffline) return base('RIDER_OFFLINE');
    const waited = now - (o.assigned_at ?? o.ready_at);
    return waited > t.pickupSlowMs ? base('RIDER_SLOW_TO_RESTAURANT', { waited_seconds: Math.round(waited / 1000) }) : base('ON_TRACK');
  }
  // PICKED_UP
  if (riderOffline) return base('RIDER_OFFLINE');
  const transit = now - (o.picked_up_at ?? now);
  return transit > t.transitSlowMs ? base('IN_TRANSIT_SLOW', { waited_seconds: Math.round(transit / 1000) }) : base('ON_TRACK');
}

export function opsDelayReport(ctx, now = Date.now()) {
  const rows = ctx.store.all(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at`);
  const summary = {};
  const orders = rows.map((o) => classifyDelay(ctx, o, now));
  for (const c of orders) summary[c.delay_reason] = (summary[c.delay_reason] ?? 0) + 1;
  return { generated_at: new Date(now).toISOString(), active_orders: rows.length, late_orders: orders.filter((c) => c.is_late).length, summary, orders: orders.filter((c) => c.is_late) };
}

export { timeline };
