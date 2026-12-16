import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../web/placement.js';

const move = globalThis.moveScenario;
const DIR = new URL('./ready-made/', import.meta.url);
const READY = fs.readdirSync(DIR).map((f) => [f, JSON.parse(fs.readFileSync(new URL(f, DIR), 'utf8'))]);
const metres = ([a, b], [c, d]) => {
  const r = Math.PI / 180, dLon = (((d - b) + 540) % 360 - 180) * r;
  return 2 * 6371000 * Math.asin(Math.sqrt(Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(dLon / 2) ** 2));
};
const at = (a) => [a.lat, a.lon];
const PLACES = { Leeds: [53.8, -1.55], Suva: [-18.14, 178.44], Tromso: [69.65, 18.96], 'date line': [0, 179.99] };

test('moving keeps every distance, anywhere on Earth', () => {
  for (const [file, s] of READY) {
    const before = s.actions.filter((a) => a.action === 'spawn');
    for (const [place, to] of Object.entries(PLACES)) {
      const after = move(s.actions, s.origin, to, 70).filter((a) => a.action === 'spawn');
      before.forEach((a, i) => {
        const was = metres(s.origin, at(a)), is = metres(to, at(after[i]));
        assert.ok(Math.abs(was - is) < 5 + was * 0.02, `${file} ${a.uid} at ${place}: ${was} became ${is}`);
        assert.ok(Math.abs(after[i].lon) <= 180);
      });
    }
  }
});

test('turning goes clockwise and carries headings with it', () => {
  const [a] = move([{ action: 'mode', lat: 11, lon: 20, params: { orbitAngle: 350, headingTo: 10, orbitCenter: [11, 20] } }], [10, 20], [10, 20], 90);
  assert.ok(Math.abs(a.lat - 10) < 1e-5 && a.lon > 21);          // was due north, now due east
  assert.deepEqual([a.params.orbitAngle, a.params.headingTo], [80, 100]);
  assert.deepEqual(a.params.orbitCenter, [a.lat, a.lon]);
});

test('what a move must not touch, or must work out again', () => {
  const original = [{ action: 'line', from: [0, 0], to: [0, 0] }, { action: 'mode', params: { driveTo: [10, 20], driveRoute: [[10, 20]], driveRate: 9 } }];
  const copy = structuredClone(original), [line, drive] = move(original, [10, 20], [40, 50]);
  assert.deepEqual(line.from, [0, 0]);
  assert.deepEqual(drive.params, { driveTo: [40, 50] });
  assert.deepEqual(original, copy);
  assert.throws(() => move([{ lat: 10, lon: 20 }], [10, 20], [89, 0]), /pole/);
});

test('ready-made scenarios are complete and play in order', () => {
  assert.equal(READY.length, 36);
  for (const [file, s] of READY) {
    for (const k of ['title', 'group', 'about']) assert.ok(s[k], `${file} ${k}`);
    const spawned = new Set();
    let t = 0;
    for (const a of s.actions) {
      assert.ok(Number.isInteger(a.t) && a.t >= t, `${file} out of order at ${a.t}`); t = a.t;
      if (a.action === 'spawn') spawned.add(a.uid);
      else if (a.uid) assert.ok(spawned.has(a.uid), `${file}: ${a.uid} used before it appears`);
      if (Number.isFinite(a.lat)) assert.ok(metres(s.origin, at(a)) < 60000, `${file}: ${a.uid || a.id} is too far out`);
    }
    assert.equal(s.actions.at(-1).action, 'end');
  }
});

test('ready-made scenarios do not give compass directions, because the map can be turned', () => {
  for (const [file, s] of READY) for (const a of s.actions) {
    assert.doesNotMatch(`${a.text || ''} ${a.label || ''}`, /\b(north|south|east|west)/i, file);
  }
});
