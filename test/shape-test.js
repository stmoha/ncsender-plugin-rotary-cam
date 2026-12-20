// node test/shape-test.js: a turned shape drawn in Rotary CAM (New shape) instead of opened from
// a file. The outline through its points, the mesh it makes turned round the axis, what a cutter
// coming straight down can and can't reach of it, and that the real engine (OpenCAMLib) finishes
// the mesh where the outline says.
globalThis.importScripts = () => {}; globalThis.self = globalThis;
const core = require('../lib/cam-core.js'), worker = require('../lib/cam-worker.js'), OCL = require('../lib/ocl.js');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const near = (a, b, e) => Math.abs(a - b) <= (e === undefined ? 1e-6 : e);
const P = (a) => a.map((q) => ({ x: q[0], r: q[1], s: !!q[2] }));

// signed volume and whether every edge is shared by exactly two triangles, the other way round
function solid(t) {
  let vol = 0; const edges = new Map(), key = (i) => t[i].toFixed(4) + ',' + t[i + 1].toFixed(4) + ',' + t[i + 2].toFixed(4);
  for (let i = 0; i < t.length; i += 9) {
    const a = [t[i], t[i + 1], t[i + 2]], b = [t[i + 3], t[i + 4], t[i + 5]], c = [t[i + 6], t[i + 7], t[i + 8]];
    vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    const k = [key(i), key(i + 3), key(i + 6)];
    for (let e = 0; e < 3; e++) { const u = k[e], v = k[(e + 1) % 3]; edges.set(u + '|' + v, (edges.get(u + '|' + v) || 0) + 1); }
  }
  let closed = true;
  edges.forEach((n, e) => { const [u, v] = e.split('|'); if (n !== 1 || edges.get(v + '|' + u) !== 1) closed = false; });
  return { vol, closed };
}

// ---- the points, tidied
{
  const f = core.shapeFix([{ x: 5, r: 10 }, { x: 3, r: -2, s: 1 }, { x: 40, r: 8 }, { x: 'x', r: 1 }]);
  ok(f.length === 3 && f[0].x === 0 && f[1].x === 0 && f[1].r === 0 && f[1].s === true && f[2].x === 35, 'points start at x 0, never go back along the part, never below the axis; unreadable ones are dropped');
  ok(core.shapeFix([{ x: 0, r: 5 }]).length === 2 && core.shapeFix(null).length === 2, 'fewer than two points: a dowel to start from');
  const mm = core.shapePreset('candle', 'mm'), inch = core.shapePreset('candle', 'in');
  ok(mm.name === 'Candle stick' && near(mm.pts[mm.pts.length - 1].x, 150) && near(inch.pts[inch.pts.length - 1].x, 152.4), 'a starting shape is 150 mm long for a metric job, 6 in for an inch one');
  ok(core.SHAPE_PRESETS.every((p) => core.shapePreset(p.id, 'in').pts.length >= 2), core.SHAPE_PRESETS.length + ' shapes to start from: ' + core.SHAPE_PRESETS.map((p) => p.name).join(', '));
}

// ---- the outline
{
  const line = core.shapePoly(P([[0, 10], [100, 5]]));
  ok(line.length === 2 && line[1][0] === 100 && line[1][1] === 5, 'two sharp points: one straight line');
  core.SHAPE_PRESETS.forEach((pr) => {
    const pts = core.shapePreset(pr.id, 'mm').pts, poly = core.shapePoly(pts);
    const fwd = poly.every((q, i) => !i || q[0] >= poly[i - 1][0] - 1e-12), up = poly.every((q) => q[1] >= 0);
    const through = pts.every((p) => poly.some((q) => near(q[0], p.x, 1e-9) && near(q[1], p.r, 1e-9)));
    ok(fwd && up && through, pr.name + ': the outline goes through every point, never back along the part, never below the axis (' + poly.length + ' steps)');
  });
  // a point dragged so its neighbours' curve would fold back: still never back along x
  const wild = core.shapePoly(P([[0, 5], [1, 40, 1], [1.5, 2, 1], [60, 30, 1], [61, 1, 1], [62, 30]]));
  ok(wild.every((q, i) => !i || q[0] >= wild[i - 1][0] - 1e-12), 'points bunched together with big jumps between: the outline still never folds back');
  const sq = core.shapePoly(P([[0, 20], [30, 20], [30, 10], [60, 10]]));
  ok(sq.length === 4 && sq[1][0] === 30 && sq[2][0] === 30, 'two sharp points at the same x: a square shoulder');
}

