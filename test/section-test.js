// node test/section-test.js: cross-sections on a drawn shape (job.shape.secs): flat sides, ovals,
// flutes, reeds and waves on a stretch of it, twisted or not. The mesh they make, the stretches
// kept in order, scaled and flipped with the shape, what a cutter leaves in a narrow hollow, and
// that the real engine (OpenCAMLib) finishes the mesh where the maths says.
globalThis.importScripts = () => {}; globalThis.self = globalThis;
const core = require('../lib/cam-core.js'), worker = require('../lib/cam-worker.js'), OCL = require('../lib/ocl.js');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const near = (a, b, e) => Math.abs(a - b) <= (e === undefined ? 1e-6 : e);
const P = (a) => a.map((q) => ({ x: q[0], r: q[1], s: !!q[2] }));

// signed volume and whether every edge is shared by exactly two triangles, the other way round
function solid(t) {
  let vol = 0; const edges = new Map(), key = (i) => [t[i], t[i + 1], t[i + 2]].map((v) => (Math.round(v * 1e3) / 1e3 || 0).toFixed(3)).join();
  for (let i = 0; i < t.length; i += 9) {
    const a = [t[i], t[i + 1], t[i + 2]], b = [t[i + 3], t[i + 4], t[i + 5]], c = [t[i + 6], t[i + 7], t[i + 8]];
    vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    const k = [key(i), key(i + 3), key(i + 6)];
    for (let e = 0; e < 3; e++) { const u = k[e], v = k[(e + 1) % 3]; if (u !== v) edges.set(u + '|' + v, (edges.get(u + '|' + v) || 0) + 1); }
  }
  let open = 0;
  edges.forEach((n, e) => { const [u, v] = e.split('|'); if (n !== (edges.get(v + '|' + u) || 0)) open++; });
  return { vol, closed: !open, open };
}
const box = (t) => { const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9]; for (let i = 0; i < t.length; i++) { lo[i % 3] = Math.min(lo[i % 3], t[i]); hi[i % 3] = Math.max(hi[i % 3], t[i]); } return { lo, hi }; };
// how far the surface is from the axis at x, `deg` round from Y towards Z, from the rings either side
const radius = (pts, secs, x, deg) => {
  const S = core.shapeRings(pts, secs), len = S.len, o = core.secAt(S.secs, x, len);
  const sm = core.shapeSample(pts, 20001), R = sm.r[Math.round(x / sm.dx)];
  return o ? core.secR(o, R, deg * Math.PI / 180 - Math.PI / 2 - core.secTurn(o, x, len), core.secFade(o, x, len)) : R;
};
const bar = P([[0, 20], [100, 20]]);

// ---- the stretches, tidied
{
  const f = core.secFix([{ kind: 'poly', x0: 60, x1: 200, n: '6' }, { kind: 'nope', x0: 0 }, { kind: 'flute', x0: -5, x1: 70, n: 0, width: 500 }, { kind: 'reed', x0: 80, x1: 81 }], 100);
  ok(f.length === 2 && f[0].kind === 'flute' && f[0].x0 === 0 && f[0].x1 === 70 && f[0].n === 2 && f[0].width === 100 && f[1].x0 === 70 && f[1].x1 === null && f[1].n === 6, 'in order along the part, none over another, to the end when they run past it, numbers in range; what isn’t one is dropped');
  ok(core.secFix(null, 100).length === 0 && core.secFix([{ kind: 'poly' }], 100)[0].x1 === null, 'none at all is fine; one with nothing set covers the whole shape');
}

