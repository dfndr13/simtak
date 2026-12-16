// Moves a whole scenario to another place on Earth: every distance stays the same,
// and the layout can be turned (degrees clockwise) to fit a coast, river or road.
// Plain script for the page; the backend tests import it too.
globalThis.moveScenario = function moveScenario(actions, from, to, turn = 0) {
  const M = 111320, rad = Math.PI / 180;
  const cos = Math.cos(turn * rad), sin = Math.sin(turn * rad);
  const round = (n) => Math.round(n * 1e6) / 1e6;
  const wrap = (lon) => ((lon + 180) % 360 + 360) % 360 - 180;
  const move = ([lat, lon]) => {
    if (lat === 0 && lon === 0) return [0, 0];            // "clear this line", not a place
    const n = (lat - from[0]) * M, e = wrap(lon - from[1]) * M * Math.cos(from[0] * rad);
    const at = to[0] + (n * cos - e * sin) / M;
    if (Math.abs(at) > 85) throw new Error('that is too close to the pole');
    return [round(at), round(wrap(to[1] + (e * cos + n * sin) / (M * Math.cos(to[0] * rad))))];
  };
  const PAIRS = ['from', 'to', 'home', 'orbitCenter', 'inboundStart', 'inboundEnd', 'driveTo'];
  const isPair = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  const turned = (deg) => ((deg + turn) % 360 + 360) % 360;
  const part = (a) => {
    const b = { ...a };
    if (Number.isFinite(a.lat) && Number.isFinite(a.lon)) [b.lat, b.lon] = move([a.lat, a.lon]);
    for (const k of PAIRS) if (isPair(a[k])) b[k] = move(a[k]);
    if (Array.isArray(a.patternPoints)) b.patternPoints = a.patternPoints.map(move);
    for (const k of ['orbitAngle', 'headingTo', 'headingCourse', 'course']) if (Number.isFinite(a[k])) b[k] = turned(a[k]);
    for (const k of ['driveRoute', 'driveRate']) delete b[k];   // the roads are different there: find them again
    if (a.params) b.params = part(a.params);
    return b;
  };
  return actions.map(part);
};
