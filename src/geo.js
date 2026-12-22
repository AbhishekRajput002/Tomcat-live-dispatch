const R = 6_371_000;
const rad = (d) => (d * Math.PI) / 180;

export function haversine(aLat, aLng, bLat, bLng) {
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Uniform-grid spatial index: O(1) upsert, radius query touches only nearby cells. */
export class GeoIndex {
  constructor(cellDeg = 0.02) {
    this.cell = cellDeg;
    this.cells = new Map(); // key -> Set(id)
    this.points = new Map(); // id -> {lat,lng,key}
  }
  key(lat, lng) { return `${Math.floor(lat / this.cell)}:${Math.floor(lng / this.cell)}`; }
  upsert(id, lat, lng) {
    const key = this.key(lat, lng);
    const p = this.points.get(id);
    if (p) {
      if (p.key !== key) { this.cells.get(p.key)?.delete(id); this.#add(key, id); p.key = key; }
      p.lat = lat; p.lng = lng;
    } else {
      this.points.set(id, { lat, lng, key });
      this.#add(key, id);
    }
  }
  #add(key, id) {
    let s = this.cells.get(key);
    if (!s) { s = new Set(); this.cells.set(key, s); }
    s.add(id);
  }
  remove(id) {
    const p = this.points.get(id);
    if (!p) return;
    const s = this.cells.get(p.key);
    s?.delete(id);
    if (s && s.size === 0) this.cells.delete(p.key);
    this.points.delete(id);
  }
  has(id) { return this.points.has(id); }
  /** Returns [{id, distance}] within radiusM of the point, nearest first. */
  within(lat, lng, radiusM) {
    const dLat = radiusM / 111_320;
    const dLng = radiusM / (111_320 * Math.max(0.01, Math.cos(rad(lat))));
    const r0 = Math.floor((lat - dLat) / this.cell), r1 = Math.floor((lat + dLat) / this.cell);
    const c0 = Math.floor((lng - dLng) / this.cell), c1 = Math.floor((lng + dLng) / this.cell);
    const out = [];
    const consider = (id) => {
      const p = this.points.get(id);
      const d = haversine(lat, lng, p.lat, p.lng);
      if (d <= radiusM) out.push({ id, distance: d });
    };
    if ((r1 - r0 + 1) * (c1 - c0 + 1) > 4000) {
      for (const id of this.points.keys()) consider(id);
    } else {
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        const s = this.cells.get(`${r}:${c}`);
        if (s) for (const id of s) consider(id);
      }
    }
    return out.sort((a, b) => a.distance - b.distance);
  }
}