// ---- the mesh
{
  const dowel = core.shapeTris(P([[0, 12.5], [150, 12.5]])), s = solid(dowel), b = { lo: [1e9, 1e9, 1e9], hi: [-1e9, -1e9, -1e9] };
  for (let i = 0; i < dowel.length; i += 3) for (let k = 0; k < 3; k++) { b.lo[k] = Math.min(b.lo[k], dowel[i + k]); b.hi[k] = Math.max(b.hi[k], dowel[i + k]); }
  const poly96 = 96 / 2 * Math.sin(2 * Math.PI / 96) * 12.5 * 12.5 * 150;
  ok(dowel.length / 9 === 96 * 4 && s.closed && near(s.vol, poly96, 1e-2), 'a dowel: ' + dowel.length / 9 + ' triangles, closed, facing out, its volume that of a 96-sided bar');
  ok(near(b.lo[0], 0) && near(b.hi[0], 150) && near(b.lo[1], -12.5, 1e-5) && near(b.hi[1], 12.5, 1e-5) && near(b.lo[2], -12.5, 1e-5) && near(b.hi[2], 12.5, 1e-5), 'from x 0 to its length, as wide in Y as in Z, the axis down its middle');
  core.SHAPE_PRESETS.forEach((pr) => {
    const pts = core.shapePreset(pr.id, 'mm').pts, t = core.shapeTris(pts), so = solid(t), sm = core.shapeSample(pts, 20001);
    let v = 0; for (let i = 0; i < sm.n - 1; i++) { const a = sm.r[i], c = sm.r[i + 1]; v += Math.PI * sm.dx * (a * a + a * c + c * c) / 3; }
    ok(so.closed && so.vol > 0 && near(so.vol / v, 1, 0.004), pr.name + ': closed, facing out, ' + (so.vol / 1000).toFixed(1) + ' cm³ (the outline turned round the axis: ' + (v / 1000).toFixed(1) + ')');
  });
  const point = core.shapeTris(P([[0, 0], [20, 10, 1], [40, 0]]));
  ok(solid(point).closed && solid(point).vol > 0, 'ends that come to a point on the axis: closed, no flat end');
  // placed like a file's part: the axis stays on the rotary's whichever way it's centred
  const job = core.prepareJob(core.deepMerge(core.DEFAULTS, { model: { centre: 'origin' } }));
  const t = core.shapeTris(core.shapePreset('candle', 'mm').pts), mb = core.placeMesh(t, job.model, core.chuckLead(job)), mb2 = core.placeMesh(t, Object.assign({}, job.model, { centre: 'bbox' }), core.chuckLead(job));
  ok(near(mb.min[1], -mb.max[1], 1e-5) && near(mb.min[2], -mb.max[2], 1e-5) && near(mb.rmax, 0.95 * 25, 1e-4) && near(mb.max[0] - mb.min[0], 150, 1e-4) && mb.ends.lo && mb.ends.hi, 'placed on the rotary: on the axis, ' + mb.rmax.toFixed(2) + ' mm at its widest, both ends go all the way round');
  ok(near(mb2.min[1], mb.min[1], 1e-5) && near(mb2.max[2], mb.max[2], 1e-5), 'the same placed by the centre of the part');
}

