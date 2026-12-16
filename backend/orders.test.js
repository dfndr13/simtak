// node --test orders.test.js : how people actually say it, and what it must mean.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrderReader, tidy } from './orders.js';

const PLACES = { springfield: [38.8403, -97.6114], 'springfield regional airport': [38.791, -97.6522], riverton: [39.0473, -95.6752] };
const asked = [];
const read = createOrderReader({
  refPoint: (n) => PLACES[n.toLowerCase().replace(/^the /, '')] || null,
  refNames: () => ['Springfield', 'Springfield Regional Airport', 'Riverton'],
  geocode: async (q, near) => { asked.push([q, near]); return /nowhere/.test(q) ? null : { lat: 38.83, lon: -97.61, display: `${q}, Illinois` }; },
});
const at = { lat: 38.84, lon: -97.6, alt: 0, home: [38.84, -97.6] };
const D1 = { ...at, uid: 'UASR-1', callsign: 'DRONE 1', type: 'uas_rotary', alt: 400 };
const H1 = { ...at, uid: 'HELO-1', callsign: 'DUSTOFF 6', type: 'helicopter', alt: 500 };
const E4 = { ...at, uid: 'ENG-1', callsign: 'ENGINE 4', type: 'fire_engine' };
const E7 = { ...at, uid: 'ENG-2', callsign: 'ENGINE 7', type: 'fire_engine', lat: 38.79, lon: -97.65 };
const P2 = { ...at, uid: 'LE-1', callsign: 'PATROL 2', type: 'le_ground' };
const ALL = [D1, H1, E4, E7, P2];
const SCENE = { center: { lat: 38.82, lon: -97.61 }, things: [{ id: 'veg', kind: 'fire', label: 'Vegetation fire', lat: 38.85, lon: -97.62, radius: 50 }] };

// one line per step: "uid what [then]"
const brief = (r) => (r.error ? `ERR ${r.error}` : r.ask ? `ASK ${r.ask} ${r.choices.map((c) => c.label).join('|')}` : r.steps.map(({ command: c, after }) => {
  const p = c.params || {};
  const what = c.action === 'mode'
    ? { inbound: () => `go ${p.inboundEnd.map((x) => x.toFixed(2)).join()}`, heading: () => (p.headingTo != null ? `hdg ${p.headingTurn ? p.headingTurn + ' ' : ''}${p.headingTo}` : `turn ${p.headingTurn} ${p.headingBy}`), orbit: () => `orbit ${p.orbitRadius}`, manual: () => 'hold', pattern: () => 'search' }[c.mode]()
    : { altitude: () => `alt ${c.alt}`, wait: () => `wait ${c.seconds}`, spawn: () => `add ${c.type}${c.callsign ? ` ${c.callsign}` : ''}`, chat: () => `chat ${c.text}`, 'hazard-add': () => `+${c.kind}${c.radius ? ` ${c.radius}` : ''}${c.label ? ` ${c.label}` : ''}`, hazard: () => (c.remove ? 'out' : `size ${c.radius} ${c.growMs / 1000}s`), alert: () => `alert ${c.state}`, link: () => `link ${c.behavior || c.state}`, affiliation: () => c.affiliation, callsign: () => `name ${c.callsign}`, reposition: () => 'place', remove: () => 'remove' }[c.action]();
  return `${c.ref || c.id || c.uid || c.from} ${what}${after ? ' then' : ''}`;
}).join(' / '));

