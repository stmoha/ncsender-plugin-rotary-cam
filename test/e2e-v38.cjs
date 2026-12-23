// 0.16.0: New shape. A turned shape drawn in Rotary CAM instead of opened from a file: the
// menu beside Open, the Shape section with every point's sizes, the Profile view (drag a point,
// type its sizes on the drawing, double-click to add one), its checks, toolpaths from it, and
// that it's still there after a reload and after a file was opened in between.
// node test/e2e-v38.cjs <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const UH = require('./ui-helpers.cjs');
const [outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8838));
const sel = (s) => '#rcam-root ' + s;

fs.mkdirSync(outDir || 'out', { recursive: true });
(async () => {
  const srv = spawn('node', [path.join(__dirname, 'harness/serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  let fails = 0;
  const t0 = Date.now(), ms = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
  const ok = (cond, what) => { if (!cond) fails++; console.log(ms(), (cond ? 'PASS ' : 'FAIL ') + what); };
  const near = (a, b, e) => Math.abs(a - b) <= (e === undefined ? 1e-6 : e);
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/ReadPixels|status of 404|GPU stall/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const st = () => page.evaluate(() => {
    const S = window.RotaryCam.__state, r = document.querySelector('#rcam-root'), q = (s) => r.querySelector(s);
    return {
      on: S.job.shape.on, name: S.job.shape.name, pts: S.job.shape.pts && JSON.parse(JSON.stringify(S.job.shape.pts)), tab: S.ui.tab, file: S.fileName, tris: S.raw ? S.raw.length / 9 : 0,
      mesh: S.mesh && { len: S.mesh.max[0] - S.mesh.min[0], rmax: S.mesh.rmax, y: [S.mesh.min[1], S.mesh.max[1]], x0: S.mesh.min[0] }, model: S.job.model, stock: S.job.stock.dia, program: !!S.program,
      head: q('.rc-name').textContent + ' | ' + q('.rc-meta').textContent, proftab: !q('.rc-proftab').hidden, profShown: !q('.rc-prof').hidden,
      rows: [...r.querySelectorAll('.rc-pt[data-pt]')].map((row) => [...row.querySelectorAll('input')].map((i) => i.value).concat(row.querySelector('[data-shape-kind]').textContent)),
      onRow: [...r.querySelectorAll('.rc-pt[data-pt]')].findIndex((row) => row.classList.contains('on')), sel: window.RotaryCam.pf.sel, undo: window.RotaryCam.pf.undo.length,
      pill: [q('.rc-pfx input').value, q('.rc-pfr input').value, q('.rc-pfx').hidden], lab: q('.rc-ptlab').textContent, read: q('.rc-pfread b').textContent,
      placing: !!q('[data-k="model.axis"]'), startX: !!q('[data-k="model.part_start_x"]'), orient: getComputedStyle(q('.rc-orient')).display,
      left: (q('.rc-pf-left') || { getAttribute: () => '' }).getAttribute('d').length, hl: !!q('.rc-pf-hl'), tool: !!q('.rc-pf-tool'),
      msgs: [...r.querySelectorAll('.rc-msgs .rc-msg, .rc-toasts .rc-msg')].map((m) => m.textContent)
    };
  });
  // where a place on the outline is on screen: x along the part, r from the axis (mm)
  const at = (x, r) => page.evaluate(([x, r]) => { const v = window.RotaryCam.pf.v, b = document.querySelector('#rcam-root .rc-pfsvg').getBoundingClientRect(); return [b.left + v.X0 + x * v.k, b.top + v.AY - r * v.k]; }, [x, r]);
  const drag = async (from, to) => {
    const a = await at(from[0], from[1]), b = await at(to[0], to[1]);
    await page.mouse.move(a[0], a[1]); await page.mouse.down();
    await page.mouse.move((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, { steps: 4 }); await page.mouse.move(b[0], b[1], { steps: 4 });
    await page.mouse.up(); await page.waitForTimeout(350);
  };
  const type = async (css, text) => { await page.click(sel(css), { clickCount: 3 }); await page.keyboard.type(text); await page.keyboard.press('Tab'); await page.waitForTimeout(350); };
  const open = async () => {
    await page.goto('about:blank');
    await page.goto(`http://localhost:${PORT}/`);
    await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(1200);
    // (a candle stick with more to it than the real one: beads and coves, 11 points)
    await page.evaluate(() => { window.RotaryCamCore.SHAPE_PRESETS.filter((p) => p.id === 'candle')[0].pts = [[0, 0.95, 0], [0.35, 0.95, 0], [0.6, 0.55, 1], [1.1, 0.4, 1], [1.6, 0.62, 1], [2.2, 0.34, 1], [4, 0.3, 1], [4.6, 0.55, 1], [5, 0.36, 1], [5.4, 0.7, 1], [6, 0.78, 0]]; });
    await UH.openGroups(page);
  };
  const newShape = async (id) => { await page.click(sel('.rc-newshape')); await page.waitForTimeout(150); await page.click(sel(`[data-shape-new=${id}]`)); await page.waitForTimeout(500); };
  const tris = (pts) => page.evaluate((pts) => window.RotaryCamCore.shapeTris(pts).length / 9, pts);
  try {
    await open();
    let s = await st();
    ok(!s.on && !s.proftab && s.placing, 'to start with: no shape, no Profile view, Part placement as before');
    await page.click(sel('.rc-newshape')); await page.waitForTimeout(150);
    const menu = await page.$$eval(sel('.rc-shapepop button b'), (b) => b.map((x) => x.textContent));
    ok(menu.join() === 'Dowel,Taper,French rolling pin,Baseball bat,Woodworking mallet,Spindle,Candle stick,Vase,Pawn,Table leg,Barley twist,Fluted column,Oval handle,Model…', 'New shape, beside Open: ' + menu.join(', '));
    await page.keyboard.press('Escape'); await page.waitForTimeout(100);
    ok(await page.$eval(sel('.rc-shapepop'), (p) => p.hidden), 'Esc shuts the menu');

    // ---- a candle stick
    await newShape('candle');
    s = await st();
    ok(s.on && s.tab === 'prof' && s.proftab && s.profShown && /^Candle stick \| Drawn here · 150 mm long · Ø47\.5 mm max/.test(s.head), 'Candle stick: it’s the part (' + s.head + '), shown in the Profile view');
    ok(s.mesh && near(s.mesh.len, 150, 1e-3) && near(s.mesh.rmax, 23.75, 1e-3) && near(s.mesh.y[0], -s.mesh.y[1], 1e-3) && s.tris === await tris(s.pts), 'its mesh: 150 mm long, on the rotary axis, ' + s.tris + ' triangles');
    ok(s.model.axis === 'x' && s.model.centre === 'origin' && s.model.scale === 1 && !s.model.flip && s.model.roll === 0, 'placed along the rotary, as drawn');
    ok(!s.placing && s.startX && s.orient === 'none', 'the Shape section takes the place of Part placement (Part starts at X stays); no turning-axis buttons on the view');
    ok(s.rows.length === 11 && s.rows[0].join() === '0,23.75,Sharp' && s.rows[10].join() === '150,19.5,Sharp' && s.rows[4].join() === '40,15.5,Smooth', 'every point’s X and distance from the axis in the Shape section: ' + s.rows.length + ' points');
    ok(s.onRow === 1 && s.pill.join() === '8.75,23.75,false' && /Point 2 of 11/.test(s.lab), 'the chosen point (2) has its two sizes on the drawing: X ' + s.pill[0] + ', R ' + s.pill[1]);
    ok(/150 mm long · widest Ø47\.5 mm · thinnest Ø[\d.]+ mm · finishing cutter: T\d+, 6\.35 mm ball/.test(s.read), 'above the drawing: ' + s.read);
    const fix = s.msgs.find((m) => /47\.5 mm across but the Stock diameter is only 40 mm/.test(m));
    ok(fix && /or the shape slimmer/.test(fix), 'wider than the stock: ' + (fix || '').slice(0, 110));
    await page.click(sel('.rc-fitstock')); await page.waitForTimeout(400);
    s = await st();
    ok(s.stock === 50 && !s.msgs.some((m) => /Stock diameter is only/.test(m)), 'Set Stock diameter: Ø' + s.stock + ' mm stock');
    await page.screenshot({ path: path.join(outDir || 'out', 'v38-candle.png') });

    // ---- drag a point: it lands on a round size; the boxes follow; the part is made again
    const before = s;
    await drag([40, 15.5], [46.2, 10.8]);
    s = await st();
    ok(s.pts[4].x === 46 && s.pts[4].r === 11 && s.sel === 4 && s.onRow === 4 && s.rows[4].join() === '46,11,Smooth' && s.pill.join() === '46,11,false', 'point 5 dragged to X 46.2, 10.8 from the axis: snapped to ' + s.rows[4].slice(0, 2).join(', ') + ', in the Shape section and on the drawing');
    ok(s.undo === before.undo + 1 && /Point 5 of 11/.test(s.lab), 'one step to undo; ' + s.lab);
    await drag([0, 23.75], [12, 20]);
    s = await st();
    ok(s.pts[0].x === 0 && s.pts[0].r === 20 && s.pill[2] === true, 'the chuck end only slides in and out (X stays 0): ' + JSON.stringify(s.pts[0]));
    const still = JSON.stringify(s.pts);
    await drag([75, 8], [75, 30]);
    s = await st();
    ok(JSON.stringify(s.pts) === still && await page.evaluate(() => !!window.RotaryCam.pf.cam) && s.pts.length === 11 && s.sel === 0, 'dragging where there’s no point moves the view, not the shape');
    await page.click(sel('[data-pf=fit]')); await page.waitForTimeout(200);

    // ---- type sizes: in the Shape section, and on the drawing
    await type('.rc-pt[data-pt="4"] input[data-shape=r]', '12.7');
    s = await st();
    ok(s.pts[4].r === 12.7 && s.sel === 4 && s.pill[1] === '12.7', 'typed 12.7 for point 5 in the Shape section (kept as typed, not snapped); the drawing shows ' + s.pill[1]);
    await type('.rc-pfx input', '44.4');
    s = await st();
    ok(s.pts[4].x === 44.4 && s.rows[4][0] === '44.4', 'typed X 44.4 on the drawing; the Shape section shows ' + s.rows[4][0]);
    await type('.rc-pfx input', '90');
    s = await st();
    ok(s.pts[4].x === 55 && s.rows[4][0] === '55', 'X typed past the next point stops at it (a square shoulder): ' + s.rows[4][0]);
    await type('.rc-pfr input', 'abc');
    s = await st();
    ok(s.pts[4].r === 12.7 && s.pill[1] === '12.7', 'something that isn’t a size is left out: still ' + s.pill[1]);
    await page.click(sel('[data-pf=d]')); await page.waitForTimeout(300);
    s = await st();
    ok(s.rows[4][1] === '25.4' && s.pill[1] === '25.4' && s.pts[4].r === 12.7, 'Diameter: the same point reads Ø' + s.rows[4][1]);
    await type('.rc-pfr input', '30');
    s = await st();
    ok(s.pts[4].r === 15, 'Ø30 typed: 15 from the axis');
    await page.click(sel('[data-pf=r]')); await page.waitForTimeout(300);
    await type('#rc-shape-len', '120');
    s = await st();
    ok(near(s.pts[10].x, 120) && near(s.pts[2].x, 12) && near(s.mesh.len, 120, 1e-3) && /120 mm long/.test(s.head), 'Length 120: every point moves in step (' + s.rows.map((r) => r[0]).join(' ') + ')');
    await type('#rc-shape-name', 'Lamp base');
    s = await st();
    ok(s.name === 'Lamp base' && s.file === 'Lamp base' && /^Lamp base \|/.test(s.head), 'named ' + s.name);

    // ---- add, smooth or sharp, remove, undo
    let n = s.pts.length;
    const mid = await at(70, 7.5);
    await page.mouse.dblclick(mid[0], mid[1] - 6); await page.waitForTimeout(400);
    s = await st();
    const added = s.pts[s.sel];
    ok(s.pts.length === n + 1 && s.rows.length === n + 1 && added.x === 70 && added.s === true && new RegExp('Point ' + (s.sel + 1) + ' of ' + (n + 1)).test(s.lab), 'double-click on the outline: a point at X ' + added.x + ', ' + added.r + ' from the axis (' + s.lab + ')');
    const ap = await at(added.x, added.r);
    await page.mouse.dblclick(ap[0], ap[1]); await page.waitForTimeout(400);
    s = await st();
    ok(s.pts[s.sel].s === false && s.rows[s.sel][2] === 'Sharp', 'double-click on a point: a sharp corner');
    await page.click(sel('[data-pf=smooth]')); await page.waitForTimeout(300);
    ok((await st()).pts[s.sel].s === true, 'Smooth on the view’s bar: smooth again');
    await page.click(sel('.rc-pfsvg'), { position: { x: 5, y: 5 } });
    await page.keyboard.press('ArrowUp'); await page.waitForTimeout(300);
    let s2 = await st();
    ok(s2.pts[s.sel].r === added.r + 1 && s2.sel === s.sel, 'Arrow up on the drawing: the chosen point 1 mm further out (' + s2.pts[s.sel].r + ')');
    await page.keyboard.press('Delete'); await page.waitForTimeout(400);
    s2 = await st();
    ok(s2.pts.length === n && !s2.pts.some((p) => p.x === 70), 'Delete: the point is gone');
    const u0 = s2.undo;
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(400);
    s2 = await st();
    ok(s2.pts.length === n + 1 && s2.undo === u0 - 1 && s2.rows.length === n + 1, 'Undo: it’s back');
    ok(await page.$eval(sel('.rc-pt[data-pt="0"] [data-shape-del]'), (b) => b.disabled) && !(await page.$eval(sel('.rc-pt[data-pt="3"] [data-shape-del]'), (b) => b.disabled)), 'the two ends can’t be removed');
    await page.click(sel('.rc-pt[data-pt="3"] [data-shape-del]')); await page.waitForTimeout(400);
    ok((await st()).pts.length === n, 'the bin in the Shape section removes a point');

    // ---- under the pointer: the cutter sitting on the outline, and the sizes there
    const hp = await at(60, 0);
    await page.mouse.move(hp[0], hp[1] + 30); await page.waitForTimeout(200);
    s = await st();
    ok(s.tool && /^Under the pointer: X 60(\.\d+)? mm along · [\d.]+ mm from the axis · Ø[\d.]+ mm/.test(s.read), s.read);
    await page.mouse.move(5, 5); await page.waitForTimeout(200);

    // ---- handles: a point's own say over which way the outline leaves it, and how far it holds that way
    {
      const outline = () => page.evaluate(() => window.RotaryCamCore.shapePoly(window.RotaryCam.__state.job.shape.pts));
      const sameLine = (a, b) => a.length === b.length && a.every((q, i) => near(q[0], b[i][0], 1e-5) && near(q[1], b[i][1], 1e-5));
      const hui = () => page.evaluate(() => {
        const r = document.querySelector('#rcam-root'), q = (s) => r.querySelector(s), v = (s) => q(s).value;
        return { sub: q('.rc-hsub').textContent, off: q('.rc-hoff').hidden, on: q('.rc-hon').hidden, a: [v('[data-shape="hin-a"]'), v('[data-shape="hout-a"]')], l: [v('[data-shape="hin-l"]'), v('[data-shape="hout-l"]')],
          line: q('[data-shape=hline]').checked, lineRow: !q('.rc-hline').hidden, bar: q('[data-pf=handles]').classList.contains('on'), barLine: q('[data-pf=line]').style.display !== 'none' && q('[data-pf=line]').classList.contains('on'),
          grips: ((q('.rc-pf-grip') || { getAttribute: () => '' }).getAttribute('d').match(/M/g) || []).length, tip: q('.rc-pfread span').textContent };
      });
      s = await st();
      // a candle stick again, and a point of its own for this at X 70, with room either side
      await page.click(sel('[data-shape-start]')); await page.click(sel('[data-shape-preset=candle]')); await page.waitForTimeout(500);
      const gm = await at(70, 7.5);
      await page.mouse.dblclick(gm[0], gm[1] - 6); await page.waitForTimeout(600);
      s = await st();
      const gi = s.sel, gp = s.pts[gi];
      let u = await hui();
      ok(gp.x === 70 && gp.s === true && !u.off && u.on && u.grips === 0 && !u.bar, 'a smooth point chosen (point ' + (gi + 1) + '): no handles yet, the Shape section offers them');
      const was = await outline(), trisWas = s.tris, undoWas = (await st()).undo;
      await page.click(sel('[data-pf=handles]')); await page.waitForTimeout(400);
      s = await st(); u = await hui();
      const h0 = s.pts[gi].h;
      ok(h0 && !h0.split && sameLine(was, await outline()) && s.rows[gi][2] === 'Handles' && s.undo === undoWas + 1, 'Handles on the view’s bar: the point has two handles in one line and the outline hasn’t moved');
      ok(u.bar && u.barLine && u.grips === 2 && u.off && !u.on && u.line && u.lineRow && u.a[0] === u.a[1] && Number(u.l[0]) > 0 && /handles/.test(u.sub) && /Alt/.test(u.tip), 'they’re drawn with a round end each, and the Shape section shows their slope (' + u.a[0] + '°) and reach (' + u.l.join(', ') + ' mm)');
      // drag the tailstock one: it lands on the grid, the chuck one turns with it and keeps its reach
      await drag([gp.x + h0.out[0], gp.r + h0.out[1]], [gp.x + 12, gp.r + 6]);
      s = await st(); u = await hui();
      let h = s.pts[gi].h;
      const inLen = Math.hypot(h0.in[0], h0.in[1]);
      ok(near(h.out[0], 12, 1e-6) && near(h.out[1], 6, 1e-6) && near(Math.hypot(h.in[0], h.in[1]), inLen, 1e-4) && near(h.in[0] * h.out[1] - h.in[1] * h.out[0], 0, 1e-3) && h.in[0] < 0 && !h.split,
        'the tailstock handle dragged to 12 along, 6 out: the chuck one turned to stay in line and kept its reach (' + u.a.join('°, ') + '°)');
      ok(!sameLine(was, await outline()) && s.tris > 0 && s.undo === undoWas + 2 && near(Number(u.a[1]), Math.atan2(6, 12) * 180 / Math.PI, 0.06) && near(Number(u.l[1]), Math.hypot(12, 6), 0.002), 'the outline follows, and the sizes read slope ' + u.a[1] + '°, reach ' + u.l[1] + ' mm');
      // Alt: one handle on its own
      await page.keyboard.down('Alt');
      await drag([gp.x + h.in[0], gp.r + h.in[1]], [gp.x - 8, gp.r + 4]);
      await page.keyboard.up('Alt');
      s = await st(); u = await hui();
      h = s.pts[gi].h;
      ok(h.split && near(h.in[0], -8, 1e-6) && near(h.in[1], 4, 1e-6) && near(h.out[0], 12, 1e-6) && near(h.out[1], 6, 1e-6) && !u.line && !u.barLine, 'Alt and a drag: the chuck handle moved on its own (a corner now), Keep the two in line is off');
      // typed
      await type('[data-shape="hout-a"]', '0');
      await type('[data-shape="hout-l"]', '10');
      s = await st();
      h = s.pts[gi].h;
      ok(near(h.out[0], 10, 1e-6) && near(h.out[1], 0, 1e-6) && near(h.in[0], -8, 1e-6) && near(h.in[1], 4, 1e-6), 'typed slope 0° and reach 10: the tailstock handle runs along the part, the other stays');
      await page.click(sel('[data-shape=hline]')); await page.waitForTimeout(400);
      s = await st(); u = await hui();
      h = s.pts[gi].h;
      ok(!h.split && near(h.in[1], 0, 1e-6) && near(h.in[0], -Math.hypot(8, 4), 1e-5) && u.line && u.barLine && u.a.join() === '0,0', 'Keep the two in line: the chuck handle turns to match (' + u.a.join('°, ') + '°)');
      await type('[data-shape="hin-a"]', '90');
      s = await st();
      h = s.pts[gi].h;
      ok(near(h.in[0], 0, 1e-6) && h.in[1] < 0 && near(h.out[0], 0, 1e-6) && near(h.out[1], 10, 1e-6), 'typed slope 90° on one: both stand straight out from the axis');
      // never past the next point
      await type('[data-shape="hout-a"]', '10');
      h = (await st()).pts[gi].h;
      const nx = s.pts[gi + 1].x - gp.x;
      await drag([gp.x + h.out[0], gp.r + h.out[1]], [gp.x + nx + 25, gp.r + 3]);
      h = (await st()).pts[gi].h;
      ok(near(h.out[0], nx, 1e-6), 'dragged past the next point: the handle stops level with it (' + h.out[0] + ' mm along)');
      // the length stretches the handles with the shape
      const len0 = s.pts[s.pts.length - 1].x;
      await type('#rc-shape-len', String(len0 * 2));
      s = await st();
      ok(near(s.pts[gi].h.out[0], 2 * nx, 1e-5) && near(s.pts[gi].h.out[1], h.out[1], 1e-5) && near(s.pts[gi].x, 2 * gp.x, 1e-6), 'Length doubled: the handles stretch along the part with it');
      await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(400);
      // off again, and back
      await page.click(sel('[data-shape-h=off]')); await page.waitForTimeout(400);
      s = await st(); u = await hui();
      ok(!s.pts[gi].h && s.pts[gi].s === true && s.rows[gi][2] === 'Smooth' && u.grips === 0 && !u.off && u.on && !u.bar, 'Take the handles off: a smooth point again');
      await page.click(sel('[data-shape-h=on]')); await page.waitForTimeout(400);
      await page.click(sel('[data-pf=sharp]')); await page.waitForTimeout(400);
      s = await st();
      ok(!s.pts[gi].h && s.pts[gi].s === false, 'Give this point handles, then Sharp corner on the bar: a plain corner');
      await page.click(sel('[data-pf=handles]')); await page.waitForTimeout(400);
      s = await st(); u = await hui();
      ok(s.pts[gi].h && s.pts[gi].h.split && !u.line && u.grips === 2, 'handles on a corner start apart, one along each side');
      // the first point has one handle, and a double-click on a handles point leaves it alone
      const p0 = await at(0, s.pts[0].r);
      await page.mouse.click(p0[0], p0[1]); await page.waitForTimeout(600);
      await page.click(sel('[data-pf=handles]')); await page.waitForTimeout(400);
      s = await st(); u = await hui();
      ok(s.pts[0].h && u.grips === 1 && !u.lineRow && !u.barLine, 'the first point has just the one handle, toward the tailstock');
      await page.mouse.dblclick(p0[0], p0[1]); await page.waitForTimeout(400);
      ok(!!(await st()).pts[0].h, 'a double-click on a point with handles leaves them be');
      // saved with the job, back after a reload
      const kept = JSON.stringify((await st()).pts);
      await page.waitForTimeout(900);
      await open();
      await page.waitForFunction(() => window.RotaryCam.__state.mesh, null, { timeout: 30000 });
      s = await st();
      ok(JSON.stringify(s.pts) === kept && s.rows[gi][2] === 'Handles', 'after a reload the handles are as they were');
      await page.click(sel('[data-tab=prof]')).catch(() => {}); await page.waitForTimeout(400);
    }

    // ---- a table leg: a square shoulder a ball can't get into
    await page.click(sel('[data-shape-start]')); await page.click(sel('[data-shape-preset=leg]')); await page.waitForTimeout(500);
    s = await st();
    const reach = s.msgs.find((m) => /can’t get all the way into the shape/.test(m));
    ok(s.name === 'Table leg' && s.pts.length === 6 && reach && /6\.35 mm ball/.test(reach) && s.left > 20, 'Start again from Table leg: ' + (reach || '').slice(0, 150));
    await page.hover(sel('.rc-msgs .rc-xat')); await page.waitForTimeout(250);
    ok((await st()).hl, 'pointing at the place in the check marks it on the drawing');
    await page.mouse.move(5, 5); await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(outDir || 'out', 'v38-leg.png') });
    const thin0 = s.msgs.some((m) => /The shape is only/.test(m));
    await type('.rc-pt[data-pt="3"] input[data-shape=r]', '3');
    s = await st();
    const thin = s.msgs.find((m) => /The shape is only/.test(m));
    ok(!thin0 && thin && /Ø[\d.]+ mm at [\d.]+ mm from its chuck end/.test(thin), 'a very thin place: ' + (thin || '').slice(0, 90));
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(400);

    // ---- toolpaths from a drawn shape
    await page.click(sel('[data-shape-start]')); await page.click(sel('[data-shape-preset=taper]')); await page.waitForTimeout(400);
    await type('#rc-shape-len', '60');
    await page.evaluate(() => { window.RotaryCam.__state.job.angle_step_deg = 6; });
    await page.click(sel('[data-tab="3d"]')); await page.waitForTimeout(600);
    s = await st();
    ok(s.tab === '3d' && !s.profShown && s.orient === 'none', 'the 3D view shows the shape as the part');
    await page.screenshot({ path: path.join(outDir || 'out', 'v38-3d.png') });
    await page.click(sel('[data-tab=prof]')); await page.waitForTimeout(300);
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => window.RotaryCam.__state.program || (!window.RotaryCam.__state.busy && window.RotaryCam.__state.problems.length), null, { timeout: 900000, polling: 500 });
    await page.waitForTimeout(500);
    const prog = await page.evaluate(() => { const S = window.RotaryCam.__state, p = S.program; return p ? { lines: p.lines, ops: (p.gcode.match(/^\(OP \w+/gm) || []).join(' '), status: document.querySelector('#rcam-root .rc-status').textContent } : { problems: S.problems }; });
    ok(prog.lines > 200 && /Taper_rotary\.nc/.test(prog.status), 'Generate: ' + prog.lines + ' lines of G-code, ' + (prog.status || JSON.stringify(prog.problems)));
    ok((await st()).tab === '3d', 'generated from the Profile view: over to 3D, where the toolpaths show');
    await page.click(sel('[data-tab=prof]')); await page.waitForTimeout(300);
    await drag([60, 9.375], [60, 12]);
    s = await st();
    ok(!s.program && s.pts[1].r === 12, 'changing the shape drops the toolpaths made from the old one');

    // ---- still there after a reload (it's kept with the settings)
    const kept = JSON.stringify(s.pts);
    await page.waitForTimeout(1200);
    await open();
    await page.waitForFunction(() => window.RotaryCam.__state.mesh, null, { timeout: 30000 });
    s = await st();
    ok(s.on && JSON.stringify(s.pts) === kept && s.proftab && near(s.mesh.len, 60, 1e-3) && /^Taper \| Drawn here/.test(s.head), 'opened again: the shape is the part, its points as left (' + s.head + ')');

    // ---- a file opened in between: the shape is kept for New shape
    await page.setInputFiles('#rcam-root input[type=file]', path.join(__dirname, 'horn.stl'));
    await page.waitForFunction(() => /horn/.test(window.RotaryCam.__state.fileName) && window.RotaryCam.__state.mesh, null, { timeout: 120000 });
    await page.waitForTimeout(500);
    s = await st();
    ok(!s.on && !s.proftab && s.tab === '3d' && s.placing && s.orient !== 'none' && s.model.centre === 'bbox' && s.msgs.some((m) => /The shape you drew is kept: New shape brings it back/.test(m)), 'a file opened: it’s the part, Part placement is back, and it says the shape is kept');
    await page.click(sel('.rc-newshape')); await page.waitForTimeout(150);
    const first = await page.$eval(sel('.rc-shapepop button b'), (b) => b.textContent);
    ok(first === 'Carry on with Taper', 'New shape now starts with: ' + first);
    await page.click(sel('[data-shape-new=last]')); await page.waitForTimeout(500);
    s = await st();
    ok(s.on && JSON.stringify(s.pts) === kept && s.tab === 'prof' && s.file === 'Taper' && s.model.centre === 'origin', 'Carry on: the shape as it was left');

    // ---- another computer opens with the shape, and takes in a change made here
    const ctxB = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const B = await ctxB.newPage();
    B.on('pageerror', (e) => errors.push('B pageerror: ' + e.message));
    const stB = () => B.evaluate(() => { const S = window.RotaryCam.__state, r = document.querySelector('#rcam-root'); return { on: S.job.shape.on, pts: JSON.stringify(S.job.shape.pts), file: S.fileName, rmax: S.mesh && S.mesh.rmax, proftab: !r.querySelector('.rc-proftab').hidden, row: [...r.querySelectorAll('.rc-pt[data-pt="1"] input')].map((i) => i.value).join(), msgs: [...r.querySelectorAll('.rc-msgs .rc-msg, .rc-toasts .rc-msg')].map((m) => m.textContent).join(' | ') }; });
    await page.waitForTimeout(2500);
    await B.goto(`http://localhost:${PORT}/`);
    await B.click('#open');
    await B.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && window.RotaryCam.__state.mesh && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await B.waitForTimeout(1500);
    let b = await stB();
    ok(b.on && b.pts === kept && b.file === 'Taper' && b.proftab && near(b.rmax, 18.75, 1e-3), 'another computer opens Rotary CAM: the shape is its part too (' + b.file + ', Ø' + (2 * b.rmax).toFixed(1) + ' mm)');
    await drag([60, 12], [60, 22]);
    const mine = JSON.stringify((await st()).pts);
    await B.waitForFunction((want) => JSON.stringify(window.RotaryCam.__state.job.shape.pts) === want, mine, { timeout: 40000, polling: 300 }).catch(() => {});
    await B.waitForTimeout(600);
    b = await stB();
    ok(b.pts === mine && near(b.rmax, 22, 1e-3), 'a point dragged here: the other computer’s part follows (Ø' + (2 * b.rmax).toFixed(1) + ' mm at its widest)');
    await UH.openGroups(B);
    ok((await stB()).row === '60,22', 'and so do the sizes in its Shape section: ' + (await stB()).row);
    await ctxB.close();

    // ---- inches
    await page.evaluate(() => fetch('/__test/units', { method: 'POST', body: 'imperial' }));
    await page.waitForTimeout(1200);
    await open();
    await page.waitForFunction(() => window.RotaryCam.__state.units === 'in' && window.RotaryCam.__state.mesh, null, { timeout: 30000 });
    await newShape('dowel');
    s = await st();
    const snapLab = await page.$eval(sel('[data-pf=snap]'), (b) => b.textContent);
    ok(near(s.pts[1].x, 152.4) && s.rows[1].join() === '6,0.5,Sharp' && /1\/16/.test(snapLab) && /^Dowel \| Drawn here · 6″ long · Ø1″ max/.test(s.head), 'inches: a Dowel 6 in long, Ø1 in (' + s.head + '); ' + snapLab);
    await type('.rc-pt[data-pt="1"] input[data-shape=r]', '1 1/4');
    s = await st();
    ok(near(s.pts[1].r, 31.75) && s.rows[1][1] === '1.25', 'typed 1 1/4: ' + s.pts[1].r + ' mm, shown as ' + s.rows[1][1]);
    await drag([152.4, 31.75], [152.4, 20]);
    s = await st();
    ok(near(s.pts[1].r, 13 * 25.4 / 16, 1e-6), 'a drag lands on sixteenths: ' + (s.pts[1].r / 25.4) + ' in');
    await newShape('pawn');
    s = await st();
    ok(/^Pawn \| Drawn here · 2″ long · Ø0\.94″ max/.test(s.head) && !s.msgs.some((m) => /The shape is only Ø/.test(m)), 'a Pawn: ' + s.head + ', with no thin place to warn of');
    const grp = () => page.$eval(sel('.rc-sidesum'), (e) => e.textContent), grp0 = await grp();
    await UH.openGroups(page);
    await type('[data-k="stock.dia"]', '1.5');
    ok(/Ø1\.5″ round/.test(await grp()) && grp0 !== (await grp()), 'a stock size typed: the line under the tabs follows (' + grp0 + ' → ' + (await grp()) + ')');
    await page.screenshot({ path: path.join(outDir || 'out', 'v38.png') });
  } catch (e) {
    fails++; console.log('ERROR', e.message.split('\n')[0]);
    await page.screenshot({ path: path.join(outDir || 'out', 'v38-error.png') }).catch(() => {});
  }
  const real = errors.filter((e) => !/favicon/.test(e));
  console.log('console errors/warnings:', real.length ? real.slice(0, 5) : 'none');
  if (real.length) fails++;
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED');
  await browser.close(); srv.kill();
  process.exit(fails ? 1 : 0);
})();
