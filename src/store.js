import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  password_hash TEXT,
  lat REAL, lng REAL,
  capacity INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES users(id),
  rider_id TEXT REFERENCES users(id),
  status TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  total REAL NOT NULL,
  items TEXT NOT NULL,
  pickup_lat REAL NOT NULL, pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL, dropoff_lng REAL NOT NULL,
  cancel_reason TEXT, cancelled_by TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  paid_at INTEGER, accepted_at INTEGER, ready_at INTEGER, assigned_at INTEGER,
  picked_up_at INTEGER, delivered_at INTEGER, cancelled_at INTEGER
);
CREATE INDEX IF NOT EXISTS orders_rider_status ON orders(rider_id, status);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id, created_at);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders(restaurant_id, status);
CREATE TABLE IF NOT EXISTS order_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id, id);
CREATE TABLE IF NOT EXISTS idempotency_keys(
  user_id TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL,
  order_id TEXT NOT NULL, status_code INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, key)
);
CREATE TABLE IF NOT EXISTS offers(
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK(status IN ('PENDING','ACCEPTED','EXPIRED','DECLINED','CANCELLED')),
  distance_m INTEGER,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, responded_at INTEGER
);
-- DB-level guarantee: at most ONE live (pending or accepted) offer per order => never two riders.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_live_per_order ON offers(order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider_status ON offers(rider_id, status);
CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id, created_at);
CREATE INDEX IF NOT EXISTS offers_pending_expiry ON offers(expires_at) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS jobs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL, order_id TEXT NOT NULL,
  run_at INTEGER NOT NULL, status TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_queued ON jobs(type, order_id) WHERE status='QUEUED';
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(run_at) WHERE status='QUEUED';
CREATE TABLE IF NOT EXISTS payment_events(
  id TEXT PRIMARY KEY, order_id TEXT, type TEXT, amount REAL, outcome TEXT, received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rider_locations(
  rider_id TEXT PRIMARY KEY, lat REAL NOT NULL, lng REAL NOT NULL, speed REAL, ts INTEGER NOT NULL
);
`;

/** Thin wrapper over node:sqlite with a prepared-statement cache and an immediate-lock transaction helper. */
export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    this.db.exec(SCHEMA);
    this.cache = new Map();
  }
  stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }
  get(sql, ...p) { return this.stmt(sql).get(...p); }
  all(sql, ...p) { return this.stmt(sql).all(...p); }
  run(sql, ...p) { return this.stmt(sql).run(...p); }
  /**
   * BEGIN IMMEDIATE takes the write lock up front, so check-then-write sequences inside fn are atomic
   * even with several processes sharing the database file. fn must be synchronous.
   */
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }
  close() { try { this.db.close(); } catch { /* ignore */ } }
}
