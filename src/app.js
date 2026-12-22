import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { AppError, badRequest, unauthorized, forbidden, notFound } from './errors.js';
import { signJwt, verifyJwt, hashPassword, checkPassword } from './auth.js';
import { LocationStore } from './locations.js';
import { TrackingHub, Tracker } from './tracking.js';
import { Dispatcher } from './dispatch.js';
import { createOrder, changeStatus, getOrderRow, serializeOrder, timeline, STATUSES } from './orders.js';
import { handleWebhook, signPayload } from './payments.js';
import { askSupport } from './support.js';
import { opsDelayReport } from './delay.js';
import { openapi, docsHtml } from './openapi.js';

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const LatLng = z.object({ lat, lng });

// Be liberal in what we accept for item fields (qty/quantity, price/unit_price).
const Item = z.preprocess((v) => {
  if (v && typeof v === 'object') {
    const x = { ...v };
    if (x.qty === undefined && x.quantity !== undefined) x.qty = x.quantity;
    if (x.price === undefined && x.unit_price !== undefined) x.price = x.unit_price;
    return x;
  }
  return v;
}, z.object({ name: z.string().min(1).max(120).default('item'), qty: z.number().int().min(1).max(50).default(1), price: z.number().min(0).max(1_000_000) }));

const OrderBody = z.preprocess((v) => {
  if (v && typeof v === 'object' && !v.delivery) {
    const d = v.delivery_location ?? v.dropoff ?? v.location;
    if (d) return { ...v, delivery: d };
  }
  return v;
}, z.object({
  restaurant_id: z.string().min(1),
  items: z.array(Item).max(100).optional(),
  total: z.number().min(0).max(10_000_000).optional(),
  delivery: LatLng.optional(),
  customer_id: z.string().optional(),
}).refine((b) => (b.items && b.items.length > 0) || b.total !== undefined, { message: 'Provide items[] or total', path: ['items'] }));