// ---- the mesh
{
  const sq = core.shapeTris(bar, 0, [{ kind: 'poly', n: 4 }]), s = solid(sq), b = box(sq);
  ok(s.closed && near(s.vol / (40 * 40 * 100), 1, 1e-5) && near(b.hi[1], 20, 1e-4) && near(b.hi[2], 20, 1e-4) && near(b.lo[2], -20, 1e-4), 'four flat sides on an outline 20 mm from the axis: a 40 mm square bar, a flat facing up, ' + (s.vol / 1000).toFixed(1) + ' cm³');
  const hx = solid(core.shapeTris(bar, 0, [{ kind: 'poly', n: 6 }]));
  ok(hx.closed && near(hx.vol / (2 * Math.sqrt(3) * 400 * 100), 1, 1e-5), 'six: a hexagon 40 mm across the flats');
  const pent = solid(core.shapeTris(bar, 0, [{ kind: 'poly', n: 5 }]));
  ok(pent.closed && near(pent.vol / (5 * Math.tan(Math.PI / 5) * 400 * 100), 1, 1e-5), 'five: a pentagon, its corners sharp too');
  const rs = solid(core.shapeTris(bar, 0, [{ kind: 'poly', n: 4, round: 6 }])), rr = solid(core.shapeTris(bar, 0, [{ kind: 'poly', n: 4, round: 20 }]));
  ok(rs.closed && near(rs.vol / ((1600 - (4 - Math.PI) * 36) * 100), 1, 1e-3) && near(rr.vol / (Math.PI * 400 * 100), 1, 1e-3), 'a corner radius takes the corners off by just that much; one as big as the outline makes it round');
  const ov = solid(core.shapeTris(bar, 0, [{ kind: 'oval', flat: 50 }])), ob = box(core.shapeTris(bar, 0, [{ kind: 'oval', flat: 50 }]));
  ok(ov.closed && near(ov.vol / (Math.PI * 200 * 100), 1, 1e-3) && near(ob.hi[2], 20, 1e-4) && near(ob.hi[1], 10, 1e-4), 'an oval half as wide as it’s high: 40 mm up at A0, 20 mm across');
  const tw = solid(core.shapeTris(bar, 0, [{ kind: 'poly', n: 4, turns: 0.5 }]));
  ok(tw.closed && near(tw.vol / 160000, 1, 2e-3), 'the square bar twisted half a turn: as much wood as before');
  for (const kind of Object.keys(core.SEC_KINDS)) {
    // on one stretch of a shape with shoulders and curves, coming in from round, twisted, starting turned
    const pts = P([[0, 18], [30, 18], [30, 14], [50, 20, 1], [80, 12, 1], [100, 16]]);
    const all = [{ kind, x0: 10, x1: 70, turns: 1.3, at: 17, fade: 8 }, { kind, x0: 20, x1: 55 }, { kind, x0: 30, x1: null, turns: -0.4 }, { kind, x0: 40, x1: 60, fade: 50 }];
    const open = all.map((o) => solid(core.shapeTris(pts, 0, [o]))), low = all.map((o) => core.shapeRings(pts, [o]).rings.every((g) => g.r.every((r) => r > 0 && isFinite(r))));
    ok(open.every((q) => q.closed && q.vol > 0) && low.every(Boolean), core.SEC_KINDS[kind].name + ' on part of a shape with shoulders and curves, twisted, eased in: closed, facing out, never at the axis');
  }
  const next = solid(core.shapeTris(bar, 0, [{ kind: 'poly', n: 4, x0: 0, x1: 30, turns: 0.13 }, { kind: 'poly', n: 5, x0: 30, x1: 60 }, { kind: 'wave', n: 3, x0: 60, x1: 100, turns: 0.7 }]));
  ok(next.closed, 'one stretch right after another, each its own shape: closed');
  const point = solid(core.shapeTris(P([[0, 0], [50, 20, 1], [100, 0]]), 0, [{ kind: 'reed', n: 5 }]));
  ok(point.closed && point.vol > 0, 'reeds on a shape that comes to a point at both ends: closed');
  ok(core.shapeTris(bar).length === core.shapeTris(bar, 0, []).length, 'no stretches: the round part as before');
}

