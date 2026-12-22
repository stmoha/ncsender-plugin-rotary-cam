// node test/thread-test.js [main | layers]: one half, to run both at once; all of it without.
// Threads (0.20.0). Every size on the list makes sense; the program,
// played by the simulator, cuts the thread that was asked for: the right shape and depth, the
// right way round, every start, each kind of end, whichever way A turns.
const core = require('../lib/cam-core.js'), Sm = require('../lib/cam-sim.js');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const IN = 25.4, len = 80;

// a rod that's already the thread's size, held at both ends, and one Threads strategy
function run(over, jobOver, rodR) {
  const t = Object.assign(core.newStrategy('thread'), { x0: 5, x1: 75, tail: 'fade' }, over);
  const g = core.threadGeo(t), R = rodR || g.R;
  const saved = core.deepMerge({ units: 'mm', stock: { shape: 'round', dia: 2 * R + 0.002 }, tailstock_x: 140, model: { part_start_x: 30, centre: 'origin' }, tenons: { enabled: false }, setups: [{ id: 'u', name: 'S', list: [t] }] }, jobOver || {});
  const job = core.prepareJob(core.deepMerge(core.DEFAULTS, saved));
  core.migrateSetups(job, saved);
  const mb = core.placeMesh(core.cylinderTris(0, len, R, 256), job.model, core.chuckLead(job)), wm = core.workMesh(job, mb), warns = [];
  return core.runSetup(job, mb, wm, 'rod', { Sim: Sm }).then((res) => {
    const prog = core.buildSteps(job, res.steps, 'rod', null, (w) => warns.push(w), { paths: true });
    const pp = Sm.parseProgram(prog.gcode, job), sim = new Sm.Sim(job, mb, pp), rapids = [];
    sim.runTo(pp.count, (k, mm) => rapids.push([pp.line[k], mm]));
    return { job, mb, prog, sim, warns, rapids, t: job.setups[0].list[0], o: core.threadsOf(job, mb)[0], problems: core.checkSetup(job, mb) };
  });
}
// the biggest cut below the thread and the most left standing on it, over the thread
// (the very point of the bit falls between the simulation's rays: up to 0.2 mm seems left there)
function fit(r, inset) {
  const s = r.sim, o = r.o; let deep = 0, left = 0, n = 0;
  for (let i = 0; i < s.nx; i++) {
    const x = s.x0 + i * s.dx;
    if (x < o.x0 + (inset || 0) || x > o.x1 - (inset || 0)) continue;
    for (let j = 0; j < s.nth; j++) { const d = s.r[i * s.nth + j] - core.threadRadius(o, x, j * s.dth); deep = Math.max(deep, -d); left = Math.max(left, d); n++; }
  }
  return { deep, left, n };
}
// Which way a cut rod is threaded, from the stock alone: follow a groove a little way round.
// Right-hand: going from +Y up to +Z (the way a right-hand screw turns to go forward), +X.
function handOf(r) {
  const s = r.sim, deepest = (j, near) => { let b = null, bx = 0; for (let i = 0; i < s.nx; i++) { const x = s.x0 + i * s.dx; if (Math.abs(x - near) > r.o.g.p / 2) continue; const v = s.r[i * s.nth + ((j % s.nth) + s.nth) % s.nth]; if (b === null || v < b - 1e-6) { b = v; bx = x; } } return bx; };
  const mid = (r.o.x0 + r.o.x1) / 2, a = deepest(90, mid), b = deepest(90 - 40, a);   // 90 is +Y, 0 is +Z
  return b > a ? 'R' : 'L';
}

