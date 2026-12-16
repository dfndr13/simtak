// Finds a place anywhere in the world from what the trainer typed: a town, an
// address, a landmark, or a street corner ("9th and Main"). Uses OpenStreetMap's
// Nominatim service, looking close to `near` first so a common name means the local one.
import { placeKey, isLatLon } from './area.js';

const SEARCH_URL = (process.env.SIM_GEOCODE_URL || 'https://nominatim.openstreetmap.org').replace(/\/+$/, '');
const USER_AGENT = 'SimTAK-TrainingSim/0.1 (+https://github.com/dfndr13/simtak)';
const SPACING_MS = 1000;         // the public service allows one request a second
const TIMEOUT_MS = 8000;
const CACHE_MAX = 500;

const LOCAL_KM = 50;             // "the hospital", "Main Street"
const REGION_KM = 300;           // towns, lakes, airports
const CORNER_KM = [12, 35];      // street corners: this town, then the ones around it

export class LookupError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lonGap = (a, b) => ((a - b + 540) % 360 + 360) % 360 - 180;   // the short way round

// ---- geometry for street corners ----
const _mBetween = (aLat, aLon, bLat, bLon) => {
  const mLat = 111320, mLon = 111320 * Math.cos((aLat + bLat) / 2 * Math.PI / 180);
  return Math.hypot((aLat - bLat) * mLat, lonGap(aLon, bLon) * mLon);
};
const _median = (ns) => {
  if (!ns.length) return NaN;
  const s = ns.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const _centroid = (pts) => {
  let x = 0, y = 0;
  for (const p of pts) { x += p[0]; y += p[1]; }
  return [x / pts.length, y / pts.length];
};
// planar segment/segment intersection (lon,lat treated as x,y — fine at city scale)
function _segSegX(p1, p2, p3, p4) {
  const d1x = p2[0] - p1[0], d1y = p2[1] - p1[1];
  const d2x = p4[0] - p3[0], d2y = p4[1] - p3[1];
  const den = d1x * d2y - d1y * d2x;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((p3[0] - p1[0]) * d2y - (p3[1] - p1[1]) * d2x) / den;
  const u = ((p3[0] - p1[0]) * d1y - (p3[1] - p1[1]) * d1x) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [p1[0] + t * d1x, p1[1] + t * d1y];
}
function _ptSegNearest(px, py, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
  if (L2 < 1e-18) return [a[0], a[1]];
  let t = ((px - a[0]) * dx + (py - a[1]) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  return [a[0] + t * dx, a[1] + t * dy];
}
function _segSegNearest(s1, s2) {
  let best = null;
  const test = (A, B) => {
    const d = _mBetween(A[1], A[0], B[1], B[0]);
    if (!best || d < best.distM) best = { lon: (A[0] + B[0]) / 2, lat: (A[1] + B[1]) / 2, distM: d };
  };
  for (const p of s1) test(p, _ptSegNearest(p[0], p[1], s2[0], s2[1]));
  for (const p of s2) test(_ptSegNearest(p[0], p[1], s1[0], s1[1]), p);
  return best;
}
function _orientOf(pts) {
  if (pts.length < 2) return null;
  let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
  for (const [lon, lat] of pts) { if (lat < a) a = lat; if (lat > b) b = lat; if (lon < c) c = lon; if (lon > d) d = lon; }
  const dLat = (b - a) * 111320;
  const dLon = (d - c) * 111320 * Math.cos((a + b) / 2 * Math.PI / 180);
  if (dLat > dLon * 1.6) return 'ns';
  if (dLon > dLat * 1.6) return 'ew';
  return null;
}


function boxAround(near, km) {
  const dLat = km / 111.32, dLon = Math.min(180, dLat / Math.max(0.05, Math.cos(near.lat * Math.PI / 180)));
  const clamp = (v, m) => Math.max(-m, Math.min(m, v));
  return [clamp(near.lon - dLon, 180), clamp(near.lat + dLat, 90), clamp(near.lon + dLon, 180), clamp(near.lat - dLat, 90)]
    .map((v) => v.toFixed(4)).join(',');
}

// "X and Y" / "X & Y" / "X at Y", with an optional town after it ("... in Springfield",
// "..., Leeds"). Returns { a, b, city } or null when it isn't two streets.
export function parseCorner(raw) {
  const denoise = (x) => x
    .replace(/^["']|["']$/g, '')
    .replace(/^(?:the\s+)?(?:intersection|corner|junction|crossing)\s+of\s+/i, '')
    .replace(/\s+(?:intersection|crossing|junction|corner|area)\s*$/i, '')
    .trim();
  let s = denoise(String(raw || '').trim());
  s = s.replace(/^(?:to|toward|towards|near|at|the)\s+/i, '').replace(/[.\s]+$/, '').trim();
  if (!s || s.length > 160) return null;

  let city = '';
  let m = s.match(/^([^,]*\s(?:and|&|at|\/|\+)\s[^,]*?)\s*,\s*(.{2,80})$/i);
  if (m) { s = m[1]; city = m[2].trim(); }
  else if ((m = s.match(/^(.*\S)\s+in\s+(\p{L}[\p{L}\p{M}.'\- ]{1,40})$/iu))) { s = m[1]; city = m[2].trim(); }
  s = denoise(s.trim());

  const two = s.match(/^(.+?)\s*(?:&|\band\b|\bat\b|\/|\+)\s*(.+)$/i);
  if (!two) return null;
  const a = denoise(two[1].replace(/[,\s]+$/, '')), b = denoise(two[2].replace(/^[,\s]+/, ''));
  if (!a || !b || a.length > 60 || b.length > 60) return null;
  if (a.split(/\s+/).length > 6 || b.split(/\s+/).length > 6) return null;
  return { a, b, city };
}

export function createPlaceFinder(fetchFn = fetch, spacing = SPACING_MS) {
  const cache = new Map();
  let queue = Promise.resolve(), lastAt = 0;

  // One request at a time, spaced out, with one retry. Throws LookupError if the
  // service doesn't answer; an empty answer is a real answer.
  function ask(path, params) {
    const url = `${SEARCH_URL}/${path}?${new URLSearchParams({ format: 'json', 'accept-language': 'en', ...params })}`;
    if (cache.has(url)) return cache.get(url);
    const run = queue.then(async () => {
      for (let attempt = 1; ; attempt++) {
        const wait = lastAt + spacing - Date.now();
        if (wait > 0) await sleep(wait);
        try {
          const r = await fetchFn(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return await r.json();
        } catch (e) {
          console.warn(`[simtak] map lookup failed (attempt ${attempt}/2): ${e.message}`);
          if (attempt === 2) throw new LookupError('the map lookup is not answering');
        } finally { lastAt = Date.now(); }
      }
    });
    queue = run.catch(() => {});
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(url, run);
    run.catch(() => cache.delete(url));
    return run;
  }
  async function search(params) {
    const rows = await ask('search', params);
    return (Array.isArray(rows) ? rows : [])
      .map((r) => ({ lat: parseFloat(r.lat), lon: parseFloat(r.lon), name: String(r.name || ''), kind: r.addresstype, display: r.display_name, shape: r.geojson }))
      .filter((r) => isLatLon(r.lat, r.lon));
  }
  const within = (near, km) => ({ viewbox: boxAround(near, km), bounded: '1' });

  // One street's centre line near a place: { segs, pts } or null. Only lines count:
  // a point or an outline is a business or a town that happens to match the name.
  async function streetLines(name, near, km) {
    const rows = await search({ q: name, limit: '40', layer: 'address', polygon_geojson: '1', ...within(near, km) });
    const segs = [], pts = [];
    for (const { shape: g } of rows) {
      const lines = !g ? [] : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
      for (const line of lines) for (let i = 0; i + 1 < line.length; i++) {
        segs.push([line[i], line[i + 1]]);
        pts.push(line[i], line[i + 1]);
      }
    }
    return segs.length ? { segs, pts } : null;
  }

  // Where two streets meet, nearest to `near`, or null.
  async function corner(a, b, near, km) {
    const A = await streetLines(a, near, km), B = A && await streetLines(b, near, km);
    if (!A || !B) return null;
    const away = (p) => _mBetween(p[1], p[0], near.lat, near.lon);
    let cross = null, gap = null;
    for (const s1 of A.segs) for (const s2 of B.segs) {
      const x = _segSegX(s1[0], s1[1], s2[0], s2[1]);
      if (x) { if (!cross || away(x) < away(cross)) cross = x; continue; }
      const n = _segSegNearest(s1, s2);
      if (n && (!gap || n.distM < gap.distM)) gap = n;
    }
    if (cross) return { lat: cross[1], lon: cross[0] };
    if (gap && gap.distM <= 200) return { lat: gap.lat, lon: gap.lon };   // drawn as stopping short of each other
    // a street grid: one runs north-south, the other east-west, in the same town
    const oa = _orientOf(A.pts), ob = _orientOf(B.pts), ca = _centroid(A.pts), cb = _centroid(B.pts);
    if (!oa || !ob || oa === ob || _mBetween(ca[1], ca[0], cb[1], cb[0]) > 5000) return null;
    const ns = oa === 'ns' ? A.pts : B.pts, ew = oa === 'ew' ? A.pts : B.pts;
    return { lat: _median(ew.map((p) => p[1])), lon: _median(ns.map((p) => p[0])) };
  }

  async function plain(query, near) {
    const best = (rows) => rows[0] || null;
    if (!near) return best(await search({ q: query, limit: '1' }));
    const want = placeKey(query), words = want.split(' ');
    // A town's own name means the town, not the "Springfield Street" round the corner.
    if (words.length <= 4 && !/[\d,]/.test(query)) {
      const town = (await search({ q: query, limit: '5', featureType: 'settlement', ...within(near, REGION_KM) }))
        .find((r) => placeKey(r.name) === want && ['city', 'town', 'village', 'municipality'].includes(r.kind));
      if (town) return town;
    }
    const local = await search({ q: query, limit: '10', ...within(near, LOCAL_KM) });
    const called = local.filter((r) => { const n = placeKey(r.name); return words.every((w) => n.includes(w)); })
      .sort((a, b) => _mBetween(a.lat, a.lon, near.lat, near.lon) - _mBetween(b.lat, b.lon, near.lat, near.lon));
    if (local.length) return called[0] || local[0];
    // further out, a street only counts if it has exactly that name
    return best((await search({ q: query, limit: '5', ...within(near, REGION_KM) })).filter((r) => r.kind !== 'road' || placeKey(r.name) === want))
      || best(await search({ q: query, limit: '1', viewbox: boxAround(near, REGION_KM) }));
  }

  // Returns { lat, lon, display } or null. near = { lat, lon }, or null for anywhere.
  async function find(query, near = null) {
    const two = parseCorner(query);
    if (two) {
      const town = two.city ? await plain(two.city, near) : near;
      for (const km of town ? CORNER_KM : []) {
        const hit = await corner(two.a, two.b, town, km);
        if (hit) return { ...hit, display: [`${two.a} & ${two.b}`, two.city].filter(Boolean).join(', ') };
      }
    }
    const hit = await plain(query, near);
    return hit && { lat: hit.lat, lon: hit.lon, display: hit.display };
  }

  // The town at a point, for naming an area. "" in the middle of nowhere.
  async function nameAt(lat, lon) {
    const r = await ask('reverse', { lat: String(lat), lon: String(lon), zoom: '10' });
    return r && r.display_name ? shortName(r.display_name) : '';
  }
  return { find, nameAt };
}

// "Leeds, West Yorkshire, England, United Kingdom" -> "Leeds, United Kingdom"
export function shortName(display) {
  const parts = String(display || '').split(', ');
  return parts.length > 1 ? `${parts[0]}, ${parts[parts.length - 1]}` : parts[0];
}
