// node --test world.test.js : heights, the training area and place lookup, anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGround, geoidHeight } from './ground.js';
import { createAreaStore, readArea } from './area.js';
import { createPlaceFinder, parseCorner, shortName } from './places.js';

const answer = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

test('geoid height around the world', () => {
  // published EGM96 extremes, and a point with a small value
  assert.ok(Math.abs(geoidHeight(4.7, 78.8) - -106) < 2);
  assert.ok(geoidHeight(-8.4, 147.35) > 70);
  assert.ok(geoidHeight(39, -97.6) < -25 && geoidHeight(39, -97.6) > -35);
  assert.ok(Math.abs(geoidHeight(10, 180) - geoidHeight(10, -180)) < 0.01);
});
test('a unit waits briefly for its first ground height', async () => {
  const g = createGround(async () => answer({ elevation: [1609] }));
  await g.ready(39.74, -104.99);
  assert.equal(g.heightAt(39.74, -104.99), 1609);
  assert.equal(g.hae(39.74, -104.99, 100), 1709 + geoidHeight(39.74, -104.99));
});
test('next to a known height it uses that one, and a dead service is left alone', async () => {
  let calls = 0;
  const g = createGround(async () => { if (calls++) throw new Error('down'); return answer({ elevation: [500] }); });
  await g.ready(10, 10);
  assert.equal(g.heightAt(10.02, 10), 500);
  await new Promise((r) => setTimeout(r, 10));
  g.heightAt(10.04, 10); g.heightAt(10.06, 10);
  assert.equal(calls, 2);
  assert.equal(g.heightAt(-40, 100), 0);
});
test('the area is checked, saved and read back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'area-')), file = path.join(dir, 'area.json');
  const store = createAreaStore(file);
  assert.equal(store.get().lat, null);
  const { area } = readArea({ name: 'Leeds', lat: 53.8, lon: -1.55, zoom: 12, places: [{ name: 'Training Ground', lat: 53.9, lon: -1.6 }] });
  store.set(area);
  assert.deepEqual(createAreaStore(file).get(), area);
  assert.deepEqual(store.find('the training ground'), [53.9, -1.6]);
  assert.equal(store.find('somewhere'), null);
  for (const bad of [null, {}, { name: 'x', lat: 91, lon: 0, zoom: 5, places: [] }, { name: 'x', places: [{ name: '', lat: 0, lon: 0 }] },
    { name: 'x', places: [{ name: 'A', lat: 0, lon: 0 }, { name: 'a', lat: 1, lon: 1 }] }]) assert.ok(readArea(bad).problem);
  fs.rmSync(dir, { recursive: true });
});
test('street corners are recognized, with or without a town', () => {
  assert.deepEqual(parseCorner('9th and Main'), { a: '9th', b: 'Main', city: '' });
  assert.deepEqual(parseCorner('corner of 9th & Main, Springfield, IL'), { a: '9th', b: 'Main', city: 'Springfield, IL' });
  assert.deepEqual(parseCorner('Oxford Street and Regent Street in London'), { a: 'Oxford Street', b: 'Regent Street', city: 'London' });
  assert.equal(parseCorner('1200 Main Street, Springfield'), null);
});
test('lookups try nearby first and only then the whole world', async () => {
  const asked = [];
  const p = createPlaceFinder(async (url) => {
    const q = new URL(url).searchParams; asked.push(q);
    return answer(q.get('bounded') ? [] : [{ lat: '1', lon: '2', name: 'Far', display_name: 'Far, Away' }]);
  }, 0);
  assert.equal((await p.find('far', { lat: 50, lon: 10 })).display, 'Far, Away');
  assert.deepEqual(asked.map((q) => q.get('bounded')), ['1', '1', '1', null]);
  assert.ok(asked.every((q) => !q.has('countrycodes')));
});
test('where two streets cross', async () => {
  const line = (c) => [{ lat: '0', lon: '0', name: 's', geojson: { type: 'LineString', coordinates: c } }];
  const p = createPlaceFinder(async (url) => answer(/q=A/.test(url) ? line([[10, 49.99], [10, 50.01]]) : line([[9.99, 50], [10.01, 50]])), 0);
  const hit = await p.find('A Street and B Street', { lat: 50, lon: 10 });
  assert.ok(Math.abs(hit.lat - 50) < 1e-9 && Math.abs(hit.lon - 10) < 1e-9);
});
test('no answer is an error, not "not found"', async () => {
  const p = createPlaceFinder(async () => answer(null, false), 0);
  await assert.rejects(p.find('x'), /not answering/);
});
test('short names', () => assert.equal(shortName('Leeds, West Yorkshire, England, United Kingdom'), 'Leeds, United Kingdom'));