const AIRPORT = 'go 38.79,-97.65', LOOKUP = 'go 38.83,-97.61', FIRE = 'go 38.85,-97.62', HOME = 'go 38.84,-97.60';
const CASES = [
  // sending
  ['send engine 4 to the springfield regonal airport', `ENG-1 ${AIRPORT}`],
  ['Send Engine 4 to Springfield Regional Airport', `ENG-1 ${AIRPORT}`],
  ['can you get engine four over to 9th and Main please', `ENG-1 ${LOOKUP}`],
  ['engne 4 go to the fire', `ENG-1 ${FIRE}`],
  ['have the drone check out the fire', `UASR-1 ${FIRE}`],
  ['get the drone over the fire', `UASR-1 ${FIRE}`],
  ['I need a cop at the hospital', 'new-1 add le_ground'],
  ['I need patrol 2 at the hospital', `LE-1 ${LOOKUP}`],
  ['send patrol 2 to help engine 7', 'LE-1 go 38.79,-97.65'],
  ['send both engines to the fire', `ENG-1 ${FIRE} / ENG-2 ${FIRE}`],
  ['send engine 4 and patrol 2 to the fire', `ENG-1 ${FIRE} / LE-1 ${FIRE}`],
  ['send engine 4 to the fire and patrol 2 to the hospital', `ENG-1 ${FIRE} / LE-1 ${LOOKUP}`],
  ['send the closest engine to Springfield Regional Airport', `ENG-2 ${AIRPORT}`],
  ['send an engine to the fire', 'new-1 add fire_engine'],
  ['send the engine to the fire', 'ASK Which fire engine? ENGINE 4|ENGINE 7'],
  ['bring the drone home', `UASR-1 ${HOME}`],
  ['drone 1 come back', `UASR-1 ${HOME}`],
  ['everybody go home', ALL.map((u) => `${u.uid} go ${u.home.map((x) => x.toFixed(2)).join()}`).join(' / ')],
  ['dustoff go to Riverton', 'HELO-1 go 39.05,-95.68'],
  // sequences
  ['send engine 4 to 9th and Main then bring it home', `ENG-1 ${LOOKUP} / ENG-1 ${HOME} then`],
  ['drone 1 fly to the fire and circle it for five minutes, then come home', `UASR-1 ${FIRE} / UASR-1 orbit 300 then / UASR-1 wait 300 then / UASR-1 ${HOME} then`],
  ['have the drone circle the fire for 5 minutes then come home', `UASR-1 orbit 300 / UASR-1 wait 300 then / UASR-1 ${HOME} then`],
  ['drone 1 turn left 270, climb to 2000, then circle', 'UASR-1 hdg left 270 / UASR-1 alt 2000 / UASR-1 orbit 300 then'],
  ['engine 4 go to the fire, wait two minutes, then go home', `ENG-1 ${FIRE} / ENG-1 wait 120 then / ENG-1 ${HOME} then`],
  ['put a drone over the fire and have it circle', 'new-1 add uas_rotary / new-1 orbit 300'],
  ['add two ambulances at the hospital', 'new-1 add ambulance / new-2 add ambulance'],
  ['add an enemy drone called Bandit 1 over Riverton', 'new-1 add uas_rotary BANDIT 1'],
  // flying
  ['take the drone up to 600 feet', 'UASR-1 alt 600'],
  ['drone 1 go up 200', 'UASR-1 alt 600'],
  ['drone 1 go higher', 'UASR-1 alt 500'],
  ['drone 1 climb to two thousand five hundred', 'UASR-1 alt 2500'],
  ['drop the drone down to 200 feet', 'UASR-1 alt 200'],
  ['drone 1 turn left two seven zero', 'UASR-1 hdg left 270'],
  ['drone 1 turn right 30', 'UASR-1 turn right 30'],
  ['send the drone north', 'UASR-1 hdg 0'],
  ['drone 1 turn right 400', "ERR 400 isn't a heading. Headings run from 0 to 360."],
  ['dustoff 6 fly to Riverton at 1500 feet', 'HELO-1 go 39.05,-95.68 / HELO-1 alt 1500'],
  ['keep an eye on patrol 2 with the drone', 'UASR-1 orbit 300'],
  ['drone 1 circle for 2 minutes then come home', `UASR-1 orbit 300 / UASR-1 wait 120 then / UASR-1 ${HOME} then`],
  ['have the chopper circle the fire at 800 feet', 'HELO-1 orbit 1500 / HELO-1 alt 800'],
  ['engine 4 meet up with patrol 2', 'ENG-1 go 38.84,-97.60'],
  ['engine 4 drive to the fire at 30 mph', `ENG-1 ${FIRE}`],
  ['launch another drone', 'new-1 add uas_rotary'],
  ['dustoff 6 head over to the hospital and land', `HELO-1 ${LOOKUP} / HELO-1 alt 0`],
  ['get engine 4 out of there', 'ERR Where is "out of there"? Name a place, a street corner, another unit, or a distance like "half a mile north".'],
  ['engine 4 and engine 7 return to base', `ENG-1 ${HOME} / ENG-2 go 38.84,-97.60`],
  ['where is engine 4', 'ERR I didn\'t understand that. Try something like "DRONE 1 go to 9th and Main".'],
  ['have patrol 2 follow the drone', 'LE-1 go 38.84,-97.60'],
  ['cut the radio on patrol 2', 'LE-1 link silent'],
  ['turn the drone around', 'UASR-1 turn right 180'],
  ['drone 1 go faster', 'ERR I can only set a speed along with a trip, like "go to the airport at 30 mph".'],
  ['move the drone a little to the left', 'ERR Where is "left"? Name a place, a street corner, another unit, or a distance like "half a mile north".'],
  ['move the drone half a mile north', 'UASR-1 go 38.85,-97.60'],
  ['send engine 4 two blocks west of the fire', 'ENG-1 go 38.85,-97.62'],
  ['have the drone search the park', 'UASR-1 search'],
  ['drone 1 hold there', 'UASR-1 hold'],
  ['engine 4 stop', 'ENG-1 hold'],
  ['drone 1 fly heading 360 climb to 2,000', 'UASR-1 hdg 360 / UASR-1 alt 2000'],
  ['drone 1 orbit at 800 m', 'UASR-1 orbit 800'],
  ['drone 1 circle the fire at 40 knots', 'ERR Circles are always flown at 120 knots. Leave the speed out.'],
  ['drone 1 circle the fire for 5 minutes then climb to 900', 'UASR-1 orbit 300 / UASR-1 wait 300 then / UASR-1 alt 900 then'],
  ['have the drone look for the missing hiker near the fire', 'UASR-1 search'],
  ['drone 1 land at Riverton', 'UASR-1 go 39.05,-95.68 / UASR-1 alt 0 then'],
  // the rest
  ['engine 4 mayday', 'ENG-1 alert on'],
  ["cancel engine 4's alert", 'ENG-1 alert cancel'],
  ['drone 1 loses link', 'UASR-1 link home'],
  ['patrol 2 goes silent', 'LE-1 link silent'],
  ['drone 1 lost link and goes silent', 'UASR-1 link silent'],
  ['drone 1 link is back', 'UASR-1 link restored'],
  ['engine 4 says Heading to 911 Main, then home', 'ENG-1 chat Heading to 911 Main, then home'],
  ['tell engine 4 to say "Copy"', 'ENG-1 chat Copy'],
  ['dispatch says Copy', 'DISPATCH chat Copy'],
  ['get rid of engine 7', 'ENG-2 remove'],
  ['mark patrol 2 as hostile', 'LE-1 hostile'],
  ['rename drone 1 to hawk 3', 'UASR-1 name HAWK 3'],
  // fires, floods, incidents
  ['start a fire at 9th and Main', 'new-1 +fire 15'],
  ["there's a grass fire at the park, send engine 4", `new-1 +fire 15 Grass fire / ENG-1 ${LOOKUP}`],
  ['start a 10 acre grass fire near Riverton', 'new-1 +fire 113 Grass fire'],
  ['put a wreck on 9th and Main', 'new-1 +fault Wreck'],
  ['add a downed power line at the hospital', 'new-1 +fault Downed power line'],
  ['flooding at the park', 'new-1 +flood 150'],
  ['start a fire half a mile north of engine 4', 'new-1 +fire 15'],
  ['start a fire at the park and send engine 4 to it', `new-1 +fire 15 / ENG-1 ${LOOKUP}`],
  ['start a fire at the park and have it grow to 40 acres over 10 minutes', 'new-1 +fire 15 / new-1 size 227 600s'],
  ['grow the fire to 500 feet across', 'veg size 76 300s'],
  ['make the fire bigger', 'veg size 100 300s'],
  ['the fire doubles in 20 minutes', 'veg size 100 1200s'],
  ['put out the fire', 'veg out'],
  ['put the fire out', 'veg out'],
  ['the fire is out', 'veg out'],
  ['clear the vegetation fire', 'veg out'],
  ['send engine 4 to the fire then put it out', `ENG-1 ${FIRE} / veg out then`],
  ['have engine 4 put out the fire', `ENG-1 ${FIRE} / veg out then`],
  ['send engine 4 to put out the fire', `ENG-1 ${FIRE} / veg out then`],
  ['put out the flood', "ERR There's no flood on the map."],
  ['put a drone over the fire', 'new-1 add uas_rotary'],
  ['add a fire truck at the hospital', 'new-1 add fire_engine'],
  ['need a fire crew at the hospital', 'new-1 add fire_engine'],
  // not understood: say so, do nothing
  ['engine 4 climb to 500', "ERR ENGINE 4 is on the ground, so it can't change height."],
  ['engine 9 go to the fire', 'ERR There is no fire engine 9 on the map.'],
  ['engine 4 go to nowhere', 'ERR I couldn\'t find "nowhere" on the map. Try a street corner, an address or a town.'],
  ["don't send engine 4", 'ERR I can\'t follow "don\'t" or "if" yet. Say what the unit should do instead.'],
  ['engine 4 go to the fire then blorp', 'ERR I didn\'t understand "blorp", so I haven\'t done any of it.'],
];
for (const [say, want] of CASES) {
  test(say, async () => {
    const got = brief(await read(say, ALL, SCENE));
    assert.equal(got, want);
  });
}
test('"it" is the unit from the last order', async () => {
  assert.equal(brief(await read('bring it home', ALL, { ...SCENE, last: ['ENG-1'] })), `ENG-1 ${HOME}`);
  assert.match(brief(await read('go to the fire', ALL, SCENE)), /^ASK Who is that for/);
});
test('a choice is the same order with the unit filled in', async () => {
  const r = await read('Send the engine to the fire', ALL, SCENE);
  assert.equal(r.choices[1].text, 'Send ENGINE 7 to the fire');
});
test('a named fire or wreck is that one, "the fire" asks', async () => {
  const things = [['a', 'fire', 'Grass fire'], ['b', 'fire', 'Fire 2'], ['c', 'fault', 'Incident 1'], ['d', 'fault', 'Wreck']].map(([id, kind, label]) => ({ id, kind, label, lat: 38.85, lon: -97.6, radius: 20 }));
  const say = async (x) => brief(await read(x, ALL, { ...SCENE, things }));
  assert.equal(await say('put out the grass fire'), 'a out');
  assert.equal(await say('put out fire 2'), 'b out');
  assert.equal(await say('clear the wreck'), 'd out');
  assert.equal(await say('put out the fire'), 'ASK Which one? Grass fire|Fire 2');
  assert.equal(await say('put out all the fires'), 'a out / b out');
});
test('lookups start near the unit', async () => {
  asked.length = 0; await read('engine 4 go to 9th and Main', ALL, SCENE);
  assert.equal(asked[0][0], '9th and main');
  assert.equal(asked[0][1].lat, E4.lat);
});
test('spoken numbers', () => {
  for (const [a, b] of [['two seven zero', '270'], ['engine four', 'engine 4'], ['fifteen hundred feet', '1500 feet'], ['a couple of minutes', '2 minutes'], ['the one', 'the one']]) assert.equal(tidy(a), b);
});
test('place names in any language reach the lookup', async () => {
  for (const [say, want] of [['engine 4 go to São Paulo', 'sao paulo'], ['engine 4 go to Łódź', 'łodz'], ['engine 4 go to 東京駅', '東京駅'], ['engine 4 go to Красная площадь', 'красная площадь']]) {
    asked.length = 0; await read(say, ALL, SCENE);
    assert.equal(asked[0][0], want);
  }
});
test('southern and western coordinates, and impossible ones', async () => {
  assert.equal(brief(await read('dustoff 6 fly to -33.86, 151.21', ALL, SCENE)), 'HELO-1 go -33.86,151.21');
  assert.match(brief(await read('dustoff 6 fly to 95.10, 20.50', ALL, SCENE)), /isn't on the map/);
});
test('another country asks first', async () => {
  const far = createOrderReader({ refPoint: () => null, refNames: () => [], geocode: async () => ({ lat: 35.68, lon: 139.77, display: 'Tokyo, Japan' }) });
  const r = await far('engine 4 go to Tokyo', ALL, SCENE);
  assert.match(r.ask, /Tokyo, Japan, \d+ miles away/);
  assert.equal(r.choices[0].text, 'engine 4 go to 35.68000, 139.77000');
});
