// node test/outline-test.js: a drawn shape taken from a model (Start again from › Model). Models
// made from known outlines, turned to lie along each axis and moved off the origin, give those
// outlines back: the right axis, the right sizes, few points, square shoulders kept.
globalThis.importScripts = () => {}; globalThis.self = globalThis;
const core = require('../lib/cam-core.js'), fs = require('fs'), path = require('path');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const near = (a, b, e) => Math.abs(a - b) <= e;
const P = (a) => a.map((q) => ({ x: q[0], r: q[1], s: !!q[2] }));
// how far two outlines are apart, each way
function apart(a, b) {
  const A = core.shapePoly(a, 40), B = core.shapePoly(b, 40);
  const one = (p, q) => Math.max(...p.map((u) => { let d = Infinity; for (let i = 1; i < q.length; i++) { const x = q[i][0] - q[i - 1][0], y = q[i][1] - q[i - 1][1], l = x * x + y * y, w = l ? Math.max(0, Math.min(1, ((u[0] - q[i - 1][0]) * x + (u[1] - q[i - 1][1]) * y) / l)) : 0; d = Math.min(d, Math.hypot(u[0] - q[i - 1][0] - w * x, u[1] - q[i - 1][1] - w * y)); } return d; }));
  return Math.max(one(A, B), one(B, A));
}
// a model lying along x put along another axis, away from the origin
const lay = (t, axis, off) => { const k = { x: 0, y: 1, z: 2 }[axis], o = new Float32Array(t.length); for (let i = 0; i < t.length; i += 3) for (let q = 0; q < 3; q++) o[i + (q + k) % 3] = t[i + q] + off[q]; return o; };
const stl = (f) => { const b = fs.readFileSync(path.join(__dirname, f)); return core.parseSTL(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };

core.SHAPE_PRESETS.forEach((p, i) => {
  const a = core.shapePreset(p.id, 'mm').pts, axis = 'xyz'[i % 3], m = core.shapeFromModel(lay(core.shapeTris(a, i % 2 ? 25 : 96), axis, [40, -7, 12]));
  const d = apart(a, m.pts);
  ok(m.axis === axis && d < 0.2 && m.pts.length <= a.length + 4, p.name + ' lying along ' + axis + ': ' + m.pts.length + ' points (drawn with ' + a.length + '), within ' + d.toFixed(3) + ' mm; says ' + m.err.toFixed(3));
});
{
  // straight lines and square shoulders come back as they were
  const a = P([[0, 20], [30, 20], [30, 12], [70, 12], [90, 18.5], [90, 25.4], [100, 25.4]]), m = core.shapeFromModel(core.shapeTris(a));
  ok(m.pts.length === 7 && m.pts.every((p, i) => !p.h && !p.s && near(p.x, a[i].x, 1e-3) && near(p.r, a[i].r, 1e-3)), 'steps and a taper: the same 7 sharp points (' + m.pts.map((p) => p.x + ',' + p.r).join(' ') + ')');
}
{
  // a disc is turned about its short side
  const m = core.shapeFromModel(lay(core.shapeTris(P([[0, 50], [15, 50]])), 'z', [0, 0, 0]));
  ok(m.axis === 'z' && m.pts.length === 2 && near(m.pts[1].x, 15, 1e-3) && near(m.pts[1].r, 50, 1e-3), 'a disc 100 mm across and 15 thick: about its own axis, not its longest side');
}
{
  // a ball: a point at its widest, and a smooth curve to each end
  const t = [], n = 60, v = (i, j) => { const a = Math.PI * i / n, b = Math.PI * j / n; return [20 * Math.sin(a) * Math.cos(b), 20 * Math.sin(a) * Math.sin(b), -20 * Math.cos(a)]; };
  for (let i = 0; i < n; i++) for (let j = 0; j < 2 * n; j++) { if (i) t.push(...v(i, j), ...v(i, j + 1), ...v(i + 1, j)); if (i < n - 1) t.push(...v(i, j + 1), ...v(i + 1, j + 1), ...v(i + 1, j)); }
  const m = core.shapeFromModel(new Float32Array(t));
  ok(m.pts.length === 3 && near(m.pts[1].x, 20, 0.01) && near(m.pts[1].r, 20, 0.01) && !!m.pts[1].h, 'a ball: 3 points, the middle one at its widest');
}
{
  // a tube: the bore isn't in the outline
  const a = core.shapeTris(P([[0, 20], [80, 20]])), b = core.shapeTris(P([[0, 12], [80, 12]]));
  const t = new Float32Array(a.length + b.length); t.set(a); t.set(b, a.length);
  const m = core.shapeFromModel(t);
  ok(m.pts.length === 2 && near(m.pts[0].r, 20, 1e-3) && m.round > 0.98, 'a tube: its outside');
}
{
  // a square bar isn't round: the outline goes round its corners, and it says how round it is
  const c = [[-10, -10], [10, -10], [10, 10], [-10, 10]], t = [];
  c.forEach((p, i) => { const q = c[(i + 1) % 4]; t.push(0, ...p, 100, ...p, 0, ...q, 0, ...q, 100, ...p, 100, ...q); });
  [0, 100].forEach((x) => t.push(x, ...c[0], x, ...c[1], x, ...c[2], x, ...c[0], x, ...c[2], x, ...c[3]));
  const m = core.shapeFromModel(new Float32Array(t));
  ok(m.axis === 'x' && m.round < 0.8 && m.pts.every((p) => near(p.r, Math.hypot(10, 10), 0.01)), 'a square bar: out to its corners, and not round (' + m.round.toFixed(2) + ')');
}
['horn.stl', 'coil.stl'].forEach((f) => {
  const m = core.shapeFromModel(stl(f));
  ok(m.pts.length <= 40 && m.round < 0.93 && core.shapeTris(m.pts).every(isFinite), f + ': ' + m.pts.length + ' points, not round (' + m.round.toFixed(2) + ')');
});
{
  let bad = '';
  try { core.shapeFromModel(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])); } catch (e) { bad = e.message; }
  ok(/no thickness/.test(bad), 'a flat sheet is refused: ' + bad);
}
{
  // Flip ends: the outline the other way round, and back again to the same points
  const a = core.shapePreset('vase', 'mm').pts; a[2].h = { in: [-6, -1], out: [9, 1.5], split: false };
  const f = core.shapeFlip(a), A = core.shapePoly(a), F = core.shapePoly(f);
  ok(A.every((p, i) => { const q = F[F.length - 1 - i]; return near(150 - p[0], q[0], 1e-5) && near(p[1], q[1], 1e-5); }) && JSON.stringify(core.shapeFlip(f)) === JSON.stringify(core.shapeFix(a)), 'Flip ends turns it round, handles and all; twice puts it back');
}
console.log(fails ? fails + ' FAILED' : 'all passed');
process.exit(fails ? 1 : 0);