// ---- what a cutter reaches
{
  const ball = { shape: 'ball', tipR: 3.175, maxR: 3.175, taper: 0 }, flat = { shape: 'flat', tipR: 3.175, maxR: 3.175, taper: 0 }, small = { shape: 'ball', tipR: 1.5875, maxR: 1.5875, taper: 0 };
  const taper = core.cutterOf({ finish: { tool_dia: 1, shape: 'taper', taper_deg: 5, shank_dia: 6 } }, 'finish');
  const dowel = P([[0, 12.5], [150, 12.5]]), cone = P([[0, 20], [150, 8]]);
  [['ball', ball], ['flat end mill', flat], ['tapered ball', taper]].forEach((c) => {
    const d = core.shapeReach(dowel, c[1]), k = core.shapeReach(cone, c[1]);
    ok(!d.left.length && !k.left.length && near(d.tip[100], 12.5) && near(d.rmax, 12.5) && near(k.rmin, 8) && near(k.xmin, 150), 'a ' + c[0] + ' reaches all of a dowel and of a taper, right to both ends');
  });
  // a square shoulder: a ball leaves a rounded corner as big as itself, a flat end mill nothing
  const step = P([[0, 20], [40, 20], [40, 10], [80, 10]]);
  const sb = core.shapeReach(step, ball), sf = core.shapeReach(step, flat);
  // (3.175 mm high right at the wall; a step along from it, a little less)
  ok(sb.left.length === 1 && near(sb.left[0].x0, 40, 0.2) && sb.left[0].x1 > 42 && sb.left[0].x1 < 40 + 3.175 && sb.left[0].max > 2.3 && sb.left[0].max <= 3.175, 'a square shoulder: a 1/4" ball leaves a rounded corner from the shoulder to x ' + sb.left[0].x1.toFixed(2) + ' mm, ' + sb.left[0].max.toFixed(2) + ' mm high beside the wall');
  ok(!sf.left.length, 'a flat end mill leaves nothing in that corner');
  // a groove tighter than the ball
  const groove = P([[0, 15], [30, 15], [32, 10, 1], [34, 15], [60, 15]]);
  const gb = core.shapeReach(groove, ball), gs = core.shapeReach(groove, small);
  ok(gb.left.length === 1 && gb.left[0].x0 > 30 && gb.left[0].x1 < 34 && gb.left[0].max > 1 && gs.left.length === 1 && gs.left[0].max < gb.left[0].max, 'a groove 4 mm wide: a 1/4" ball leaves ' + gb.left[0].max.toFixed(2) + ' mm in it, a 1/8" one ' + gs.left[0].max.toFixed(2) + ' mm');
  const wide = P([[0, 15], [20, 15, 1], [40, 9, 1], [60, 15, 1], [80, 15]]);
  ok(!core.shapeReach(wide, ball).left.length, 'a cove wider than the ball: nothing left');
  // never cut into: the surface a cutter leaves is nowhere below the outline
  let low = 0;
  core.SHAPE_PRESETS.forEach((pr) => [ball, flat, small, taper].forEach((c) => { const R = core.shapeReach(core.shapePreset(pr.id, 'mm').pts, c); for (let i = 0; i < R.n; i++) low = Math.min(low, R.cut[i] - R.r[i], R.tip[i]); }));
  ok(low > -1e-9, 'every starting shape, every cutter: what the cutter leaves is never below the outline, and its tip never below the axis');
  const pawnPts = core.shapePreset('pawn', 'in').pts, pawn = core.shapeReach(pawnPts, ball);
  // its head is a ball: 0.46 in radius about x 2.54 in, from the neck to the top
  let offRound = 0;
  core.shapePoly(pawnPts, 32).forEach((q) => { if (q[0] >= 2.16 * 25.4 - 1e-6) offRound = Math.max(offRound, Math.abs(Math.hypot(q[0] - 2.54 * 25.4, q[1]) - 0.46 * 25.4)); });
  ok(offRound < 0.25 && near(pawn.len, 76.2, 1e-6) && near(pawn.rmax, 0.85 * 25.4, 0.05) && pawn.xmax < 12, 'the pawn: 3 in tall, widest at its base (Ø' + (pawn.rmax * 2).toFixed(1) + ' mm), its head round to within ' + offRound.toFixed(2) + ' mm');
  const neckLeft = pawn.left.filter((q) => q.x0 > 2.07 * 25.4 - 1 && q.x1 < 2.31 * 25.4);
  ok(neckLeft.length === 1 && neckLeft[0].max > 1.5 && pawn.rmin === 0 && near(pawn.xmin, 76.2, 0.2), 'the pawn comes to the axis at the top of its head, and a 1/4" ball leaves ' + neckLeft[0].max.toFixed(2) + ' mm in the neck under it');
}

// ---- the engine finishes the mesh where the outline says
(async () => {
  const pts = core.shapePreset('spindle', 'mm').pts;
  const job = core.prepareJob(core.deepMerge(core.DEFAULTS, { stock: { shape: 'round', dia: 50 }, tenons: { enabled: false }, angle_step_deg: 30, model: { centre: 'origin', part_start_x: 30 }, finish: { pitch: 0.5 }, rig: { x0_ahead: 0 } }));
  core.migrateSetups(job, {});
  const mb = core.placeMesh(core.shapeTris(pts), job.model, core.chuckLead(job)), wm = core.workMesh(job, mb), p = core.plan(job, wm);
  const ocl = await OCL(), cut = worker.makeCutters(ocl, job), rot = new Float32Array(wm.tris.length);
  const cutter = core.cutterOf(job, 'finish'), R = core.shapeReach(pts, cutter);
  let worst = 0, n = 0, at = 0, steep = 0;
  for (let j = 0; j < p.nAng; j += 3) {
    const fin = worker.computeAngle(ocl, wm.tris, rot, job, p, j, cut).fin;
    for (let c = 0; c < fin.length; c++) {
      const x = core.finColX(job, p, j, c) - mb.min[0];
      if (!(x > cutter.maxR + 1 && x < R.len - cutter.maxR - 1) || !isFinite(fin[c])) continue;
      // (not on steep stretches, like the drop beside a square shoulder: a hair along the part is a lot of height there)
      const i0 = Math.round(x / R.dx), span = Math.ceil(0.5 / R.dx);
      let lo = Infinity, hi = -Infinity;
      for (let q = -span; q <= span; q++) { lo = Math.min(lo, R.tip[i0 + q]); hi = Math.max(hi, R.tip[i0 + q]); }
      if (hi - lo > 0.5) { steep++; continue; }
      const d = Math.abs(fin[c] - R.tip[i0]);
      if (d > worst) { worst = d; at = x; }
      n++;
    }
  }
  ok(n > 800 && worst < 0.06, 'OpenCAMLib drops the ' + (2 * cutter.tipR).toFixed(2) + ' mm ' + cutter.shape + ' on the mesh within ' + worst.toFixed(3) + ' mm of where the outline says its tip goes (' + n + ' spots; worst at x ' + at.toFixed(1) + '; ' + steep + ' on steep stretches left out)');
  console.log(fails ? fails + ' FAILED' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
