// The SimTAK engine: moves units, spreads fires and floods, carries out orders,
// records, and plays scenarios back. It draws nothing and knows nothing about a web
// page, so the same file runs in the browser and on a server.
//
//   const sim = createSimEngine({
//     send(message),                       // a unit update, hazard, alert or chat for TAK
//     findRoute([lat,lon], [lat,lon], 'driving'|'walking'),   // { points, distanceM, durationS, endGapM }, or throws why not
//     view: { renderMarker(unit), ... }    // optional: what to redraw, see the list below
//   });
//   sim.loadedScenario = actions; sim.play(); ... sim.stop(); sim.close();
//
// Each call makes a separate simulation. Plain script for the page; Node imports it too.
globalThis.createSimEngine = function createSimEngine({ send, findRoute, view = {} }) {
// What to redraw. Anything the caller doesn't supply is skipped.
const {
  renderMarker, renderCard, renderSummary, updateCounts, updateTelemetry, renderTelemetrySummary,
  labelUnit, eraseUnit, updateOrbitOverlay, removeOrbitOverlay, updateHeadingOverlay, removeHeadingOverlay,
  updateLinkOverlay, removeLinkOverlay, removeDriveOverlay, renderFault, renderFire, drawHazardArea,
  moveHazard, labelHazard, eraseHazard, renderHazards, updateHazardMeta, renderLine,
  eraseLine, pushComms, clearComms, scRecMeta, scStatus, playbackStarting,
  updatePlaybackButtons
} = new Proxy({}, { get: (_, name)=> (...args)=>{ if(view[name]) view[name](...args); } });
let lastNote = '';      // the latest line for the trainer
const cmdStatus = (msg, kind)=>{ lastNote = msg; if(view.cmdStatus) view.cmdStatus(msg, kind); };

let units = {}; // uid -> unit object
let uidCounter = {}; // per-type counter, keyed lazily by TYPE_META key
let faults = {}; // id -> fault object (incidents: never units)
let faultCounter = 0;
let fires = {};  // id -> fire object (fires, floods and restricted areas)
let fireCounter = 0;
let lines = {};  // id -> line object (a planned path or conflict, for the trainer only: never sent)
let lineCounter = 0;

const MODES = ['manual','heading','orbit','pattern','inbound'];   // air default; ground types list their own
// ---------- affiliation (independent of type) ----------
// `cot` = CoT type affiliation char (position 2); `sid` = 2525D SIDC standard
// identity digit (position 4). mil-sym-ts renders the frame + colour purely
// from `sid`; real TAK clients colour from `cot`. The rest of the CoT type /
// SIDC (the entity code) is affiliation-independent.
const AFFILIATIONS = {
  friend:  { label:'Friend',  cot:'f', sid:'3', color:'#35a6ff' },
  hostile: { label:'Hostile', cot:'h', sid:'6', color:'#ff5a5a' },
  neutral: { label:'Neutral', cot:'n', sid:'4', color:'#35d68b' },
  unknown: { label:'Unknown', cot:'u', sid:'1', color:'#ffb400' }
};
const DEFAULT_AFFILIATION = 'friend';   // covers legacy data / old scenarios
// ---------- unit types ----------
// Each entry: label, dim ('air'|'ground'), uid (callsign prefix), cot (base
// FRIENDLY CoT type), sidc (base FRIENDLY 2525D SIDC), modes (allowed keys),
// defaultAlt (ft; 0 for ground). Both cot & sidc are rebased per affiliation
// at render/send time — see applyCotAff / applySidcAff.
// All CoT strings + SIDCs verified via @tak-ps/node-cot MilSymType.to2525D().
const TYPE_META = {
  // -- air --
  fixed_wing:   { label:'Fixed-wing',       dim:'air', uid:'FW',      cot:'a-f-A-M-F',   sidc:'10030100001101000000', modes:MODES, defaultAlt:3000 },
  helicopter:   { label:'Helicopter',       dim:'air', uid:'HELO',    cot:'a-f-A-M-H',   sidc:'10030100001102000000', modes:MODES, defaultAlt:500 },
  uas_fixed:    { label:'UAS (fixed-wing)', dim:'air', uid:'UASF',    cot:'a-f-A-M-F-Q', sidc:'10030100001103000000', modes:MODES, defaultAlt:800 },
  uas_rotary:   { label:'UAS (rotary)',     dim:'air', uid:'UASR',    cot:'a-f-A-M-H-Q', sidc:'10030100001104000000', modes:MODES, defaultAlt:400 },
  fighter:      { label:'Fighter',          dim:'air', uid:'FTR',     cot:'a-f-A-M-F-F', sidc:'10030100001101040000', modes:MODES, defaultAlt:20000 },
  attack_air:   { label:'Attack / strike',  dim:'air', uid:'ATK',     cot:'a-f-A-M-F-A', sidc:'10030100001101020000', modes:MODES, defaultAlt:12000 },
  bomber:       { label:'Bomber',           dim:'air', uid:'BMR',     cot:'a-f-A-M-F-B', sidc:'10030100001101030000', modes:MODES, defaultAlt:25000 },
  cargo_air:    { label:'Cargo / transport',dim:'air', uid:'CGO',     cot:'a-f-A-M-F-C', sidc:'10030100001101070000', modes:MODES, defaultAlt:15000 },
  tanker:       { label:'Tanker',           dim:'air', uid:'TKR',     cot:'a-f-A-M-F-K', sidc:'10030100001101090000', modes:MODES, defaultAlt:22000 },
  isr_air:      { label:'ISR / recon',      dim:'air', uid:'ISR',     cot:'a-f-A-M-F-R', sidc:'10030100001101110000', modes:MODES, defaultAlt:18000 },
  patrol_air:   { label:'Maritime patrol',  dim:'air', uid:'MPA',     cot:'a-f-A-M-F-P', sidc:'10030100001101100000', modes:MODES, defaultAlt:10000 },
  attack_helo:  { label:'Attack helo',      dim:'air', uid:'AH',      cot:'a-f-A-M-H-A', sidc:'10030100001102000100', modes:MODES, defaultAlt:300 },
  utility_helo: { label:'Utility helo',     dim:'air', uid:'UH',      cot:'a-f-A-M-H-U', sidc:'10030100001102000700', modes:MODES, defaultAlt:500 },
  medevac_helo: { label:'MEDEVAC helo',     dim:'air', uid:'DUSTOFF', cot:'a-f-A-M-H-M', sidc:'10030100001102002700', modes:MODES, defaultAlt:500 },
  // -- ground (manual + pattern only, on the deck) --
  infantry:        { label:'Infantry',         dim:'ground', uid:'INF',  cot:'a-f-G-U-C-I', sidc:'10031000001211000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  armor:           { label:'Armor',            dim:'ground', uid:'ARM',  cot:'a-f-G-U-C-A', sidc:'10031000001205000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  recon_gnd:       { label:'Recon / cavalry',  dim:'ground', uid:'CAV',  cot:'a-f-G-U-C-R', sidc:'10031000001213000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  artillery:       { label:'Field artillery',  dim:'ground', uid:'ARTY', cot:'a-f-G-U-C-F', sidc:'10031000001303000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  air_defense:     { label:'Air defense',      dim:'ground', uid:'ADA',  cot:'a-f-G-U-C-M', sidc:'10031000001307000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  engineer:        { label:'Engineer',         dim:'ground', uid:'ENGR', cot:'a-f-G-U-C-E', sidc:'10031000001407000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  ground_combat:   { label:'Combat unit',      dim:'ground', uid:'GND',  cot:'a-f-G-U-C',   sidc:'10031000001209000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  ground_vehicle:  { label:'Vehicle',          dim:'ground', uid:'VEH',  cot:'a-f-G-E-V',   sidc:'10031500001200000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  armored_vehicle: { label:'Armored vehicle',  dim:'ground', uid:'AVEH', cot:'a-f-G-E-V-A', sidc:'10031500001201000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  utility_vehicle: { label:'Utility vehicle',  dim:'ground', uid:'UVEH', cot:'a-f-G-E-V-U', sidc:'10031500001401000000', modes:['manual','drive','pattern'], defaultAlt:0 },
  // -- emergency services (civilian fire / EMS / law enforcement) --
  // mil-sym-ts (2525D) has no responder symbols, so these render with a local
  // service-coloured glyph (meta.glyph); the CoT `type` on the wire is still a
  // real emergency-management string so ATAK/CloudTAK pick it up from their own
  // iconsets. fire_station / eoc are fixed (manual only).
  fire_engine:  { label:'Fire Engine',       dim:'ground', uid:'ENG',  cot:'a-f-G-U-i-f-efp', glyph:{t:'E',   c:'#ff5a3c'}, modes:['manual','drive','pattern'], defaultAlt:0 },
  fire_truck:   { label:'Fire Truck (Aerial)',dim:'ground',uid:'TRK',  cot:'a-f-G-U-i-f-fta', glyph:{t:'L',   c:'#ff5a3c'}, modes:['manual','drive','pattern'], defaultAlt:0 },
  water_tender: { label:'Water Tender',      dim:'ground', uid:'WT',   cot:'a-f-G-U-i-f-wt',  glyph:{t:'WT',  c:'#ff7a3c'}, modes:['manual','drive','pattern'], defaultAlt:0 },
  brush_truck:  { label:'Brush Truck',       dim:'ground', uid:'BR',   cot:'a-f-G-U-i-f-bp',  glyph:{t:'BR',  c:'#ff9a3c'}, modes:['manual','drive','pattern'], defaultAlt:0 },
  ambulance:    { label:'Ambulance',         dim:'ground', uid:'AMB',  cot:'a-f-G-E-V-m',     glyph:{t:'✚',  c:'#ff4d6a'}, modes:['manual','drive','pattern'], defaultAlt:0 },
  le_ground:    { label:'Law Enforcement',   dim:'ground', uid:'LE',   cot:'a-f-G-U-U-L-C',   glyph:{t:'★',  c:'#3aa0ff'}, modes:['manual','drive','pattern'], defaultAlt:0 },
  sar_ground:   { label:'Search & Rescue',   dim:'ground', uid:'SAR',  cot:'a-f-G-U-i-s',     glyph:{t:'SR',  c:'#35d68b'}, modes:['manual','drive','pattern'], defaultAlt:0 },
  fire_station: { label:'Fire Station',      dim:'ground', uid:'FS',   cot:'a-f-G-I-i-f-fd',  glyph:{t:'⌂',  c:'#ff5a3c', fixed:true}, modes:['manual'], defaultAlt:0 },
  eoc:          { label:'EOC / Command Post',dim:'ground', uid:'EOC',  cot:'a-f-G-I-i-e-icp', glyph:{t:'◆',  c:'#ffb400', fixed:true}, modes:['manual'], defaultAlt:0 }
};
// Map pre-restructure recordings/keys so old saved scenarios still play back
const LEGACY_TYPE_ALIAS = { helo:'helicopter', uas:'uas_fixed' };

// swap the CoT type's affiliation token (a-<x>-...)
const applyCotAff = (baseCot, aff) => baseCot.replace(/^a-[a-z]-/, 'a-' + aff.cot + '-');
const affOf = (unit) => AFFILIATIONS[unit && unit.affiliation] || AFFILIATIONS[DEFAULT_AFFILIATION];
function cotForUnit(unit){
  return applyCotAff((TYPE_META[unit.type] || {}).cot || 'a-f-G-U-C', affOf(unit));
}
function modesFor(type){
  return (TYPE_META[type] || {}).modes || MODES;
}

// ---------- palette: pick affiliation, click a type to arm, click map to place ----------
// Things that happen at a place. Sizes are the starting radius in metres.
const HAZARD_META = {
  fire:  { word:'Fire', color:'#ff7a38', radius:15, clear:'PUT OUT' },
  flood: { word:'Flood', color:'#2b83ff', radius:150, clear:'CLEAR' },
  zone:  { word:'Restricted area', color:'#b86bff', radius:1500, clear:'CLEAR' },
  fault: { word:'Incident', color:'#ffd23f', clear:'CLEAR' }
};

// ---------- movement tuning ----------
const TICK_MS = 2500;               // sim tick interval for orbit/pattern/inbound
const DEFAULT_ORBIT_RADIUS = 4000;  // metres — sized for a region-scale view
const DEFAULT_PATTERN_KTS = 120;    // default search/mapping speed shown in the config field
const DEFAULT_INBOUND_KTS = 120;   // default inbound-approach speed shown in the config field
const ORBIT_KTS = 120;              // fixed orbit airspeed -> per-tick angular step scales with radius
const KTS_TO_MS = 0.514444;         // knots -> m/s
const MPH_TO_MS = 0.44704;          // miles per hour -> m/s (ground units read in mph)
const ALT_RATE_FPM = 800;           // ft/min climb-or-descent rate for gradual altitude changes
const ALT_TOL_FT = 5;               // snap unit.alt to the target when within this

// ---------- geo helpers (WGS84 sphere, good enough for sim movement) ----------
const R_EARTH_M = 6371000;
const toRad = d => d * Math.PI / 180;
const toDeg = r => r * 180 / Math.PI;
function haversineMeters(lat1, lon1, lat2, lon2){
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2)**2;
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(a)));
}
function bearingDeg(lat1, lon1, lat2, lon2){
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
            Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}
function destPoint(lat, lon, brng, distM){
  const dr = distM / R_EARTH_M, br = toRad(brng), la1 = toRad(lat), lo1 = toRad(lon);
  const la2 = Math.asin(Math.sin(la1) * Math.cos(dr) +
                        Math.cos(la1) * Math.sin(dr) * Math.cos(br));
  const lo2 = lo1 + Math.atan2(Math.sin(br) * Math.sin(dr) * Math.cos(la1),
                               Math.cos(dr) - Math.sin(la1) * Math.sin(la2));
  return [toDeg(la2), ((toDeg(lo2) + 540) % 360) - 180];
}
// Snap a unit already carrying orbitCenter/orbitRadius onto the ring, at the
// bearing from its current actual position -- so entering orbit mode never
// leaves it sitting off-ring. Every scenario-authoring convention in this
// project sets a fresh orbit's `lat`/`lon` equal to the orbit CENTER itself
// (simplest to write), and without this snap the next tick jumps the unit a
// full radius in one TICK_MS step -- a real bug, not just cosmetic: that
// one-tick jump gets measured as actual displacement and reported as a
// wildly inflated speed in telemetry/CoT (verified: a 500m-radius orbit
// read back as ~388kt for a helicopter). 0 bearing (due "east" of the
// center) if the unit is already exactly at the center -- an arbitrary but
// deterministic starting point on the ring, same convention already in use
// live (see setMode).
function snapOntoOrbitRing(unit){
  unit.rejoin = false;
  const [oclat, oclon] = unit.orbitCenter;
  unit.orbitAngle = bearingDeg(oclat, oclon, unit.lat, unit.lon);
  const or = unit.orbitRadius / 111320;
  const oa = unit.orbitAngle * Math.PI/180;
  unit.lat = oclat + or*Math.cos(oa);
  unit.lon = oclon + (or*Math.sin(oa))/Math.cos(oclat*Math.PI/180);
}

function uidFor(type){
  uidCounter[type] = (uidCounter[type] || 0) + 1;
  return (TYPE_META[type].uid || type.toUpperCase()) + '-' + uidCounter[type];
}
function spawnUnit(type, lat, lon, affiliation, callsign){
  type = LEGACY_TYPE_ALIAS[type] || type;
  if(!TYPE_META[type]) type = 'uas_fixed';
  const aff = AFFILIATIONS[affiliation] ? affiliation : DEFAULT_AFFILIATION;
  const uid = uidFor(type);
  const unit = {
    uid, type, callsign: callsign || uid, affiliation: aff,
    lat, lon, alt: TYPE_META[type].defaultAlt || 0,
    mode: 'manual',
    live: false,
    marker: null,
    tickTimer: null,
    orbitAngle: 0,
    orbitCenter: null, orbitRadius: null,
    orbitOverlay: null,   // these overlays and the marker belong to the page
    track: null,          // {course,speed(m/s)} from the last tick, for card telemetry
    altTarget: null,      // ft; when set, tick() ramps unit.alt toward it at ALT_RATE_FPM
    patternPoints: null, patternIdx: 0, patternSpeed: DEFAULT_PATTERN_KTS * KTS_TO_MS,
    inboundStart: null, inboundEnd: null, inboundT: 0, inboundSpeed: DEFAULT_INBOUND_KTS * KTS_TO_MS,
    driveTo: null, driveRoute: null, driveIdx: 0, driveDone: false, driveOffroad: false,
    driveSpeed: null,     // m/s the trainer asked for; null = normal traffic speed for the route
    driveRate: null,      // m/s actually driven
    driveToken: 0, driveError: '', driveOverlay: null,
    headingTo: null, headingCourse: null, headingTurn: null, headingSpeed: 0, headingOverlay: null,
    home: null,           // [lat, lon] a drone returns to on lost link; set at its first START
    link: null,           // set while link/contact is lost, see setLink()
    queue: [], waitUntil: 0,  // later steps of a typed order, see runQueues()
    alert: null, alertTimer: null,   // 911 / emergency alert in progress, see setAlert()
    rejoin: false,        // flying back to its orbit ring after link is restored
    linkOverlay: null
  };
  units[uid] = unit;
  renderMarker(unit);
  renderCard(unit);
  updateCounts();
  recordAction('spawn', { uid, type, callsign: unit.callsign, lat, lon, alt: unit.alt, affiliation: unit.affiliation });
  return uid;
}
const MOVING_MODES = ['orbit','pattern','inbound','drive','heading'];
const isGround = (u) => (TYPE_META[u.type] || {}).dim === 'ground';
// Flip a placed unit's affiliation — re-renders the marker/badge (new colour +
// frame) and re-sends CoT with the new type_string if the unit is live.
function setUnitAffiliation(unit, affKey){
  if(!AFFILIATIONS[affKey] || (unit.affiliation||DEFAULT_AFFILIATION) === affKey) return;
  unit.affiliation = affKey;
  renderMarker(unit); renderCard(unit); renderTelemetrySummary();
  if(unit.live) sendCot(unit, 'update');
  recordAction('affiliation', { uid: unit.uid, affiliation: affKey });
}

// Put a unit in manual, orbit, pattern or inbound. o: { points:[[lat,lon],...], radius (m), kts }
function setMode(unit, mode, o){
  const points = o.points || [];
  // Without these the unit would sit frozen, so say so. Changing only the speed of a set course is fine.
  if(mode==='pattern' && !points.length && !(unit.patternPoints && unit.patternPoints.length)) throw new Error('Tap at least one waypoint on the map before applying.');
  if(mode==='inbound' && points.length!==2 && !(unit.inboundStart && unit.inboundEnd)) throw new Error('Tap both a start and end point on the map before applying.');
  unit.mode = mode;
  unit.driveError = ''; unit.rejoin = false;
  if(mode==='manual' && points.length) [unit.lat, unit.lon] = points[0];
  if(mode==='orbit'){
    unit.orbitCenterAuto = !points.length;              // no point given: circle where it is, and say so on the card
    unit.orbitCenter = points.length ? points[0] : [unit.lat, unit.lon];
    unit.orbitRadius = o.radius || DEFAULT_ORBIT_RADIUS;
    snapOntoOrbitRing(unit);
  }
  if(mode==='pattern'){
    if(points.length){ unit.patternPoints = points; unit.patternIdx = 0; }
    unit.patternSpeed = (o.kts > 0 ? o.kts : DEFAULT_PATTERN_KTS) * KTS_TO_MS;
  }
  if(mode==='inbound'){
    if(points.length===2){
      [unit.inboundStart, unit.inboundEnd] = points;
      unit.inboundT = 0;
      [unit.lat, unit.lon] = unit.inboundStart;
    }
    unit.inboundSpeed = (o.kts > 0 ? o.kts : DEFAULT_INBOUND_KTS) * KTS_TO_MS;
  }
  renderMarker(unit);
  renderCard(unit);
  updateOrbitOverlay(unit);
  renderTelemetrySummary();
  if(unit.live) sendCot(unit, 'update');   // now, not at the next tick (a manual unit has none)
  startTickTimer(unit);
  recordAction('mode', { uid: unit.uid, mode, params: modeParamsOf(unit) });
}

// ---------- 911 alerts and chat ----------
// Both go out as the unit itself, the way its own TAK app would send them, and
// the server marks every one EXERCISE. TAK Server keeps repeating an alert until
// it is cancelled, so stopping or removing a unit cancels its alert first.
const ALERT_KINDS = { '911':'911 alert', bell:'Ring the bell', contact:'In contact' };
const ALERT_RESEND_MS = 10000;      // keeps the alert on the unit as it moves
const CHAT_MAX = 500;
const CONTROL_NAME = 'DISPATCH';    // chat from the trainer rather than a unit
// o: { state:'on'|'cancel', kind } . Returns a line for the trainer, or throws one.
function setAlert(u, o){
  if(o.state === 'cancel'){
    if(!u.alert) return u.callsign + ' has no alert to cancel';
    endAlert(u);
    pushComms({ from: u.callsign, text: 'alert cancelled' });
    recordAction('alert', { uid: u.uid, state: 'cancel' });
    renderMarker(u); renderCard(u); renderTelemetrySummary();
    return u.callsign + ' → alert cancelled';
  }
  needsRadio(u);
  const kind = ALERT_KINDS[o.kind] ? o.kind : '911';
  if(u.alert) endAlert(u);
  u.alert = kind;
  sendCot(u, 'alert');
  // keep it current, except while a replay is paused or the unit can't be heard
  u.alertTimer = setInterval(()=>{ if(!playbackPaused) sendCot(u, 'alert'); }, ALERT_RESEND_MS);
  pushComms({ from: u.callsign, text: ALERT_KINDS[kind], kind: 'alert' });
  recordAction('alert', { uid: u.uid, state: 'on', kind });
  renderMarker(u); renderCard(u); renderTelemetrySummary();
  return u.callsign + ' → ' + ALERT_KINDS[kind] + ' sent';
}
function endAlert(u){
  clearInterval(u.alertTimer); u.alertTimer = null;
  if(!u.alert) return;
  sendCot(u, 'alert-cancel');
  u.alert = null;
}
function needsRadio(u){
  if(!u.live) throw new Error(u.callsign + ' is not live. Press START first.');
  if(isSilent(u)) throw new Error(u.callsign + ' is out of contact, so nobody would hear it.');
}
// u = the unit speaking, or null for the trainer (`from` names them).
function sendChat(u, text, from){
  text = String(text || '').trim().slice(0, CHAT_MAX);
  if(!text) throw new Error('Type a message first.');
  if(u) needsRadio(u);
  const name = u ? u.callsign : (String(from || '').trim().slice(0, 40) || CONTROL_NAME);
  if(u) sendCot(u, 'chat', null, { text });
  else send({ action: 'chat', callsign: name, text });
  pushComms({ from: name, text });
  recordAction('chat', u ? { uid: u.uid, text } : { from: name, text });
  return name + ' → message sent';
}

// ---------- heading: fly a compass direction until told otherwise ----------
// Headings are degrees true. Turns are flown, not snapped: 3 degrees a second
// (a standard-rate turn), slower for fast aircraft so the bank stays near 30
// degrees, quicker for small drones.
const HEADING_KTS = { uas_rotary:25, uas_fixed:50, helicopter:110, utility_helo:110, medevac_helo:120, attack_helo:120,
  fighter:420, attack_air:350, bomber:400, cargo_air:300, tanker:350, isr_air:200, patrol_air:250 };
const MAX_TURN_RATE = { uas_rotary:20, uas_fixed:10 };   // degrees a second; others 3
const norm360 = (d) => ((d % 360) + 360) % 360;
const hdgText = (d) => String(Math.round(norm360(d)) || 360).padStart(3, '0') + '°';
// Which way a unit is going now, or null if it isn't moving.
function currentCourse(u){
  if(u.mode === 'heading' && u.headingCourse != null) return u.headingCourse;
  return u.live && MOVING_MODES.includes(u.mode) && u.track && Number.isFinite(u.track.course) ? u.track.course : null;
}
// Keep the speed it has; a unit that isn't moving gets a normal one for its type.
function headingSpeedFor(u){
  if(u.mode === 'heading' && u.headingSpeed > 0) return u.headingSpeed;
  if(currentCourse(u) != null && u.track && u.track.speed > 5) return u.track.speed;
  return (HEADING_KTS[u.type] || 120) * KTS_TO_MS;
}
function turnRate(type, speed){
  return Math.min(MAX_TURN_RATE[type] || 3, toDeg(9.81 * Math.tan(toRad(30)) / Math.max(1, speed)));
}
// o: { headingTo | headingBy (degrees, with headingTurn), headingTurn:'left'|'right'|null,
//      headingSpeed (m/s), headingAlt (ft), headingCourse (from a recording) }
// Returns a line for the trainer; throws one if the order can't be flown.
function flyHeading(u, o){
  if(isGround(u)) throw new Error(u.callsign + ' is a ground unit. Give it a place to drive to instead.');
  let course = Number.isFinite(o.headingCourse) ? norm360(o.headingCourse) : currentCourse(u);
  let to = o.headingTo, turn = o.headingTurn || null;
  if(!Number.isFinite(to)){
    if(course == null) throw new Error(u.callsign + ' isn\'t moving, so there is nothing to turn from. Give it a heading.');
    to = course + (turn === 'left' ? -o.headingBy : o.headingBy);
  }
  to = norm360(to);
  const speed = o.headingSpeed > 0 ? o.headingSpeed : headingSpeedFor(u);
  if(course == null) course = to;                       // standing still: just go that way
  const off = norm360(to - course);
  if(off < 1 || off > 359) turn = null;                 // already on it, don't fly a full circle
  else if(!turn) turn = off <= 180 ? 'right' : 'left';
  u.mode = 'heading'; u.driveError = ''; u.rejoin = false;
  Object.assign(u, { headingTo: to, headingTurn: turn, headingCourse: turn ? course : to, headingSpeed: speed });
  if(Number.isFinite(o.headingAlt)){
    if(u.live) u.altTarget = o.headingAlt; else u.alt = o.headingAlt;
  }
  renderMarker(u); renderCard(u); updateOrbitOverlay(u); renderTelemetrySummary();
  startTickTimer(u);
  if(u.live) sendCot(u, 'update');
  recordAction('mode', { uid: u.uid, mode: 'heading', params: modeParamsOf(u) });
  if(Number.isFinite(o.headingAlt)) recordAction('altitude', { uid: u.uid, alt: o.headingAlt });
  return u.callsign + ' → ' + (turn ? 'turning ' + turn + ' to ' : 'flying ') + hdgText(to)
    + ' at ' + Math.round(speed / KTS_TO_MS) + ' kts'
    + (Number.isFinite(o.headingAlt) ? ', altitude ' + Math.round(o.headingAlt) + ' ft' : '')
    + (u.live ? '' : ' once started');
}
// Move s (lat, lon, headingCourse, headingTurn, headingTo) along for `seconds`.
// Half-second steps keep a turn round.
function advanceHeading(s, type, seconds){
  const rate = turnRate(type, s.headingSpeed);
  for(let left = seconds; left > 1e-6; left -= 0.5){
    const dt = Math.min(0.5, left);
    if(s.headingTurn){
      const sign = s.headingTurn === 'left' ? -1 : 1;
      const toGo = norm360(sign * (s.headingTo - s.headingCourse));
      if(toGo <= rate * dt){ s.headingCourse = s.headingTo; s.headingTurn = null; }
      else s.headingCourse = norm360(s.headingCourse + sign * rate * dt);
    }
    [s.lat, s.lon] = destPoint(s.lat, s.lon, s.headingCourse, s.headingSpeed * dt);
  }
}
function stepHeading(u){
  const turning = u.headingTurn;
  advanceHeading(u, u.type, TICK_MS / 1000);
  if(turning && !u.headingTurn){
    renderSummary(u);
  }
}

// ---------- lost link / lost contact ----------
// A drone that loses link flies home and lands, holds and then flies home, or
// goes silent. Anything else can only go silent ("lost contact"). A silent unit
// keeps doing its job in the sim and stays visible to the trainer, but nothing
// is sent for it, so it ages off trainees' maps. The unit's own mode is left
// untouched underneath, so restoring link puts it back to work.
const DEFAULT_HOLD_S = 60;
const LINK_BEHAVIORS = ['home','hold','silent'];
const isUas = (u) => /^uas_/.test(u.type);
const canHover = (u) => u.type === 'uas_rotary';
const lostWord = (u) => isUas(u) ? 'Lost link' : 'Lost contact';
const linkBlocks = (u) => !!u.link && isUas(u);   // nobody can steer a drone without link
const isSilent = (u) => !!u.link && u.link.behavior === 'silent';
const linkFlying = (u) => !!u.link && (u.link.phase === 'hold' || u.link.phase === 'home');
// opts: { state:'lost'|'restored', behavior, holdS, returnAlt (ft), home:[lat,lon] }
// Returns a line for the trainer.
function setLink(u, opts){
  if(opts.state === 'restored'){
    if(!u.link) return u.callsign + ' already has ' + (isUas(u) ? 'link' : 'contact');
    const k = u.link;
    u.link = null; u.track = null;
    if(k.behavior !== 'silent'){
      u.altTarget = k.prevAlt;                  // climb back to where it was working
      u.rejoin = u.mode === 'orbit';            // fly back to the ring, no jump
      if(u.mode === 'heading'){                 // turn back onto the heading from here
        u.headingCourse = k.course;
        u.headingTurn = norm360(u.headingTo - k.course) <= 180 ? 'right' : 'left';
      }
    }
    recordAction('link', { uid: u.uid, state:'restored' });
    showLink(u);
    const note = u.callsign + (isUas(u) ? ' → link restored' : ' → back in contact');
    cmdStatus(note, 'ok');
    return note;
  }
  if(!u.live) return u.callsign + ' is not live. Press START first.';
  let behavior = LINK_BEHAVIORS.includes(opts.behavior) ? opts.behavior : 'home';
  if(!isUas(u)) behavior = 'silent';
  if(opts.home) u.home = [opts.home[0], opts.home[1]];
  const holdS = opts.holdS > 0 ? Math.min(3600, opts.holdS) : DEFAULT_HOLD_S;
  const moving = u.track && u.track.speed > 5;
  u.link = {
    behavior, home: u.home || [u.lat, u.lon],
    phase: behavior === 'silent' ? 'silent' : behavior,
    holdLeft: holdS,
    prevAlt: opts.prevAlt != null ? opts.prevAlt : u.link ? u.link.prevAlt : (u.altTarget != null ? u.altTarget : u.alt),
    speed: opts.speed > 0 ? opts.speed : moving ? u.track.speed : (canHover(u) ? 15 : 30),     // m/s
    course: Number.isFinite(opts.course) ? opts.course : u.track ? u.track.course : 0,
    circle: null
  };
  u.rejoin = false;
  if(behavior !== 'silent') u.altTarget = opts.returnAlt != null ? opts.returnAlt : null;
  recordAction('link', { uid: u.uid, state:'lost', behavior, holdS, returnAlt: opts.returnAlt == null ? null : opts.returnAlt, home: u.link.home });
  showLink(u);
  const note = u.callsign + ' → ' + (behavior === 'silent' ? lostWord(u).toLowerCase() + ', silent'
    : behavior === 'hold' ? 'lost link, holding ' + Math.round(holdS) + ' s, then flying home' : 'lost link, flying home');
  cmdStatus(note, 'ok');
  return note;
}
function showLink(u){
  renderMarker(u); renderCard(u); updateOrbitOverlay(u); updateLinkOverlay(u); renderTelemetrySummary();
  startTickTimer(u);
  if(u.live) sendCot(u, 'update');
}
// A fixed-wing drone can't hover: circle, starting from where it is and keeping its heading.
function circleStep(u, k){
  const radius = 300;
  if(!k.circle){
    const c = destPoint(u.lat, u.lon, k.course + 90, radius);
    k.circle = { center: c, angle: bearingDeg(c[0], c[1], u.lat, u.lon) };
  }
  k.circle.angle = (k.circle.angle + toDeg(k.speed * TICK_MS / 1000 / radius)) % 360;
  [u.lat, u.lon] = destPoint(k.circle.center[0], k.circle.center[1], k.circle.angle, radius);
}
function stepLink(u){
  const k = u.link;
  if(k.phase === 'hold'){
    if(!canHover(u)) circleStep(u, k);
    k.holdLeft -= TICK_MS / 1000;
    if(k.holdLeft <= 0){ k.phase = 'home'; k.circle = null; }
  } else if(k.phase === 'home'){
    const step = k.speed * (TICK_MS / 1000);
    const dist = haversineMeters(u.lat, u.lon, k.home[0], k.home[1]);
    if(dist <= step){
      if(dist > 0.5) k.course = bearingDeg(u.lat, u.lon, k.home[0], k.home[1]);
      u.lat = k.home[0]; u.lon = k.home[1];
      k.phase = 'arrived';
      if(canHover(u)) u.altTarget = 0;         // alt is above ground: land
    } else {
      k.course = bearingDeg(u.lat, u.lon, k.home[0], k.home[1]);
      [u.lat, u.lon] = destPoint(u.lat, u.lon, k.course, step);
    }
  } else if(k.phase === 'arrived' && !canHover(u)) circleStep(u, k);
  updateLinkOverlay(u);
  renderSummary(u);
}
// After link comes back: fly to the nearest point on the orbit ring, then resume.
function stepRejoin(u){
  const [clat, clon] = u.orbitCenter;
  const brng = bearingDeg(clat, clon, u.lat, u.lon);
  const entry = destPoint(clat, clon, brng, u.orbitRadius);
  const step = ORBIT_KTS * KTS_TO_MS * (TICK_MS / 1000);
  if(haversineMeters(u.lat, u.lon, entry[0], entry[1]) <= step) snapOntoOrbitRing(u);
  else [u.lat, u.lon] = destPoint(u.lat, u.lon, bearingDeg(u.lat, u.lon, entry[0], entry[1]), step);
}

// ---------- drive: ground units on roads ----------
// driveUnit() asks findRoute() for a road, then tick() moves the unit
// along it. The unit waits where it is until the route arrives. If there is no
// route it holds and says why: it never silently cuts across country.
const OFFROAD_MPH = 10, FOOT_MPH = 3;
const onFoot = (u) => u.type === 'infantry';
const canDrive = (u) => modesFor(u.type).includes('drive');
const milesText = (m) => { const mi = m / 1609.344; return (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' mi'; };
function driveMetersLeft(u){
  if(!u.driveRoute || u.driveDone) return 0;
  let m = 0, at = [u.lat, u.lon];
  for(let i = u.driveIdx; i < u.driveRoute.length; i++){
    m += haversineMeters(at[0], at[1], u.driveRoute[i][0], u.driveRoute[i][1]);
    at = u.driveRoute[i];
  }
  return m;
}
async function driveUnit(u, to, opts){
  opts = opts || {};
  const token = ++u.driveToken;
  u.mode = 'drive';
  u.driveTo = [to[0], to[1]]; u.driveSpeed = opts.speed || null; u.driveOffroad = !!opts.offroad;
  u.driveRoute = null; u.driveRate = null; u.driveIdx = 0; u.driveDone = false; u.driveError = ''; u.track = null;
  showDrive(u);
  let route, rate, gap = 0, failed = '';
  if(u.driveOffroad){
    route = [[u.lat, u.lon], u.driveTo];
    rate = (onFoot(u) ? FOOT_MPH : OFFROAD_MPH) * MPH_TO_MS;
  } else {
    try{
      const j = await findRoute([u.lat, u.lon], to, onFoot(u) ? 'walking' : 'driving');
      route = j.points; gap = j.endGapM;
      rate = j.durationS > 0 && j.distanceM > 0 ? j.distanceM / j.durationS : 30 * MPH_TO_MS;
    }catch(e){ failed = e.message || 'route lookup failed'; }
  }
  // removed, given another order, or re-routed while we waited
  if(units[u.uid] !== u || u.mode !== 'drive' || u.driveToken !== token) return;
  if(failed){
    u.mode = 'manual';
    u.driveError = 'Not moving: ' + failed;
    showDrive(u);
    cmdStatus(u.callsign + ': ' + failed + ' It is holding where it is.', 'err');
    return;
  }
  u.driveRoute = route;
  u.driveRate = u.driveSpeed || rate;
  showDrive(u);
  if(!(playingBack && playbackPaused)) startTickTimer(u);   // resume starts it if we're paused
  recordAction('mode', { uid: u.uid, mode: 'drive', params: modeParamsOf(u) });
  cmdStatus(u.callsign + ' → ' + milesText(driveMetersLeft(u)) + (u.driveOffroad ? ' cross-country' : ' by road')
    + (gap > 150 ? '; the road ends ' + milesText(gap) + ' short of that point' : ''), 'ok');
}
function showDrive(u){
  renderMarker(u); renderCard(u); updateOrbitOverlay(u); renderTelemetrySummary();
}
// The unit was moved by hand partway: find a new route from where it is now.
function redrive(u){
  if(u.mode === 'drive' && !u.driveDone && !playingBack) driveUnit(u, u.driveTo, { speed: u.driveSpeed, offroad: u.driveOffroad });
}
function stepDrive(u){
  if(!u.driveRoute || u.driveDone) return;
  let budget = u.driveRate * (TICK_MS / 1000);
  while(budget > 0 && u.driveIdx < u.driveRoute.length){
    const tgt = u.driveRoute[u.driveIdx];
    const dist = haversineMeters(u.lat, u.lon, tgt[0], tgt[1]);
    if(dist <= budget){
      u.lat = tgt[0]; u.lon = tgt[1];
      budget -= dist;
      u.driveIdx++;
    } else {
      const p = destPoint(u.lat, u.lon, bearingDeg(u.lat, u.lon, tgt[0], tgt[1]), budget);
      u.lat = p[0]; u.lon = p[1];
      budget = 0;
    }
  }
  if(u.driveIdx >= u.driveRoute.length){
    u.driveDone = true;      // stays live: the tick loop keeps it on everyone's map
    removeDriveOverlay(u);
  }
  renderSummary(u);
}

// ---------- start/stop/remove ----------
// Create the movement tick loop if this unit needs one and doesn't have one.
// Purely additive: it never tears an existing loop down, so switching to manual
// just leaves the loop running (tick() no-ops for manual beyond a keepalive CoT).
// A pending altitude ramp (altTarget) also warrants a loop, even for a
// stationary manual unit — it keeps running afterwards like any manual unit.
function startTickTimer(unit){
  if(unit.tickTimer || !unit.live) return;
  if(unit.mode==='orbit' || unit.mode==='pattern' || unit.mode==='inbound' || unit.mode==='drive' || unit.mode==='heading' || unit.link || unit.altTarget != null){
    unit.tickTimer = setInterval(()=>tick(unit), TICK_MS);
  }
}
function stopTickTimer(unit){
  clearInterval(unit.tickTimer);
  unit.tickTimer = null;
}
function startUnit(uid){
  const unit = units[uid];
  unit.live = true;
  if(!unit.home) unit.home = [unit.lat, unit.lon];
  stopTickTimer(unit);
  sendCot(unit, 'start');
  startTickTimer(unit);
  renderCard(unit); updateCounts();
  updateOrbitOverlay(unit);
  renderTelemetrySummary();
  recordAction('start', { uid });
}
function stopUnit(uid){
  const unit = units[uid];
  endAlert(unit);
  unit.queue = []; unit.waitUntil = 0;
  unit.live = false;
  unit.link = null; unit.rejoin = false;
  removeLinkOverlay(unit);
  removeHeadingOverlay(unit);
  stopTickTimer(unit);
  removeOrbitOverlay(unit);
  sendCot(unit, 'stop');
  renderCard(unit); updateCounts();
  renderTelemetrySummary();
  recordAction('stop', { uid });
}
function removeUnit(uid){
  const unit = units[uid];
  endAlert(unit);
  stopTickTimer(unit);
  removeOrbitOverlay(unit);
  removeLinkOverlay(unit);
  removeHeadingOverlay(unit);
  sendCot(unit, 'remove');
  recordAction('remove', { uid });
  delete units[uid];
  eraseUnit(unit);
  updateCounts();
  renderTelemetrySummary();
}
// Move unit.alt one tick's worth toward unit.altTarget at ALT_RATE_FPM.
// Snaps and clears the target once within ALT_TOL_FT (or one step) of it.
// Independent of horizontal movement — applies in any mode, stationary included.
function stepAltitude(unit){
  if(unit.altTarget == null) return;
  const stepFt = ALT_RATE_FPM * (TICK_MS / 60000); // ft this tick
  const diff = unit.altTarget - unit.alt;
  if(Math.abs(diff) <= stepFt || Math.abs(diff) <= ALT_TOL_FT){
    unit.alt = unit.altTarget;
    unit.altTarget = null;
  } else {
    unit.alt += Math.sign(diff) * stepFt;
  }
}
function tick(unit){
  if(!unit.live) return;
  const fromLat = unit.lat, fromLon = unit.lon;
  if(unit.link && !isSilent(unit)){
    stepLink(unit);              // a drone on its lost-link program ignores its mode
  } else if(unit.mode==='orbit' && unit.orbitCenter && unit.rejoin){
    stepRejoin(unit);
  } else if(unit.mode==='orbit' && unit.orbitCenter){
    // Angular step derived from a fixed orbit airspeed so a larger radius doesn't
    // turn into an unrealistically fast track: dTheta = (v / r) * tick seconds.
    const omegaDeg = toDeg((ORBIT_KTS * KTS_TO_MS / unit.orbitRadius) * (TICK_MS / 1000));
    unit.orbitAngle = (unit.orbitAngle + omegaDeg) % 360;
    const [clat, clon] = unit.orbitCenter;
    const rad = unit.orbitRadius / 111320; // rough meters->deg
    const rad2 = unit.orbitAngle * Math.PI/180;
    unit.lat = clat + rad*Math.cos(rad2);
    unit.lon = clon + (rad*Math.sin(rad2))/Math.cos(clat*Math.PI/180);
  } else if(unit.mode==='heading' && unit.headingTo != null){
    stepHeading(unit);
  } else if(unit.mode==='pattern' && unit.patternPoints && unit.patternPoints.length){
    // Move at real ground speed toward the current target waypoint, rather than
    // teleporting a whole leg per tick. Budget = speed * tick seconds; consume it
    // leg by leg so short legs don't stall a fast unit.
    const spd = unit.patternSpeed || (DEFAULT_PATTERN_KTS * KTS_TO_MS); // m/s
    let budget = spd * (TICK_MS / 1000); // metres available this tick
    let guard = 0;
    while(budget > 0 && guard++ < 64){
      const tgt = unit.patternPoints[unit.patternIdx];
      const dist = haversineMeters(unit.lat, unit.lon, tgt[0], tgt[1]);
      if(dist <= budget){
        // reach this waypoint, spend the distance, advance to the next
        unit.lat = tgt[0]; unit.lon = tgt[1];
        budget -= dist;
        unit.patternIdx = (unit.patternIdx + 1) % unit.patternPoints.length;
      } else {
        const brng = bearingDeg(unit.lat, unit.lon, tgt[0], tgt[1]);
        const [nlat, nlon] = destPoint(unit.lat, unit.lon, brng, budget);
        unit.lat = nlat; unit.lon = nlon;
        budget = 0;
      }
    }
  } else if(unit.mode==='inbound' && unit.inboundStart && unit.inboundEnd){
    // Real distance-based approach: step toward the landing point at inboundSpeed
    // rather than covering a fixed fraction of the leg each tick.
    // dispSpeed (optional) lets a unit move across the map faster than its real
    // performance for pacing/runtime reasons, without lying about its stats —
    // telemetry/CoT below still report inboundSpeed (the unit's true speed),
    // never the accelerated on-screen rate.
    const step = (unit.dispSpeed || unit.inboundSpeed || (DEFAULT_INBOUND_KTS * KTS_TO_MS)) * (TICK_MS / 1000);
    const dist = haversineMeters(unit.lat, unit.lon, unit.inboundEnd[0], unit.inboundEnd[1]);
    if(dist <= step){
      unit.lat = unit.inboundEnd[0]; unit.lon = unit.inboundEnd[1];
      unit.inboundT = 1;                 // arrived — one final CoT is sent below, then it ages out
      if(unit.altTarget == null) stopTickTimer(unit);   // still climbing or descending: not done yet
    } else {
      const brng = bearingDeg(unit.lat, unit.lon, unit.inboundEnd[0], unit.inboundEnd[1]);
      const [nlat, nlon] = destPoint(unit.lat, unit.lon, brng, step);
      unit.lat = nlat; unit.lon = nlon;
      unit.inboundT = 0;
    }
  }
  if(unit.mode==='drive') stepDrive(unit);   // ground only, so never on a lost-link program
  updateHeadingOverlay(unit);
  stepAltitude(unit);            // gradual climb/descent toward unit.altTarget
  renderMarker(unit);
  // Derive an instantaneous track from how far / which way the unit actually
  // moved this tick. A unit that didn't move (manual, or a pattern unit parked
  // on its last waypoint) gets no track rather than a bogus course at speed 0.
  // A dispSpeed unit reports its true inboundSpeed here, not the accelerated
  // rate it's actually covering ground at — course (heading) is still real.
  const movedM = haversineMeters(fromLat, fromLon, unit.lat, unit.lon);
  const track = movedM > 0.5
    ? { course: bearingDeg(fromLat, fromLon, unit.lat, unit.lon),
        speed: unit.dispSpeed && unit.mode === 'inbound' && !unit.link ? (unit.inboundSpeed || 0) : movedM / (TICK_MS / 1000) }
    : null;
  unit.track = track;          // stash for the card's live telemetry line
  updateTelemetry(unit);       // in-place DOM update, no renderCard()
  renderTelemetrySummary();    // refresh the read-only monitoring table
  sendCot(unit, 'update', track);
}

// ---------- relay ----------
function sendCot(unit, action, track, extra){
  unit.sentAt = Date.now();
  const payload = {
    uid: unit.uid, callsign: unit.callsign,
    type: unit.type,                                        // sim palette key (info)
    type_string: cotForUnit(unit),                          // classic CoT type (type + affiliation), stamped by the backend
    lat: unit.lat, lon: unit.lon, hae: unit.alt,
    mode: unit.mode, action
  };
  // course (deg true) + speed (m/s) only for moving, tick-driven updates
  if(track && Number.isFinite(track.course) && Number.isFinite(track.speed)){
    payload.course = track.course;
    payload.speed = track.speed;
  }
  if(unit.alert) payload.kind = unit.alert;
  Object.assign(payload, extra);
  if(unit.link) payload.note = lostWord(unit).toUpperCase();
  // nothing is heard from a silent unit; the trainer's clean-up still goes out
  if(isSilent(unit) && !['stop', 'remove', 'alert-cancel'].includes(action))return;
  send(payload);
}
// Fires, floods and incidents go to trainees too. A fresh uid each time, so one
// that was cleared can come back.
const HAZARD_RING_POINTS = 36;
const hazardUid = () => 'SimTAK-hazard-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
function sendHazard(h){
  if(h.lat === 0 && h.lon === 0) return;          // "clear the previous one" convention in written scenarios
  if(!h.uid) h.uid = hazardUid();
  const payload = { action:'hazard', uid:h.uid, kind: fires[h.id] === h ? h.kind : 'fault', lat:h.lat, lon:h.lon, label:h.label || undefined };
  if(payload.kind !== 'fault'){
    const r = h.radius || h.startRadius;
    payload.ring = h.kind === 'flood' ? floodRing(h.lat, h.lon, r, h.seed)
      : Array.from({ length:HAZARD_RING_POINTS }, (_, i)=>{ const a = i / HAZARD_RING_POINTS * 2 * Math.PI;
          return [h.lat + r * Math.cos(a) / 111320, h.lon + r * Math.sin(a) / (111320 * Math.cos(h.lat * Math.PI / 180))]; });
    if(/^#[0-9a-f]{6}$/i.test(h.color || '')) payload.color = h.color;
  } else if(h.kind === 'life-safety') payload.color = '#ff3b3b';
  h.sentAt = Date.now(); h.sentRadius = h.radius;
  send(payload);
}
function unsendHazard(h){
  if(h.uid) send({ action:'hazard-clear', uid:h.uid, lat:h.lat, lon:h.lon });
}
// TAK drops anything it hasn't heard about for two minutes. Moving units report
// every tick; repeat the rest (parked units, a paused or finished replay, hazards).
const KEEPALIVE_MS = 30000;
const keepAlive = setInterval(()=>{
  const now = Date.now();
  for(const u of Object.values(units)) if(u.live && !u.tickTimer && now - (u.sentAt || 0) >= KEEPALIVE_MS) sendCot(u, 'update');
  for(const h of [...Object.values(fires), ...Object.values(faults)])
    if(h.radius !== h.sentRadius || now - (h.sentAt || 0) >= KEEPALIVE_MS) sendHazard(h);
}, 5000);

// ---------- recording ----------
// The recorder only watches: each thing that happens to a unit or hazard calls
// recordAction() once.
let scenarioActions = [];
let recording = false, recPaused = false;
let recStartTime = 0, recPausedAccum = 0, recPauseMark = 0;
let loadedScenario = null;          // array of actions from Load (or a just-finished recording)
let freshRecording = null;          // the recording just made, until something else is loaded
let playbackTimers = [];
let playingBack = false, playbackPaused = false;
let playbackStart = 0, playbackOffset = 0;
let playbackQueue = [];
let playbackUidMap = {};            // recorded uid -> live uid for this playback run
// ms since recording origin, excluding time spent paused
function recNow(){ return Date.now() - recStartTime - recPausedAccum; }
let playbackClearing = false;   // true while a Play/Stop reset despawns old units
function recordAction(action, details){
  if(!recording || recPaused || playingBack || playbackClearing) return;   // never record our own playback / its resets
  scenarioActions.push(Object.assign({ t: recNow(), action }, details));
  scRecMeta();
}
// snapshot of the mode-relevant unit fields, so playback can restore a mode
function modeParamsOf(u){
  return {
    lat:u.lat, lon:u.lon,
    orbitCenter:u.orbitCenter, orbitRadius:u.orbitRadius, orbitAngle:u.orbitAngle, orbitCenterAuto:u.orbitCenterAuto, rejoin:u.rejoin,
    patternPoints:u.patternPoints, patternIdx:u.patternIdx, patternSpeed:u.patternSpeed,
    inboundStart:u.inboundStart, inboundEnd:u.inboundEnd, inboundT:u.inboundT, inboundSpeed:u.inboundSpeed,
    ...(u.mode === 'heading' ? { headingTo:u.headingTo, headingTurn:u.headingTurn, headingCourse:u.headingCourse, headingSpeed:u.headingSpeed } : {}),
    ...(u.mode === 'drive' ? { driveTo:u.driveTo, driveRoute:u.driveRoute, driveRate:u.driveRate, driveSpeed:u.driveSpeed, driveOffroad:u.driveOffroad } : {})
  };
}
// Everything already on the map when REC is pressed, as it is at that moment:
// a unit halfway along its route goes on from there, a growing fire keeps growing.
function recordWhatsThere(){
  const left = (h)=> !h.durationMs ? {} : { durationMs: Math.max(1, Math.round(h.remainingMs != null ? h.remainingMs : h.clearAtClock - playbackClockNow())) };
  for(const u of Object.values(units)){
    recordAction('spawn', { uid:u.uid, type:u.type, callsign:u.callsign, lat:u.lat, lon:u.lon, alt:u.alt, affiliation:u.affiliation,
      ...(u.home ? { home:u.home } : {}), ...(u.tag ? { tag:u.tag } : {}) });
    if(u.live) recordAction('start', { uid:u.uid });
    const flying = u.link && u.link.behavior !== 'silent';        // off its task on a lost-link program
    const params = { ...modeParamsOf(u), ...(u.dispSpeed ? { dispSpeed:u.dispSpeed } : {}), ...(flying && u.mode === 'orbit' ? { rejoin:true } : {}) };
    if(u.mode === 'drive') params.driveRoute = (u.driveRoute || []).slice(u.driveIdx);
    // a finished drive is just a parked unit; one still finding its route records itself when it has it;
    // a unit left over from a finished replay is standing still
    const idle = u.mode === 'manual' || (u.mode === 'drive' && (u.driveDone || !u.driveRoute)) || (u.live && !u.tickTimer);
    if(!idle) recordAction('mode', { uid:u.uid, mode:u.mode, params });
    if(u.altTarget != null && !flying) recordAction('altitude', { uid:u.uid, alt:u.altTarget });
    if(u.alert) recordAction('alert', { uid:u.uid, state:'on', kind:u.alert });
    if(u.link){
      const k = u.link;
      recordAction('link', { uid:u.uid, state:'lost', behavior: k.phase === 'hold' ? 'hold' : k.behavior === 'silent' ? 'silent' : 'home',
        ...(k.phase === 'hold' ? { holdS: Math.max(1, k.holdLeft) } : {}), returnAlt: u.altTarget, home:k.home, prevAlt:k.prevAlt, speed:k.speed, course:k.course });
    }
  }
  for(const f of Object.values(fires)) recordAction(f.kind, { id:f.id, lat:f.lat, lon:f.lon, label:f.label, startRadius:f.radius,
    endRadius: f.endRadius, growMs: Math.max(1, Math.round(f.growMs - f.grownMs)), seed:f.seed, ...(f.color ? { color:f.color } : {}), ...left(f) });
  for(const f of Object.values(faults)) recordAction('fault', { id:f.id, lat:f.lat, lon:f.lon, label:f.label, kind:f.kind, placed:f.placed, ...left(f) });
  for(const f of Object.values(lines)) recordAction('line', { id:f.id, from:f.from, to:f.to, color:f.color, dashed:f.dashed, label:f.label, ...left(f) });
}

function recordStart(){
  if(recording) return;
  if(playingBack) throw new Error('stop the replay before recording');
  scenarioActions = [];
  recording = true; recPaused = false; recPausedAccum = 0;
  recStartTime = Date.now();
  recordWhatsThere();
}
function recordPause(){
  if(!recording) return;
  recPaused = !recPaused;
  if(recPaused) recPauseMark = Date.now();
  else recPausedAccum += Date.now() - recPauseMark;
}
// Returns the recording, which is also loaded ready to play.
function recordStop(){
  if(!recording) return [];
  if(scenarioActions.length){
    if(recPaused) recPausedAccum += Date.now() - recPauseMark;
    scenarioActions.push({ t: recNow(), action:'end' });     // how long it ran, so a replay doesn't stop at the last thing you did
    loadedScenario = freshRecording = scenarioActions.slice();
  }
  recording = false; recPaused = false;
  return scenarioActions;
}

// Apply a validated command object from /sim-command/parse to its unit,
// reusing the same paths the cards / playback use (incl. altitude ramp).
function applyLiveCommand(c){
  if(c.action === 'hazard') return changeHazard(c.id, c);
  if(c.action === 'hazard-add'){ placeHazard(c.kind, c.lat, c.lon, c); return c.label || HAZARD_META[c.kind].word; }
  if(c.action === 'spawn'){
    // create a brand-new unit and put it on station immediately
    const uid = spawnUnit(c.type, c.lat, c.lon, c.affiliation || DEFAULT_AFFILIATION, c.callsign);
    const nu = units[uid];
    startUnit(uid);                         // inject -> live now (also renders card + telemetry)
    renderCard(nu);
    const label = (TYPE_META[c.type] || {}).label || c.type;
    return 'spawned ' + ((AFFILIATIONS[nu.affiliation] || {}).label || '') + ' ' + label + ' "' + nu.callsign + '"';
  }
  if(c.action === 'chat' && !c.uid) return sendChat(null, c.text, c.from);
  const u = units[c.uid];
  if(!u) return 'unit ' + c.uid + ' is no longer on station';
  if(c.action === 'chat') return sendChat(u, c.text);
  if(c.action === 'alert') return setAlert(u, c);
  if(c.action === 'link') return setLink(u, c);
  if(linkBlocks(u) && (c.action === 'altitude' || c.action === 'mode')) throw new Error(u.callsign + ' has lost link. Restore it first.');
  if(c.action === 'altitude'){
    if(u.live){ u.altTarget = c.alt; startTickTimer(u); }
    else { u.alt = c.alt; }
    renderCard(u); updateTelemetry(u); renderTelemetrySummary();
    recordAction('altitude', { uid: u.uid, alt: c.alt });
    return u.callsign + ' → altitude ' + Math.round(c.alt) + ' ft' + (u.live ? ' (ramping)' : '');
  }
  if(c.action === 'callsign'){
    u.callsign = c.callsign;
    labelUnit(u, u.callsign);
    renderCard(u); renderTelemetrySummary();
    if(u.live) sendCot(u, 'update');
    recordAction('callsign', { uid: u.uid, callsign: u.callsign });
    return 'callsign → ' + u.callsign;
  }
  if(c.action === 'reposition'){
    u.lat = c.lat; u.lon = c.lon;
    renderMarker(u);
    if(u.live) sendCot(u, 'update');
    recordAction('reposition', { uid: u.uid, lat: u.lat, lon: u.lon });
    redrive(u);
    return u.callsign + ' → repositioned';
  }
  if(c.action === 'mode' && c.mode === 'heading') return flyHeading(u, c.params || {});
  if(c.action === 'wait'){ u.waitUntil = Date.now() + c.seconds * 1000; return u.callsign + ' → waiting'; }
  if(c.action === 'mode' && c.mode === 'inbound' && isGround(u)){
    // "go to ..." means drive for a ground unit; the parser sends inbound for every type
    if(!canDrive(u)) throw new Error(u.callsign + ' is a fixed site and can\'t move');
    driveUnit(u, c.params.inboundEnd, { offroad: c.offroad, speed: c.speed });
    return u.driveRoute ? lastNote : u.callsign + ' → finding a route…';
  }
  if(c.action === 'mode'){
    u.mode = c.mode; u.driveError = ''; u.rejoin = false;
    const { lat, lon, ...params } = c.params || {};   // a unit flies there from where it is, it never jumps
    if(u.mode === 'orbit' && !params.orbitCenter) params.orbitCenter = [u.lat, u.lon];
    Object.assign(u, params);
    if(u.mode === 'inbound'){ u.inboundStart = [u.lat, u.lon]; u.inboundT = 0; u.dispSpeed = null; }
    if(u.mode === 'orbit') u.rejoin = true;
    renderMarker(u); renderCard(u); updateOrbitOverlay(u); renderTelemetrySummary();
    startTickTimer(u);
    if(u.live) sendCot(u, 'update');
    recordAction('mode', { uid: u.uid, mode: u.mode, params: modeParamsOf(u) });
    return u.callsign + (u.mode === 'inbound' ? ' → inbound (transiting)' : ' → ' + u.mode);
  }
  if(c.action === 'affiliation'){
    setUnitAffiliation(u, c.affiliation);
    return u.callsign + ' → ' + (AFFILIATIONS[c.affiliation] || {}).label;
  }
  if(c.action === 'remove'){
    const cs = u.callsign;
    removeUnit(u.uid);           // pulls the marker/card/timers, sends a CoT remove, records it
    return cs + ' removed from the map';
  }
  return 'unknown action';
}
// ---------- typed orders ----------
// The server reads the words (backend/orders.js); this carries out the steps.
let lastOrdered = [];      // who "it" and "them" mean in the next order
// Do the first steps now and line the rest up on their units.
function runOrder(steps){
  const made = {}, notes = [], later = [], replaced = new Set();
  const who = new Set();
  for(const s of steps){
    const c = Object.assign({}, s.command);
    if(made[c.uid]) c.uid = made[c.uid];
    if(made[c.id]) c.id = made[c.id];
    const u = units[c.uid];
    // a new movement order replaces whatever the unit still had to do
    if(u && !replaced.has(c.uid) && (c.action === 'mode' || c.action === 'wait')){ replaced.add(c.uid); clearQueue(u); u.driveError = ''; }
    if(c.uid) who.add(c.uid);
    if(s.after && u){ u.queue.push({ command: c, label: s.label }); later.push(u); continue; }
    const before = new Set(Object.keys(units));
    if(c.action === 'hazard-add'){ made[c.ref] = placeHazard(c.kind, c.lat, c.lon, c); notes.push(s.label); continue; }
    notes.push(c.action === 'mode' && c.mode === 'inbound' && u ? (applyLiveCommand(c), u.callsign + ' → ' + s.label) : applyLiveCommand(c));
    if(c.action === 'spawn'){
      const uid = Object.keys(units).find(k=>!before.has(k));
      if(uid){ made[c.ref] = uid; who.add(uid); }
    }
  }
  if(who.size) lastOrdered = [...who].filter(uid=>units[uid]);
  for(const u of new Set(later)) renderCard(u);
  const next = [...new Set(later)].map(u => (who.size > 1 ? u.callsign + ' ' : '') + 'then ' + u.queue.map(s=>s.label).join(', then '));
  return [...notes, ...next].join(' · ');
}
function clearQueue(u){
  if(!u || (!u.queue.length && !u.waitUntil)) return;
  u.queue = []; u.waitUntil = 0;
  renderCard(u);
}
// Has the unit finished what it was told to do?
function settled(u){
  if(linkBlocks(u) || u.altTarget != null || Date.now() < u.waitUntil) return false;
  if(u.mode === 'inbound') return u.inboundT === 1;
  if(u.mode === 'drive') return u.driveDone;
  if(u.mode === 'heading') return !u.headingTurn;
  if(u.mode === 'orbit') return !u.rejoin;       // still flying out to the circle
  return true;
}
function runQueues(){
  for(const u of Object.values(units)){
    if(!u.queue.length || !settled(u)) continue;
    if(u.driveError){                             // couldn't get there: don't carry on regardless
      cmdStatus(u.callsign + ': ' + u.driveError + ' The rest of its order is cancelled.', 'err');
      clearQueue(u);
      continue;
    }
    const s = u.queue.shift();
    u.waitUntil = 0;
    if(s.command.action === 'wait') u.waitUntil = Date.now() + s.command.seconds * 1000;
    else{
      try{ applyLiveCommand(s.command); cmdStatus(u.callsign + ' → ' + s.label, 'ok'); }
      catch(e){ cmdStatus(e.message, 'err'); u.queue = []; }
    }
    if(units[u.uid]) renderCard(u);
  }
}
const queueTimer = setInterval(runQueues, 1000);

// ---------- playback ----------
function clearPlaybackTimers(){ playbackTimers.forEach(clearTimeout); playbackTimers = []; }
// Wipe the board for a Stop / Play-reset: every unit THIS playback spawned
// (tracked in playbackUidMap) AND every other unit currently live, e.g. one
// added by a typed order. Stop / restart mean a
// genuinely clean slate, not just "clean up this scenario's own units". Idle,
// hand-placed units that were never started are left alone.
function clearPlaybackUnits(){
  playbackClearing = true;
  const doomed = new Set([
    ...Object.values(playbackUidMap),
    // a recording just made already holds the units it found, so those go too
    ...Object.values(units).filter(u => u.live || (freshRecording && loadedScenario === freshRecording)).map(u => u.uid)
  ]);
  doomed.forEach(uid => { if(units[uid]) removeUnit(uid); });
  playbackUidMap = {};
  playbackClearing = false;
}
// Freeze / thaw the movement (tick) loops of every unit this playback spawned —
// so Pause and Stop actually halt the sim's physics, not just the action queue.
function pausePlaybackUnits(){
  Object.values(playbackUidMap).forEach(uid => { const u = units[uid]; if(u) stopTickTimer(u); });
}
function resumePlaybackUnits(){
  Object.values(playbackUidMap).forEach(uid => { const u = units[uid]; if(u && u.live) startTickTimer(u); });
}
// Current scenario-time position of the playback head, in ms — pause-aware.
function playbackClockNow(){
  return (playingBack && !playbackPaused) ? playbackOffset + (Date.now() - playbackStart) : playbackOffset;
}

// Drop a fault. durationMs > 0 -> auto-clears (pause-aware); omitted -> stays until
// clearAllFaults(). Re-using an existing id restarts that fault cleanly.
function addFault(opts){
  const o = opts || {};
  const lat = Number(o.lat), lon = Number(o.lon);
  if(!Number.isFinite(lat) || !Number.isFinite(lon)) return null;   // malformed action -> no-op
  const id = (typeof o.id === 'string' && o.id.trim()) ? o.id.trim() : ('fault-' + (++faultCounter));
  if(faults[id]) clearFault(id);
  const dur = Number(o.durationMs);
  const f = {
    id, lat, lon,
    kind: (o.kind === 'life-safety') ? 'life-safety' : 'infrastructure',
    placed: !!o.placed,          // by the trainer: yellow, so it isn't taken for a fire
    label: (typeof o.label === 'string' && o.label.trim()) ? o.label.trim() : '',
    durationMs: (Number.isFinite(dur) && dur > 0) ? dur : null,
    marker:null, clearTimer:null, remainingMs:null, clearAtClock:null
  };
  faults[id] = f;
  renderFault(f);
  sendHazard(f);
  renderHazards();
  if(f.durationMs != null){
    f.clearAtClock = playbackClockNow() + f.durationMs;
    f.clearTimer = setTimeout(()=>clearFault(id), f.durationMs);
  }
  return id;
}
function clearFault(id){
  const f = faults[id];
  if(!f) return;
  if(f.clearTimer){ clearTimeout(f.clearTimer); f.clearTimer = null; }
  eraseHazard(f);
  unsendHazard(f);
  delete faults[id];
  renderHazards();
}
// Wipe every fault + its timer. Called from the same Play-reset / Stop
// paths as clearPlaybackUnits(), so a restart never inherits a leftover glow.
function clearAllFaults(){
  Object.keys(faults).forEach(clearFault);
}
// Freeze / thaw fault auto-clear timers alongside the unit tick loops, so a
// paused scenario doesn't have faults silently expiring in the background.
function pausePlaybackFaults(){
  const clock = playbackClockNow();
  Object.values(faults).forEach(f=>{
    if(f.clearTimer){ clearTimeout(f.clearTimer); f.clearTimer = null; }
    if(f.clearAtClock != null) f.remainingMs = Math.max(0, f.clearAtClock - clock);
  });
}
function resumePlaybackFaults(){
  Object.values(faults).forEach(f=>{
    if(f.remainingMs != null){
      const rem = f.remainingMs; f.remainingMs = null;
      f.clearTimer = setTimeout(()=>clearFault(f.id), rem);
    }
  });
}
// Drop a line. durationMs > 0 -> auto-clears (pause-aware); omitted -> stays until
// clearAllLines(). Re-using an existing id restyles/repositions it in place.
function addLine(opts){
  const o = opts || {};
  const from = Array.isArray(o.from) ? o.from.map(Number) : null;
  const to = Array.isArray(o.to) ? o.to.map(Number) : null;
  if(!from || from.length !== 2 || !from.every(Number.isFinite)) return null;
  if(!to || to.length !== 2 || !to.every(Number.isFinite)) return null;
  const id = (typeof o.id === 'string' && o.id.trim()) ? o.id.trim() : ('line-' + (++lineCounter));
  if(lines[id]) clearLine(id);
  const dur = Number(o.durationMs);
  const f = {
    id, from, to,
    color: (typeof o.color === 'string' && o.color.trim()) ? o.color.trim() : '#bfe6ff',
    dashed: !!o.dashed,
    label: (typeof o.label === 'string' && o.label.trim()) ? o.label.trim() : '',
    durationMs: (Number.isFinite(dur) && dur > 0) ? dur : null,
    polyline:null, clearTimer:null, remainingMs:null, clearAtClock:null
  };
  lines[id] = f;
  renderLine(f);
  if(f.durationMs != null){
    f.clearAtClock = playbackClockNow() + f.durationMs;
    f.clearTimer = setTimeout(()=>clearLine(id), f.durationMs);
  }
  return id;
}
function clearLine(id){
  const f = lines[id];
  if(!f) return;
  if(f.clearTimer){ clearTimeout(f.clearTimer); f.clearTimer = null; }
  eraseLine(f);
  delete lines[id];
}
function clearAllLines(){
  Object.keys(lines).forEach(clearLine);
}
function pausePlaybackLines(){
  const clock = playbackClockNow();
  Object.values(lines).forEach(f=>{
    if(f.clearTimer){ clearTimeout(f.clearTimer); f.clearTimer = null; }
    if(f.clearAtClock != null) f.remainingMs = Math.max(0, f.clearAtClock - clock);
  });
}
function resumePlaybackLines(){
  Object.values(lines).forEach(f=>{
    if(f.remainingMs != null){
      const rem = f.remainingMs; f.remainingMs = null;
      f.clearTimer = setTimeout(()=>clearLine(f.id), rem);
    }
  });
}

/* ---------- growing brush-fire circle (parallel to faults{}; sent by sendHazard) ----------
   A fire is a scenario action ({t, action:'fire', lat, lon, startRadius?,
   endRadius?, growMs?, durationMs?, label?, id?}). A circle whose radius
   grows startRadius -> endRadius over growMs of elapsed (unpaused) wall time.
   Never a unit. Optional durationMs
   auto-clears it (pause-aware, same as faults); omit to persist until Stop. */
// Deterministic per-hazard pseudo-random ring: an N-gon whose vertices are pulled
// in/out by a fixed per-vertex amplitude (smoothed across neighbours so it reads
// as an organic blob, not a starburst). Seeded so the shape only SCALES as the
// hazard grows — it never jitters frame to frame. Used for flood extent.
function floodRing(lat, lon, radiusM, seed){
  const N = 28, pts = [];
  const mPerDegLat = 111320, mPerDegLon = 111320 * Math.cos(lat * Math.PI / 180);
  let s = (seed >>> 0) || 1;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const amp = Array.from({ length:N }, () => 0.55 + 0.45 * rnd());
  for(let i = 0; i < N; i++){
    const a = (amp[i] + amp[(i + 1) % N] + amp[(i + N - 1) % N]) / 3;
    const ang = (i / N) * Math.PI * 2;
    const r = radiusM * a;
    pts.push([ lat + (r * Math.sin(ang)) / mPerDegLat,
               lon + (r * Math.cos(ang)) / mPerDegLon ]);
  }
  return pts;
}
// Growth is a wall-clock elapsed accumulator (grownMs), NOT the playback clock —
// so the ring keeps expanding after playback naturally completes, and only stops
// advancing while paused (pausePlaybackFires clears the interval).
function stepFire(f){
  const now = Date.now();
  if(!playbackPaused && f.lastTick != null) f.grownMs += (now - f.lastTick);
  f.lastTick = now;
  const p = f.growMs > 0 ? Math.max(0, Math.min(1, f.grownMs / f.growMs)) : 1;
  const r = f.radius = f.startRadius + (f.endRadius - f.startRadius) * p;
  drawHazardArea(f);
  if(p >= 1 && f.growTimer){ clearInterval(f.growTimer); f.growTimer = null; }
}
/* ---------- fires, floods and incidents placed or changed by the trainer ---------- */
const FT_TO_M = 0.3048;
const hazardOf = (id) => fires[id] || faults[id] || null;
const hazardKind = (h) => fires[h.id] === h ? h.kind : 'fault';
const hazardName = (h) => h.label || HAZARD_META[hazardKind(h)].word;
const allHazards = () => [...Object.values(fires), ...Object.values(faults)].filter(h=>h.lat !== 0 || h.lon !== 0);
let lastHazard = null;       // what "it" means in "put it out"
// radius in metres; growMs spreads it from a small start. Returns its id.
function placeHazard(kind, lat, lon, opts){
  const meta = HAZARD_META[kind], o = opts || {};
  let n = 1; while(hazardOf(kind + '-' + n)) n++;
  const id = kind + '-' + n;
  let label = o.label;
  if(!label){ let k = 1; while(allHazards().some(h=>h.label === meta.word + ' ' + k)) k++; label = meta.word + ' ' + k; }
  const a = { id, lat, lon, label };
  if(kind === 'fault'){ a.placed = true; addFault(a); }
  else{
    const r = o.radius || meta.radius;
    Object.assign(a, { startRadius:r, endRadius:r, growMs:1 });
    addFire(Object.assign({ kind }, a));
  }
  recordAction(kind, a);
  lastHazard = id;
  return id;
}
// Rename, move, resize (over growMs) or remove. Also how a recording replays it.
function changeHazard(id, c){
  const h = hazardOf(id);
  if(!h) throw new Error('that is no longer on the map');
  const name = hazardName(h), details = { id };
  for(const k of ['label', 'lat', 'lon', 'radius', 'growMs', 'remove']) if(c[k] !== undefined) details[k] = c[k];
  recordAction('hazard', details);
  lastHazard = id;
  if(c.remove){
    const word = hazardKind(h) === 'fire' ? ' put out' : ' cleared';
    fires[id] ? clearFire(id) : clearFault(id);
    return name + word;
  }
  if(c.label !== undefined){
    h.label = c.label.trim();
    labelHazard(h);
    renderHazards();
  }
  if(Number.isFinite(c.lat) && Number.isFinite(c.lon)){ h.lat = c.lat; h.lon = c.lon; moveHazard(h); }
  if(c.radius > 0 && fires[id]){
    h.startRadius = h.radius; h.endRadius = c.radius; h.growMs = c.growMs || 0; h.grownMs = 0; h.lastTick = null;
    clearInterval(h.growTimer);
    h.growTimer = setInterval(()=>stepFire(h), 120);
    stepFire(h);
  }
  sendHazard(h);
  updateHazardMeta();
  return hazardName(h) + (c.radius ? ' → ' + areaText(c.radius) + (c.growMs ? ' over ' + Math.max(1, Math.round(c.growMs / 60000)) + ' min' : '') : ' updated');
}
function areaText(r){
  const ft = Math.round(r * 2 / FT_TO_M), ac = Math.PI * r * r / 4046.86;
  return (ft < 5280 ? ft.toLocaleString('en-US') + ' ft' : (ft / 5280).toFixed(1) + ' mi') + ' across · ' + (ac < 10 ? ac.toFixed(1) : Math.round(ac).toLocaleString('en-US')) + ' acres';
}
function addFire(opts){
  const o = opts || {};
  const lat = Number(o.lat), lon = Number(o.lon);
  if(!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const id = (typeof o.id === 'string' && o.id.trim()) ? o.id.trim() : ('fire-' + (++fireCounter));
  if(fires[id]) clearFire(id);
  const sr = Number(o.startRadius), er = Number(o.endRadius), gm = Number(o.growMs), dur = Number(o.durationMs);
  const kind = o.kind === 'flood' || o.kind === 'zone' ? o.kind : 'fire';
  const f = {
    id, lat, lon, kind,
    color: (typeof o.color === 'string' && o.color.trim()) ? o.color.trim() : kind === 'zone' ? HAZARD_META.zone.color : null,
    seed: o.seed || (Math.abs((lat * 73856093) ^ (lon * 19349663) ^ (id.length * 83492791)) >>> 0) || 1,
    startRadius: (Number.isFinite(sr) && sr > 0) ? sr : (kind === 'flood' ? 300 : 25),
    endRadius:   (Number.isFinite(er) && er > 0) ? er : (kind === 'flood' ? 1200 : 300),
    growMs:      (Number.isFinite(gm) && gm > 0) ? gm : 45000,
    durationMs:  (Number.isFinite(dur) && dur > 0) ? dur : null,
    label: (typeof o.label === 'string' && o.label.trim()) ? o.label.trim() : '',
    circle:null, marker:null, growTimer:null, clearTimer:null, clearAtClock:null, remainingMs:null,
    grownMs:0, lastTick:null
  };
  if(f.endRadius < f.startRadius && !o.resize) f.endRadius = f.startRadius;   // a recorded one may be shrinking
  fires[id] = f;
  renderFire(f);
  f.lastTick = Date.now();
  stepFire(f);
  sendHazard(f);
  renderHazards();
  f.growTimer = setInterval(()=>stepFire(f), 120);
  if(f.durationMs != null){
    f.clearAtClock = playbackClockNow() + f.durationMs;
    f.clearTimer = setTimeout(()=>clearFire(id), f.durationMs);
  }
  return id;
}
function clearFire(id){
  const f = fires[id];
  if(!f) return;
  if(f.growTimer){ clearInterval(f.growTimer); f.growTimer = null; }
  if(f.clearTimer){ clearTimeout(f.clearTimer); f.clearTimer = null; }
  eraseHazard(f);
  unsendHazard(f);
  delete fires[id];
  renderHazards();
}
function clearAllFires(){ Object.keys(fires).forEach(clearFire); }
function pausePlaybackFires(){
  const clock = playbackClockNow();
  Object.values(fires).forEach(f=>{
    if(f.growTimer){ clearInterval(f.growTimer); f.growTimer = null; }
    f.lastTick = null;   // don't count the paused span toward growth
    if(f.clearTimer){ clearTimeout(f.clearTimer); f.clearTimer = null; }
    if(f.clearAtClock != null) f.remainingMs = Math.max(0, f.clearAtClock - clock);
  });
}
function resumePlaybackFires(){
  Object.values(fires).forEach(f=>{
    f.lastTick = Date.now();
    stepFire(f);
    if(!f.growTimer && f.grownMs < f.growMs) f.growTimer = setInterval(()=>stepFire(f), 120);
    if(f.remainingMs != null){
      const rem = f.remainingMs; f.remainingMs = null;
      f.clearTimer = setTimeout(()=>clearFire(f.id), rem);
    }
  });
}

const OPENING_MS = 15000;
// Play = clean reset: wipe the previous run's units + timers, start from t=0.
function startPlaybackFresh(){
  clearPlaybackTimers();
  clearPlaybackUnits();
  clearAllFaults();
  clearAllFires();
  clearAllLines();
  clearComms();
  playingBack = true; playbackPaused = false; playbackOffset = 0;
  playbackQueue = loadedScenario.slice().sort((x,y)=>x.t - y.t);
  playbackStarting();

  // Fire the whole opening "spawn burst" -- through the last spawn of the first
  // OPENING_MS; a unit that joins later arrives at its own time --
  // instantly, so the complete starting picture (every aircraft at its
  // opening position, every initial fault/flood) is already fully on the
  // map before real-time narrative pacing (movement/messages) begins.
  // Nothing to sit through/record over while units trickle in one at a time.
  // Reuses the exact same playbackOffset/playbackQueue mechanism Pause
  // already uses to track "what's already happened" (see
  // pausePlayback), so resuming after a later pause still stays perfectly in sync.
  const spawnTs = playbackQueue.filter(a => a.action === 'spawn' && a.t <= OPENING_MS).map(a => a.t);
  const prerollCutoff = spawnTs.length ? Math.max.apply(null, spawnTs) : 0;
  playbackQueue.filter(a => a.t <= prerollCutoff).forEach(a => runPlaybackAction(a));
  playbackQueue = playbackQueue.filter(a => a.t > prerollCutoff);
  playbackOffset = prerollCutoff;

  schedulePlayback();
  updatePlaybackButtons();
  scStatus('playing…');
}
// resume a paused run from where it stopped (no despawn, no restart)
function resumePlayback(){
  playbackPaused = false;
  resumePlaybackUnits();          // restart the frozen movement loops
  resumePlaybackFaults();         // re-arm fault auto-clear timers for their remaining time
  resumePlaybackFires();          // re-arm fire growth + auto-clear
  resumePlaybackLines();          // re-arm line auto-clear timers for their remaining time
  schedulePlayback();
  updatePlaybackButtons();
  scStatus('playing…');
}
function schedulePlayback(){
  playbackStart = Date.now();
  playbackTimers = playbackQueue.map(a=>
    setTimeout(()=>runPlaybackAction(a), Math.max(0, a.t - playbackOffset))
  );
  const lastT = playbackQueue.length ? Math.max.apply(null, playbackQueue.map(a=>a.t)) : 0;
  const finish = ()=>{
    // Let a unit still on the road, or a drone flying home, finish first.
    if(Object.values(playbackUidMap).some(uid => { const u = units[uid]; return u && u.live && (linkFlying(u) || (u.mode === 'drive' && !u.driveDone)); })){
      playbackTimers.push(setTimeout(finish, 1000));
      return;
    }
    // Natural completion only used to exhaust the action queue — any unit still
    // in orbit/pattern/inbound (and any active fault/fire/line countdown) just
    // kept going indefinitely. Freeze everything in place here, same mechanism
    // as the Pause button. What's left stays on trainees' maps until Stop.
    pausePlaybackUnits();
    pausePlaybackFaults();
    pausePlaybackFires();
    pausePlaybackLines();
    playingBack = false; playbackPaused = false;
    updatePlaybackButtons();
    scStatus('playback complete', 'ok');
  };
  playbackTimers.push(setTimeout(finish, Math.max(0, lastT - playbackOffset) + 150));
}
function runPlaybackAction(a){
  try{
    if(a.action === 'spawn'){
      const before = new Set(Object.keys(units));
      spawnUnit(a.type, a.lat, a.lon, a.affiliation);   // affiliation optional — old scenarios fall back to DEFAULT_AFFILIATION
      const newUid = Object.keys(units).find(u=>!before.has(u));
      if(newUid){
        playbackUidMap[a.uid] = newUid;
        const u = units[newUid];
        if(a.callsign){ u.callsign = a.callsign; }
        if(a.tag){ u.tag = a.tag; }
        if(a.home) u.home = a.home;
        if(a.callsign || a.tag) labelUnit(u, u.tag || u.callsign);
        if(a.alt !== undefined) u.alt = a.alt;
        renderMarker(u); renderCard(u);
      }
      return;
    }
    if(a.action === 'fault'){
      // Not a unit. Auto-clears
      // after a.durationMs (pause-aware); omit durationMs to persist until Stop.
      addFault({ id:a.id, lat:a.lat, lon:a.lon, durationMs:a.durationMs, label:a.label, kind:a.kind, placed:a.placed });
      return;
    }
    if(a.action === 'hazard'){ changeHazard(a.id, a); return; }
    if(a.action === 'chat' && !a.uid){ sendChat(null, a.text, a.from); return; }
    if(a.action === 'message'){
      pushComms({ from:a.from, text:a.text, kind:a.kind });
      return;
    }
    if(a.action === 'fire' || a.action === 'flood' || a.action === 'zone'){
      addFire({ id:a.id, lat:a.lat, lon:a.lon, startRadius:a.startRadius, endRadius:a.endRadius, growMs:a.growMs, durationMs:a.durationMs, label:a.label,
                kind: a.action === 'fire' ? a.kind : a.action, color:a.color, seed:a.seed, resize:a.seed !== undefined });
      return;
    }
    if(a.action === 'line'){
      // Local-only visual event: projected-path / conflict line, no unit, no CoT.
      // Re-using an id (e.g. the same path turning into a conflict) restyles it in place.
      addLine({ id:a.id, from:a.from, to:a.to, color:a.color, dashed:a.dashed, durationMs:a.durationMs, label:a.label });
      return;
    }
    const uid = playbackUidMap[a.uid] || a.uid;
    const u = units[uid];
    if(!u) return;
    if(a.action === 'mode' && a.mode === 'drive' && !(a.params || {}).driveRoute){
      // written scenario with a destination only: find the road now
      driveUnit(u, a.params.driveTo, { speed: a.params.driveSpeed, offroad: a.params.driveOffroad });
      return;
    }
    if(a.action === 'mode' && a.mode === 'heading'){
      const p = a.params || {};
      if(Number.isFinite(p.lat) && Number.isFinite(p.lon)){ u.lat = p.lat; u.lon = p.lon; }
      try{ flyHeading(u, p); }catch(e){ cmdStatus(e.message, 'err'); }
      return;
    }
    if(a.action === 'mode'){
      u.mode = a.mode; u.driveError = ''; u.rejoin = false;
      if(a.mode === 'drive'){ u.driveToken++; u.driveIdx = 0; u.driveDone = false; }
      Object.assign(u, a.params || {});
      // A scenario-authored orbit's
      // lat/lon is conventionally set equal to its own orbitCenter (see
      // snapOntoOrbitRing's comment) -- without this, playback's first tick
      // after entering orbit mode jumps the unit a full radius in one step.
      if(u.mode === 'orbit' && !u.rejoin && Array.isArray(u.orbitCenter) && u.orbitRadius) snapOntoOrbitRing(u);
      renderMarker(u); renderCard(u);
      updateOrbitOverlay(u); renderTelemetrySummary();
      startTickTimer(u);
      if(u.live) sendCot(u, 'update');
    } else if(a.action === 'reposition'){
      u.lat = a.lat; u.lon = a.lon;
      renderMarker(u);
      if(u.live) sendCot(u, 'update');
    } else if(a.action === 'callsign'){
      u.callsign = a.callsign || u.uid;
      labelUnit(u, u.callsign);
      renderCard(u);
      if(u.live) sendCot(u, 'update');
    } else if(a.action === 'altitude'){
      if(u.live){
        u.altTarget = a.alt;   // ramp via tick(), same as a live trainer edit
        startTickTimer(u);
      } else {
        u.alt = a.alt;
        renderCard(u);
      }
    } else if(a.action === 'affiliation'){
      u.affiliation = AFFILIATIONS[a.affiliation] ? a.affiliation : DEFAULT_AFFILIATION;
      renderMarker(u); renderCard(u);
      if(u.live) sendCot(u, 'update');
    } else if(a.action === 'start'){ startUnit(uid); }
    else if(a.action === 'link'){ setLink(u, a); }
    else if(a.action === 'alert'){ setAlert(u, a); }
    else if(a.action === 'chat'){ sendChat(u, a.text); }
    else if(a.action === 'stop'){ stopUnit(uid); }
    else if(a.action === 'remove'){ removeUnit(uid); }
  }catch(e){ console.warn('[sim] playback action failed', a, e); }
}

// Freeze where we are: the action queue and every movement loop. Units stay on the map.
function pausePlayback(){
  if(!playingBack || playbackPaused) return;
  playbackPaused = true;
  playbackOffset += Date.now() - playbackStart;
  clearPlaybackTimers();
  pausePlaybackUnits();
  pausePlaybackFaults();
  pausePlaybackFires();
  pausePlaybackLines();
  playbackQueue = playbackQueue.filter(a=>a.t > playbackOffset);   // keep only what's still pending
  updatePlaybackButtons();
  scStatus('playback paused');
}
// End the run and clear it out, back to t=0. Units that were placed but never started stay.
function stopPlayback(){
  clearPlaybackTimers();
  clearPlaybackUnits();
  clearAllFaults();
  clearAllFires();
  clearAllLines();
  clearComms();
  playingBack = false; playbackPaused = false; playbackOffset = 0;
  playbackQueue = [];
  updatePlaybackButtons();
  scStatus('playback stopped — units cleared');
}

// Stop every timer. The simulation can't be used after this.
function close(){
  clearInterval(keepAlive); clearInterval(queueTimer);
  clearPlaybackTimers();
  for(const u of Object.values(units)){ stopTickTimer(u); clearInterval(u.alertTimer); }
  for(const h of [...Object.values(fires), ...Object.values(faults), ...Object.values(lines)]){ clearInterval(h.growTimer); clearTimeout(h.clearTimer); }
}

return {
  units, faults, fires, lines, AFFILIATIONS, DEFAULT_AFFILIATION, TYPE_META, affOf,
  modesFor, HAZARD_META, TICK_MS, DEFAULT_ORBIT_RADIUS, DEFAULT_PATTERN_KTS, DEFAULT_INBOUND_KTS, KTS_TO_MS, MPH_TO_MS,
  haversineMeters, bearingDeg, spawnUnit, MOVING_MODES, isGround, setUnitAffiliation, setMode, ALERT_KINDS,
  CONTROL_NAME, setAlert, sendChat, HEADING_KTS, hdgText, currentCourse, headingSpeedFor, flyHeading,
  advanceHeading, DEFAULT_HOLD_S, isUas, canHover, lostWord, linkBlocks, isSilent, linkFlying,
  setLink, milesText, driveMetersLeft, driveUnit, redrive, startTickTimer, startUnit, stopUnit,
  removeUnit, sendCot, recordAction, applyLiveCommand, runOrder, clearQueue, playbackClockNow, floodRing,
  FT_TO_M, hazardKind, allHazards, placeHazard, changeHazard, areaText,
  play: startPlaybackFresh, resume: resumePlayback, pause: pausePlayback, stop: stopPlayback, close,
  recordStart, recordPause, recordStop,
  get playingBack(){ return playingBack; },
  get playbackPaused(){ return playbackPaused; },
  get playbackUidMap(){ return playbackUidMap; },      // recorded uid -> live uid for this run
  get recording(){ return recording; },
  get recPaused(){ return recPaused; },
  get scenarioActions(){ return scenarioActions; },
  get loadedScenario(){ return loadedScenario; },
  set loadedScenario(actions){ loadedScenario = actions; },
  get lastOrdered(){ return lastOrdered; },            // who "it" and "them" mean in the next order
  set lastOrdered(uids){ lastOrdered = uids; },
  get lastHazard(){ return lastHazard; }
};
};
