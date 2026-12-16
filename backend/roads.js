// Road routing for ground units: asks an OSRM-compatible service for a route
// and returns it as plain points the trainer console drives a unit along.
//
// The OSRM request/answer handling and the line simplification are adapted from
// TAK Training (https://github.com/jdlee77/taktraining, src/builder/roads.ts and
// simplify.ts), MIT License. See THIRD-PARTY-NOTICES.md.

// Public services, light use only. Set these to your own OSRM service for
// regular classes.
const ROUTING_URL = {
  driving: process.env.SIM_ROUTE_DRIVING_URL || 'https://routing.openstreetmap.de/routed-car/route/v1/driving',
  walking: process.env.SIM_ROUTE_WALKING_URL || 'https://routing.openstreetmap.de/routed-foot/route/v1/driving',
};
export const ROAD_PROFILES = Object.keys(ROUTING_URL);

const ROAD_TOLERANCE_M = 2;      // how closely the road's shape is kept
const TIMEOUT_MS = 10000;
const SPACING_MS = 1000;         // public services allow about one request a second
const CACHE_MAX = 200;
const USER_AGENT = 'SimTAK-TrainingSim/0.1 (+https://github.com/dfndr13/simtak)';

export class RoadError extends Error {}

const R = 6371000;
const rad = (d) => d * Math.PI / 180;

export function metersBetween(a, b) {
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function metersToSegment(p, a, b) {
  const kx = Math.cos(rad(a[0])) * R * Math.PI / 180, ky = R * Math.PI / 180;
  const bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * ky;
  const px = (p[1] - a[1]) * kx, py = (p[0] - a[0]) * ky;
  const len2 = bx * bx + by * by;
  const t = len2 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
  return Math.hypot(px - t * bx, py - t * by);
}

// Douglas-Peucker: drop points that add less than `tolerance` metres of shape.
export function simplifyLine(points, tolerance) {
  if (points.length < 3) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [from, to] = stack.pop();
    let worst = 0, at = -1;
    for (let i = from + 1; i < to; i++) {
      const d = metersToSegment(points[i], points[from], points[to]);
      if (d > worst) { worst = d; at = i; }
    }
    if (at > 0 && worst > tolerance) { keep[at] = 1; stack.push([from, at], [at, to]); }
  }
  return points.filter((_, i) => keep[i]);
}

const cache = new Map();
let queue = Promise.resolve();
let lastAt = 0;

// One request at a time, spaced out, so a busy scenario can't flood the service.
function spaced(fn) {
  const run = queue.then(async () => {
    const wait = lastAt + SPACING_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try { return await fn(); } finally { lastAt = Date.now(); }
  });
  queue = run.catch(() => {});
  return run;
}

// from/to are [lat, lon]. Returns
//   { points: [[lat, lon], ...], distanceM, durationS, endGapM }
// points[0] is the unit's own position; the last point is on the road nearest
// the destination, endGapM metres short of it.
export async function roadRoute(from, to, profile = 'driving', fetchFn = fetch) {
  const coord = (p) => `${p[1].toFixed(5)},${p[0].toFixed(5)}`;
  const key = `${profile};${coord(from)};${coord(to)}`;
  if (cache.has(key)) return cache.get(key);

  const url = `${ROUTING_URL[profile].replace(/\/+$/, '')}/${coord(from)};${coord(to)}?overview=full&geometries=geojson&steps=false`;
  const body = await spaced(async () => {
    try {
      const r = await fetchFn(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const j = await r.json().catch(() => null);
      if (!j || !j.code) throw new RoadError(`The routing service answered ${r.status}.`);
      return j;
    } catch (e) {
      if (e instanceof RoadError) throw e;
      throw new RoadError('Could not reach the routing service.');
    }
  });
  const route = body.routes && body.routes[0];
  if (body.code === 'NoRoute') throw new RoadError('There is no road route to that place.');
  if (body.code !== 'Ok' || !route || !route.geometry || !Array.isArray(route.geometry.coordinates) || !route.geometry.coordinates.length) {
    throw new RoadError('The routing service could not find a route.');
  }

  const line = simplifyLine(route.geometry.coordinates.map(([lon, lat]) => [lat, lon]), ROAD_TOLERANCE_M);
  if (metersBetween(from, line[0]) > 1) line.unshift([from[0], from[1]]);
  const result = {
    points: line,
    distanceM: Number(route.distance) || 0,
    durationS: Number(route.duration) || 0,
    endGapM: Math.round(metersBetween(line[line.length - 1], to)),
  };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  return result;
}