// ---- a twist, and where it's eased in
{
  const o = [{ kind: 'poly', n: 4, turns: 0.25 }];
  // right-hand, like an ordinary screw: seen from the chuck looking along the part, further along is further clockwise
  const at = (x) => { let best = 0, d = 0; for (let a = 0; a < 90; a += 0.5) { const r = radius(bar, o, x, a + 1e-9); if (r > best) { best = r; d = a; } } return d; };
  ok(near(at(0.0), 45, 0.6) && near(at(50), 0, 0.6) + near(at(50), 90, 0.6) && near(at(20), 63, 0.6), 'a quarter turn over 100 mm: a corner at 45° is at 63° after 20 mm (Y towards Z as X grows: a right-hand twist)');
  const e = [{ kind: 'poly', n: 4, x0: 20, x1: 80, fade: 20 }];
  const c = [10, 20, 30, 40, 50, 70, 80].map((x) => radius(bar, e, x, 45));
  ok(near(c[0], 20) && near(c[1], 20) && c[2] > 23 && c[2] < 26 && near(c[3], 20 * Math.SQRT2) && near(c[4], 20 * Math.SQRT2) && near(c[5], c[2]) && near(c[6], 20), 'eased in over 20 mm: round at each end of the stretch, all the way square ' + [20, 30, 40].map((x, i) => 'at ' + x + ' mm ' + c[i + 1].toFixed(1)).join(', '));
  const w = [{ kind: 'poly', n: 4, x0: 0, x1: 50, fade: 20 }];
  ok(near(radius(bar, w, 0, 45), 20 * Math.SQRT2) && near(radius(bar, w, 49.999, 45), 20, 0.01), 'but not at the end of the part itself: square right to it');
}

// ---- scaled and flipped with the shape
{
  const pts = P([[0, 18], [60, 22, 1], [100, 14]]), secs = [{ kind: 'poly', n: 4, x0: 0, x1: 20 }, { kind: 'reed', n: 5, depth: 3, x0: 30, x1: 90, turns: 0.63, at: 11, fade: 5 }];
  const fp = core.shapeFlip(pts), fs = core.secFlip(secs, 100);
  let worst = 0;
  for (let x = 0.5; x < 100; x += 1.5) for (let a = 0; a < 360; a += 7) worst = Math.max(worst, Math.abs(radius(pts, secs, x, a) - radius(fp, fs, 100 - x, 180 - a)));
  ok(fs.length === 2 && fs[1].x1 === null && fs[1].x0 === 80 && fs[0].turns === 0.63 && worst < 0.02, 'Flip ends turns the same part round: the surface moves by ' + worst.toFixed(4) + ' mm at most, and a twist keeps its hand');
  const b = core.secScale(core.secFix(secs, 100), 2, 3)[1];
  ok(b.x0 === 60 && b.x1 === 180 && b.fade === 10 && b.depth === 9 && b.turns === 0.63 && b.n === 5, 'scaled: along the part and out from the axis, the count and the twist as they were');
}

// ---- the shapes to start from
core.SHAPE_PRESETS.filter((p) => p.secs).forEach((p) => {
  const mm = core.shapePreset(p.id, 'mm'), inch = core.shapePreset(p.id, 'in'), t = core.shapeTris(inch.pts, 0, inch.secs), s = solid(t);
  const ball = core.cutterOf({ finish: { tool_dia: 6.35, shape: 'ball' } }, 'finish'), left = core.secReach(inch.pts, inch.secs, ball);
  ok(mm.secs.length === p.secs.length && s.closed && s.vol > 0 && t.length / 9 < 260000 && !left.length, p.name + ': closed, ' + (s.vol / 1000).toFixed(0) + ' cm³, ' + t.length / 9 + ' triangles; a 1/4" ball gets into all of it');
});

// ---- hollows narrower than the cutter
{
  const ball = (d) => core.cutterOf({ finish: { tool_dia: d, shape: 'ball' } }, 'finish');
  const deep = [{ kind: 'flute', n: 16, depth: 2.5, width: 60 }], b6 = core.secReach(bar, deep, ball(6.35)), b2 = core.secReach(bar, deep, ball(2));
  ok(b6.length === 1 && b6[0].left > 0.4 && b6[0].left <= 2.5 && !b2.length, '16 flutes 4.7 mm wide and 2.5 deep on Ø40: a 1/4" ball leaves ' + b6[0].left.toFixed(2) + ' mm in them, a 2 mm one nothing');
  ok(!core.secReach(bar, [{ kind: 'poly', n: 4 }], ball(12)).length && !core.secReach(bar, [{ kind: 'oval', flat: 50 }], ball(12)).length, 'flat sides and ovals: any cutter sits on them');
  const w = (t) => { const q = core.secReach(bar, [{ kind: 'wave', n: 4, depth: 6, turns: t }], ball(9)); return q.length ? q[0].left : 0; };
  ok(w(4) > w(0) + 0.1, 'twisted tightly, the same hollows are narrower across: a 9 mm ball leaves ' + w(4).toFixed(2) + ' mm, untwisted ' + w(0).toFixed(2));
}

