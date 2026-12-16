// SimTAK backend
//
// Takes unit updates from the trainer console, builds CoT with @tak-ps/node-cot
// (the library CloudTAK uses, so the format is what TAK apps expect) and sends it
// to TAK Server over TLS. Also finds places and routes, reads typed orders and
// stores scenarios.

import express from 'express';
import tls from 'node:tls';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { from_geojson } from '@tak-ps/node-cot/from_geojson';
import CoT, { CoTParser, ForceDelete } from '@tak-ps/node-cot';
import { roadRoute, RoadError, ROAD_PROFILES } from './roads.js';
import { createOrderReader } from './orders.js';
import { createGround } from './ground.js';
import { createPlaceFinder, shortName } from './places.js';
import { createAreaStore, readArea, isLatLon } from './area.js';

// ---------------------------------------------------------------------------
// Config — adjust for your environment. Cert files follow the same pattern
// as other TAK Portal integrations: generated at /opt/tak/certs/files/,
// extracted to .pem/.key via `openssl pkcs12` with passphrase `atakatak`.
// Suggested cert name for this integration: TAK-SIM
// ---------------------------------------------------------------------------
const CONFIG = {
  takServerHost: process.env.TAK_SERVER_HOST || '',
  takServerPort: parseInt(process.env.TAK_SERVER_PORT || '8089', 10),
  certPath: process.env.SIM_CERT_PATH || '/opt/simtak/certs/TAK-SIM.pem',
  keyPath: process.env.SIM_KEY_PATH || '/opt/simtak/certs/TAK-SIM.key',
  caPath: process.env.SIM_CA_PATH || '/opt/simtak/certs/ca.pem',
  httpPort: parseInt(process.env.SIM_HTTP_PORT || '8090', 10),
  // How long (seconds) a "live" unit stays valid before it goes stale if no
  // update arrives — keeps the map clean if a trainer forgets to hit Stop.
  staleSeconds: 120,
  // When false (the default), SimTAK builds CoT normally but never opens the
  // TLS socket to TAK Server and never reads the cert files — a safe dry run.
  // Set CONNECT_TAK=true (also accepts 1 / yes) to actually go live.
  connectTak: ['true', '1', 'yes'].includes((process.env.CONNECT_TAK || '').trim().toLowerCase())
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const area = createAreaStore(process.env.SIM_AREA_FILE || path.join(HERE, 'area.json'));
const ground = createGround();
const places = createPlaceFinder();

const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// Scenario persistence — saved trainer scenarios live as flat JSON files in
// scenarios/ next to this file. No database, no deps beyond fs. The dir is
// gitignored so local scenarios never get committed.
// ---------------------------------------------------------------------------
const SCENARIO_DIR = path.join(HERE, 'scenarios');
fs.mkdirSync(SCENARIO_DIR, { recursive: true });
const READY_DIR = path.join(HERE, 'ready-made');
const READY = fs.readdirSync(READY_DIR).filter((f) => f.endsWith('.json')).sort()
  .map((f) => ({ ...JSON.parse(fs.readFileSync(path.join(READY_DIR, f), 'utf8')), name: f.slice(0, -'.json'.length) }));

// Strip everything except [A-Za-z0-9_-] so the name can only ever resolve to a
// file directly inside SCENARIO_DIR (no slashes, no dots, no traversal).
function safeScenarioName(raw) {
  return String(raw || '').replace(/[^A-Za-z0-9_-]/g, '');
}

app.post('/sim-scenario/save', (req, res) => {
  const { name, actions, title } = req.body || {};
  const safe = safeScenarioName(name);
  if (!safe) return res.status(400).json({ ok: false, error: 'invalid or empty name' });
  if (!Array.isArray(actions)) return res.status(400).json({ ok: false, error: 'actions must be an array' });
  try {
    fs.writeFileSync(
      path.join(SCENARIO_DIR, `${safe}.json`),
      JSON.stringify({ name: safe, ...(typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 100) } : {}), actions }, null, 2)
    );
    res.json({ ok: true, name: safe });
  } catch (err) {
    console.error('[simtak] scenario save failed:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/sim-scenario/list', (req, res) => {
  try {
    const scenarios = fs.readdirSync(SCENARIO_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => f.slice(0, -'.json'.length))
      .sort();
    res.json({ scenarios, ready: READY.map(({ name, title, group }) => ({ name, title, group })) });
  } catch (err) {
    console.error('[simtak] scenario list failed:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/sim-scenario/load/:name', (req, res) => {
  const safe = safeScenarioName(req.params.name);
  if (!safe) return res.status(400).json({ ok: false, error: 'invalid name' });
  const file = path.join(SCENARIO_DIR, `${safe}.json`);
  if (!fs.existsSync(file)) return res.status(404).json({ ok: false, error: 'scenario not found' });
  try {
    res.json(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    console.error('[simtak] scenario load failed:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Ready-made scenarios that come with SimTAK. They have no place of their own:
// the page puts them where the trainer clicks (web/placement.js).
app.get('/sim-scenario/ready/:name', (req, res) => {
  const found = READY.find((s) => s.name === req.params.name);
  if (!found) return res.status(404).json({ ok: false, error: 'scenario not found' });
  res.json(found);
});

// Delete a saved scenario file. Same sanitizer as save/load — the name can only
// ever resolve to a .json directly inside SCENARIO_DIR. POST (not DELETE) so the
// dev reverse proxy, which only forwards GET/HEAD/POST, can pass it through.
app.post('/sim-scenario/delete/:name', (req, res) => {
  const safe = safeScenarioName(req.params.name);
  if (!safe) return res.status(400).json({ ok: false, error: 'invalid name' });
  const file = path.join(SCENARIO_DIR, `${safe}.json`);
  if (!fs.existsSync(file)) return res.status(404).json({ ok: false, error: 'scenario not found' });
  try {
    fs.unlinkSync(file);
    res.json({ ok: true, name: safe });
  } catch (err) {
    console.error('[simtak] scenario delete failed:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

const CHAT_MAX = 500;
// Shared by scenarios and live commands: [] if an "alert" / "chat" action is well-formed.
function alertProblems(a) {
  const p = [];
  if (a.state !== 'on' && a.state !== 'cancel') p.push('"state" must be on or cancel');
  if (a.kind !== undefined && !Object.hasOwn(ALERTS, a.kind)) p.push(`"kind" must be one of ${Object.keys(ALERTS).join(', ')}`);
  return p;
}
function chatProblems(a) {
  const p = [];
  if (typeof a.text !== 'string' || !a.text.trim() || a.text.length > CHAT_MAX) p.push(`"text" must be 1-${CHAT_MAX} characters`);
  if (a.uid === undefined && (typeof a.from !== 'string' || !a.from.trim())) p.push('needs "uid" (a unit) or "from" (a name)');
  return p;
}
// A change to a fire, flood or incident already on the map.
function hazardChangeProblems(a) {
  const p = [];
  if (typeof a.id !== 'string' || !a.id) p.push('"id" must be a non-empty string');
  if (a.radius !== undefined && !(isNum(a.radius) && a.radius > 0)) p.push('"radius" must be a number > 0 (meters)');
  if (a.growMs !== undefined && !(isNum(a.growMs) && a.growMs >= 0)) p.push('"growMs" must be a number >= 0');
  if ((a.lat !== undefined || a.lon !== undefined) && !(isNum(a.lat) && isNum(a.lon))) p.push('"lat" and "lon" must be numbers');
  if (a.label !== undefined && typeof a.label !== 'string') p.push('"label" must be a string');
  return p;
}
const LINK_BEHAVIORS = new Set(['home', 'hold', 'silent']);
// Shared by scenarios and live commands: [] if a "link" action is well-formed.
function linkProblems(a) {
  if (a.state === 'restored') return [];
  if (a.state !== 'lost') return ['"state" must be lost or restored'];
  const p = [];
  if (a.behavior !== undefined && !LINK_BEHAVIORS.has(a.behavior)) p.push('"behavior" must be home, hold or silent');
  if (a.holdS != null && !(isNum(a.holdS) && a.holdS > 0 && a.holdS <= 3600)) p.push('"holdS" must be 1-3600 seconds');
  if (a.returnAlt != null && !(isNum(a.returnAlt) && a.returnAlt >= 0 && a.returnAlt <= 60000)) p.push('"returnAlt" must be 0-60000 feet');
  if (a.home != null && !isPair(a.home)) p.push('"home" must be [lat, lon]');
  return p;
}
const EMERGENCY_TYPES = [
  'fire_engine', 'fire_truck', 'water_tender', 'brush_truck', 'ambulance',
  'le_ground', 'sar_ground', 'fire_station', 'eoc'
];
const SCEN_TYPES = new Set([
  'fixed_wing', 'helicopter', 'uas_fixed', 'uas_rotary', 'fighter', 'attack_air', 'bomber',
  'cargo_air', 'tanker', 'isr_air', 'patrol_air', 'attack_helo', 'utility_helo', 'medevac_helo',
  'infantry', 'armor', 'recon_gnd', 'artillery', 'air_defense', 'engineer', 'ground_combat',
  'ground_vehicle', 'armored_vehicle', 'utility_vehicle',
  ...EMERGENCY_TYPES
]);
const SCEN_MODES = new Set(['manual', 'orbit', 'pattern', 'inbound', 'drive', 'heading']);
// Shared by scenarios and live commands: [] if "heading" params are well-formed.
function headingProblems(p) {
  const out = [];
  const to = p.headingTo != null, by = p.headingBy != null;
  if (to === by) out.push('give exactly one of params.headingTo or params.headingBy');
  if (to && !(isNum(p.headingTo) && p.headingTo >= 0 && p.headingTo <= 360)) out.push('params.headingTo must be 0-360 (degrees true)');
  if (by && !(isNum(p.headingBy) && p.headingBy > 0 && p.headingBy <= 360)) out.push('params.headingBy must be 1-360 (degrees)');
  if (p.headingTurn != null && p.headingTurn !== 'left' && p.headingTurn !== 'right') out.push('params.headingTurn must be left or right');
  if (by && p.headingTurn == null) out.push('params.headingBy needs params.headingTurn');
  if (p.headingSpeed != null && !(isNum(p.headingSpeed) && p.headingSpeed > 0)) out.push('params.headingSpeed must be a number > 0 (m/s)');
  if (p.headingAlt != null && !(isNum(p.headingAlt) && p.headingAlt >= 0 && p.headingAlt <= 60000)) out.push('params.headingAlt must be 0-60000 (feet)');
  return out;
}
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isPair = (x) => Array.isArray(x) && x.length === 2 && isNum(x[0]) && isNum(x[1]);

const CMD_ACTIONS = new Set(['altitude', 'callsign', 'mode', 'reposition', 'affiliation', 'spawn', 'remove', 'link', 'alert', 'chat', 'wait', 'hazard-add', 'hazard']);
const CMD_AFFIL = new Set(['friend', 'hostile', 'neutral', 'unknown']);

// [] if the parsed command is a shape the front-end can apply (or a clean
// {error} object); otherwise a list of problems.
function validateCommand(c, liveUidSet) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return ['response is not a JSON object'];
  if (typeof c.error === 'string' && c.error.trim()) return []; // the "no match / unclear" form
  if (!CMD_ACTIONS.has(c.action)) return [`"action" must be one of ${[...CMD_ACTIONS].join(', ')}`];
  const problems = [];

  // spawn creates a NEW unit — no uid, front-end generates one
  if (c.action === 'spawn') {
    if (!SCEN_TYPES.has(c.type)) problems.push('spawn: "type" must be a known unit type key');
    if (c.affiliation !== undefined && !CMD_AFFIL.has(c.affiliation)) problems.push('spawn: "affiliation" must be friend|hostile|neutral|unknown');
    if (!isNum(c.lat) || !isNum(c.lon)) problems.push('spawn: "lat" and "lon" must be numbers');
    if (c.callsign !== undefined && (typeof c.callsign !== 'string' || !c.callsign.trim())) problems.push('spawn: "callsign", if present, must be a non-empty string');
    return problems;
  }

  if (c.action === 'chat' && c.uid === undefined) return chatProblems(c).map((x) => `chat: ${x}`);

  if (c.action === 'hazard-add') { const p = hazardProblem(c); return p ? [`hazard-add: ${p}`] : []; }
  if (c.action === 'hazard') return hazardChangeProblems(c).map((x) => `hazard: ${x}`);

  // every other action targets an existing live unit
  if (typeof c.uid !== 'string' || !c.uid) problems.push('"uid" must be a non-empty string');
  else if (!liveUidSet.has(c.uid)) problems.push(`"uid" ${JSON.stringify(c.uid)} is not one of the live units`);

  if (c.action === 'wait') {
    if (!isNum(c.seconds) || c.seconds <= 0) problems.push('wait: "seconds" must be a number > 0');
  } else if (c.action === 'altitude') {
    if (!isNum(c.alt) || c.alt < 0 || c.alt > 60000) problems.push('"alt" must be a number between 0 and 60000 (feet, absolute)');
  } else if (c.action === 'alert') {
    for (const x of alertProblems(c)) problems.push(`alert: ${x}`);
  } else if (c.action === 'chat') {
    for (const x of chatProblems(c)) problems.push(`chat: ${x}`);
  } else if (c.action === 'link') {
    for (const x of linkProblems(c)) problems.push(`link: ${x}`);
  } else if (c.action === 'affiliation') {
    if (!CMD_AFFIL.has(c.affiliation)) problems.push('"affiliation" must be friend|hostile|neutral|unknown');
  } else if (c.action === 'callsign') {
    if (typeof c.callsign !== 'string' || !c.callsign.trim()) problems.push('"callsign" must be a non-empty string');
  } else if (c.action === 'reposition') {
    if (!isNum(c.lat) || !isNum(c.lon)) problems.push('"lat" and "lon" must be numbers');
  } else if (c.action === 'mode') {
    if (!SCEN_MODES.has(c.mode)) { problems.push(`"mode" must be one of ${[...SCEN_MODES].join(', ')}`); return problems; }
    const p = c.params || {};
    if (c.mode === 'orbit') {
      if (p.orbitCenter !== undefined && !isPair(p.orbitCenter)) problems.push('orbit: params.orbitCenter must be [lat, lon]');
      if (!isNum(p.orbitRadius) || p.orbitRadius <= 0) problems.push('orbit: params.orbitRadius must be a number > 0 (meters)');
    } else if (c.mode === 'pattern') {
      if (!Array.isArray(p.patternPoints) || p.patternPoints.length < 1 || !p.patternPoints.every(isPair))
        problems.push('pattern: params.patternPoints must be a non-empty array of [lat, lon]');
      if (!isNum(p.patternSpeed) || p.patternSpeed <= 0) problems.push('pattern: params.patternSpeed must be a number > 0 (m/s)');
    } else if (c.mode === 'inbound') {
      if (!isPair(p.inboundEnd)) problems.push('inbound: params.inboundEnd must be [lat, lon]');
      if (!isNum(p.inboundSpeed) || p.inboundSpeed <= 0) problems.push('inbound: params.inboundSpeed must be a number > 0 (m/s)');
    } else if (c.mode === 'heading') {
      for (const x of headingProblems(p)) problems.push(`heading: ${x}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Typed orders, in everyday words (orders.js). No AI service.
// ---------------------------------------------------------------------------
const readOrder = createOrderReader({
  refPoint: area.find,
  refNames: () => area.get().places.map((p) => p.name),
  geocode: places.find
});
const strings = (v, max) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, max) : []);

app.post('/sim-command/parse', async (req, res) => {
  const body = req.body || {};
  const command = typeof body.command === 'string' ? body.command.trim() : '';
  if (!command || command.length > 1000 || !Array.isArray(body.liveUnits)) {
    return res.status(400).json({ ok: false, error: 'body must be { command: <1-1000 characters>, liveUnits: [...] }' });
  }
  const units = body.liveUnits.slice(0, 200).filter((u) => u && isNum(u.lat) && isNum(u.lon)).map((u) => ({
    uid: String(u.uid), callsign: String(u.callsign), type: String(u.type), alt: Number(u.alt) || 0,
    lat: u.lat, lon: u.lon, home: isPair(u.home) ? u.home : null
  }));
  const scene = {
    last: strings(body.last, 200),
    center: isPair(body.center) ? { lat: body.center[0], lon: body.center[1] } : null,
    things: (Array.isArray(body.things) ? body.things : []).slice(0, 100)
      .filter((x) => x && isNum(x.lat) && isNum(x.lon)).map((x) => ({ id: String(x.id), kind: String(x.kind), label: String(x.label || ''), lat: x.lat, lon: x.lon, radius: Number(x.radius) || 15 })),
    lastThing: typeof body.lastThing === 'string' ? body.lastThing : null
  };
  try {
    const result = await readOrder(command, units, scene);
    const known = new Set([...units.map((u) => u.uid), ...(result.steps || []).map((s) => s.command.ref).filter(Boolean)]);
    const problems = (result.steps || []).flatMap((s) => validateCommand(s.command, known));
    if (problems.length) {
      console.error(`[simtak] order "${command}" made an invalid step: ${problems.join('; ')}`);
      return res.status(500).json({ ok: false, error: 'that order came out wrong, so nothing was done' });
    }
    console.log(`[simtak] order "${command}" -> ${result.error || result.ask || result.steps.map((s) => s.label).join(', ')}`);
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[simtak] order reader failed:', err);
    res.status(500).json({ ok: false, error: 'the order reader failed: ' + ((err && err.message) || String(err)) });
  }
});

// ---------------------------------------------------------------------------
// TLS connection to TAK Server — persistent, reconnects on drop.
// ---------------------------------------------------------------------------
let socket = null;
let connected = false;
let reconnectTimer = null;

function connectToTakServer() {
  const opts = {
    host: CONFIG.takServerHost,
    port: CONFIG.takServerPort,
    cert: fs.readFileSync(CONFIG.certPath),
    key: fs.readFileSync(CONFIG.keyPath),
    ca: fs.readFileSync(CONFIG.caPath),
    rejectUnauthorized: true
  };

  socket = tls.connect(opts, () => {
    connected = true;
    console.log(`[simtak] connected to TAK Server ${CONFIG.takServerHost}:${CONFIG.takServerPort}`);
  });

  socket.on('error', (err) => {
    console.error('[simtak] TLS error:', err.message);
  });

  socket.on('close', () => {
    connected = false;
    console.warn('[simtak] TAK Server connection closed — reconnecting in 5s');
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectToTakServer, 5000);
  });
}

function sendCotXml(xml) {
  if (!connected || !socket) {
    console.warn('[simtak] dropped CoT — not connected to TAK Server');
    return false;
  }
  socket.write(xml);
  return true;
}

// ---------------------------------------------------------------------------
// CoT construction — builds a GeoJSON Point Feature from the front-end's
// unit payload, then hands it to node-cot's from_geojson() so the resulting
// CoT is built the same way CloudTAK builds its own.
// ---------------------------------------------------------------------------
// An emergency alert, as a TAK app's own emergency button sends it. Keeping the
// same uid means a repeat updates the alert and a cancel clears it.
const ALERTS = {
  911: { type: 'b-a-o-tbl', name: '911 Alert' },
  bell: { type: 'b-a-o-pan', name: 'Ring The Bell' },
  contact: { type: 'b-a-o-opn', name: 'In Contact' }
};
// On every alert and message, so nobody takes one for real.
const EXERCISE = 'EXERCISE';
const ALL_CHAT = 'All Chat Rooms';

function eventAttributes(uid, type, how, staleSeconds) {
  const now = new Date(), time = now.toISOString();
  return { version: '2.0', uid, type, how, time, start: time, stale: new Date(now.getTime() + staleSeconds * 1000).toISOString() };
}
function pointOf(unit) {
  return { _attributes: {
    lat: unit.lat, lon: unit.lon,
    hae: ground.hae(unit.lat, unit.lon, feetToMeters(unit.hae)), ce: 9999999, le: 9999999
  } };
}
function buildAlertCot(unit) {
  const cancel = unit.action === 'alert-cancel';
  const alert = Object.hasOwn(ALERTS, unit.kind) ? ALERTS[unit.kind] : ALERTS[911];
  const name = `${EXERCISE} ${unit.callsign || unit.uid}`;
  return CoTParser.to_xml(new CoT({ event: {
    _attributes: eventAttributes(`${unit.uid}-9-1-1`, cancel ? 'b-a-o-can' : alert.type, 'h-e', 30),
    point: pointOf(unit),
    detail: {
      link: { _attributes: { uid: unit.uid, type: unit.type_string || defaultTypeFor(unit.type), relation: 'p-p' } },
      contact: { _attributes: { callsign: `${name}-Alert` } },
      emergency: cancel ? { _attributes: { cancel: true }, _text: name } : { _attributes: { type: alert.name }, _text: name }
    }
  } }));
}
// A chat message to All Chat Rooms. Without a unit it comes from the trainer.
function buildChatCot(msg) {
  const uid = msg.uid || `SimTAK-${String(msg.callsign).replace(/[^A-Za-z0-9]+/g, '-')}`;
  const messageId = randomUUID();
  const attrs = eventAttributes(`GeoChat.${uid}.${ALL_CHAT}.${messageId}`, 'b-t-f', 'h-g-i-g-o', 24 * 60 * 60);
  return CoTParser.to_xml(new CoT({ event: {
    _attributes: attrs,
    point: msg.uid ? pointOf(msg) : { _attributes: { lat: 0, lon: 0, hae: 9999999, ce: 9999999, le: 9999999 } },
    detail: {
      __chat: {
        _attributes: { parent: 'RootContactGroup', groupOwner: 'false', messageId, chatroom: ALL_CHAT, id: ALL_CHAT, senderCallsign: msg.callsign || uid },
        chatgrp: { _attributes: { uid0: uid, uid1: ALL_CHAT, id: ALL_CHAT } }
      },
      link: { _attributes: { uid, type: msg.type_string || 'a-f-G', relation: 'p-p' } },
      remarks: { _attributes: { source: `BAO.F.ATAK.${uid}`, to: ALL_CHAT, time: attrs.time }, _text: `${EXERCISE}: ${msg.text}` }
    }
  } }));
}

// A fire, flood or incident from a scenario, so trainees see it too: a labelled
// marker, plus the outline of the area it covers. Sent again as it grows.
const HAZARDS = { fire: ['Fire', '#ff7a38'], flood: ['Flood', '#2b83ff'], zone: ['Restricted area', '#b86bff'], fault: ['Incident', '#ffd23f'] };
function hazardProblem(h) {
  if (!Object.hasOwn(HAZARDS, h.kind)) return `"kind" must be one of ${Object.keys(HAZARDS).join(', ')}`;
  if (!isNum(h.lat) || !isNum(h.lon)) return '"lat" and "lon" must be numbers';
  if (h.ring !== undefined && !(Array.isArray(h.ring) && h.ring.length >= 3 && h.ring.length <= 100 && h.ring.every(isPair))) return '"ring" must be 3-100 [lat, lon] points';
  if (h.color !== undefined && !/^#[0-9a-f]{6}$/i.test(h.color)) return '"color" must be #rrggbb';
  return null;
}
async function buildHazardCots(h) {
  const parts = [h.uid, `${h.uid}-area`];
  if (h.action === 'hazard-clear') return parts.map((uid) => CoTParser.to_xml(new ForceDelete(uid)));
  const [word, color] = HAZARDS[h.kind];
  const now = new Date(), name = `${EXERCISE} ${String(h.label || word).slice(0, 80)}`, paint = h.color || color;
  const common = {
    how: 'h-g-i-g-o', time: now.toISOString(), start: now.toISOString(),
    stale: new Date(now.getTime() + CONFIG.staleSeconds * 1000).toISOString(), remarks: `${EXERCISE}: SimTAK training inject`
  };
  const features = [{
    id: parts[0], type: 'Feature',
    properties: { ...common, type: 'b-m-p-s-m', callsign: name, 'marker-color': paint, 'marker-opacity': 1 },
    geometry: { type: 'Point', coordinates: [h.lon, h.lat, ground.hae(h.lat, h.lon)] }
  }];
  if (h.ring) {
    const ring = h.ring.map(([lat, lon]) => [lon, lat]);
    features.push({
      id: parts[1], type: 'Feature',
      properties: { ...common, type: 'u-d-f', callsign: `${name} area`, center: [h.lon, h.lat],
        stroke: paint, 'stroke-opacity': 1, 'stroke-width': 3, fill: paint, 'fill-opacity': h.kind === 'zone' ? 0.05 : 0.25 },
      geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]]] }
    });
  }
  return Promise.all(features.map(async (f) => CoTParser.to_xml(await from_geojson(f))));
}

async function buildCot(unit) {
  if (unit.action === 'alert' || unit.action === 'alert-cancel') return buildAlertCot(unit);
  if (unit.action === 'chat') return buildChatCot(unit);
  const now = new Date();
  const isRemoval = unit.action === 'remove' || unit.action === 'stop';

  // For stop/remove: set stale in the past so TAK Server/clients age the
  // track out immediately rather than waiting for the normal TTL.
  const staleDate = isRemoval
    ? new Date(now.getTime() - 1000)
    : new Date(now.getTime() + CONFIG.staleSeconds * 1000);

  const feature = {
    id: unit.uid,
    type: 'Feature',
    properties: {
      type: unit.type_string || defaultTypeFor(unit.type),
      callsign: unit.callsign || unit.uid,
      how: 'm-g',
      time: now.toISOString(),
      start: now.toISOString(),
      stale: staleDate.toISOString(),
      remarks: `SimTAK training inject — mode:${unit.mode || 'manual'}`
        + (typeof unit.note === 'string' && unit.note ? ` — ${unit.note.slice(0, 80)}` : '')
    },
    geometry: {
      type: 'Point',
      coordinates: [
        unit.lon,
        unit.lat,
        ground.hae(unit.lat, unit.lon, feetToMeters(unit.hae))
      ]
    }
  };

  // Moving units carry a <track>: course in degrees true, speed in m/s, taken
  // straight from the front-end's per-tick movement. Never on stop/remove, and
  // only when both values are real numbers (stationary/manual units omit it).
  if (!isRemoval && Number.isFinite(unit.course) && Number.isFinite(unit.speed)) {
    feature.properties.course = unit.course;
    feature.properties.speed = unit.speed;
  }

  const cot = await from_geojson(feature);
  return CoTParser.to_xml(cot);
}

// Placeholder mapping — final MIL-STD-2525/CoT type strings are a known
// open item (deprioritized per project notes). Swap these in once confirmed.
function defaultTypeFor(unitType) {
  if (unitType === 'helo') return 'a-f-A-M-H';
  if (unitType === 'uas') return 'a-f-A-M-F-Q';
  return 'a-f-G-U-C';
}

function feetToMeters(feet) {
  if (feet === undefined || feet === null || Number.isNaN(feet)) return 0;
  return feet * 0.3048;
}

// ---------------------------------------------------------------------------
// HTTP endpoint — this is what the SimTAK front-end's "relay endpoint" field
// points at, usually /sim-inject, forwarded by the web server to
// 127.0.0.1:<SIM_HTTP_PORT>.
// ---------------------------------------------------------------------------
app.post('/sim-inject', async (req, res) => {
  try {
    const unit = req.body;
    const named = unit && unit.action === 'chat' && !unit.uid && unit.callsign;   // chat from the trainer, not a unit
    if (!named && (!unit || !unit.uid || unit.lat === undefined || unit.lon === undefined)) {
      return res.status(400).json({ ok: false, error: 'missing uid/lat/lon' });
    }
    if (!named) {
      if (!isLatLon(unit.lat, unit.lon)) return res.status(400).json({ ok: false, error: '"lat" and "lon" must be a place on the map' });
      await ground.ready(unit.lat, unit.lon);
    }
    if (unit.action === 'chat' && (typeof unit.text !== 'string' || !unit.text.trim() || unit.text.length > CHAT_MAX)) {
      return res.status(400).json({ ok: false, error: `"text" must be 1-${CHAT_MAX} characters` });
    }
    if (unit.action === 'hazard' || unit.action === 'hazard-clear') {
      const problem = unit.action === 'hazard' && hazardProblem(unit);
      if (problem) return res.status(400).json({ ok: false, error: problem });
      const xmls = await buildHazardCots(unit);
      if (CONFIG.connectTak) return res.json({ ok: xmls.map(sendCotXml).every(Boolean), uid: unit.uid, action: unit.action });
      console.log(`[simtak] dry-run CoT for ${unit.uid} (${unit.action}):\n${xmls.join('\n')}`);
      return res.json({ ok: true, dryRun: true, uid: unit.uid, action: unit.action, cot: xmls.join('\n') });
    }
    // CoT is always built, regardless of CONNECT_TAK — only the TLS send below
    // is gated. In dry-run mode we log and return the XML instead of sending.
    const xml = await buildCot(unit);
    if (!CONFIG.connectTak) {
      console.log(`[simtak] dry-run CoT for ${unit.uid} (${unit.action || 'update'}):\n${xml}`);
      return res.json({ ok: true, dryRun: true, uid: unit.uid, action: unit.action, cot: xml });
    }
    const sent = sendCotXml(xml);
    res.json({ ok: sent, uid: unit.uid, action: unit.action });
  } catch (err) {
    console.error('[simtak] error building/sending CoT:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// The training area and its named places.
app.get('/sim-area', (req, res) => res.json({ ok: true, area: area.get() }));
app.post('/sim-area', (req, res) => {
  const { area: next, problem } = readArea(req.body);
  if (problem) return res.status(400).json({ ok: false, error: problem });
  try {
    area.set(next);
    res.json({ ok: true, area: next });
  } catch (err) {
    console.error('[simtak] saving the area failed:', err);
    res.status(500).json({ ok: false, error: 'could not save the training area' });
  }
});

const latLonParam = (v) => {
  const m = /^(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/.exec(String(v || ''));
  const p = m && { lat: Number(m[1]), lon: Number(m[2]) };
  return p && isLatLon(p.lat, p.lon) ? p : null;
};

// Find a place: ?q=words[&near=lat,lon], or name a point: ?at=lat,lon
app.get('/sim-geocode', async (req, res) => {
  const q = (typeof req.query.q === 'string') ? req.query.q.trim() : '';
  const at = latLonParam(req.query.at), near = latLonParam(req.query.near);
  if (!at && (!q || q.length > 160)) {
    return res.status(400).json({ ok: false, error: 'q must be a place (1-160 characters)' });
  }
  try {
    if (at) return res.json({ ok: true, ...at, name: await places.nameAt(at.lat, at.lon) });
    const hit = await places.find(q, near);
    if (!hit) return res.json({ ok: false, error: `No match for "${q}".` });
    res.json({ ok: true, ...hit, name: shortName(hit.display) });
  } catch (e) {
    res.status(502).json({ ok: false, error: (e && e.message) || String(e) });
  }
});

// Road route for a ground unit: /sim-route?from=lat,lon&to=lat,lon&profile=driving|walking
app.get('/sim-route', async (req, res) => {
  const pair = (v) => { const p = latLonParam(v); return p && [p.lat, p.lon]; };
  const from = pair(req.query.from), to = pair(req.query.to);
  const profile = req.query.profile === undefined ? 'driving' : String(req.query.profile);
  if (!from || !to || !ROAD_PROFILES.includes(profile)) {
    return res.status(400).json({ ok: false, error: 'from and to must be "lat,lon"; profile must be ' + ROAD_PROFILES.join(' or ') });
  }
  try {
    res.json({ ok: true, ...(await roadRoute(from, to, profile)) });
  } catch (e) {
    if (!(e instanceof RoadError)) console.error('[simtak] route failed:', e);
    res.status(502).json({ ok: false, error: e instanceof RoadError ? e.message : 'route lookup failed' });
  }
});

app.get('/healthz', (req, res) => {
  res.json({ ok: true, connectedToTakServer: connected });
});

app.listen(CONFIG.httpPort, '127.0.0.1', () => {
  console.log(`[simtak] listening on 127.0.0.1:${CONFIG.httpPort}`);
});

if (CONFIG.connectTak) {
  if (!CONFIG.takServerHost) {
    console.error('[simtak] CONNECT_TAK is on but TAK_SERVER_HOST is not set. Set it in .env.');
    process.exit(1);
  }
  connectToTakServer();
} else {
  console.log('[simtak] dry-run mode — not connecting to TAK Server');
}
