// node test/step-test.js: the part as a STEP file (lib/step-out.js). Every edge has a face on each
// side and runs the other way in the second, simple shapes get simple surfaces, and Open CASCADE
// (the reader Open… uses) reads the file back as the same part: size, volume, no gaps.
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
  const same = (pts, secs, name, tol) => {
    const m = core.shapeTris(pts, 384, secs); let r, b;
    try { r = step.shape(core, pts, secs, name); b = read(r.text); } catch (e) { ok(false, name + ': ' + e.message); return ''; }
    const dv = b ? vol(b.t) / vol(m) - 1 : 1, bm = box(m), bb = b ? box(b.t) : [], db = Math.max(...bm.map((v, i) => Math.abs(v - bb[i])));
    ok(!loose(r.text) && b && b.bodies === 1 && b.faces === r.faces && Math.abs(dv) < (tol || 0.002) && db < 0.05, name + ': ' + r.faces + ' faces, one body, volume within ' + (100 * Math.abs(dv)).toFixed(3) + '%, size within ' + db.toFixed(3) + ' mm' + (loose(r.text) ? '; ' + loose(r.text) + ' LOOSE EDGES' : ''));
    return r.text;
  };
  const bar = P([[0, 20], [100, 20]]), cone = P([[0, 21], [15, 21], [15, 18], [60, 12, 1], [90, 16], [90, 21], [100, 21]]);
  const F = (o) => [Object.assign({ kind: 'flute', n: 8, depth: 1.5, width: 60, x0: 20, x1: 80, ends: 'round' }, o)];

  let t = same(bar, [], 'a plain rod');
  ok(count(t, 'CYLINDRICAL_SURFACE') === 1 && count(t, 'PLANE') === 2 && !count(t, 'B_SPLINE_SURFACE_WITH_KNOTS'), 'a cylinder and two flat ends, nothing else');
  t = same(bar, [{ kind: 'poly', n: 6 }], 'a hexagon bar');
  ok(count(t, 'PLANE') === 8 && count(t, 'ADVANCED_FACE') === 8 && !/B_SPLINE|CIRCLE/.test(t), 'eight flat faces with straight edges');
  core.SHAPE_PRESETS.forEach((p) => { const q = core.shapePreset(p.id, 'in'); same(q.pts, q.secs, p.name); });
  same(bar, F({ ends: 'square' }), 'flutes, square ends'); same(bar, F({ ends: 'ease', fade: 8 }), 'flutes, eased in'); same(bar, F({ turns: 0.4, at: 9 }), 'flutes, twisted');
  same(bar, F({ width: 100, n: 6 }), 'flutes that meet'); same(bar, F({ width: 20, depth: 4 }), 'deep, narrow flutes'); same(cone, F({ x0: 25, x1: 85 }), 'flutes on a curved shape'); same(bar, F({ x1: 24 }), 'very short flutes');
  same(cone, [{ kind: 'poly', n: 5, x0: 20, x1: 70 }], 'five flat sides on a curved shape'); same(bar, [{ kind: 'poly', n: 4, round: 5, x0: 20, x1: null }], 'a square with rounded corners');
  same(cone, [{ kind: 'reed', n: 7, depth: 2, x0: 20, x1: 80, turns: 0.6, fade: 5 }], 'reeds, twisted'); same(P([[0, 0], [40, 18, 1], [100, 0]]), [{ kind: 'reed', n: 6, depth: 2 }], 'reeds to a point at both ends', 0.005);
  same(bar, [{ kind: 'poly', n: 4, x0: 0, x1: 40 }, { kind: 'wave', n: 3, depth: 4, x0: 40, x1: 80, turns: 0.3 }, { kind: 'poly', n: 6, x0: 80, x1: null, at: 10 }], 'three cross-sections in a row');
  same(P([[0, 18], [50, 18], [50, 21], [100, 21]]), [{ kind: 'poly', n: 4, x0: 0, x1: 50 }], 'a square whose corners stick out past the round beside it');

  // ---- from a mesh
  const hx = core.shapeTris(bar, 0, [{ kind: 'poly', n: 6 }]), m = step.mesh(hx, 'hexagon'), b = read(m.text);
  ok(m.closed && m.faces === 8 && !loose(m.text) && b && Math.abs(vol(b.t) / vol(hx) - 1) < 1e-4, 'a hexagon’s ' + hx.length / 9 + ' triangles: 8 flat faces, a solid');
  const vase = core.shapeTris(core.shapePreset('vase', 'mm').pts, 24), mv = step.mesh(vase, 'vase'), bv = read(mv.text);
  ok(mv.closed && !loose(mv.text) && Math.abs(vol(bv.t) / vol(vase) - 1) < 1e-4, 'a vase from a mesh: ' + mv.faces + ' faces, a solid');
  const open = step.mesh(hx.slice(0, hx.length - 9), 'open');
  ok(!open.closed && /SHELL_BASED_SURFACE_MODEL/.test(open.text) && !/MANIFOLD_SOLID_BREP/.test(open.text) && !!read(open.text), 'a mesh with a hole in it: surfaces, and it says so');
  let two = Array.from(hx).concat(Array.from(hx).map((v, i) => (i % 3 ? v : v + 200)));
  ok(count(step.mesh(two, 'two').text, 'MANIFOLD_SOLID_BREP') === 2, 'two bodies stay two');
  let e = null; try { step.mesh(core.shapeTris(core.shapePreset('barley', 'mm').pts, 0, core.shapePreset('barley', 'mm').secs), 'big'); } catch (x) { e = x; }
  ok(e && e.faces > step.MAX_FACES, 'too many faces to be any use: refused, with how many (' + (e && e.faces) + ')');
  ok(/PRODUCT\('Stefan_s caf_ _1_'/.test(step.shape(core, bar, [], 'Stefan\'s café \\1\\').text), 'a name with quotes or accents can’t break the file');
  console.log(fails ? fails + ' FAILED' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
