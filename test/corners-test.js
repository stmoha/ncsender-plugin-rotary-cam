// Corners › Carry on until the stock is round (0.15.3): past the four corners, narrower and
// narrower flats until square stock is a cylinder as wide as the stock. Unticked, the plan
// is what it always was. node test/corners-test.js
const core = require('../lib/cam-core.js');
const { parseProgram, Sim } = require('../lib/cam-sim.js');
let fails = 0;
const ok = (c, what) => { if (!c) fails++; console.log((c ? 'PASS ' : 'FAIL ') + what); };
const near = (a, b, t = 1e-6) => Math.abs(a - b) <= t;

// a round part (R28) from X30 to X200 in 3" square stock
const cyl = (r) => { const tris = core.cylinderTris(30, 200, r, 64); return { min: [30, -r, -r], max: [200, r, r], rmax: r, ends: { lo: true, hi: true }, tris, solid: tris, count: tris.length / 9 }; };
const part = cyl(28);
const job = (over = {}) => core.prepareJob(core.deepMerge(core.deepMerge(core.DEFAULTS, {
  stock: { shape: 'square', width: 76.2, height: 76.2, clamp: 19 }, tailstock_x: 290, chuck_clearance: 3.175, tailstock_clearance: 8,
  model: { part_start_x: 30 }, rig: { x0_ahead: 0, clear: 2 },
  corners: { enabled: true, stickout: 38.1 }, rough: { stickout: 38.1 }, finish: { stickout: 38.1, shape: 'ball', tool_dia: 6.35 }
}), over));
const H = 38.1, TOL = core.ROUND_TOL;

