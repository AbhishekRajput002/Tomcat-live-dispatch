import { GeoIndex, haversine } from './geo.js';

/**
 * Rider location store.
 *  - Hot path (ping): O(1) update of an in-memory map + grid index. No DB I/O.
 *  - Durability: dirty riders are flushed to SQLite in ONE transaction every locationFlushMs (write-behind, last-write-wins).
 *  - Liveness: server-side receive time. A rider silent for offlineAfterMs is removed from the index (offline).
 */
export class LocationStore {
  constructor(store, cfg) {
    this.store = store;
    this.cfg = cfg;
    this.latest = new Map(); // riderId -> {lat,lng,ts,speed}
    this.index = new GeoIndex(0.02);
    this.dirty = new Set();
    this.timer = null;
    this.#hydrate();
  }
  #hydrate() {
    const now = Date.now();
    for (const r of this.store.all('SELECT rider_id, lat, lng, speed, ts FROM rider_locations')) {
      this.latest.set(r.rider_id, { lat: r.lat, lng: r.lng, ts: r.ts, speed: r.speed ?? 0 });
      if (now - r.ts <= this.cfg.offlineAfterMs) this.index.upsert(r.rider_id, r.lat, r.lng);
    }
  }
  start() {
    this.timer = setInterval(() => { try { this.flush(); } catch (e) { console.error('location flush failed', e); } }, this.cfg.locationFlushMs);
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); try { this.flush(); } catch { /* db closed */ } }

  ping(riderId, lat, lng, now = Date.now()) {
    const prev = this.latest.get(riderId);
    let speed = prev?.speed ?? 0;
    if (prev) {
      const dt = (now - prev.ts) / 1000;
      if (dt >= 1 && dt <= 60) speed = 0.7 * speed + 0.3 * (haversine(prev.lat, prev.lng, lat, lng) / dt); // EMA m/s
    }
    this.latest.set(riderId, { lat, lng, ts: now, speed });
    this.index.upsert(riderId, lat, lng);
    this.dirty.add(riderId);
  }
  get(riderId) { return this.latest.get(riderId) ?? null; }
  isOnline(riderId, now = Date.now()) {
    const l = this.latest.get(riderId);
    return !!l && now - l.ts <= this.cfg.offlineAfterMs;
  }
  /** Online riders within radius, nearest first. */
  nearest(lat, lng, radiusM, now = Date.now()) {
    return this.index.within(lat, lng, radiusM).filter((c) => this.isOnline(c.id, now));
  }
  /** Remove silent riders from the spatial index. */
  sweepOffline(now = Date.now()) {
    const gone = [];
    for (const id of [...this.index.points.keys()]) {
      if (!this.isOnline(id, now)) { this.index.remove(id); gone.push(id); }
    }
    return gone;
  }
  flush() {
    if (this.dirty.size === 0) return 0;
    const ids = [...this.dirty];
    this.dirty.clear();
    this.store.tx(() => {
      for (const id of ids) {
        const l = this.latest.get(id);
        this.store.run(
          `INSERT INTO rider_locations(rider_id,lat,lng,speed,ts) VALUES(?,?,?,?,?)
           ON CONFLICT(rider_id) DO UPDATE SET lat=excluded.lat,lng=excluded.lng,speed=excluded.speed,ts=excluded.ts`,
          id, l.lat, l.lng, l.speed, l.ts);
      }
    });
    return ids.length;
  }
}
