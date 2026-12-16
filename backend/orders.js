// Reads a trainer's typed order in everyday words and turns it into steps the
// console can carry out. No AI service: just the units on the map, the things
// on it, the known places and a map lookup.
//
// readOrder() gives back one of
//   { steps: [{ command, label, after }] }  after = wait for this unit's earlier step
//   { ask, choices: [{ label, text }] }     text = the order again, with the choice made
//   { error }
// A spawned unit isn't on the map yet, so its command carries `ref` and later
// steps use that as their uid. Nothing is done unless the whole order is understood.

import { fold } from './area.js';

const KTS = 0.514444, MPH = 0.44704;

// ---------- what people call things ----------
const HELOS = ['helicopter', 'utility_helo', 'medevac_helo', 'attack_helo'];
const DRONES = ['uas_rotary', 'uas_fixed'];
const PLANES = ['fixed_wing', 'fighter', 'attack_air', 'bomber', 'cargo_air', 'tanker', 'isr_air', 'patrol_air'];
const AIR = [...HELOS, ...DRONES, ...PLANES];
// [words, unit types they can mean (the first is the one to create), name]. Longer phrases first.
const KINDS = [
  ['fixed[- ]wing (?:drone|uas|uav)', ['uas_fixed'], 'fixed-wing drone'],
  ['drone|uas|uav|quad ?copter|quad', DRONES, 'drone'],
  ['medevac(?: helicopter| helo| chopper)?|life ?flight|air ambulance|medical helicopter', ['medevac_helo'], 'MEDEVAC helicopter'],
  ['attack (?:helicopter|helo)|gunship|apache', ['attack_helo'], 'attack helicopter'],
  ['black ?hawk|utility (?:helicopter|helo)', ['utility_helo'], 'utility helicopter'],
  ['helicopter|helo|chopper|bird', HELOS, 'helicopter'],
  ['fighter(?: jet)?|jet', ['fighter', 'attack_air'], 'fighter'],
  ['bomber', ['bomber'], 'bomber'],
  ['cargo plane|transport plane', ['cargo_air'], 'cargo plane'],
  ['water tender|water truck|tender', ['water_tender'], 'water tender'],
  ['tanker', ['tanker', 'water_tender'], 'tanker'],
  ['airplane|plane|aircraft', PLANES, 'plane'],
  ['brush (?:truck|rig|unit)|grass rig', ['brush_truck'], 'brush truck'],
  ['ladder(?: truck)?|aerial|tower', ['fire_truck'], 'ladder truck'],
  ['fire trucks?|fire department|firefighters?|fire crew', ['fire_engine', 'fire_truck', 'water_tender', 'brush_truck'], 'fire truck'],
  ['fire engine|engine|pumper', ['fire_engine'], 'fire engine'],
  ['ambulance|medic|ems(?: unit| crew)?|paramedic', ['ambulance'], 'ambulance'],
  ['police(?: car| unit| officer)?|cop(?: car)?|officer|deput(?:y|ie)|trooper|sheriff|squad car|cruiser|patrol car', ['le_ground'], 'police unit'],
  ['(?:sar|search(?: and rescue)?|rescue) (?:team|crew)|searcher|ground team|search party|sar', ['sar_ground'], 'search team'],
  ['fire station', ['fire_station'], 'fire station'],
  ['command post|eoc', ['eoc'], 'command post'],
  ['tank|armor', ['armor'], 'tank'],
  ['infantry|soldier|troop|squad', ['infantry'], 'infantry'],
  ['engineer', ['engineer'], 'engineers'],
  ['truck|vehicle|car', ['ground_vehicle', 'utility_vehicle', 'armored_vehicle', 'fire_engine', 'fire_truck', 'water_tender', 'brush_truck', 'le_ground', 'ambulance'], 'vehicle'],
].map(([words, types, name]) => ({ re: new RegExp(`\\b(?:${words})(e?s)?\\b`, 'g'), types, name }));

// Things that happen at a place. [words, kind]
const HAPPENINGS = [
  ['wildfire|fire|blaze|smoke', 'fire'],
  ['flood ?water|flooding|flood|high water', 'flood'],
  ['wreck|crash|accident|collision|incident|emergency|outage|power lines?|downed lines?|arcing|gas leak|leak|spill|explosion|collapse|sinkhole|debris|shooting|medical call|injur(?:y|ies)|victims?|missing person|bomb threat', 'fault'],
].map(([words, kind]) => ({ words, re: new RegExp(`(?:${words})$`), kind }));
const ACRE_M2 = 4046.86;
// "40 acres", "500 feet across" -> radius in metres
function readSize(t) {
  const m = t.match(/\b(\d+(?:\.\d+)?) ?(acres?|feet|foot|ft|yards?|meters?|m|miles?|mi)\b(?: (?:wide|across))?/);
  if (!m) return null;
  const n = Number(m[1]);
  const radius = /^ac/.test(m[2]) ? Math.sqrt(n * ACRE_M2 / Math.PI) : n / 2 * (/^f/.test(m[2]) ? 0.3048 : /^y/.test(m[2]) ? 0.9144 : /^mi/.test(m[2]) ? 1609.34 : 1);
  if (!(radius >= 1 && radius <= 100000)) throw new Unclear('That size doesn\'t make sense. Try something like "40 acres" or "500 feet across".');
  return { radius: Math.round(radius), text: m[0] };
}

const CRUISE_KTS = { uas_rotary: 25, uas_fixed: 50, helicopter: 110, utility_helo: 110, medevac_helo: 120, attack_helo: 120,
  fighter: 420, attack_air: 350, bomber: 400, cargo_air: 300, tanker: 350, isr_air: 200, patrol_air: 250 };
const ORBIT_KTS = 120;   // what the console flies an orbit at

const COMPASS = { north: 0, northeast: 45, east: 90, southeast: 135, south: 180, southwest: 225, west: 270, northwest: 315 };