// ---- how flutes end
{
  // 8 flutes on Ø40, 60% wide: 9.42 mm across (round the surface), so the round ends are 4.71 long
  const W = 20 * Math.PI / 8 * 0.6, F = (ends, more) => [Object.assign({ kind: 'flute', n: 8, depth: 1.5, width: 60, x0: 20, x1: 80, ends }, more)];
  const dep = (secs, x, s) => 20 - radius(bar, secs, x, 90 + 22.5 + s / 20 * 180 / Math.PI);   // s mm round from the middle of a hollow
  const R = F('round'), rho = (W * W + 2.25) / 3, cap = (d) => d >= W ? 0 : Math.sqrt(rho * rho - d * d) - (rho - 1.5);
  let worst = 0;
  for (let a = 0; a <= 180; a += 15) for (let q = 0; q <= 1.2; q += 0.1) for (const [xc, sg] of [[20 + W, -1], [80 - W, 1]]) {
    const c = Math.cos(a * Math.PI / 180) * q * W, l = Math.sin(a * Math.PI / 180) * q * W;
    worst = Math.max(worst, Math.abs(dep(R, xc + sg * l, c) - cap(q * W)));
  }
  ok(worst < 0.01, 'flutes with Rounded ends: each end is the same round hollow in every direction, out to a half-circle rim (within ' + worst.toFixed(4) + ' mm)');
  ok(near(dep(R, 50, 0), 1.5, 1e-6) && near(dep(R, 20 + W, 0), 1.5, 1e-3) && near(dep(R, 20.0001, 0), 0, 1e-3), 'full depth all the way between them, and they start right at From');
  // the mesh: a row of points on the rim all round the end, with the edge there as sharp as it should be
  const S = core.shapeRings(bar, R), end = S.rings.filter((g) => g.sec && g.p && g.x > 20 + 1e-6 && g.x < 20 + W - 1e-6);
  const off = Math.max(...end.map((g) => { const rim = Math.sqrt(Math.max(0, W * W - (20 + W - g.x) ** 2)), at = [...g.p].map((p) => Math.abs(p - Math.PI / 8) * 20); return Math.min(...at.map((v) => Math.abs(v - rim))); }));
  ok(end.length >= 12 && off < 1e-6, 'the mesh has a point on the rim at every one of its ' + end.length + ' steps along the end');
  ok(near(dep(F('square'), 20.001, 0), 1.5, 1e-6) && near(dep(F('square', { fade: 8 }), 20.001, 0), 1.5, 1e-6), 'Square: full depth right from the start');
  ok(near(dep(F('ease', { fade: 10 }), 25, 0), 0.75, 1e-3), 'Eased in: half way there half way along');
  const old = core.secFix([{ kind: 'flute', x0: 20, x1: 50, fade: 6 }, { kind: 'flute', x0: 50, x1: 80 }, { kind: 'reed', x0: 80, x1: 95, fade: 2 }], 100);
  ok(old[0].ends === 'ease' && old[1].ends === 'square' && old[2].ends === undefined, 'a shape saved before there was a choice stays as it was');
  const cases = [R, F('round', { x0: 0, x1: null }), F('round', { x1: 24 }), F('round', { turns: 0.4, at: 9 }), F('round', { n: 48, depth: 0.5 }), F('round', { n: 2, width: 100, depth: 6 }), F('round', { width: 10, depth: 3 }), F('square'), R.concat([{ kind: 'poly', n: 5, x0: 80, x1: null }])];
  const cone = P([[0, 21], [15, 21], [15, 18], [60, 12, 1], [90, 16], [90, 21], [100, 21]]);
  const bad = cases.map((c, i) => [i, solid(core.shapeTris(bar, 0, c)), solid(core.shapeTris(cone, 0, c))]).filter((r) => !r[1].closed || !r[2].closed || !(r[1].vol > 0));
  ok(!bad.length, 'closed: to the ends of the part, very short, twisted, many, meeting, deep and narrow, next to another, on a tapered shape' + (bad.length ? ': not ' + bad.map((r) => r[0] + ' (' + r[1].open + ', ' + r[2].open + ')').join() : ''));
  const fl = core.shapeRings(cone, core.secFlip(F('round', { x0: 25, turns: 0.2 }), 100)).secs[0];
  ok(fl.ends === 'round', 'Flip ends keeps them');
}

