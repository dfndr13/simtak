// Ground height and the height correction for CoT, anywhere in the world.
//
// The console sends altitude as feet above the ground. CoT wants height above the
// WGS84 ellipsoid (hae), and a TAK client takes its own geoid (EGM96) and terrain
// off again to show height above ground. So:
//
//   hae = ground above sea level + geoid height + altitude
//
// Ground height comes from Open-Meteo, kept per ~1 km cell. The geoid height runs
// from about -106 m (Indian Ocean) to +85 m (New Guinea) and is built in.
import egm96 from 'egm96-universal';

const ELEVATION_URL = process.env.SIM_ELEVATION_URL || 'https://api.open-meteo.com/v1/elevation';
const CELL_DEG = 0.01;
const TIMEOUT_MS = 4000;
const FIRST_WAIT_MS = 1500;      // how long a unit's first message may wait for its ground height
const RETRY_MS = 30000;          // leave the service alone this long after a failure
const NEARBY_CELLS = 25;         // a neighbour this close is a fair stand-in
const CACHE_MAX = 20000;

export const geoidHeight = (lat, lon) => egm96.meanSeaLevel(lat, lon);

export function createGround(fetchFn = fetch) {
  const known = new Map();       // "row,col" -> metres above sea level
  const pending = new Map();     // "row,col" -> promise
  let quietUntil = 0;

  const cell = (lat, lon) => [Math.round(lat / CELL_DEG), Math.round(lon / CELL_DEG)];

  async function load(row, col, key) {
    try {
      const r = await fetchFn(`${ELEVATION_URL}?latitude=${(row * CELL_DEG).toFixed(2)}&longitude=${(col * CELL_DEG).toFixed(2)}`,
        { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const body = await r.json();
      const m = Array.isArray(body.elevation) ? body.elevation[0] : body.elevation;
      if (typeof m !== 'number' || !Number.isFinite(m)) throw new Error('no elevation in the answer');
      if (known.size >= CACHE_MAX) known.delete(known.keys().next().value);
      known.set(key, m);
    } catch (err) {
      quietUntil = Date.now() + RETRY_MS;
      console.warn(`[simtak] ground height lookup failed: ${err.message}`);
    } finally {
      pending.delete(key);
    }
  }

  function nearby(row, col) {
    let best = null, bestD = NEARBY_CELLS + 1;
    for (const [key, m] of known) {
      const [r, c] = key.split(',');
      const d = Math.max(Math.abs(r - row), Math.abs(c - col));
      if (d < bestD) { bestD = d; best = m; }
    }
    return best;
  }

  // Ground height, or the best guess so far. Never waits.
  function heightAt(lat, lon) {
    const [row, col] = cell(lat, lon), key = `${row},${col}`;
    if (known.has(key)) return known.get(key);
    if (!pending.has(key) && Date.now() >= quietUntil) pending.set(key, load(row, col, key));
    return nearby(row, col) ?? 0;
  }

  // Give a brand-new area a moment to answer, so a unit doesn't start out underground.
  async function ready(lat, lon) {
    const [row, col] = cell(lat, lon);
    heightAt(lat, lon);
    const wait = pending.get(`${row},${col}`);
    if (!wait || nearby(row, col) !== null) return;
    let timer;
    await Promise.race([wait, new Promise((r) => { timer = setTimeout(r, FIRST_WAIT_MS); })]);
    clearTimeout(timer);
  }

  const hae = (lat, lon, metresUp = 0) => heightAt(lat, lon) + geoidHeight(lat, lon) + metresUp;
  return { heightAt, ready, hae };
}
