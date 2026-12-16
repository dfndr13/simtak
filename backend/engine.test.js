import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../web/engine.js';
import '../web/placement.js';

const READY = new URL('./ready-made/', import.meta.url);
const names = fs.readdirSync(READY).map((f) => f.replace('.json', '')).sort();
const ready = (name) => {
  const s = JSON.parse(fs.readFileSync(new URL(name + '.json', READY), 'utf8'));
  return moveScenario(s.actions, s.origin, [53.8, -1.55], 0);
};
// a road that goes round one corner
const findRoute = async (a, b) => ({ points: [a, [a[0], b[1]], b], endGapM: 0, distanceM: 5000, durationS: 400 });
const start = (view) => {
  const sent = [];
  const sim = createSimEngine({ send: (m) => sent.push({ at: Date.now(), ...m }), findRoute, view });
  return { sim, sent };
};
// run the clock, letting route lookups finish on the way
const run = async (seconds) => {
  for (let i = 0; i < seconds * 2; i++) { mock.timers.tick(500); await new Promise(setImmediate); }
};
const metres = (sim, u, at) => sim.haversineMeters(u.lat, u.lon, at[0], at[1]);

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1.8e12 }));
afterEach(() => mock.timers.reset());

test('every ready-made scenario plays to the end with no web page', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const name of names) {
    const { sim, sent } = start();
    sim.loadedScenario = ready(name);
    sim.play();
    assert.ok(Object.keys(sim.units).length > 0, name);
    for (let min = 0; sim.playingBack; min++) { assert.ok(min < 60, name + ' never finished'); await run(60); }
    assert.ok(sent.length > Object.keys(sim.units).length, name);
    sim.stop();
    assert.deepEqual([sim.units, sim.fires, sim.faults, sim.lines], [{}, {}, {}, {}], name);
    const last = {};
    for (const m of sent) if (m.uid) last[m.uid] = m.action;
    assert.deepEqual([...new Set(Object.values(last))].filter((a) => a !== 'remove' && a !== 'hazard-clear'), [], name + ' left something on the map');
    sim.close();
  }
  assert.equal(warn.mock.callCount(), 0);
});

test('a unit flies to its point at the speed it was given', async () => {
  const { sim, sent } = start();
  const u = sim.units[sim.spawnUnit('helicopter', 53.8, -1.55, 'friend')];
  sim.startUnit(u.uid);
  sim.setMode(u, 'inbound', { points: [[53.8, -1.55], [53.9, -1.55]], kts: 100 });
  await run(60);
  assert.ok(Math.abs(metres(sim, u, [53.8, -1.55]) - 100 * sim.KTS_TO_MS * 60) < 1);
  assert.ok(Math.abs(sent.at(-1).speed - 100 * sim.KTS_TO_MS) < 0.01);
  assert.throws(() => sim.setMode(u, 'pattern', {}), /waypoint/);
  assert.equal(u.mode, 'inbound');
  sim.close();
});

test('a ground unit drives the route it is given, and says why when there is none', async () => {
  const { sim } = start();
  const u = sim.units[sim.spawnUnit('fire_engine', 53.8, -1.55, 'friend')];
  sim.startUnit(u.uid);
  await sim.driveUnit(u, [53.81, -1.54]);
  await run(300);
  assert.ok(u.driveDone && metres(sim, u, [53.81, -1.54]) < 1);
  sim.close();

  const lost = createSimEngine({ send() {}, findRoute: async () => { throw new Error('no road there.'); } });
  const v = lost.units[lost.spawnUnit('fire_engine', 53.8, -1.55, 'friend')];
  await lost.driveUnit(v, [53.81, -1.54]);
  assert.deepEqual([v.mode, v.driveError], ['manual', 'Not moving: no road there.']);
  lost.close();
});

test('pause holds everything, and play goes on from there', async () => {
  const { sim, sent } = start();
  sim.loadedScenario = ready('windstorm-03');
  sim.play();
  await run(60);
  sim.pause();
  const where = () => Object.values(sim.units).map((u) => [u.lat, u.lon]);
  const held = where();
  await run(120);
  assert.deepEqual(where(), held);
  assert.ok(sent.some((m) => m.at > Date.now() - 60000), 'still kept alive on trainees’ maps');
  sim.resume();
  await run(30);
  assert.notDeepEqual(where(), held);
  sim.stop(); sim.close();
});

test('what is recorded plays back the same', async () => {
  const { sim } = start();
  const uid = sim.spawnUnit('uas_rotary', 53.8, -1.55, 'friend');
  sim.recordStart();
  sim.startUnit(uid);
  sim.setMode(sim.units[uid], 'orbit', { points: [[53.81, -1.55]], radius: 500 });
  sim.placeHazard('fire', 53.8, -1.56);
  await run(20);
  const end = [sim.units[uid].lat, sim.units[uid].lon];
  assert.equal(sim.recordStop().at(-1).action, 'end');
  sim.play();
  assert.throws(() => sim.recordStart(), /stop the replay/);
  await run(25);
  const again = Object.values(sim.units)[0];
  assert.ok(!sim.playingBack && metres(sim, again, end) < 1);
  assert.equal(Object.keys(sim.fires).length, 1);
  sim.close();
});

test('a unit named in a typed order keeps its name in the recording', async () => {
  const { sim, sent } = start();
  sim.recordStart();
  sim.applyLiveCommand({ action: 'spawn', type: 'fire_engine', lat: 53.8, lon: -1.55, callsign: 'ENGINE 9' });
  await run(5);
  sim.recordStop();
  sim.play();
  assert.deepEqual(Object.values(sim.units).map((u) => u.callsign), ['ENGINE 9']);
  assert.deepEqual([...new Set(sent.map((m) => m.callsign))], ['ENGINE 9']);
  sim.close();
});

test('two simulations run side by side, and a closed one goes quiet', async () => {
  const one = start(), two = start();
  for (const { sim } of [one, two]) { sim.loadedScenario = ready('flood-03'); sim.play(); }
  one.sim.stop();
  assert.ok(Object.keys(two.sim.units).length > 0);
  one.sim.close();
  const quiet = one.sent.length, busy = two.sent.length;
  await run(60);
  assert.equal(one.sent.length, quiet);
  assert.ok(two.sent.length > busy);
  two.sim.close();
});

test('the page is told what to redraw', () => {
  const seen = new Set();
  const { sim } = start({ renderMarker: () => seen.add('marker'), cmdStatus: (m) => seen.add(m) });
  const u = sim.units[sim.spawnUnit('uas_fixed', 53.8, -1.55, 'friend')];
  sim.startUnit(u.uid);
  sim.setLink(u, { state: 'lost', behavior: 'silent' });
  assert.deepEqual([...seen], ['marker', 'UASF-1 → lost link, silent']);
  sim.close();
});
