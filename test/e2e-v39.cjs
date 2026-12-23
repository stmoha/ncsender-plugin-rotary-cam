// 0.17.0: a drawn shape taken from a model: Model… in the New shape menu and under Start again
// from, its points edited like any other shape's, Flip ends, Undo, a file it can't read,
// toolpaths from it, and that it's still there after a reload.
// node test/e2e-v39.cjs <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const core = require('../lib/cam-core.js');
const UH = require('./ui-helpers.cjs');
const [outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8839));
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
    await UH.openGroups(page);
  };
  const newShape = async (id) => { await page.click(sel('.rc-newshape')); await page.waitForTimeout(150); await page.click(sel(`[data-shape-new=${id}]`)); await page.waitForTimeout(500); };
  const tris = (pts) => page.evaluate((pts) => window.RotaryCamCore.shapeTris(pts).length / 9, pts);
  try {
    await open();
    await page.click(sel('.rc-newshape')); await page.waitForTimeout(150);
    const menu = await page.$$eval(sel('.rc-shapepop button b'), (b) => b.map((x) => x.textContent));
    ok(menu[menu.length - 1] === 'Model…', 'New shape has Model… last: ' + menu.join(', '));
    const pick = async (css, file) => {
      const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click(sel(css))]);
      await fc.setFiles(file);
      await page.waitForTimeout(100);
      await page.waitForFunction(() => !window.RotaryCam.__state.busy, null, { timeout: 60000 });
      await page.waitForTimeout(400);
    };
    // ---- a turned STL, standing on its end
    const stl = path.join(outDir || 'out', 'Turned leg.stl');
    const src = [[0, 20, 0], [15, 20, 0], [15, 15, 0], [25, 11.25, 1], [37.5, 21.25, 1], [50, 11.25, 1], [80, 17.5, 1], [115, 9, 1], [127.5, 15.5, 1], [135, 10, 0], [135, 18.75, 0], [150, 18.75, 0]].map((q) => ({ x: q[0], r: q[1], s: !!q[2] })), flatT = core.shapeTris(src), up = new Float32Array(flatT.length);
    for (let i = 0; i < flatT.length; i += 3) { up[i] = flatT[i + 1] + 30; up[i + 1] = flatT[i + 2] - 8; up[i + 2] = flatT[i]; }
    const buf = Buffer.alloc(84 + up.length / 9 * 50); buf.writeUInt32LE(up.length / 9, 80);
    for (let i = 0; i < up.length / 9; i++) for (let k = 0; k < 9; k++) buf.writeFloatLE(up[i * 9 + k], 84 + i * 50 + 12 + 4 * k);
    fs.writeFileSync(stl, buf);
    await pick('.rc-shapepop [data-shape-model]', stl);
    let s = await st();
    ok(s.on && s.tab === 'prof' && s.name === 'Turned leg' && /^Turned leg \| Drawn here · 150 mm long · Ø42\.5 mm max/.test(s.head), 'its outline is the part, in the Profile view: ' + s.head);
    ok(s.pts.length > 6 && s.pts.length <= 16 && s.rows.length === s.pts.length, s.pts.length + ' points to edit (it was drawn with ' + src.length + ')');
    ok(s.msgs.some((m) => /Outline taken from Turned leg\.stl, turned about its Z axis/.test(m)), 'it says so: ' + s.msgs[0]);
    await page.screenshot({ path: path.join(outDir || 'out', 'v39-profile.png') });
    // ---- it edits like one drawn here
    const last = s.pts.length - 1, was = s.pts[last].r;
    await type('.rc-pt[data-pt="' + last + '"] input[data-shape=r]', '15');
    s = await st();
    ok(near(s.pts[last].r, 15) && s.undo === 1, 'a size typed: ' + was + ' to ' + s.pts[last].r);
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(300);
    s = await st();
    ok(near(s.pts[last].r, was), 'Undo puts it back');
    const r0 = s.pts[0].r;
    await page.click(sel('[data-pf=flip]')); await page.waitForTimeout(300);
    s = await st();
    ok(near(s.pts[0].r, was) && near(s.pts[s.pts.length - 1].r, r0) && near(s.mesh.len, 150, 0.01), 'Flip ends: the other end is at the chuck');
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(300);
    // ---- from the Shape section, a STEP file that isn't round
    const before = JSON.stringify((await st()).pts);
    await page.click(sel('[data-shape-start]')); await pick('.rc-shape [data-shape-model]', path.join(__dirname, 'knight_test.step'));
    s = await st();
    ok(s.on && s.name === 'knight_test' && s.pts.length <= 40 && s.msgs.some((m) => /isn’t round/.test(m)), 'Model… under Start again from takes a STEP: ' + s.pts.length + ' points; ' + s.msgs.find((m) => /Outline taken/.test(m)));
    await page.screenshot({ path: path.join(outDir || 'out', 'v39-knight.png') });
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(300);
    s = await st();
    ok(s.name === 'Turned leg' && JSON.stringify(s.pts) === before, 'Undo brings the shape before it back');
    // ---- a file that can't be read leaves everything alone
    const junk = path.join(outDir || 'out', 'junk.stl'); fs.writeFileSync(junk, 'not a model');
    await page.click(sel('[data-shape-start]')); await pick('.rc-shape [data-shape-model]', junk);
    s = await st();
    ok(s.on && s.name === 'Turned leg' && JSON.stringify(s.pts) === before && s.msgs.some((m) => /Could not take an outline from junk\.stl/.test(m)), 'a file it can’t read: it says so, and the shape stays');
    // ---- toolpaths from it, and still there after a reload
    await page.click(sel('[data-pf=snap]')); await page.click(sel('[data-pf=snap]')); await page.waitForTimeout(300);
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    if (await page.$eval(sel('.rc-gen'), (b) => b.disabled)) { await UH.openGroups(page); await type('[data-k="stock.dia"]', '50'); }
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => window.RotaryCam.__state.program && !window.RotaryCam.__state.busy, null, { timeout: 180000 });
    ok(true, 'Generate makes toolpaths from it');
    await page.waitForTimeout(1500);
    await open();
    s = await st();
    ok(s.on && s.name === 'Turned leg' && JSON.stringify(s.pts) === before, 'still there after a reload');
  } catch (e) {
    fails++; console.log('ERROR', e.message.split('\n')[0]);
    await page.screenshot({ path: path.join(outDir || 'out', 'v39-error.png') }).catch(() => {});
  }
  const real = errors.filter((e) => !/favicon/.test(e));
  console.log('console errors/warnings:', real.length ? real.slice(0, 5) : 'none');
  if (real.length) fails++;
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED');
  await browser.close(); srv.kill();
  process.exit(fails ? 1 : 0);
})();
