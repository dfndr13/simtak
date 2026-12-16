// The training area: where the map opens, and the trainer's own named places.
// Kept in area.json next to this file (gitignored). Nothing is built in, so
// SimTAK starts on a world map until somebody picks an area.
import fs from 'node:fs';

const MAX_PLACES = 500;
const num = (v, max) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;
export const isLatLon = (lat, lon) => num(lat, 90) && num(lon, 180);

// Lower case without accents: "São Paulo" -> "sao paulo". Other scripts stay as they are.
export const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').toLowerCase();
export const placeKey = (s) => fold(s).replace(/[.'’]/g, '').replace(/^\s*the\s+/, '')
  .replace(/[^\p{L}\p{M}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();

export const NO_AREA = Object.freeze({ name: '', lat: null, lon: null, zoom: null, places: [] });

// { area } or { problem }
export function readArea(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return { problem: 'the area must be an object' };
  if (typeof x.name !== 'string' || x.name.trim().length > 120) return { problem: '"name" must be text, up to 120 characters' };
  const picked = x.lat !== null && x.lat !== undefined;
  if (picked && !isLatLon(x.lat, x.lon)) return { problem: '"lat" and "lon" must be a place on the map' };
  if (picked && !(num(x.zoom, 22) && x.zoom >= 1)) return { problem: '"zoom" must be 1-22' };
  if (!Array.isArray(x.places) || x.places.length > MAX_PLACES) return { problem: `"places" must be a list of up to ${MAX_PLACES}` };
  const seen = new Set(), places = [];
  for (const p of x.places) {
    const name = p && typeof p.name === 'string' ? p.name.trim() : '';
    const key = placeKey(name);
    if (!key || name.length > 80) return { problem: 'every place needs a name, up to 80 characters' };
    if (!isLatLon(p.lat, p.lon)) return { problem: `"${name}" needs "lat" and "lon"` };
    if (seen.has(key)) return { problem: `there are two places called "${name}"` };
    seen.add(key);
    places.push({ name, lat: p.lat, lon: p.lon });
  }
  return { area: { name: x.name.trim(), lat: picked ? x.lat : null, lon: picked ? x.lon : null, zoom: picked ? x.zoom : null, places } };
}

export function createAreaStore(file) {
  let area = NO_AREA;
  try {
    const got = readArea(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (got.problem) console.error(`[simtak] ignoring ${file}: ${got.problem}`);
    else area = got.area;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[simtak] ignoring ${file}: ${err.message}`);
  }
  return {
    get: () => area,
    set(next) {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
      fs.renameSync(`${file}.tmp`, file);
      area = next;
    },
    // a named place, spelled as saved -> [lat, lon] | null
    find(name) {
      const key = placeKey(name), hit = key && area.places.find((p) => placeKey(p.name) === key);
      return hit ? [hit.lat, hit.lon] : null;
    }
  };
}