const half = process.argv[2] || '';
const done = () => { console.log(fails ? fails + ' FAILED' : 'all passed'); process.exit(fails ? 1 : 0); };
async function layers() {
  let r, f;
  // ---- a V bit whose sloped sides are shorter than the groove is deep: down in layers
  for (const [dia, a, pre] of [[9.525, 90, 'vise-2.5x2'], [6.35, 90, 'vise-2.5x2'], [3.175, 90, 'vise-2.5x2'], [6.35, 60, 'vise-2x3'], [3.175, 60, 'vise-2x3'], [6.35, 60, 'vise-2.5x2']]) {
    const t = Object.assign(core.newStrategy('thread'), core.threadApply({}, core.threadPreset(pre)), { tip_angle: a, tip_dia: 0, tool_dia: dia });
    const whole = fit(await run(Object.assign({}, t, { tool_dia: 25.4 }))).left;      // what a bit as deep as the groove leaves
    r = await run(t); f = fit(r);
    ok(!r.problems.length && f.deep < 0.06 && f.left < whole + 0.03 && !r.sim.gouges(0.1).count && !r.rapids.length, `${pre} with a ${dia} mm ${a}° bit: cut right (${f.deep.toFixed(3)}, ${f.left.toFixed(3)}; a big bit ${whole.toFixed(3)}), ${core.threadTrips(t).list.length} trips`);
    // across the groove: only the sloped part of the bit may meet wood, never the straight part above it
    const G = core.threadGeo(t), B = core.threadBit(t), step = 0.02, N = Math.ceil(2 * G.w / step), low = new Float64Array(N + 1); let rub = 0;
    core.threadTrips(t).list.forEach((q) => { for (let i = 0; i <= N; i++) { const u = Math.abs(-G.w + i * step - q.x); if (u > B.dia / 2) continue; const h = Math.max(0, (u - B.tip / 2) / B.th), at = q.d - h; if (u > B.dia / 2 - 2 * step) rub = Math.max(rub, q.d - B.reach - low[i]); low[i] = Math.max(low[i], at); } });
    ok(rub < 0.05, '  and its straight part never meets wood (' + rub.toFixed(3) + ')');
  }
}