const parse = (schema, data) => {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw badRequest('Request validation failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
};

class RateLimiter {
  constructor(limit) { this.limit = limit; this.hits = new Map(); this.windowStart = Date.now(); }
  check(key) {
    const now = Date.now();
    if (now - this.windowStart >= 60_000) { this.hits.clear(); this.windowStart = now; }
    const n = (this.hits.get(key) ?? 0) + 1;
    this.hits.set(key, n);
    return { allowed: n <= this.limit, remaining: Math.max(0, this.limit - n), retryAfter: Math.ceil((this.windowStart + 60_000 - now) / 1000) };
  }
}

export function buildApp(overrides = {}) {
  const cfg = loadConfig(overrides);
  const store = new Store(cfg.dbPath);
  const app = Fastify({ logger: cfg.logger ?? false, bodyLimit: 1_000_000, genReqId: () => randomUUID() });

  const ctx = { cfg, store, app, log: app.log };
  ctx.locations = new LocationStore(store, cfg);
  ctx.hub = new TrackingHub();
  ctx.tracker = new Tracker(ctx);
  ctx.dispatcher = new Dispatcher(ctx);
  app.tomato = ctx;

  // Bootstrap admin from env
  if (cfg.adminEmail && cfg.adminPassword && !store.get('SELECT 1 AS x FROM users WHERE email=?', cfg.adminEmail)) {
    store.run(`INSERT INTO users(id,role,name,email,password_hash,created_at) VALUES(?,?,?,?,?,?)`, randomUUID(), 'admin', 'Admin', cfg.adminEmail.toLowerCase(), hashPassword(cfg.adminPassword), Date.now());
  }

  // ---------- parsing: keep raw bytes for webhook HMAC ----------
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body;
    if (!body) return done(null, {});
    try { done(null, JSON.parse(body)); } catch { done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON')); }
  });

  // ---------- errors: one format ----------
  app.setErrorHandler((err, req, reply) => {
    let status = 500; let code = 'INTERNAL_ERROR'; let message = 'Internal server error'; let details;
    if (err instanceof AppError) ({ status, code, message, details } = err);
    else if (err.statusCode && err.statusCode < 500) {
      status = err.statusCode; message = err.message;
      code = err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 'PAYLOAD_TOO_LARGE' : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST';
    } else req.log.error(err);
    reply.status(status).send({ error: { code, message, ...(details ? { details } : {}), request_id: req.id } });
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } }));

  // ---------- CORS + rate limit ----------
  const limiter = cfg.rateLimitPerMin > 0 ? new RateLimiter(cfg.rateLimitPerMin) : null;
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Headers', 'authorization,content-type,idempotency-key,x-signature');
    reply.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') return reply.status(204).send();
    const path = req.url.split('?')[0];
    if (!limiter || path === '/health' || path === '/docs' || path === '/openapi.json' || path.startsWith('/api/payments/webhook') || path.startsWith('/api/eval/')) return;
    const principal = req.headers.authorization ? `t:${req.headers.authorization.slice(-24)}` : `ip:${req.ip}`;
    const r = limiter.check(principal);
    reply.header('X-RateLimit-Limit', limiter.limit).header('X-RateLimit-Remaining', r.remaining);
    if (!r.allowed) {
      reply.header('Retry-After', r.retryAfter);
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests', { retry_after_seconds: r.retryAfter });
    }
  });

  // ---------- auth ----------
  const issue = (u) => signJwt({ sub: u.id, role: u.role }, cfg.jwtSecret, cfg.jwtTtlSec);
  app.decorate('auth', (...roles) => async (req) => {
    const h = req.headers.authorization;
    let token = h?.startsWith('Bearer ') ? h.slice(7).trim() : null;
    if (!token && req.url.split('?')[0].endsWith('/track')) token = req.query?.token ?? null; // EventSource can't set headers
    if (!token) throw unauthorized();
    const p = verifyJwt(token, cfg.jwtSecret);
    if (!p) throw unauthorized('Invalid or expired token');
    const u = store.get('SELECT id, role FROM users WHERE id=?', p.sub);
    if (!u) throw unauthorized('Unknown user');
    if (roles.length && !roles.includes(u.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
    req.user = u;
  });

  // ---------- public ----------
  app.get('/health', async () => ({ ok: true, uptime_s: Math.round(process.uptime()) }));
  app.get('/openapi.json', async () => openapi);
  app.get('/docs', async (req, reply) => reply.type('text/html').send(docsHtml));

  const Register = z.object({
    email: z.string().email().max(200), password: z.string().min(8).max(200), name: z.string().min(1).max(120),
    role: z.enum(['customer', 'restaurant', 'rider']), lat: lat.optional(), lng: lng.optional(), capacity: z.number().int().min(1).max(10).optional(),
  }).refine((b) => b.role !== 'restaurant' || (b.lat !== undefined && b.lng !== undefined), { message: 'Restaurants need lat and lng', path: ['lat'] });

  app.post('/api/auth/register', async (req, reply) => {
    const b = parse(Register, req.body);
    const email = b.email.toLowerCase();
    if (store.get('SELECT 1 AS x FROM users WHERE email=?', email)) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
    const id = randomUUID();
    store.run('INSERT INTO users(id,role,name,email,password_hash,lat,lng,capacity,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      id, b.role, b.name, email, hashPassword(b.password), b.lat ?? null, b.lng ?? null, b.role === 'rider' ? (b.capacity ?? 2) : null, Date.now());
    return reply.status(201).send({ user: { id, role: b.role, name: b.name, email }, token: issue({ id, role: b.role }) });
  });
  app.post('/api/auth/login', async (req) => {
    const b = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
    const u = store.get('SELECT * FROM users WHERE email=?', b.email.toLowerCase());
    if (!u || !checkPassword(b.password, u.password_hash)) throw unauthorized('Invalid email or password');
    return { user: { id: u.id, role: u.role, name: u.name, email: u.email }, token: issue(u) };
  });

  // ---------- test hooks ----------
  if (cfg.evalEnabled) {
    const Actors = z.object({
      riders: z.number().int().min(0).max(5000).default(0), restaurants: z.number().int().min(0).max(2000).default(0),
      customers: z.number().int().min(0).max(5000).default(0), near: LatLng, rider_capacity: z.number().int().min(1).max(10).default(2),
    });
    const jitter = (c, spread) => c + (Math.random() - 0.5) * 2 * spread;
    app.post('/api/eval/actors', async (req) => {
      const b = parse(Actors, req.body);
      const out = { riders: [], restaurants: [], customers: [] };
      store.tx(() => {
        const mk = (role, i, spread, capacity) => {
          const id = randomUUID(); const la = jitter(b.near.lat, spread); const ln = jitter(b.near.lng, spread);
          store.run('INSERT INTO users(id,role,name,lat,lng,capacity,created_at) VALUES(?,?,?,?,?,?,?)', id, role, `${role}-${i}`, la, ln, capacity ?? null, Date.now());
          return { id, token: issue({ id, role }), lat: la, lng: ln };
        };
        for (let i = 0; i < b.riders; i++) { const a = mk('rider', i, 0.012, b.rider_capacity); out.riders.push({ id: a.id, token: a.token, capacity: b.rider_capacity, lat: a.lat, lng: a.lng }); }
        for (let i = 0; i < b.restaurants; i++) { const a = mk('restaurant', i, 0.012); out.restaurants.push({ id: a.id, token: a.token, lat: a.lat, lng: a.lng }); }
        for (let i = 0; i < b.customers; i++) { const a = mk('customer', i, 0.015); out.customers.push({ id: a.id, token: a.token, lat: a.lat, lng: a.lng }); }
      });
      // Freshly created riders are considered online at their starting position until they stop pinging.
      for (const r of out.riders) ctx.locations.ping(r.id, r.lat, r.lng);
      return out;
    });
    // Mock payment provider: sends a correctly signed webhook to ourselves for an order.
    app.post('/api/payments/mock/charge', { preHandler: app.auth() }, async (req) => {
      const b = parse(z.object({ order_id: z.string(), event_id: z.string().optional() }), req.body);
      const o = getOrderRow(ctx, req.user, b.order_id);
      const raw = JSON.stringify({ id: b.event_id ?? `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
      return handleWebhook(ctx, raw, signPayload(cfg.webhookSecret, raw));
    });
  }

  // ---------- orders ----------
  app.post('/api/orders', { preHandler: app.auth('customer', 'admin') }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 1 || key.length > 200) throw badRequest('Idempotency-Key header is required (1-200 chars)');
    const body = parse(OrderBody, req.body);
    const { order, replayed, status } = createOrder(ctx, req.user, body, key);
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.status(status).send(serializeOrder(order, ctx));
  });

  app.get('/api/orders', { preHandler: app.auth() }, async (req) => {
    const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' }[req.user.role];
    const rows = col ? store.all(`SELECT * FROM orders WHERE ${col}=? ORDER BY created_at DESC LIMIT 100`, req.user.id) : store.all('SELECT * FROM orders ORDER BY created_at DESC LIMIT 100');
    return { orders: rows.map((o) => serializeOrder(o, ctx)) };
  });

  app.get('/api/orders/:id', { preHandler: app.auth() }, async (req) => {
    const o = getOrderRow(ctx, req.user, req.params.id);
    return { ...serializeOrder(o, ctx), timeline: timeline(store, o.id) };
  });

  const StatusBody = z.object({ status: z.enum(STATUSES), reason: z.string().max(300).optional() });
  app.post('/api/orders/:id/status', { preHandler: app.auth() }, async (req) => {
    const b = parse(StatusBody, req.body);
    const o = changeStatus(ctx, req.user, req.params.id, b.status, b.reason);
    return serializeOrder(o, ctx);
  });

  app.get('/api/orders/:id/track', { preHandler: app.auth() }, async (req, reply) => {
    const o = getOrderRow(ctx, req.user, req.params.id);
    const res = ctx.hub.add(o.id, reply);
    ctx.hub.send(res, 'snapshot', ctx.tracker.snapshot(o));
  });

  // ---------- riders ----------
  const ownsRider = (req) => {
    if (req.user.role !== 'admin' && req.user.id !== req.params.id) throw forbidden('Riders can only act for themselves');
  };
  app.post('/api/riders/:id/location', { preHandler: app.auth('rider', 'admin') }, async (req) => {
    ownsRider(req);
    const b = parse(LatLng, req.body);
    if (!store.get(`SELECT 1 AS x FROM users WHERE id=? AND role='rider'`, req.params.id)) throw notFound('Rider');
    ctx.locations.ping(req.params.id, b.lat, b.lng);
    ctx.tracker.onRiderLocation(req.params.id);
    return { ok: true, online: true };
  });
  app.get('/api/riders/:id', { preHandler: app.auth('rider', 'admin') }, async (req) => {
    ownsRider(req);
    const u = store.get(`SELECT id, name, capacity FROM users WHERE id=? AND role='rider'`, req.params.id);
    if (!u) throw notFound('Rider');
    const l = ctx.locations.get(u.id);
    return { id: u.id, capacity: u.capacity, online: ctx.locations.isOnline(u.id), last_seen: l ? new Date(l.ts).toISOString() : null, location: l ? { lat: l.lat, lng: l.lng } : null, load: ctx.dispatcher.riderLoad(u.id, Date.now()) };
  });
  app.get('/api/riders/:id/offers', { preHandler: app.auth('rider', 'admin') }, async (req) => {
    ownsRider(req);
    return { offers: ctx.dispatcher.listOffers(req.params.id) };
  });
  app.post('/api/riders/:id/offers/:offerId/accept', { preHandler: app.auth('rider', 'admin') }, async (req) => {
    ownsRider(req);
    return ctx.dispatcher.acceptOffer(req.params.id, req.params.offerId);
  });
  app.post('/api/riders/:id/offers/:offerId/decline', { preHandler: app.auth('rider', 'admin') }, async (req) => {
    ownsRider(req);
    ctx.dispatcher.declineOffer(req.params.id, req.params.offerId);
    return { ok: true };
  });

  // ---------- payments ----------
  app.post('/api/payments/webhook', async (req) => handleWebhook(ctx, req.rawBody ?? '', req.headers['x-signature']));

  // ---------- support / ops ----------
  app.post('/api/support/ask', { preHandler: app.auth('customer', 'admin') }, async (req) => {
    const b = parse(z.object({ question: z.string().min(1).max(1000), order_id: z.string().max(100).optional() }), req.body);
    return askSupport(ctx, req.user, b);
  });
  app.get('/api/ops/delays', { preHandler: app.auth('admin') }, async () => opsDelayReport(ctx));

  // ---------- lifecycle ----------
  if (cfg.startBackground) {
    app.addHook('onReady', async () => { ctx.locations.start(); ctx.dispatcher.start(); });
  }
  app.addHook('onClose', async () => {
    ctx.dispatcher.stop(); ctx.locations.stop(); ctx.hub.closeAll(); store.close();
  });
  return app;
}
