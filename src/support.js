import { computeEta } from './tracking.js';
import { timeline, canView } from './orders.js';
import { classifyDelay } from './delay.js';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const HUMAN = {
  PLACED: 'placed and waiting for payment/confirmation',
  ACCEPTED: 'accepted; the restaurant is preparing it',
  READY: 'ready for pickup',
  PICKED_UP: 'picked up and on its way to you',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

/**
 * Tools: the ONLY way the support agent learns facts. Each returns JSON derived from the database / location store.
 * Access control is enforced here, so neither the rules path nor an LLM can read another customer's order.
 */
export function buildTools(ctx, user) {
  const load = (orderId) => {
    const o = orderId ? ctx.store.get('SELECT * FROM orders WHERE id=?', orderId) : null;
    return o && canView(user, o) ? o : null; // unknown and not-yours look identical
  };
  return {
    list_recent_orders: {
      description: 'List the signed-in customer\'s most recent orders (newest first).',
      input_schema: { type: 'object', properties: {} },
      run: () => {
        const rows = user.role === 'admin'
          ? ctx.store.all('SELECT * FROM orders ORDER BY created_at DESC LIMIT 5')
          : ctx.store.all('SELECT * FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 5', user.id);
        return { orders: rows.map((o) => ({ order_id: o.id, status: o.status, created_at: new Date(o.created_at).toISOString() })) };
      },
    },
    get_order_status: {
      description: 'Current status, payment status and total of one order.',
      input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
      run: ({ order_id }) => {
        const o = load(order_id);
        if (!o) return { found: false };
        return { found: true, order_id: o.id, status: o.status, payment_status: o.payment_status, total: o.total, rider_assigned: !!o.rider_id, updated_at: new Date(o.updated_at).toISOString() };
      },
    },
    get_rider_location_and_eta: {
      description: 'Live rider position (if a rider is assigned) and ETA in seconds.',
      input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
      run: ({ order_id }) => {
        const o = load(order_id);
        if (!o) return { found: false };
        if (!o.rider_id) return { found: true, rider_assigned: false };
        const loc = ctx.locations.get(o.rider_id);
        return {
          found: true, rider_assigned: true,
          rider_online: ctx.locations.isOnline(o.rider_id),
          last_seen_seconds_ago: loc ? Math.round((Date.now() - loc.ts) / 1000) : null,
          eta: computeEta(o, loc),
        };
      },
    },
    get_order_timeline: {
      description: 'Chronological list of recorded events for an order.',
      input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
      run: ({ order_id }) => {
        const o = load(order_id);
        return o ? { found: true, events: timeline(ctx.store, o.id) } : { found: false };
      },
    },
    analyze_delay: {
      description: 'Classify why an order is late (or confirm it is on track) from recorded data.',
      input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
      run: ({ order_id }) => {
        const o = load(order_id);
        return o ? { found: true, ...classifyDelay(ctx, o) } : { found: false };
      },
    },
  };
}

function intentOf(q) {
  const s = q.toLowerCase();
  if (/\b(late|delay|delayed|slow|why|taking (so )?long|stuck|not (arrived|here))\b/.test(s)) return 'delay';
  if (/\b(where|status|track|eta|when|arrive|location|update)\b/.test(s)) return 'status';
  return 'unknown';
}

const mins = (s) => Math.max(1, Math.round(s / 60));

function composeStatus(st, loc) {
  let a = `Your order ${st.order_id} is ${st.status}: ${HUMAN[st.status]}.`;
  if (st.payment_status === 'PENDING' && st.status === 'PLACED') a += ' Payment has not been confirmed yet.';
  if (loc?.rider_assigned && st.status !== 'DELIVERED' && st.status !== 'CANCELLED') {
    if (!loc.rider_online) a += ` Your rider is assigned but we haven't had a location update for ${loc.last_seen_seconds_ago ?? 'a while'}s.`;
    else if (loc.eta) a += ` Your rider is about ${(loc.eta.distance_m / 1000).toFixed(1)} km away along the route; estimated arrival in about ${mins(loc.eta.eta_seconds)} min (${loc.eta.eta_at}).`;
  } else if (['READY', 'ACCEPTED'].includes(st.status) && loc && !loc.rider_assigned) {
    a += st.status === 'READY' ? ' No rider has accepted yet; we are offering it to nearby riders.' : ' No rider is assigned yet.';
  }
  return a;
}

function composeDelay(st, d, loc) {
  const head = composeStatus(st, loc);
  if (!d.is_late) return `${head} ${d.delay_reason === 'ON_TRACK' ? "I don't see a delay right now: it is progressing normally." : d.explanation}`;
  const waited = d.waited_seconds ? ` (about ${mins(d.waited_seconds)} min in this stage)` : '';
  return `${head} It looks delayed: ${d.explanation}${waited} Delay reason: ${d.delay_reason}.`;
}

/** Deterministic, always-grounded path: pick tools by intent, answer strictly from their output. */
async function answerWithRules(tools, question, orderId, calls) {
  const call = (name, input) => { const out = tools[name].run(input); calls.push({ name, input, found: out.found ?? true }); return out; };
  let id = orderId;
  if (!id) {
    const recent = call('list_recent_orders', {}).orders;
    const active = recent.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? recent[0];
    id = active?.order_id;
    if (!id) return { answer: "I couldn't find any orders on your account, so I can't give a status.", order_id: null };
  }
  const intent = intentOf(question);
  const st = call('get_order_status', { order_id: id });
  if (!st.found) return { answer: `I couldn't find an order with id ${id} on your account, so I can't tell you its status.`, order_id: id };
  if (intent === 'unknown') return { answer: `I can help with "where is my order?" and "why is it late?". For reference, order ${st.order_id} is currently ${st.status}.`, order_id: id, status: st.status, intent };
  const loc = call('get_rider_location_and_eta', { order_id: id });
  if (intent === 'delay') {
    const d = call('analyze_delay', { order_id: id });
    return { answer: composeDelay(st, d, loc), order_id: id, status: st.status, intent, delay_reason: d.delay_reason, is_late: d.is_late };
  }
  return { answer: composeStatus(st, loc), order_id: id, status: st.status, intent, eta: loc.eta ?? null };
}

/** Optional LLM path (Claude with tool use). Falls back to rules on any error or ungrounded output. */
async function answerWithLlm(ctx, tools, question, orderId, calls) {
  const { cfg } = ctx;
  const doFetch = cfg.llmFetch ?? fetch;
  const defs = Object.entries(tools).map(([name, t]) => ({ name, description: t.description, input_schema: t.input_schema }));
  const system = 'You are Tomato customer support. Answer ONLY using tool results. Never guess or invent an order status, rider position, ETA or delay reason. '
    + 'If a tool says found=false or returns nothing useful, say you cannot find that information. Always state the exact status code (e.g. PICKED_UP) from get_order_status. Be concise.';
  const messages = [{ role: 'user', content: `${orderId ? `Order id: ${orderId}\n` : ''}Customer question: ${question}` }];
  let finalOrder = orderId ?? null; let status = null;
  for (let step = 0; step < 6; step++) {
    const r = await doFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: cfg.supportModel, max_tokens: 500, system, tools: defs, messages }),
    });
    if (!r.ok) throw new Error(`LLM HTTP ${r.status}`);
    const msg = await r.json();
    messages.push({ role: 'assistant', content: msg.content });
    const uses = msg.content.filter((b) => b.type === 'tool_use');
    if (!uses.length) {
      const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (status && !text.includes(status)) throw new Error('ungrounded: answer omits the true status');
      if (!status && !/can(no|')t find|couldn't find|no orders/i.test(text)) throw new Error('ungrounded: no status tool call');
      return { answer: text, order_id: finalOrder, status, intent: intentOf(question) };
    }
    const results = uses.map((u) => {
      let out; const fn = tools[u.name];
      if (!fn) out = { error: 'unknown tool' };
      else { out = fn.run(u.input ?? {}); calls.push({ name: u.name, input: u.input ?? {}, found: out.found ?? true }); }
      if (u.name === 'get_order_status' && out.found) { finalOrder = out.order_id; status = out.status; }
      return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) };
    });
    messages.push({ role: 'user', content: results });
  }
  throw new Error('LLM did not finish');
}

export async function askSupport(ctx, user, { question, order_id }) {
  const tools = buildTools(ctx, user);
  const calls = [];
  const idInText = question.match(UUID)?.[0];
  const orderId = order_id ?? idInText ?? null;
  let res; let source = 'rules';
  if (ctx.cfg.anthropicKey || ctx.cfg.llmFetch) {
    try { res = await answerWithLlm(ctx, tools, question, orderId, calls); source = 'llm'; }
    catch (e) { calls.length = 0; ctx.log?.warn?.({ err: e.message }, 'support LLM failed, using rules'); }
  }
  if (!res) res = await answerWithRules(tools, question, orderId, calls);
  return { ...res, tool_calls: calls, grounded: true, source };
}