{
  ok(core.DEFAULTS.corners.round === false && core.newStrategy('corners').round === false, 'off unless ticked: a new Corners strategy leaves the stock eight-sided, as before');
  const j0 = job(), j1 = job({ corners: { round: true } });
  const p0 = core.cornerPlan(j0, core.workMesh(j0, part)), p1 = core.cornerPlan(j1, core.workMesh(j1, part));
  ok(p0.corners.length === 4 && near(p0.startR, H / Math.cos(Math.PI / 8), 0.01) && !p0.round, `unticked: four corners faced, an octagon (roughing starts at R${p0.startR.toFixed(2)})`);
  ok(p1.round && p1.faced === 4 && JSON.stringify(p1.corners.slice(0, 4)) === JSON.stringify(p0.corners), 'ticked: the four corners first, cut exactly as before');
  const flats = p1.corners.slice(4);
  ok(flats.length === 56 && flats.every((f) => f.flat && near(f.depth, H)), `then ${flats.length} narrower flats (64 in all with the corners and the stock's own four sides), each down to the round (R${H})`);
  ok(p1.startR > H && p1.startR <= H + TOL, `what's left is round to within ${TOL} mm: roughing starts at R${p1.startR.toFixed(3)}, the stock's half width is ${H}`);
  // coarse first: the 8 flats half way between the corners and the sides, then 16, then 32
  const stepOf = (f) => Math.round(f.phi / (2 * Math.PI / 64));
  ok(flats.slice(0, 8).every((f) => stepOf(f) % 8 === 4) && flats.slice(8, 24).every((f) => stepOf(f) % 4 === 2) && flats.slice(24).every((f) => stepOf(f) % 2 === 1), 'half way between the flats before, then half way between those: each cut is small');
  const cutH = (f) => f.levels.length && Math.max(...f.levels.map((l, i) => (i ? f.levels[i - 1].z : l.z + j1.corners.stepdown) - l.z));
  ok(flats.every((f) => f.levels.length >= 1 && cutH(f) <= j1.corners.stepdown + 1e-6), 'no level deeper than the stepdown');
  ok(flats.slice(0, 8).every((f) => f.levels.length === 2) && flats.slice(24).every((f) => f.levels.length === 1 && f.levels[0].y1 - f.levels[0].y0 < j1.corners.tool_dia),
    `the first 8 take the octagon's corners off in 2 levels; the last 32 are one pass each, ${(flats[30].levels[0].y1 - flats[30].levels[0].y0).toFixed(1)} mm wide`);
}
{
  // the program, simulated: the stock after Corners is round everywhere along the part
  // (no relief beside the ends here: a band's chamfer is stock roughing steps down by itself)
  const j = job({ corners: { round: true }, rough: { relief: false }, finish: { enabled: false } }), wm = core.workMesh(j, part), p = core.plan(j, wm), logs = [];
  const maps = { roughZ: Array.from({ length: p.nAng }, () => new Float64Array(p.roughX.length).fill(28)) };
  const prog = core.buildProgram(j, p, maps, 'cyl', (m) => logs.push(m), () => {});
  ok(logs.some((m) => /^corners: 4 faced, then 56 narrower flats to make the stock round/.test(m)), 'the log says so: ' + (logs.find((m) => /^corners:/.test(m)) || ''));
  const lines = prog.gcode.split('\n'), iR = lines.findIndex((l) => /^\(OP rough/.test(l));
  const P = parseProgram(prog.gcode, j), sim = new Sim(j, part, P);
  let upto = P.count;
  for (let k = 0; k < P.count; k++) if (P.line[k] >= iR) { upto = k; break; }
  sim.runTo(upto);
  let hi = 0, lo = Infinity;
  for (const x of [60, 115, 180]) for (let a = 0; a < 360; a += 1.5) { const t = sim.hullTop(x, 0, a); hi = Math.max(hi, t); lo = Math.min(lo, t); }
  ok(hi <= H + TOL + 0.35 && lo >= H - 0.35, `simulated to the end of Corners: the stock over the part is between R${lo.toFixed(2)} and R${hi.toFixed(2)} all the way round (a ${(2 * H).toFixed(1)} mm cylinder; it was R${(H * Math.SQRT2).toFixed(1)} at the corners)`);
  const lv = logs.filter((m) => /^rough layer R/.test(m)).map((m) => Number(m.match(/R([\d.]+)/)[1]));
  ok(lv.length > 0 && Math.max(...lv) < p.corners.startR && near(core.cornersLeft(j, p.corners, 100, 106), p.corners.startR), `roughing starts from the round (first layer R${Math.max(...lv).toFixed(1)})`);
}
{
  // a part that sticks out past the round toward the stock's corners: the flats there stop
  // short of it, by Keep away from the part
  const s = 32, tris = new Float32Array([30, s, s, 200, s, s, 30, -s, -s, 200, -s, -s, 30, -s, s, 200, s, -s, 30, s, -s, 200, -s, s, 30, s, s]);
  const box = { min: [30, -s, -s], max: [200, s, s], rmax: Math.hypot(s, s), ends: { lo: true, hi: true }, tris, solid: tris, count: 3 };
  const j = job({ corners: { round: true, leave: 0.5 }, rough: { enabled: false }, finish: { enabled: false } }), cp = core.cornerPlan(j, core.workMesh(j, box));
  const reach = (phi) => Math.max(...[[s, s], [s, -s], [-s, -s], [-s, s]].map((v) => v[0] * Math.sin(phi) + v[1] * Math.cos(phi)));
  ok(cp.corners.length > 4 && cp.corners.every((f) => f.depth >= reach(f.phi) + 0.5 - 1e-6 && f.depth >= H - 1e-9), `a square part ${2 * s} mm across in 76.2 mm stock: every flat stays 0.5 mm off it (the corner flats at R${cp.corners[0].depth.toFixed(2)}, not ${H})`);
  ok(cp.startR >= Math.hypot(s, s) + 0.5 - 1e-6, `so the stock is left as round as the part allows (out to R${cp.startR.toFixed(2)} at the part's corners)`);
}
{
  // rectangular stock: round as wide as its short side, the long sides cut back too
  const j = job({ stock: { shape: 'rect', width: 76.2, height: 50 }, corners: { round: true }, rough: { enabled: false }, finish: { enabled: false } }), cp = core.cornerPlan(j, core.workMesh(j, cyl(20)));
  ok(cp.startR > 25 && cp.startR <= 25 + TOL, `76.2 × 50 mm stock: round to the short side, R${cp.startR.toFixed(3)}`);
  ok(cp.corners.some((f) => f.flat && near(Math.abs(Math.sin(f.phi)), 1, 1e-9) && f.levels.length >= 2), 'the long sides come off too, a stepdown at a time');
}
{
  // a saved job keeps the tick, as a strategy of its setup
  const j = job({ corners: { round: true } });
  core.migrateSetups(j, j);
  const st = core.curSetup(j).list.find((q) => q.type === 'corners'), steps = core.setupSteps(j);
  ok(st && st.round === true && steps.find((q) => q.slot === 'corners').ctx.corners.round === true, 'the tick is kept with the Corners strategy in its setup');
}
console.log(fails ? fails + ' FAILED' : 'ALL PASS');
process.exitCode = fails ? 1 : 0;