(async () => {
  if (half !== 'main') await layers();
  if (half === 'layers') return done();
  // ---- the list
  const all = [].concat(...core.THREAD_KINDS.map((k) => k.list)), ids = new Set(all.map((q) => q.id));
  ok(all.length === 65 && ids.size === 65, 'the list has ' + all.length + ' sizes, each with its own name');
  const bad = all.filter((q) => { const t = core.threadApply(core.newStrategy('thread'), q), g = core.threadGeo(t); return g.root < -0.01 || g.core <= 0 || !q.src; });
  ok(!bad.length, 'every size fits together and leaves a middle' + (bad.length ? ': ' + bad.map((q) => q.name).join(', ') : ''));
  const of = (id) => core.threadApply(core.newStrategy('thread'), core.threadPreset(id));
  // against published figures: M12 d3 9.853, Tr 28x5 d3 22.5, 1-5 Acme root 0.780
  ok(Math.abs(12 - 2 * of('metric-12x1.75').depth - 9.853) < 0.002, 'M12: Ø9.853 at the bottom (ISO 724)');
  ok(Math.abs(28 - 2 * of('tr-28x5').depth - 22.5) < 1e-9, 'Tr 28 × 5: Ø22.5 at the bottom (DIN 103)');
  ok(Math.abs(1 - 2 * of('acme-1x5').depth / IN - 0.78) < 1e-9, '1-5 Acme: Ø0.780″ at the bottom (ASME B1.5)');

  // ---- cut right
  let r = await run({});
  let f = fit(r), g = r.sim.gouges(0.1);
  ok(!r.problems.length, 'the first one on the list has nothing wrong with it' + (r.problems[0] ? ': ' + r.problems[0] : ''));
  ok(f.n > 1000 && f.deep < 0.06 && f.left < 0.2, `2-1/2 × 2 TPI: at most ${f.deep.toFixed(3)} mm too deep and ${f.left.toFixed(3)} left`);
  ok(g.count === 0 && !r.rapids.length, 'the simulation finds no gouges and no cutting rapids (' + g.count + ', ' + r.rapids.length + ')');
  ok(handOf(r) === 'R', 'it’s a right-hand thread');
  ok(r.warns.length === 0, 'nothing to warn about' + (r.warns[0] ? ': ' + r.warns[0] : ''));
  ok(/\[v bit: 90\.00deg tip D0\.000\]/.test(r.prog.gcode) && /G93/.test(r.prog.gcode), 'the program says what the bit is');
  // the pitch, from the program alone: X moves the lead while A makes a turn
  const ln = r.prog.paths[0].data; let k = 4 * 60;
  ok(Math.abs(Math.abs((ln[k + 0] - ln[k + 4 * 20]) / (ln[k + 3] - ln[k + 4 * 20 + 3])) * 360 - 12.7) < 0.01, 'X goes 12.7 mm for a turn of A');

  r = await run({ hand: 'L' }); f = fit(r);
  ok(handOf(r) === 'L' && f.deep < 0.06 && f.left < 0.2, 'Turns: Left cuts a left-hand thread');
  for (const hand of ['R', 'L']) {
    r = await run({ hand }, { a_sign: -1 }); f = fit(r);
    ok(handOf(r) === hand && f.deep < 0.06 && f.left < 0.2, `A turning the other way: still ${hand === 'R' ? 'right' : 'left'}-hand (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);
  }
  // two starts, the double-speed vise screw
  const dbl = core.threadApply({}, core.threadPreset('vise-3x2x2'));
  r = await run(dbl); f = fit(r);
  ok(r.o.g.lead === 25.4 && f.deep < 0.08 && f.left < 0.25, `two starts: both cut, 1″ a turn (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);

  // ---- bits that aren't the groove's shape
  r = await run({ tip_angle: 60, tool_dia: 12.7, stepdown: 0.6 }); f = fit(r);
  ok(f.deep < 0.06 && f.left < 0.5, `a 60° bit in a 90° groove works from side to side (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);
  ok(r.warns.some((w) => /^Threads: The sides are cut in small steps/.test(w)), 'and says the sides are stepped');
  const acme = Object.assign(core.threadApply({}, core.threadPreset('acme-2x4')), { tip_angle: 29, tip_dia: 1, tool_dia: 9.525 });
  r = await run(acme); f = fit(r);
  ok(f.deep < 0.08 && f.left < 0.15, `2-4 Acme with an Acme cutter narrower than the bottom (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);
  r = await run(Object.assign({}, acme, { tip_angle: 0, tip_dia: 0, tool_dia: 1.5875, tool_length: 8, stepdown: 0.4 })); f = fit(r);
  ok(f.deep < 0.08 && f.left < 0.5 && / \[flat end\]/.test(r.prog.gcode), `and with a 1/16″ flat end mill (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);

  // ---- the ends
  r = await run({ chuck: 'groove', tail: 'groove' }); f = fit(r);
  ok(f.deep < 0.06 && f.left < 0.2, `stop in a groove, both ends (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);
  r = await run({ x0: null, x1: null, chuck: 'chamfer', tail: 'chamfer' }); f = fit(r);
  ok(f.deep < 0.06 && f.left < 0.35, `chamfered at both ends of the part (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);
  r = await run({ x1: 60, tail: 'chamfer' }); f = fit(r);
  ok(f.deep < 0.06 && f.left < 0.2 && r.warns.some((w) => /tailstock end of the thread isn’t at the end of the part/.test(w)), 'a chamfer in the middle of the part fades out instead, and says so');
  const out = r.sim, past = out.r[Math.round((r.mb.min[0] + 65 - out.x0) / out.dx) * out.nth];
  ok(Math.abs(past - r.o.g.R) < 1e-3, 'nothing is cut past the thread');

  // ---- the same thread in the same place each time: a second go with more depth follows the first
  const a = await run({ stepdown: 3 }), b = await run({ stepdown: 0.7 }, { corners: { enabled: false } });
  const at = (q) => core.threadRadius(q.o, 60, 1.3); ok(Math.abs(at(a) - at(b)) < 1e-9 && fit(a).left < 0.2 && fit(b).left < 0.2, 'the grooves are in the same place whatever the stepdown');

  // ---- inches, X0 in front of the jaws, posted in inches
  r = await run({}, { units: 'in' }); f = fit(r);
  ok(/G20/.test(r.prog.gcode) && f.deep < 0.06 && f.left < 0.2, `posted in inches: the same thread (${f.deep.toFixed(3)}, ${f.left.toFixed(3)})`);

  // ---- a short stickout: the nut stays off the rod and it says so
  r = await run({ stickout: 6, tool_length: 5 });
  ok(!r.sim.holderHits.some((h) => h.what === 'stock') && r.warns.some((w) => /^!!The part won’t come out as drawn .*Threads/.test(w)), 'a tool too short to get down to it stays up, and says so');

  // ---- what stops it
  const said = async (over, re, rodR) => { const t = Object.assign(core.newStrategy('thread'), { x0: 5, x1: 75, tail: 'fade' }, over); const saved = { stock: { shape: 'round', dia: 80 }, tailstock_x: 140, setups: [{ id: 'u', name: 'S', list: [t] }] }; const job = core.prepareJob(core.deepMerge(core.DEFAULTS, saved)); core.migrateSetups(job, saved); const mb = core.placeMesh(core.cylinderTris(0, len, rodR || 31.5, 96), job.model, 0), p = core.checkSetup(job, mb); return p.some((m) => re.test(m)); };
  ok(await said({ tip_angle: 90, angle: 60, depth: 4 }, /^Threads bit is too wide/), 'a bit wider than the groove is stopped');
  ok(await said({ tip_dia: 2 }, /^Threads bit tip is too wide/), 'so is a tip wider than the bottom');
  ok(await said({ tip_angle: 0, tip_dia: 0, tool_dia: 0.0001, tool_length: 3 }, /^Threads bit isn’t long enough/), 'and a flat end mill with flutes shorter than the groove');
  ok(!(await said({ tool_dia: 6 }, /./)), 'but not a V bit shorter than the groove');
  ok(await said({ depth: 9 }, /^Threads sizes don’t fit together/), 'sizes that don’t fit together');
  ok(await said({ x1: 10 }, /^Threads are too short/), 'less than one turn');
  ok(await said({ x1: 95 }, /^Threads run past the part/), 'past the end of the part');
  ok(await said({ d: 0 }, /^Threads diameter must be more than 0/), 'no diameter');
  ok(!(await said({}, /./)), 'and nothing about one that’s right');
  r = await run({}, null, 33);
  ok(r.warns.some((w) => /^Threads: No strategy turns the stock round before the thread, so it has to be a Ø63 mm dowel/.test(w)), 'nothing turns a bigger stock down first: it has to be a dowel');
  // ---- what it's cut on: the stock itself, or what the strategies above turn it down to
  const on = (types, stock, rodR, over) => {
    const t = Object.assign(core.newStrategy('thread'), over), saved = { units: 'mm', stock, tailstock_x: 140, tenons: { enabled: false }, model: { part_start_x: 30, centre: 'origin' }, setups: [{ id: 'u', name: 'S', list: types.map((q) => q === 'thread' ? t : core.newStrategy(q)) }] };
    const job = core.prepareJob(core.deepMerge(core.DEFAULTS, saved)); core.migrateSetups(job, saved);
    const mb = core.placeMesh(core.cylinderTris(0, len, rodR, 256), job.model, 0), x = core.curSetup(job).list.find((s) => s.type === 'thread'), c = Object.assign({}, job, { thread: Object.assign({}, x, { enabled: true }) });
    return { w: core.threadStock(job, x, mb), n: core.threadNotes(c, mb, (v) => v.toFixed(2)), p: core.check(Object.assign({}, c, { rough: { enabled: false }, finish: { enabled: false } }), mb), min: core.minStock(c, mb) };
  };
  const R0 = core.threadGeo(core.newStrategy('thread')).R, dowel = { shape: 'round', dia: 2 * R0 };
  let q = on(['thread'], dowel, R0);
  ok(q.w.stockOk && !q.n.length && !q.p.some((m) => /Stock diameter/.test(m)) && Math.abs(q.min.dia - 2 * R0) < 0.01, 'a dowel of exactly the thread’s size is enough stock: nothing to say ' + JSON.stringify([q.w.stockOk, q.n, q.p, q.min.dia]));
  q = on(['corners', 'rough', 'thread'], { shape: 'square', width: 70 }, 31.75);
  ok(q.n[0].k === 'size' && /start from a dowel that size, or turn the part down/.test(q.n[0].text) && q.w.dowel, 'a square blank and a part too thick: a dowel, or turn it down');
  q = on(['corners', 'rough', 'thread'], { shape: 'square', width: 70 }, R0);
  ok(!q.n.length, 'a square blank turned down to the right size: nothing to say');
  q = on(['corners', 'rough', 'thread'], dowel, R0);
  ok(q.n.length === 1 && q.n[0].k === 'extra' && q.w.extra.length === 2 && /Corners and Roughing aren’t needed/.test(q.n[0].text), 'Corners and Roughing have nothing to do on that dowel, and it says so');

  // ---- the part in the 3D view
  r = await run({ x0: null, x1: null, chuck: 'fade', tail: 'chamfer' });
  const tri = core.threadTris(r.mb, [r.o]); let off = 0, open = 0; const ed = new Map(), key = (i) => [0, 1, 2].map((q) => Math.round(tri[i + q] * 500)).join();
  for (let i = 0; i < tri.length; i += 3) off = Math.max(off, Math.hypot(tri[i + 1], tri[i + 2]) - Math.max(r.o.g.R, 0));
  ok(tri.length > 9000 && off < 1e-3 && tri.every((v) => isFinite(v)), 'the 3D view’s part has the thread on it (' + tri.length / 9 + ' triangles)');
  let vol = 0; for (let i = 0; i < tri.length; i += 9) vol += (tri[i] * (tri[i + 4] * tri[i + 8] - tri[i + 5] * tri[i + 7]) - tri[i + 1] * (tri[i + 3] * tri[i + 8] - tri[i + 5] * tri[i + 6]) + tri[i + 2] * (tri[i + 3] * tri[i + 7] - tri[i + 4] * tri[i + 6])) / 6;
  let want = 0; const N = 400; for (let i = 0; i < N; i++) for (let j = 0; j < 90; j++) want += Math.pow(core.threadRadius(r.o, r.o.x0 + (i + 0.5) / N * len, j * Math.PI / 45), 2) / 2 * Math.PI / 45 * len / N;
  ok(Math.abs(vol / want - 1) < 0.01, `its faces all look outward and close it up (volume ${(vol / want * 100).toFixed(1)}%)`);

  // ---- with Parting after it, and tenons: neither gets in the other's way
  r = await run({ x0: 5, x1: null, tail: 'chamfer' }, { tenons: { enabled: true, ends: 'both', same: true, chuck: { dia: 20, depth: 5, len: 12 }, tailstock: { dia: 20, depth: 5, len: 12 } } });
  { const u = JSON.parse(JSON.stringify(r.job)); u.setups[0].list.push(core.newStrategy('parting', { tool_length: 40, stickout: 60 }));
    const job = core.prepareJob(u); core.migrateSetups(job, u); const mb = r.mb, wm = core.workMesh(job, mb);
    const res = await core.runSetup(job, mb, wm, 'rod', { Sim: Sm }), prog = core.buildSteps(job, res.steps, 'rod', null, () => {}, {}), pp = Sm.parseProgram(prog.gcode, job), sim = new Sm.Sim(job, mb, pp); let bad = 0;
    sim.runTo(pp.count, () => bad++);
    ok(pp.ops.map((o) => o.name).join() === 'thread,parting' && !bad && !sim.gouges(0.1).count, 'Parting runs after it: no gouges, no cutting rapids (' + bad + ', ' + sim.gouges(0.1).count + ')'); }

  // ---- order, and a job saved without Threads
  const j2 = core.prepareJob(core.deepMerge(core.DEFAULTS, {})); core.migrateSetups(j2, null);
  ok(!core.curSetup(j2).list.some((s) => s.type === 'thread'), 'older jobs don’t get a thread they never had');
  core.curSetup(j2).list.unshift(core.newStrategy('thread'));
  ok(core.orderNotes(j2).some((n) => /^Threads comes before/.test(n)), 'Threads above Finishing gets a word about the order');
  done();
})().catch((e) => { console.error(e); process.exit(1); });