// ---- the engine finishes the mesh where the maths says
(async () => {
  const ocl = await OCL();
  const run = (pts, secs, tipAt, what, tol) => {
    const job = core.prepareJob(core.deepMerge(core.DEFAULTS, { stock: { shape: 'round', dia: 60 }, tenons: { enabled: false }, angle_step_deg: 6, model: { centre: 'origin', part_start_x: 30 }, finish: { pitch: 0.5 }, rig: { x0_ahead: 0 } }));
    core.migrateSetups(job, {});
    const mb = core.placeMesh(core.shapeTris(pts, 0, secs), job.model, core.chuckLead(job)), wm = core.workMesh(job, mb), p = core.plan(job, wm);
    const cut = worker.makeCutters(ocl, job), rot = new Float32Array(wm.tris.length), c = core.cutterOf(job, 'finish');
    let worst = 0, n = 0;
    for (let j = 0; j < p.nAng; j += 2) {
      const fin = worker.computeAngle(ocl, wm.tris, rot, job, p, j, cut).fin;
      for (let i = 0; i < fin.length; i++) {
        const x = core.finColX(job, p, j, i) - mb.min[0];
        if (!(x > 8 && x < 92) || !isFinite(fin[i])) continue;
        const want = tipAt(x, j * 2 * Math.PI / p.nAng, c, job);
        if (want === null) continue;
        worst = Math.max(worst, Math.abs(fin[i] - want)); n++;
      }
    }
    ok(n > 2000 && worst < tol, what + ': within ' + worst.toFixed(3) + ' mm (' + n + ' spots)');
  };
  // a ball on a flat: its centre is the flat's distance plus its own radius out along the flat's square
  run(bar, [{ kind: 'poly', n: 4 }], (x, a, c) => {
    const m = Math.PI / 2, q = a - m * Math.round(a / m), z = (20 + c.tipR) / Math.cos(q), y = z * Math.sin(Math.abs(q)) - 0;
    return Math.abs(z * Math.sin(q)) < 20 ? z - c.tipR : null;
  }, 'OpenCAMLib drops the ball on the square bar’s flats where they are', 0.02);
  // two waves, twisted: against every point of the section near the cutter, along the part and round
  const wv = core.secFix([{ kind: 'wave', n: 2, depth: 5, turns: 1 }], 100);
  const sgn = {};
  run(bar, wv, (x, a, c, job) => {
    const best = (dir) => {
      let t = 0;
      for (let dx = -c.maxR; dx <= c.maxR + 1e-9; dx += c.maxR / 12) for (let q = -0.4; q <= 0.4; q += 0.02) {
        const r = core.secR(wv[0], 20, dir * a + q - core.secTurn(wv[0], x + dx, 100), 1), y = r * Math.sin(q), h = core.profileZ(c, Math.hypot(dx, y));
        if (isFinite(h)) t = Math.max(t, r * Math.cos(q) - h);
      }
      return t;
    };
    // (which way A turns only decides which side comes up)
    if (sgn.d === undefined) sgn.d = -(job.a_sign || 1) || -1;
    return best(sgn.d);
  }, 'and on a barley twist', 0.06);
  console.log(fails ? fails + ' FAILED' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