// ---------- words ----------
const DIGIT = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, niner: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const ORDINAL = { third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th', seventh: '7th', eighth: '8th', ninth: '9th', tenth: '10th' };
const isNumberWord = (w) => w in DIGIT || w in TEENS || w in TENS;

// "two seven zero" -> 270, "two thousand five hundred" -> 2500, "engine four" -> "engine 4"
export function numberWords(text) {
  const words = text.split(' '), out = [];
  for (let i = 0; i < words.length;) {
    if (!isNumberWord(words[i]) || words[i] === 'oh') { out.push(ORDINAL[words[i]] || words[i]); i++; continue; }
    let j = i, total = 0, part = 0, digits = '', spoken = true, scaled = false;
    for (; j < words.length; j++) {
      const w = words[j];
      if (w in DIGIT) { digits += DIGIT[w]; part += DIGIT[w]; }
      else if (w in TEENS) { spoken = false; part += TEENS[w]; }
      else if (w in TENS) { spoken = false; part += TENS[w]; }
      else if (w === 'hundred' && part) { spoken = false; scaled = true; part *= 100; }
      else if (w === 'thousand' && part) { spoken = false; scaled = true; total += part * 1000; part = 0; }
      else if (w === 'and' && scaled && isNumberWord(words[j + 1] || '')) continue;
      else break;
    }
    const lone = j === i + 1 && words[i] === 'one';
    const counts = /^(?:minutes?|mins?|seconds?|hours?|miles?|feet|foot|ft|knots?|mph|degrees?|more)$/.test(words[j] || '');
    if (lone && !counts && !(i && KINDS.some((k) => new RegExp(`(?:${k.re.source})$`).test(words[i - 1])))) out.push('one');
    else out.push(spoken ? digits : String(total + part));
    i = j;
  }
  return out.join(' ');
}

// Lower case, filler gone, numbers as digits. Keeps commas and semicolons.
export function tidy(raw) {
  let t = ` ${fold(raw)} `
    .replace(/[’‘]/g, "'").replace(/°/g, ' degrees ').replace(/&/g, ' and ').replace(/(\d),(\d{3})\b/g, '$1$2')
    .replace(/\b(north|south)[ -]+(east|west)\b/g, '$1$2')
    .replace(/\b(?:hey|ok|okay|alright|uh|um|please|thanks|thank you)\b/g, ' ')
    .replace(/\b(?:can|could|would|will) (?:you|we)\b|\b(?:go ahead and|right now|real quick|asap|immediately|for me)\b|\blet'?s\b/g, ' ')
    .replace(/\bi(?:'d| would) like\b|\bi (?:want|need)\b|\bwe (?:want|need)\b/g, ' need ')
    .replace(/\b(?:just|now)\b(?! call)/g, ' ')
    .replace(/[.!?]+(?=\s)/g, ' ; ').replace(/[^\p{L}\p{M}\p{N};,@.'\/ -]+/gu, ' ')
    .replace(/(?<=[a-z])-(?=[a-z0-9])|(?<=[0-9])-(?=[a-z])/g, ' ');
  t = t.replace(/\s*([;,])\s*/g, ' $1 ').replace(/\s+/g, ' ').trim();
  return numberWords(t)
    .replace(/\ba (?:couple|couple of)\b(?: of)?/g, '2').replace(/\ba few\b/g, '3').replace(/\bhalf an hour\b/g, '30 minutes').replace(/\bhalf a mile\b/g, '0.5 miles').replace(/\ba (mile|block)\b/g, '1 $1')
    .replace(/\ban? (minute|hour|thousand|hundred)\b/g, (_, w) => (w === 'thousand' ? '1000' : w === 'hundred' ? '100' : `1 ${w}`))
    .replace(/^[\s;,]+|[\s;,]+$/g, '').replace(/\s+/g, ' ');
}

const tight = (s) => numberWords(String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).replace(/ /g, '');
const lettersOf = (s) => s.replace(/\d/g, ''), digitsOf = (s) => s.replace(/\D/g, '');

export function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}
// A typo, not a different word. Numbers must always be exactly right.
function closeEnough(a, b) {
  if (digitsOf(a) !== digitsOf(b)) return false;
  const x = lettersOf(a), y = lettersOf(b), n = Math.min(x.length, y.length);
  return n >= 4 && editDistance(x, y) <= (n >= 8 ? 2 : 1);
}

const metres = (a, b) => {
  const r = Math.PI / 180, k = Math.cos((a.lat + b.lat) / 2 * r);
  return Math.hypot((a.lat - b.lat) * 111320, (((a.lon - b.lon + 540) % 360 + 360) % 360 - 180) * 111320 * k);
};
const offset = (lat, lon, east, north) => [lat + north / 111320, lon + east / (111320 * Math.cos(lat * Math.PI / 180))];
const isAir = (u) => AIR.includes(u.type);
const isPlane = (u) => PLANES.includes(u.type) || u.type === 'uas_fixed';

class Unclear extends Error {
  constructor(message, choices) { super(message); this.choices = choices; }
}

// ---------- which unit ----------
const DETERMINER = /(?:\b(?:all(?: of)?|both(?: of)?|every|each|the|that|this|those|these|my|our|other|nearest|closest|an?)\s+)+$/;

// Every unit named in `text`, in order: [{ start, end, units, name, nearest }].
function mentions(text, units) {
  const found = [];
  const words = [...text.matchAll(/[a-z0-9.']+/g)];
  for (let i = 0; i < words.length; i++) {
    let best = null;
    for (let n = Math.min(4, words.length - i); n >= 1; n--) {
      const last = words[i + n - 1], start = words[i].index, end = last.index + last[0].length;
      if (/[;,]/.test(text.slice(start, end))) continue;
      const said = text.slice(start, end).replace(/[^a-z0-9]/g, '');
      const exact = units.filter((u) => tight(u.callsign) === said || tight(u.uid) === said);
      const close = exact.length ? exact : units.filter((u) => closeEnough(tight(u.callsign), said));
      if (close.length) { best = { start, end, units: close, name: said, exact: !!exact.length }; break; }
    }
    // "dustoff" for DUSTOFF 6, when nothing else starts that way
    if (!best && /^[a-z]{4,}$/.test(words[i][0]) && !KINDS.some((k) => new RegExp(`^(?:${k.re.source})$`).test(words[i][0]))) {
      const starts = units.filter((u) => lettersOf(tight(u.callsign)) === words[i][0]);
      if (starts.length) best = { start: words[i].index, end: words[i].index + words[i][0].length, units: starts, name: words[i][0] };
    }
    if (best) { found.push(best); while (i + 1 < words.length && words[i + 1].index < best.end) i++; }
  }
  const taken = (s, e) => found.some((f) => s < f.end && e > f.start);
  for (const kind of KINDS) {
    for (const m of text.matchAll(kind.re)) {
      let start = m.index;
      const end = m.index + m[0].length;
      if (taken(start, end)) continue;
      const numbered = text.slice(end).match(/^ (\d+)\b(?!\.\d)(?! (?:minutes?|seconds?|feet|foot|ft|yards?|met(?:er|re)s?|m|km|kilometers?|knots?|kts?|mph|miles?|mi|blocks?|degrees?)\b)/);
      if (numbered) throw new Unclear(`There is no ${kind.name} ${numbered[1]} on the map.`);
      const det = text.slice(0, start).match(DETERMINER);
      if (det) start -= det[0].length;
      const pool = units.filter((u) => kind.types.includes(u.type));
      found.push({ start, end, name: kind.name, kind, pool, determiner: det ? det[0].trim() : '',
        all: !!m[1] || /\b(?:all|both|every|each)\b/.test(det ? det[0] : ''), nearest: /nearest|closest/.test(det ? det[0] : '') });
    }
  }
  const everyone = text.match(/\b(?:everyone|everybody|all (?:the )?units|all of them|every unit)\b/);
  if (everyone && !taken(everyone.index, everyone.index + everyone[0].length)) {
    found.push({ start: everyone.index, end: everyone.index + everyone[0].length, units: units.slice(), name: 'everyone', all: true });
  }
  return found.sort((a, b) => a.start - b.start);
}

// ---------- splitting an order into parts ----------
const VERB = '(?:go|goes|going|get|send|move|drive|fly|head|proceed|respond|roll|dispatch|run|take|bring|come|return|rtb|turn|climb|descend|drop|raise|lower|orbit|circle|loop|loiter|hold|hover|stay|stop|wait|park|keep|watch|search|sweep|check|look|follow|join|help|assist|back up|meet|cancel|clear|remove|delete|put|place|add|spawn|launch|give|need|rename|mark|declare|lose|restore|land|have|tell|let|ask|maintain|level|start|set|light|grow|shrink|spread|extinguish|report|there\'s|there is)';
const THEN = /\s*(?:[;,]\s*)?(?:\band\s+)?\b(?:then|after that|afterwards|(?:once|when|after|as soon as) (?:it|he|she|they|that)(?:'s|'re| is| are| gets?| has)? (?:there|done|arrived?|arrives?|finished|finishes|gets? there|complete))\b\s*,?\s*/g;

function splitOrder(text, units) {
  const parts = [];
  let first = true;
  text = text.replace(/\b((?:heading|to|left|right|by|at|up|down) \d+|degrees|feet|ft|left|right|north|south|east|west) (?=(?:climb|descend|turn|orbit|circle)\b)/g, '$1 , ');   // "heading 360 climb to 2000"
  for (const chunk of text.split(THEN)) {
    let rest = chunk.replace(/^[\s;,]+|[\s;,]+$/g, ''), then = !first;
    if (!rest) continue;
    first = false;
    for (;;) {
      let cut = null;
      for (const m of rest.matchAll(/\s*(?:[;,]\s*(?:and\s+)?|\band\s+)/g)) {
        const tail = rest.slice(m.index + m[0].length);
        const named = mentions(tail, units).find((x) => x.start === 0);
        const next = named ? tail.slice(named.end) : tail;
        if (m.index && (new RegExp(`^${VERB}\\b`).test(tail) || (named && ((new RegExp(`^ (?:${VERB}|says?)\\b`).test(next) && new RegExp(`\\b${VERB}\\b`).test(rest.slice(0, m.index)))
          || (/^ (?:to|over|at|home|back)\b/.test(next) && /\b(?:to|over|at|home|back)\b/.test(rest.slice(0, m.index))))))) { cut = [m.index, tail]; break; }
      }
      parts.push({ text: (cut ? rest.slice(0, cut[0]) : rest).trim(), then });
      if (!cut) break;
      rest = cut[1]; then = false;
    }
  }
  return parts;
}

// ---------- headings ----------
// "turn left 270", "heading 090", "turn right 30 degrees", "head north".
// `h` is already tidied. Returns params, or null if it isn't a heading order.
export function readHeading(h) {
  const said = h.match(/\b(?:turn|come|bank|break|go|heading|hdg)\s+(?:\w+\s+)?(left|right)\b|\b(left|right) turn\b/);
  const turn = said ? said[1] || said[2] : null;
  const p = {};
  let m;
  if ((m = h.match(/\b(?:heading|hdg|course|vector)\s+(?:of |to |is )?(\d{1,3})\b/))) {
    p.headingTo = Number(m[1]);
  } else if ((m = h.match(/\b(?:turn|come|bank|break)\s+(?:to the )?(?:left|right)\s+(by\s+)?(to\s+)?(\d{1,3})\b(\s*deg(?:rees?)?\b)?/))) {
    // "left 270" and "left 090" are headings; "left 30", "left 30 degrees" and "left by 90" are amounts
    const n = Number(m[3]);
    p[m[1] || (!m[2] && ((m[4] && n <= 180) || m[3].length < 3)) ? 'headingBy' : 'headingTo'] = n;
  } else if ((m = h.match(/\b(?:turn|come|bank|break)\s+(\d{1,3})\s*(?:deg(?:rees?)?\s+)?(?:to the )?(left|right)\b/))) {
    p.headingBy = Number(m[1]); p.headingTurn = m[2];
  } else if ((m = h.match(/\bturn\s+to\s+(\d{1,3})\b/))) {
    p.headingTo = Number(m[1]);
  } else if ((m = h.match(/\b(?:fly|head|heading|go|turn|proceed|course|left|right|take|send|move)\s+(?:to the |to |due |off |out )?(north|south|east|west|northeast|northwest|southeast|southwest)(?:bound)?$/))) {
    p.headingTo = COMPASS[m[1]];
  } else if (/\b(?:turn around|reverse course|turn back)\b/.test(h)) {
    p.headingBy = 180; p.headingTurn = turn || 'right';
  } else if ((m = h.match(/\b(?:turn|go)\s+(left|right)$/))) {
    p.headingBy = 90; p.headingTurn = m[1];
  } else return null;
  if (turn && !p.headingTurn) p.headingTurn = turn;
  const n = p.headingTo ?? p.headingBy;
  if (n > 360) throw new Unclear(`${n} isn't a heading. Headings run from 0 to 360.`);
  return p;
}

// ---------- the reader ----------
// refPoint(name) -> [lat, lon] | null ; refNames() = their names ; geocode(text, near) -> { lat, lon, display } | null
export function createOrderReader({ refPoint, refNames, geocode }) {
  return async function readOrder(raw, liveUnits, scene = {}) {
    const order = String(raw || '').normalize('NFC').trim();
    const towns = refNames().map((name) => ({ name, at: refPoint(name) })).filter((x) => x.at);
    const center = scene.center || null;
    const units = liveUnits.map((u) => ({ ...u }));
    const steps = [];
    const things = (scene.things || []).map((x) => ({ ...x }));
    let current = units.filter((u) => (scene.last || []).includes(u.uid)), lastPlace = null, created = 0;
    let lastThing = things.find((x) => x.id === scene.lastThing) || null;

    // Ask, offering the same order with the vague words swapped for each choice.
    const askWhich = (question, phrase, options) => {
      const at = fold(order).indexOf(fold(phrase));
      const choices = options.slice(0, 6).map((o) => ({ label: o,
        text: at >= 0 ? order.slice(0, at) + o + order.slice(at + phrase.length) : `${o} ${order}` }));
      throw new Unclear(question, choices);
    };

    // Everything on the map that a name like "the grass fire" could mean.
    const matchThings = (bare) => {
      const byName = things.filter((x) => {
        const label = ` ${String(x.label || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
        return bare.split(' ').every((w) => label.includes(` ${w} `));
      });
      // "the wreck" is the one called that; plain "the fire" is any of them
      if (byName.length && !/^(?:fire|flood|incident)$/.test(bare)) return byName;
      return things.filter((x) => byName.includes(x)
        || (x.kind === 'fire' && /^(?:(?:brush|grass|vegetation) )?(?:fire|flames|smoke|blaze)$/.test(bare))
        || (x.kind === 'flood' && /^(?:flood|flooding|flood water|high water)$/.test(bare))
        || (x.kind === 'fault' && /^(?:power lines?|downed lines?|outage|arcing|incident|accident|wreck|crash|emergency|call|scene)$/.test(bare)));
    };
    const named = (x) => x.label || `the ${x.kind === 'fault' ? 'incident' : x.kind}`;
    // The one thing meant, or null if the words aren't about one.
    function oneThing(said) {
      const bare = said.replace(/^(?:the|that|this|a|an)\s+/, '').trim();
      if (/^(?:it|that|this)$/.test(said.trim())) return lastThing;
      const found = bare ? matchThings(bare) : [];
      if (found.length > 1) askWhich(`Which one?`, bare, found.map(named));
      return found[0] || null;
    }

    // Fires, floods and incidents: start, grow, put out. True if the order was about one.
    async function readHappening(t, then) {
      let m, rest = t, growS = null;
      const push = (command, label) => {
        const waiter = then && current[0];         // "... then put it out" waits for the unit that went there
        steps.push({ command: { ...command, ...(waiter ? { uid: waiter.uid } : {}) }, label, after: !!waiter });
      };

      // put out / clear
      m = rest.match(/^(.*?)\s*\b(?:(put out|extinguish|douse|knock down)\s+(.+)|put\s+(.+?)\s+out)$/);
      if (m) {
        const who = m[1].replace(/\s+(?:to|go|and|go and)$/, ''), target = m[3] || m[4];
        if (who && mentions(who, units).length) {
          if (!/^(?:it|that)$/.test(target) && !oneThing(target)) throw new Unclear(`There's no ${target.replace(/^the /, '')} on the map.`);
          const thing = oneThing(target);
          if (!thing) throw new Unclear('Put out what? Name the fire.');
          lastPlace = { lat: thing.lat, lon: thing.lon, name: named(thing) };
          await readPart({ text: `${who} go to there`, then });
          lastThing = thing;
          return readHappening('put out it', true);
        }
      }
      const explicit = !!m;
      const gone = explicit ? m[3] || m[4]
        : ((m = rest.match(/^(?:clear|remove|delete|get rid of|cancel|end)\s+(.+)$/)) || (m = rest.match(/^(.+?)(?: is|'s) (?:out|cleared?|over|gone)$/))) && m[1];
      if (gone) {
        const every = gone.match(/^(?:all(?: of)?(?: the)?|every|both) (\w+?)s?$/);
        if (every) {
          const kind = HAPPENINGS.find((k) => k.re.test(every[1]));
          const all = kind ? things.filter((x) => x.kind === kind.kind) : [];
          if (all.length) { for (const x of all) push({ action: 'hazard', id: x.id, remove: true }, `clear ${named(x)}`); return true; }
        }
        const x = explicit || !mentions(gone, units).length ? oneThing(gone) : null;
        // "clear it" after ordering a unit is about the unit
        if (x && !(gone === 'it' && !explicit && current.length)) {
          push({ action: 'hazard', id: x.id, remove: true }, `${x.kind === 'fire' ? 'put out' : 'clear'} ${named(x)}`);
          things.splice(things.indexOf(x), 1);
          return true;
        }
        if (explicit) throw new Unclear(`There's no ${gone.replace(/^the /, '')} on the map.`);
      }

      m = rest.match(/\s*\b(?:over|in|within) (?:about |the next )?(\d+) (second|sec|minute|min|hour)s?\b/);
      if (m) { growS = Number(m[1]) * ({ s: 1, m: 60, h: 3600 })[m[2][0]]; rest = (rest.slice(0, m.index) + rest.slice(m.index + m[0].length)).trim(); }

      // grow / shrink
      m = rest.match(/^(?:(?:have|let|make)\s+)?(.*?)\s*\b(grows?|growing|spreads?|expands?|shrinks?|bigger|larger|smaller|doubles?|triples?)\b\s*(.*)$/);
      if (m) {
        const size = readSize(m[3]);
        const said = (m[1] || m[3].replace(/\s*\b(?:to|by)\b.*$/, '')).replace(/\s+(?:is|get|gets)$/, '').trim();
        const x = oneThing(said || 'it');
        if (x) {
          if (x.kind === 'fault') throw new Unclear(`${named(x)} is a single spot, so it has no size.`);
          const radius = size ? size.radius : Math.round(x.radius * (/^(?:shrink|smaller)/.test(m[2]) ? 0.5 : /^triple/.test(m[2]) ? 3 : 2));
          if (growS == null) growS = 300;
          x.radius = radius;
          push({ action: 'hazard', id: x.id, radius, growMs: growS * 1000 }, `${named(x)} to ${acres(radius)} over ${timeText(growS)}`);
          lastThing = x;
          return true;
        }
        if (HAPPENINGS.some((k) => k.re.test(said))) throw new Unclear(`There's no ${said.replace(/^the /, '')} on the map.`);
      }

      // start one
      const words = HAPPENINGS.map((k) => k.words).join('|');
      m = rest.match(new RegExp(`^(?:(?:start|set|light|add|put|place|create|make|drop|mark|report|simulate|spawn|need|there is|there's|there are)\\s+)?(?:(?:an?|another|some|the|new)\\s+)*((?:[a-z0-9.]+ ){0,5}?(?:${words}))(?:\\s+(?:with|that is|covering)\\s+(\\d\\S* \\w+(?: across| wide)?))?(?:\\s+(?:at|near|in|on|by|around|outside|along)\\s+|\\s+(?=\\d+(?:\\.\\d+)? (?:miles?|blocks?|feet|ft|yards?|meters?) (?:north|south|east|west)))(.+)$`));
      if (!m) return false;
      const size = readSize(m[1]) || (m[2] && readSize(m[2]));
      const what = (size ? m[1].replace(size.text, '') : m[1]).replace(/\b(?:big|small|large|huge|of)\b/g, ' ').replace(/\s+/g, ' ').trim();
      // "put a drone over the fire near ..." is about the drone
      if (/\b(?:at|near|in|on|by|over|to|the|from|around|above|a|an)\b/.test(what) || mentions(what, units).length || KINDS.some((k) => what.match(k.re))) return false;
      const { kind } = HAPPENINGS.find((k) => k.re.test(what));
      const place = await findPlace(m[3], []);
      if (place.home) throw new Unclear('Where? Add a place or a street corner.');
      const generic = /^(?:fire|flood|flooding|incident)$/.test(what);
      const x = { id: `new-${++created}`, kind, lat: place.lat, lon: place.lon, label: generic ? '' : what[0].toUpperCase() + what.slice(1), radius: size ? size.radius : kind === 'flood' ? 150 : 15 };
      push({ action: 'hazard-add', ref: x.id, kind, lat: x.lat, lon: x.lon, ...(x.label ? { label: x.label } : {}), ...(kind === 'fault' ? {} : { radius: growS ? (kind === 'flood' ? 150 : 15) : x.radius }) }, `${x.label || `new ${what}`} at ${place.name}`);
      if (growS && kind !== 'fault') push({ action: 'hazard', id: x.id, radius: size ? x.radius : x.radius * 2, growMs: growS * 1000 }, `growing over ${timeText(growS)}`);
      things.push(x);
      lastThing = x; lastPlace = { lat: x.lat, lon: x.lon, name: x.label || `the ${what}` };
      return true;
    }

    async function findPlace(said, self) {
      let t = said.replace(/^(?:(?:go|over|up|down|out|back|right|all the way|the location of|where|to|at|near|by|around|above)\s+)+/, '').replace(/[\s;,]+$/, '').trim();
      const bare = t.replace(/^(?:the|that|this|a|an)\s+/, '').replace(/ (?:is|are)(?: at)?$/, '');
      if (!bare) throw new Unclear('Where to? Add a place, a street corner or another unit.');
      const coord = t.match(/(-?\d{1,2}\.\d+)[ ,]+(-?\d{1,3}\.\d+)/);
      if (coord && (Math.abs(coord[1]) > 90 || Math.abs(coord[2]) > 180)) throw new Unclear(`${coord[1]}, ${coord[2]} isn't on the map. Latitude comes first.`);
      if (coord) return { lat: Number(coord[1]), lon: Number(coord[2]), name: `${coord[1]}, ${coord[2]}` };
      if (/^(?:home|base|station|start|starting point|it started|it came from|launch(?: point)?|lz)$/.test(bare)) return { home: true, name: 'home' };
      if (/^(?:here|middle of the map|center of the map|this area|map)$/.test(bare)) {
        if (!center) throw new Unclear('Name a place: I can\'t tell where "here" is.');
        return { ...center, name: 'the middle of the map' };
      }
      if (/^(?:there|same place|same spot|it)$/.test(bare) && lastPlace) return lastPlace;

      const away = bare.match(/^(\d+(?:\.\d+)?) ?(feet|foot|ft|yards?|meters?|m|km|kilometers?|miles?|mi|blocks?) (?:to the |due )?(north|south|east|west|northeast|northwest|southeast|southwest) of (.+)$/);
      if (away) {
        const from = await findPlace(away[4], self);
        if (from.home) throw new Unclear('Away from where? Name a place.');
        const way = COMPASS[away[3]] * Math.PI / 180, d = Number(away[1]) * unitMetres(away[2]);
        const [lat, lon] = offset(from.lat, from.lon, d * Math.sin(way), d * Math.cos(way));
        return { lat, lon, name: `${away[1]} ${away[2]} ${away[3]} of ${from.name}` };
      }
      if (/^(?:of )?(?:there|here|it|somewhere|anywhere|away|left|right|side|way|area)$/.test(bare)) throw new Unclear(`Where is "${said.trim().replace(/^the /, '')}"? Name a place, a street corner, another unit, or a distance like "half a mile north".`);

      // another unit
      const who = mentions(bare, units.filter((u) => !self.includes(u))).find((m) => m.start === 0 && m.end === bare.length);
      if (who) {
        const pool = who.units || who.pool;
        if (pool.length === 1) return { lat: pool[0].lat, lon: pool[0].lon, name: pool[0].callsign };
        if (pool.length > 1) askWhich(`Which ${who.name}?`, bare, pool.map((u) => u.callsign));
      }
      // something happening on the map
      const near = matchThings(bare);
      if (near.length) {
        if (self[0]) near.sort((a, b) => metres(a, self[0]) - metres(b, self[0]));
        lastThing = near[0];
        return { lat: near[0].lat, lon: near[0].lon, name: named(near[0]) };
      }
      if (/^(?:fire|flood|incident|accident|scene|call|emergency)$/.test(bare)) throw new Unclear(`There's no ${bare} on the map yet. Name a place instead.`);

      // a known place, spelled right or nearly
      const known = refPoint(bare);
      if (known) return { lat: known[0], lon: known[1], name: towns.find((x) => x.at[0] === known[0] && x.at[1] === known[1]).name };
      const typo = towns.find((x) => closeEnough(tight(x.name), tight(bare)));
      if (typo) return { lat: typo.at[0], lon: typo.at[1], name: typo.name };

      // the map lookup, near where the action is unless a town was named
      const at = self[0] || center, from = at && { lat: at.lat, lon: at.lon };
      let hit = null;
      try {
        hit = await geocode(bare, from);
        if (!hit && /\blake$/.test(bare)) hit = await geocode(bare.replace(/lake$/, 'reservoir'), from);   // how the map names most big lakes
      } catch { throw new Unclear('The map lookup isn\'t answering. Try again, or use "lat, lon" or another unit\'s name.'); }
      if (!hit) throw new Unclear(`I couldn't find "${bare}" on the map. Try a street corner, an address or a town.`);
      const name = String(hit.display || bare).split(/, | — /).slice(0, 2).join(', ');
      // The lookup always finds something. Far away by another name, or very far: ask first.
      const gap = from ? metres(hit, from) : 0;
      if (gap > 300000 || (gap > 80000 && !bare.split(/[^\p{L}\p{M}\p{N}]+/u).some((w) => w.length > 3 && fold(name).includes(w)))) {
        const i = fold(order).indexOf(bare);
        if (i < 0) throw new Unclear(`I couldn't find "${bare}" nearby. Add the town.`);
        throw new Unclear(`The closest match for "${bare}" is ${name}, ${Math.round(metres(hit, from) / 1609.34)} miles away. Go there?`,
          [{ label: 'Yes', text: `${order.slice(0, i)}${hit.lat.toFixed(5)}, ${hit.lon.toFixed(5)}${order.slice(i + bare.length)}` }]);
      }
      return { lat: hit.lat, lon: hit.lon, name };
    }

    const add = (u, command, label, after, movement) => {
      // An orbit never ends by itself: fly the time asked for, or one lap, before moving on.
      const lap = after && command.action !== 'wait' && u.moving && u.moving.lap;
      if (lap) { u.moving = {}; add(u, { action: 'wait', seconds: lap }, `stay ${timeText(lap)}`, true); }
      // "lost link and goes silent" is one event, not two
      if (command.action === 'link' && !after) for (let i = steps.length; i--;) if (steps[i].command.uid === u.uid && steps[i].command.action === 'link') steps.splice(i, 1);
      steps.push({ command: { uid: u.uid, ...command }, label, after: !!after });
      if (movement) u.moving = movement;
    };

    async function readPart(part) {
      let t = part.text;
      const then = part.then;

      // --- details that can ride along with any order ---
      let speed = null, seconds = null, alt = null, radius = null, m;
      const take = (re, use) => { m = t.match(re); if (m) { use(m); t = `${t.slice(0, m.index)} ${t.slice(m.index + m[0].length)}`.replace(/\s+/g, ' ').trim(); } };
      take(/\b(?:at |doing |going )?(\d{1,3}) ?(knots?|kts?|mph|miles (?:an|per) hour)\b/, (x) => { speed = Number(x[1]) * (/^k/.test(x[2]) ? KTS : MPH); });
      take(/(?:\bfor (?:about |around )?|(?<=\b(?:wait|hold|stay|hover|circle|loiter|orbit) (?:there |here |about )?))(\d{1,4}) (second|sec|minute|min|hour)s?\b/, (x) => { seconds = Number(x[1]) * ({ s: 1, m: 60, h: 3600 })[x[2][0]]; });
      take(/\b(?:(?:with )?(?:a )?radius (?:of )?)?(\d+(?:\.\d+)?) ?(meters?|m|kilometers?|km|miles?|mi|feet|ft)(?: wide)? (?:circles?|orbits?|radius)\b|\bradius (?:of )?(\d+(?:\.\d+)?) ?(meters?|m|kilometers?|km|miles?|mi|feet|ft)?\b/, (x) => {
        const unit = x[2] || x[4] || 'm';
        radius = Number(x[1] || x[3]) * (/^k/.test(unit) ? 1000 : /^mi/.test(unit) ? 1609.34 : /^f/.test(unit) ? 0.3048 : 1);
      });

      if (/\b(?:orbit|circle|loiter)\b/.test(t)) {
        take(/\b(?:at|of) (\d+(?:\.\d+)?) ?(meters?|m|kilometers?|km|miles?|mi)$/, (x) => { radius = Number(x[1]) * (/^k/.test(x[2]) ? 1000 : /^mi/.test(x[2]) ? 1609.34 : 1); });
        if (speed && Math.abs(speed / KTS - ORBIT_KTS) > 5) throw new Unclear(`Circles are always flown at ${ORBIT_KTS} knots. Leave the speed out.`);
      }

      // --- fires, floods, incidents ---
      if (await readHappening(t, then)) return;

      // --- a brand-new unit ---
      const spawn = t.match(/^(?:add|spawn|create|put|place|drop|launch|give me|get me|get|need|bring in|send in|send|set up|start)\s+(?:(an?|another|one|one more|some|\d+)(?: more)?\s+)(.*)$/);
      if (spawn) {
        let what = spawn[2], affiliation = 'friend', callsign = null;
        what = what.replace(/^(?:new|extra|more)\s+/, '');
        const side = what.match(/^(enemy|hostile|friendly|neutral|civilian|unknown|unidentified)\s+/);
        if (side) { affiliation = /enemy|host/.test(side[1]) ? 'hostile' : /neut|civ/.test(side[1]) ? 'neutral' : /unk|unid/.test(side[1]) ? 'unknown' : 'friend'; what = what.slice(side[0].length); }
        const label = what.match(/\s*\b(?:called|named|callsign)\s+([a-z0-9]+(?: \d+)?)/);
        if (label) { callsign = label[1].toUpperCase(); what = what.replace(label[0], ''); }
        const kind = KINDS.find((k) => new RegExp(`^(?:${k.re.source})`).test(what));
        if (kind) {
          const where = what.replace(new RegExp(`^(?:${kind.re.source})`), '').trim();
          const place = where ? await findPlace(where.replace(/^(?:on|in|over|from|into|onto)\s+/, ''), []) : center && { ...center, name: 'the middle of the map' };
          if (!place || place.home) throw new Unclear(`Where should the ${kind.name} go? Add a place or a street corner.`);
          const count = /^\d+$/.test(spawn[1]) ? Number(spawn[1]) : spawn[1] === 'some' ? 2 : 1;
          if (count < 1 || count > 10) throw new Unclear('I can add up to 10 units at a time.');
          current = [];
          for (let i = 0; i < count; i++) {
            const [lat, lon] = offset(place.lat, place.lon, (i % 5) * 60, Math.floor(i / 5) * 60);
            const u = { uid: `new-${++created}`, callsign: callsign ? (count > 1 ? `${callsign} ${i + 1}` : callsign) : `the new ${kind.name}`, type: kind.types[0], alt: 0, lat, lon, home: [lat, lon] };
            steps.push({ command: { action: 'spawn', ref: u.uid, type: u.type, affiliation, lat, lon, ...(callsign ? { callsign: u.callsign } : {}) }, label: `add ${kind.name} at ${place.name}`, after: false });
            units.push(u); current.push(u);
          }
          lastPlace = place;
          return;
        }
      }

      // --- who is it for ---
      // "watch patrol 2 with the drone" -> "the drone watch patrol 2"
      const using = t.match(/^(.*?) (?:with|using) (.+)$/);
      if (using && !/\b(?:meet|meet up|link up|stay)$/.test(using[1])) {
        const tool = mentions(using[2], units).find((x) => x.start === 0 && x.end === using[2].length);
        if (tool) t = `${using[2]} ${using[1]}`;
      }
      const all = mentions(t, units);
      const cutoff = t.search(/\b(?:to|toward|towards|over|at|near|by|around|above|help|assist|join|follow|meet|back up|with|check on|circle|orbit|watch)\s/);
      let who = all.filter((x) => cutoff < 0 || x.start < cutoff);
      // "circle the drone over X" / "orbit engine 4": the only unit named is the target, if we know who is flying
      if (!who.length && all.length && !current.length && units.length > 1 && !/\b(?:circle|orbit|watch|help|join|follow|meet)\b/.test(t)) who = all.slice(0, 1);
      // only a run of names joined by "and" or commas belongs to the subject
      for (let i = 1; i < who.length; i++) if (!/^[\s,]*(?:and)?[\s,]*$/.test(t.slice(who[i - 1].end, who[i].start))) { who = who.slice(0, i); break; }

      let nearest = null, body = t, subject = [];
      if (who.length) {
        for (const w of who) {
          if (w.units) {
            if (w.units.length > 1 && !w.all) askWhich('Which one?', t.slice(w.start, w.end), w.units.map((u) => u.callsign));
            subject.push(...w.units);
          } else if (!w.pool.length) throw new Unclear(`There is no ${w.name} on the map yet.`);
          else if (w.all || w.pool.length === 1) subject.push(...w.pool);
          else if (w.nearest) { nearest = w.pool; subject.push(w.pool[0]); }
          else {
            const same = current.filter((u) => w.pool.includes(u) && !/other/.test(w.determiner));
            const others = /other/.test(w.determiner) ? w.pool.filter((u) => !current.includes(u)) : [];
            if (same.length === 1) subject.push(same[0]);
            else if (others.length === 1) subject.push(others[0]);
            else askWhich(`Which ${w.name}?`, t.slice(w.start, w.end), w.pool.map((u) => u.callsign));
          }
        }
        body = `${t.slice(0, who[0].start)} ${t.slice(who[who.length - 1].end)}`;
      } else subject = current.length ? current : units.length === 1 ? units.slice() : [];
      subject = [...new Set(subject)];
      body = body.replace(/\b(?:it|him|her|them|that one)\b/, ' ').replace(/^\s*(?:have|tell|let|ask|get|make|need|i need)\s+(?:to\s+)?(?=\S)/, (x) => (new RegExp(`^(?:${VERB}|up|down|left|right|higher|lower)\\b`).test(body.slice(x.length).trim()) ? '' : x))
        .replace(/\s+/g, ' ').trim();
      if (!subject.length) {
        if (!units.length) throw new Unclear('There are no live units yet. Try "add a fire engine at 9th and Main".');
        throw new Unclear(`Who is that for? Start with a unit, like "${units[0].callsign} ${t.slice(0, 40)}".`,
          units.slice(0, 6).map((u) => ({ label: u.callsign, text: `${u.callsign} ${order}` })));
      }
      const each = (fn) => { for (const u of subject) fn(u); current = subject; };
      const fliers = (what) => { const g = subject.find((u) => !isAir(u)); if (g) throw new Unclear(`${g.callsign} is on the ground, so it can't ${what}.`); };
      // "then", or a second movement in the same breath, waits for the first
      const waits = (u) => then || (!!u.moving && steps.some((s) => s.command.uid === u.uid));
      const move = (u, command, label) => {
        const after = waits(u);
        add(u, command, label, after, {});
        if (alt != null && isAir(u)) add(u, { action: 'altitude', alt }, `altitude ${alt} ft`, after);
        if (seconds) u.moving = { lap: seconds };
      };

      // --- lost link, alerts, housekeeping ---
      const link = '(?:link|contact|comms?|signal|radio(?: contact)?)';
      if (new RegExp(`\\b(?:restore|regain|get back|fix|reestablish)\\b.*\\b${link}\\b|\\b${link}\\b.*\\b(?:restored|back|regained)\\b|\\bback in contact\\b`).test(body)) return each((u) => add(u, { action: 'link', state: 'restored' }, 'back in contact', then));
      if (new RegExp(`\\b(?:lost|lose|loses|losing|loss of|cut|kill|drops?)\\b(?: the| its| their| all)? ${link}\\b|\\b(?:goes|go) (?:silent|dark)\\b`).test(body)) {
        return each((u) => {
          const drone = DRONES.includes(u.type);
          const behavior = !drone || /\b(?:silent|dark|disappears?)\b/.test(body) ? 'silent' : seconds || /\b(?:hold|loiter|wait|hover)s?\b/.test(body) ? 'hold' : 'home';
          add(u, { action: 'link', state: 'lost', behavior, ...(behavior === 'hold' ? { holdS: Math.min(3600, seconds || 60) } : {}) }, drone ? 'lost link' : 'lost contact', then);
        });
      }
      if (/\b(?:911|mayday|emergency|alert|sos|panic button|rings? the bell|in contact|officer down|firefighter down)\b/.test(body) && !/\b(?:go|move|drive|head|fly|respond|send|to the)\b/.test(body)) {
        if (/\b(?:cancel|clear|end|stop|drop|no more|turn off)s?\b/.test(body)) return each((u) => add(u, { action: 'alert', state: 'cancel' }, 'cancel the alert', then));
        const kind = /\bbell\b/.test(body) ? 'bell' : /\bin contact\b/.test(body) ? 'contact' : '911';
        return each((u) => add(u, { action: 'alert', state: 'on', kind }, 'send an alert', then));
      }
      if (/\b(?:remove|delete|despawn|get rid of|take off the map|off the map|off the board)\b/.test(body)) return each((u) => add(u, { action: 'remove' }, 'leave the map', then));
      if ((m = body.match(/\b(?:rename|call ?sign|call|change (?:the )?name)\b.*?\b(?:to|as|is)?\s*([a-z0-9]+(?: \d+)?)$/)) && /\b(?:rename|call ?sign|change|^call)\b/.test(body)) {
        if (subject.length > 1) throw new Unclear('Rename one unit at a time.');
        return each((u) => add(u, { action: 'callsign', callsign: m[1].toUpperCase().slice(0, 20) }, `callsign ${m[1].toUpperCase()}`, then));
      }
      if ((m = body.match(/\b(?:mark|make|declare|flip|set|change|treat|is|as|turn)\b.*\b(hostile|enemy|friendly|friend|neutral|civilian|unknown)\b/))) {
        const affiliation = /host|enem/.test(m[1]) ? 'hostile' : /friend/.test(m[1]) ? 'friend' : /neut|civ/.test(m[1]) ? 'neutral' : 'unknown';
        return each((u) => add(u, { action: 'affiliation', affiliation }, `mark ${affiliation}`, then));
      }

      // --- a short move: "half a mile north", "500 feet to the east" ---
      m = body.match(/\b(\d+(?:\.\d+)?) ?(feet|foot|ft|yards?|meters?|m|km|kilometers?|miles?|mi|blocks?) (?:to the |due )?(north|south|east|west|northeast|northwest|southeast|southwest)\b(?: of (.+))?/);
      if (m) {
        const unit = m[2], dist = Number(m[1]) * unitMetres(unit);
        const way = COMPASS[m[3]] * Math.PI / 180, from = m[4] ? await findPlace(m[4], subject) : null;
        const name = `${m[1]} ${unit} ${m[3]}${from ? ` of ${from.name}` : ''}`;
        return each((u) => {
          const base = from ? atHome(u, from) : u;
          const [lat, lon] = offset(base.lat, base.lon, dist * Math.sin(way), dist * Math.cos(way));
          move(u, { action: 'mode', mode: 'inbound', ...(speed && !isAir(u) ? { speed } : {}), params: { inboundEnd: [lat, lon], inboundT: 0, inboundSpeed: (isAir(u) && speed) || cruise(u) } }, `go ${name}`);
          [u.lat, u.lon] = [lat, lon];
        });
      }

      // --- height ---
      const feet = '(\\d{2,5})(?: ?(?:feet|ft|foot))?(?= *(?:$|and\\b))';
      const up = /\b(?:climb|ascend|raise|gain|higher|up)\b/.test(body), down = /\b(?:descend|lower|drop|lose|down)\b/.test(body);
      if ((m = body.match(new RegExp(`\\b(?:climb|descend|up|down|raise|lower|drop|altitude|level(?: off)?|maintain|set|height)\\b.*?\\b(?:to|at|of)\\s+${feet}`)))
        || (m = body.match(new RegExp(`\\b(?:altitude|maintain)\\s+${feet}`)))) {
        fliers('change height');
        return each((u) => add(u, { action: 'altitude', alt: Number(m[1]) }, `altitude ${Number(m[1])} ft`, then));
      }
      if ((up || down) && !/\bto\b|\bat\b/.test(body)) {
        m = body.match(new RegExp(`\\b(?:by )?${feet}`));
        if (m || /^(?:(?:go|come|fly|get|take|bring|climb|descend|raise|lower|drop|a|bit|little|up|down|higher|some)\s*)+$/.test(body)) {
          fliers('change height');
          return each((u) => {
            const by = m ? Number(m[1]) : DRONES.includes(u.type) ? 100 : 500;
            const to = Math.max(0, Math.min(60000, Math.round(u.alt + (up ? by : -by))));
            u.alt = to;
            add(u, { action: 'altitude', alt: to }, `altitude ${to} ft`, then);
          });
        }
      }
      let h = body;
      m = body.match(/\b(?:at|and stay at|flying at) (\d{2,5}) ?(?:feet|ft|foot)\b/);
      if (m) { alt = Number(m[1]); h = body.replace(m[0], ' ').replace(/\s+/g, ' ').trim(); fliers('fly'); }

      // --- heading ---
      const heading = readHeading(h);
      if (heading) {
        fliers('fly a heading');
        const label = heading.headingTo != null ? `heading ${heading.headingTo}` : `turn ${heading.headingTurn} ${heading.headingBy} degrees`;
        return each((u) => move(u, { action: 'mode', mode: 'heading', params: { ...heading, ...(speed ? { headingSpeed: speed } : {}) } }, label));
      }

      // --- wait / hold ---
      if (/^(?:wait|hold|stay|hover|stop|park|loiter|freeze|stand ?by)(?:\s+(?:there|here|put|position|right there|up|in place|still|moving|where you are|where is|on))*$/.test(h) && !(seconds && subject.every((u) => u.moving))) {
        return each((u) => {
          if (isPlane(u) && !/^stop|^park|^freeze/.test(h)) return orbit(u, { lat: u.lat, lon: u.lon, name: 'where it is', here: true });
          move(u, { action: 'mode', mode: 'manual', params: {} }, 'hold position');
        });
      }
      if (seconds && /^(?:wait|hold|stay|hover|loiter)\b/.test(h)) return each((u) => { add(u, { action: 'wait', seconds }, `wait ${timeText(seconds)}`, true); u.moving = {}; });

      // --- circling and searching ---
      function orbit(u, place) {
        let r = radius || (DRONES.includes(u.type) ? 300 : 1500);
        if (/\btight/.test(h)) r /= 2;
        if (/\bwide|\bbig/.test(h)) r *= 2;
        r = Math.round(Math.max(100, Math.min(50000, r)));
        move(u, { action: 'mode', mode: 'orbit', params: { ...(place.here ? {} : { orbitCenter: [place.lat, place.lon] }), orbitRadius: r, orbitAngle: 0 } }, `circle ${place.name}`);
        u.moving = { lap: seconds || Math.round(2 * Math.PI * r / (ORBIT_KTS * KTS)) };
        if (!place.here) [u.lat, u.lon] = [place.lat, place.lon];
      }
      if ((m = h.match(/\b(?:orbit|circles?|circling|loops?|loiter|keep an eye on|keep eyes on|watch|eyes on)\b\s*(.*)$/))) {
        let target = m[1].replace(/^(?:(?:around|over|above|at|near|on|it|of)\s+)+/, '').trim();
        if (/^(?:here|there|in place|around|over|it)?$/.test(target) && !(target === 'there' && lastPlace)) target = '';
        const place = target ? await findPlace(target, subject) : lastPlace && steps.length ? lastPlace : null;
        const ground = subject.filter((u) => !isAir(u));
        if (ground.length) {
          if (!place) throw new Unclear(`${ground[0].callsign} is on the ground, so it can't circle.`);
          return goTo(place);
        }
        if (place && !place.home) lastPlace = place;
        return each((u) => orbit(u, place ? atHome(u, place) : { lat: u.lat, lon: u.lon, name: 'where it is', here: true }));
      }
      if ((m = h.match(/\b(?:search|sweep|map|survey|look for(?: (?!near|around|in|at|over|by)\S+)+)\b\s*(.*)$/)) && subject.every(isAir)) {
        const target = m[1].replace(/^(?:(?:around|over|above|at|near|in|by|the area|area|for)\s+)+/, '').trim();
        const place = target && target !== 'the area' ? await findPlace(target, subject) : lastPlace && steps.length ? lastPlace : null;
        return each((u) => {
          const c = place ? atHome(u, place) : { lat: u.lat, lon: u.lon, name: 'the area' };
          const half = radius || (DRONES.includes(u.type) ? 400 : 2000), gap = half / 3, points = [];
          for (let n = 0, y = -half; y <= half + 1; y += gap, n++) for (const x of n % 2 ? [half, -half] : [-half, half]) points.push(offset(c.lat, c.lon, x, y));
          move(u, { action: 'mode', mode: 'pattern', params: { patternPoints: points, patternIdx: 0, patternSpeed: speed || cruise(u) } }, `search ${c.name}`);
          u.moving = { lap: seconds || Math.round(((half * 2) * 7 + gap * 6) / (speed || cruise(u))) };
          [u.lat, u.lon] = [c.lat, c.lon];
        });
      }

      // --- going somewhere ---
      function atHome(u, place) {
        if (!place.home) return place;
        if (!u.home) throw new Unclear(`${u.callsign} has no home yet. Name a place instead.`);
        return { lat: u.home[0], lon: u.home[1], name: 'home' };
      }
      function goTo(place) {
        if (nearest) subject = [nearest.slice().sort((a, b) => metres(a, place) - metres(b, place))[0]];
        if (place.home && nearest) throw new Unclear('Nearest to where? Name a place.');
        const offroad = /\b(?:cross ?country|off ?road|straight line)\b/.test(h);
        each((u) => {
          if (u.type === 'fire_station' || u.type === 'eoc') throw new Unclear(`${u.callsign} is a fixed site and can't move.`);
          const p = atHome(u, place);
          move(u, { action: 'mode', mode: 'inbound', ...(offroad ? { offroad } : {}), ...(speed && !isAir(u) ? { speed } : {}),
            params: { inboundEnd: [p.lat, p.lon], inboundT: 0, inboundSpeed: (isAir(u) && speed) || cruise(u) } }, `go ${p.name === 'home' ? 'home' : `to ${p.name}`}`);
          [u.lat, u.lon] = [p.lat, p.lon];
        });
        if (!place.home) lastPlace = place;
      }
      const dest = h.replace(/\b(?:cross ?country|off ?road|in a straight line|straight line)\b/g, ' ').replace(/\s+/g, ' ').trim();
      if (/^(?:(?:come|go|get|bring|take|send|fly|drive|head|return|move)\s+)?(?:back|home|back home|to base|back to base|rtb|return|return home|return to base)$/.test(dest)) return goTo({ home: true, name: 'home' });
      if (/^(?:send|get|dispatch|roll|go|move|respond)?$/.test(dest) && !speed) {
        if (lastPlace) return goTo(lastPlace);       // "there's a fire at the park, send engine 4"
        throw new Unclear(`Where should ${subject.map((u) => u.callsign).join(' and ')} go? Add a place, a street corner or another unit.`);
      }
      if (/^land$/.test(dest)) { fliers('land'); return each((u) => add(u, { action: 'altitude', alt: 0 }, 'land', then)); }
      if (/\b(?:speed up|slow down|faster|slower)\b/.test(dest) || (speed && /^(?:go|drive|fly|set speed(?: to)?|speed)?$/.test(dest))) throw new Unclear('I can only set a speed along with a trip, like "go to the airport at 30 mph".');
      const place = dest.match(/^put\b|^place\b|^drop\b|^teleport\b|^jump\b|^reposition\b/);
      m = dest.match(/\b(?:help|assist|back up|join|follow|meet(?: up)?(?: with)?|support|check (?:on|out)|check|look at|investigate|respond to|visit|land at|park at)\s+(?:out\s+)?(.+)$/)
        || dest.match(/\b(?:to|toward|towards|for|at|over|above|near|by|into|onto|on|in)\s+(.+)$/)
        || dest.match(/^(?:go|send|drive|fly|head|move|take|get|bring)\s+(.+)$/);
      if (m) {
        const target = await findPlace(m[1], subject);
        if (/\bland at\b/.test(dest)) { fliers('land'); goTo(target); return each((u) => add(u, { action: 'altitude', alt: 0 }, 'land', true)); }
        if (place && !target.home) { lastPlace = target; return each((u) => { add(u, { action: 'reposition', lat: target.lat, lon: target.lon }, `place at ${target.name}`, then); [u.lat, u.lon] = [target.lat, target.lon]; }); }
        return goTo(target);
      }
      if (alt != null) return each((u) => add(u, { action: 'altitude', alt }, `altitude ${alt} ft`, then));
      throw new Unclear(parts.length > 1 ? `I didn't understand "${part.text}", so I haven't done any of it.` : `I didn't understand that. Try something like "${units[0] ? units[0].callsign : 'ENGINE 4'} go to 9th and Main".`);
    }

    let parts = [];
    try {
      // chat first: "ENGINE 4 says ..." The words themselves are never read as an order.
      const said = order.match(/^(?:have |let |tell )?(.{1,40}?)[\s,:]+(?:to )?(?:says?|radios|reports?|chats?)\b\s*(?:that\b)?[\s:,-]*(\S.*)$/is);
      if (said) {
        const who = tidy(said[1]), text = said[2].replace(/^(["'“])(.*)["'”]$/s, '$2').slice(0, 500);
        if (who === 'dispatch') return { steps: [{ command: { action: 'chat', from: 'DISPATCH', text }, label: 'chat', after: false }] };
        const m = mentions(who, units).find((x) => x.start === 0 && x.end === who.length);
        const pool = m ? m.units || m.pool : /^(?:it|he|she)$/.test(who) ? current : [];
        if (pool.length === 1) return { steps: [{ command: { uid: pool[0].uid, action: 'chat', text }, label: 'chat', after: false }] };
        if (pool.length > 1) askWhich(`Which ${m ? m.name : 'one'}?`, said[1], pool.map((u) => u.callsign));
      }
      const text = tidy(order);
      if (!text) return { error: 'Type an order first.' };
      if (/\b(?:don't|dont|do not|never|unless|if)\b/.test(text)) return { error: 'I can\'t follow "don\'t" or "if" yet. Say what the unit should do instead.' };
      parts = splitOrder(text, units);
      for (const part of parts) await readPart(part);
      return { steps };
    } catch (e) {
      if (!(e instanceof Unclear)) throw e;
      return e.choices ? { ask: e.message, choices: e.choices } : { error: e.message };
    }
  };
}

const unitMetres = (w) => (/^f/.test(w) ? 0.3048 : /^y/.test(w) ? 0.9144 : /^k/.test(w) ? 1000 : /^mi/.test(w) ? 1609.34 : /^b/.test(w) ? 120 : 1);
const acres = (r) => { const a = Math.PI * r * r / ACRE_M2; return `${a < 10 ? a.toFixed(1) : Math.round(a)} acres`; };
const cruise = (u) => (CRUISE_KTS[u.type] || 120) * KTS;
const timeText = (s) => (s < 90 ? `${s} seconds` : `${Math.round(s / 60)} minutes`);
