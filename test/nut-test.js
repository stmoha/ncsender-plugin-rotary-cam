// node test/nut-test.js: the STEP file to cut a nut with (core.threadCutter): one closed body, where the
// thread is, the gap asked for clear of the screw. And a rod a hair off its thread's length: no slivers.
const fs = require('fs'), path = require('path');
const core = require('../lib/cam-core.js'), step = require('../lib/step-out.js'), occtjs = require('../lib/occt-import-js.js');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const P = (a) => a.map((q) => ({ x: q[0], r: q[1], s: !!q[2] }));
const vol = (t) => { let v = 0; for (let i = 0; i < t.length; i += 9) v += (t[i] * (t[i + 4] * t[i + 8] - t[i + 5] * t[i + 7]) - t[i + 1] * (t[i + 3] * t[i + 8] - t[i + 5] * t[i + 6]) + t[i + 2] * (t[i + 3] * t[i + 7] - t[i + 4] * t[i + 6])) / 6; return v; };
const box = (t) => { const b = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9]; for (let i = 0; i < t.length; i++) { b[i % 3] = Math.min(b[i % 3], t[i]); b[3 + i % 3] = Math.max(b[3 + i % 3], t[i]); } return b; };
// the edges used other than once each way
function loose(text) {
  const n = {}, re = /ORIENTED_EDGE\('',\*,\*,(#\d+),\.(T|F)\.\)/g; let m;
  while ((m = re.exec(text))) { n[m[1]] = n[m[1]] || { T: 0, F: 0 }; n[m[1]][m[2]]++; }
  return Object.values(n).filter((e) => e.T !== 1 || e.F !== 1).length;
}
const count = (text, what) => text.split('=' + what + '(').length - 1;

(async () => {
  const occt = await occtjs({ wasmBinary: fs.readFileSync(path.join(__dirname, '../lib/occt-import-js.wasm')) });
  const read = (text) => {
    const r = occt.ReadStepFile(new TextEncoder().encode(text), { linearUnit: 'millimeter', linearDeflectionType: 'absolute_value', linearDeflection: 0.01, angularDeflection: 0.1 });
    if (!r.success) return null;
    const out = [];
    r.meshes.forEach((m) => { const p = m.attributes.position.array; for (const i of m.index.array) out.push(p[3 * i], p[3 * i + 1], p[3 * i + 2]); });
    return { t: out, bodies: r.meshes.length, faces: r.meshes.reduce((a, m) => a + m.brep_faces.length, 0) };
  };
  // the rod's length off by a hair from the thread's, as a mesh gives it: no slivers
  const minFace = (text) => { const r = occt.ReadStepFile(new TextEncoder().encode(text), { linearUnit: 'millimeter', linearDeflectionType: 'absolute_value', linearDeflection: 0.01, angularDeflection: 0.1 }); return r.meshes[0].brep_faces.length; };
  let hair0 = null; for (const dx of [-7.6e-6, 7.6e-6, -4e-4]) {
    const T = { d: 63, p: 12.7, angle: 60, crest: 1.27, depth: 9.9, fit: 0, starts: 1, hand: 'R', chuck: 'chamfer', tail: 'chamfer', tool_dia: 12, tip_angle: 60, tip_dia: 0.2 }, f = (e) => step.shape(core, P([[0, 31.5], [38.1, 31.5]]), [], 'hair', [core.threadOn(T, { min: [0], max: [38.1 + e] })]);
    const a = hair0 || (hair0 = f(0)), z = f(dx);
    ok(a.faces === z.faces && minFace(z.text) === z.faces && Math.abs(vol(read(z.text).t) / vol(read(a.text).t) - 1) < 1e-6, 'a rod ' + dx + ' mm off the thread’s length: the same ' + z.faces + ' faces, no slivers');
  }
  // ---- the nut cutter: the same thread, a gap bigger all round
  const nut = (name, len, q, gap) => {
    const T = Object.assign({ hand: 'R', starts: 1, fit: 0, x0: null, x1: null, chuck: 'fade', tail: 'chamfer', tool_dia: 12, tip_angle: 60, tip_dia: 0.2, angle: 60, crest: q.p / 8, depth: 0.6 * q.p }, q);
    const s = core.threadOn(T, { min: [0], max: [len] }), c = core.threadCutter(T, gap, len), r = c && step.cutter(core, c, name), b = r && read(r.text);
    const bx = b ? box(b.t) : [];
    let off = 0, least = 9, close = 9;
    for (let i = 0; b && i < b.t.length; i += 3) { const x = b.t[i], rr = Math.hypot(b.t[i + 1], b.t[i + 2]); if (x > c.x0 + 0.05 && x < c.x1 - 0.05 && rr > 1) off = Math.max(off, Math.abs(rr - core.threadRadius(c, x, Math.atan2(b.t[i + 1], b.t[i + 2])))); }
    // how near the screw comes, square to its surface: at one angle, over x
    const pr = (o, a, z, n) => Array.from({ length: n + 1 }, (_, i) => { const x = a + (z - a) * i / n; return [x, core.threadRadius(o, x, 1)]; }), m = (c.x0 + c.x1) / 2, S = pr(s, m - q.p, m + q.p, 800), C = pr(c, m - q.p, m + q.p, 800);
    S.forEach((p, i) => { least = Math.min(least, C[i][1] - p[1]); if (i > 200 && i < 600) C.forEach((k) => { close = Math.min(close, Math.hypot(k[0] - p[0], k[1] - p[1])); }); });
    ok(b && !loose(r.text) && b.bodies === 1 && b.faces === r.faces && Math.abs(bx[0] - c.x0) < 1e-3 && Math.abs(bx[3] - c.x1) < 1e-3 && off < 0.02 && least > gap - 1e-6 && Math.abs(close - gap) < 0.02, name + ': ' + (r && r.faces) + ' faces, one body, ' + close.toFixed(3) + ' mm clear of the screw (' + gap + ' asked for)');
  };
  nut('nut cutter, vise screw', 38.1, { d: 63, p: 12.7 }, 0.2); nut('nut cutter, sharp at the bottom', 38.1, { d: 63, p: 12.7, crest: 1.27, depth: 9.89 }, 0.3); nut('nut cutter, Acme', 60, { d: 40, p: 8, angle: 29, crest: 2.97, depth: 4, x0: 10, x1: 50, tail: 'fade' }, 0.15);
  nut('nut cutter, left-hand with two starts', 60, { d: 40, p: 6, hand: 'L', starts: 2, fit: 0.5 }, 0.2); nut('nut cutter, no gap', 30, { d: 20, p: 2.5 }, 0);
  ok(core.threadCutter({ d: 20, p: 1.5, angle: 60, crest: 0.2, depth: 0.9, starts: 1, hand: 'R', tool_dia: 6, tip_angle: 60, tip_dia: 0 }, 3, 50) === null, 'a gap too big for the thread: refused');
  console.log(fails ? fails + ' FAILED' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
