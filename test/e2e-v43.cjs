// Split: the Profile and the 3D view together for a shape drawn here. The button, the bar between
// them (drag, arrows, double-click), stacked or side by side, the 3D view following a dragged
// point, what Simulate, Unrolled and an opened file do to it, and that it's remembered.
// node test/e2e-v43.cjs <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const UH = require('./ui-helpers.cjs');
const outDir = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'out';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8843));
const sel = (s) => '#rcam-root ' + s;

fs.mkdirSync(outDir, { recursive: true });
{ // a box to open as a file
  const v = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [(i & 4) ? 80 : 0, (i & 2) ? 20 : 0, (i & 1) ? 20 : 0].join(' ')), F = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
  fs.writeFileSync(path.join(outDir, 'box.stl'), 'solid b\n' + F.map(([a, b, c, d]) => [[a, b, c], [a, c, d]].map((t) => 'facet normal 0 0 0\nouter loop\n' + t.map((i) => 'vertex ' + v[i] + '\n').join('') + 'endloop\nendfacet\n').join('')).join('') + 'endsolid b\n');
}
(async () => {
  const srv = spawn('node', [path.join(__dirname, 'harness/serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  let fails = 0;
  const ok = (cond, what) => { if (!cond) fails++; console.log((cond ? 'PASS ' : 'FAIL ') + what); };
  const near = (a, b, e) => Math.abs(a - b) <= e;
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 950 } })).newPage();
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/ReadPixels|status of 404|GPU stall/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const st = () => page.evaluate(() => {
    const r = document.querySelector('#rcam-root'), q = (s) => r.querySelector(s), v = q('.rc-view').getBoundingClientRect();
    const box = (s) => { const e = q(s), b = e.getBoundingClientRect(); return b.width && b.height ? { x: b.left - v.left, y: b.top - v.top, w: b.width, h: b.height } : null; };
    return { prof: box('.rc-prof'), d3: box('.rc-3d'), bar: box('.rc-splitbar'), v: { w: v.width, h: v.height }, tb: box('.rc-tb.rc-profonly'), on: [...r.querySelectorAll('.rc-tabs button.on')].map((b) => b.dataset.tab).join(),
      tab: !q('.rc-splittab').hidden, keep: localStorage.getItem('rcam.split'), A: !!box('.rc-a'), hl: !!q('.rc-pf-hl'), rmax: window.RotaryCam.__state.mesh && window.RotaryCam.__state.mesh.rmax };
  });
  const at = (x, r) => page.evaluate(([x, r]) => { const v = window.RotaryCam.pf.v, b = document.querySelector('#rcam-root .rc-pfsvg').getBoundingClientRect(); return [b.left + v.X0 + x * v.k, b.top + v.AY - r * v.k]; }, [x, r]);
  const open = async () => {
    await page.goto('about:blank'); await page.goto(`http://localhost:${PORT}/`); await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(1200); await UH.openGroups(page);
    // (a shorter candle stick with more to it, that fits the stock)
    await page.evaluate(() => { window.RotaryCamCore.SHAPE_PRESETS.filter((p) => p.id === 'candle')[0].pts = [[0, 0.95, 0], [0.35, 0.95, 0], [0.6, 0.55, 1], [1.1, 0.4, 1], [1.6, 0.62, 1], [2.2, 0.34, 1], [4, 0.3, 1], [4.6, 0.55, 1], [5, 0.36, 1], [5.4, 0.7, 1], [6, 0.78, 0]]; });
  };
  const tab = async (t) => { await page.click(sel(`[data-tab="${t}"]`)); await page.waitForTimeout(350); };
  const shot = (n) => page.screenshot({ path: path.join(outDir, n + '.png') });
  try {
    await open();
    let s = await st();
    ok(!s.tab && !s.bar, 'no drawn shape: no Split button');
    await page.click(sel('.rc-newshape')); await page.click(sel('[data-shape-new=candle]')); await page.waitForTimeout(500);
    s = await st();
    ok(s.tab && s.on === 'prof' && !s.d3 && !s.bar, 'a new shape opens in the Profile view alone, with Split offered');

    await tab('split'); s = await st();
    ok(s.on === 'split' && s.prof && s.d3 && s.bar && s.A, 'Split: both views show, with the 3D view’s A slider');
    ok(s.prof.y === 0 && s.d3.y >= s.prof.h && near(s.prof.w, s.v.w, 1) && near(s.d3.w, s.v.w, 1) && near(s.d3.y + s.d3.h, s.v.h, 1), 'one above the other, each the full width, no overlap');
    const inside = async () => page.evaluate(() => {
      const r = document.querySelector('#rcam-root'), p = r.querySelector('.rc-prof').getBoundingClientRect(), tb = r.querySelector('.rc-tb.rc-profonly').getBoundingClientRect();
      const t = [...r.querySelectorAll('.rc-pfsvg text')].map((e) => e.getBoundingClientRect());
      return t.length > 0 && t.every((b) => b.top >= p.top - 1 && b.bottom <= p.bottom + 1 && b.left >= p.left - 1 && b.right <= p.right + 1) && tb.right <= p.right + 1 && tb.bottom <= p.bottom;
    });
    ok(await inside(), 'the drawing, its sizes and its buttons stay in its half');
    await shot('split-rows');

    // dragging a point: the 3D view follows before it's let go
    const pts = await page.evaluate(() => window.RotaryCam.__state.job.shape.pts.map((p) => [p.x, p.r]));
    const i = pts.reduce((m, p, n) => (n > 0 && n < pts.length - 1 && p[1] > pts[m][1] ? n : m), 1), P = pts[i];
    await page.evaluate(() => { const v = window.RotaryCam.viewer, f = v.setPart; const sum = window.__sum = (t) => { let r = 0; for (let n = 0; n < t.length; n += 3) r += Math.hypot(t[n + 1], t[n + 2]); return r / t.length; }; window.__parts = []; v.setPart = function (t) { window.__parts.push(sum(t)); return f.apply(v, arguments); }; });
    const mean = () => page.evaluate(() => window.__sum(window.RotaryCam.__state.mesh.tris)), m0 = await mean();
    const a = await at(P[0], P[1]), b = await at(P[0], P[1] - 8);
    await page.mouse.move(a[0], a[1]); await page.mouse.down(); await page.mouse.move(b[0], b[1], { steps: 8 }); await page.waitForTimeout(400);
    let live = await page.evaluate(() => window.__parts);
    ok(live.length > 0 && live[live.length - 1] < m0 - 0.01 && (await mean()) === m0, 'dragging a point: the 3D view follows (' + live.length + ' redraws) and the part itself waits');
    await page.mouse.move(a[0], a[1], { steps: 4 }); await page.mouse.move(b[0], b[1]); await page.mouse.up(); await page.waitForTimeout(400);
    live = await page.evaluate(() => window.__parts); const m1 = await mean();
    ok(m1 < m0 - 0.01 && near(live[live.length - 1], m1, 1e-6), 'let go: the part and the 3D view are the same shape');

    // the bar
    const vb = await page.$eval(sel('.rc-view'), (e) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; });
    await page.mouse.move(vb[0] + 200, vb[1] + vb[3] * 0.5); await page.mouse.down(); await page.mouse.move(vb[0] + 200, vb[1] + vb[3] * 0.65, { steps: 5 }); await page.mouse.up(); await page.waitForTimeout(250);
    s = await st();
    ok(near(s.prof.h / s.v.h, 0.65, 0.01) && near(JSON.parse(s.keep).at, 0.65, 0.01), 'the bar drags, and where it is is kept');
    await page.focus(sel('.rc-splitbar')); await page.keyboard.press('ArrowUp'); s = await st();
    ok(near(s.prof.h / s.v.h, 0.6, 0.01), 'an arrow key moves it too');
    await page.mouse.dblclick(vb[0] + 200, vb[1] + s.bar.y + 3); await page.waitForTimeout(250); s = await st();
    ok(near(s.prof.h / s.v.h, 0.5, 0.01), 'double-click: half each');

    await page.click(sel('.rc-splitbar button')); await page.waitForTimeout(400); s = await st();
    ok(near(s.prof.h, s.v.h, 1) && near(s.d3.h, s.v.h, 1) && s.d3.x >= s.prof.w && s.on === 'split', 'the bar’s button puts them side by side');
    ok(await inside(), 'side by side: the drawing, its sizes and its buttons stay in its half');
    await shot('split-cols');

    // remembered
    await open(); await page.waitForTimeout(500); s = await st();
    ok(s.on === 'split' && s.prof && s.d3 && s.d3.x > 0, 'after a reload: still split, side by side');
    await tab('2d'); s = await st();
    ok(s.on === '2d' && !s.bar && !s.prof && !s.d3, 'Unrolled takes the whole window');
    await tab('split');
    await tab('3d'); s = await st();
    ok(s.on === '3d' && !s.bar && !s.prof && near(s.d3.w, s.v.w, 1) && near(s.d3.h, s.v.h, 1), '3D on its own again, all of the window');
    await tab('split');

    // generate and simulate
    await page.click(sel('.rc-msgs button:has-text("Set Stock diameter")')); await page.waitForTimeout(400);
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => window.RotaryCam.__state.program && !window.RotaryCam.__state.busy, null, { timeout: 240000 });
    await page.waitForTimeout(500); s = await st();
    ok(s.on === 'split' && s.d3 && s.prof, 'new toolpaths: they show in the split’s 3D view');
    await tab('sim'); await page.waitForTimeout(500); s = await st();
    ok(s.on === 'sim' && !s.bar && !s.prof && near(s.d3.w, s.v.w, 1), 'Simulate takes the whole window');
    await tab('split'); s = await st();
    ok(s.on === 'split' && s.prof && s.d3, 'and back to Split');

    // a file: no outline to draw, so 3D alone; the choice is kept for the next drawn shape
    await page.setInputFiles(sel('.rc-openfile'), path.join(outDir, 'box.stl'));
    await page.waitForFunction(() => !window.RotaryCam.__state.job.shape.on && window.RotaryCam.__state.mesh, null, { timeout: 30000 });
    await page.waitForTimeout(400); s = await st();
    ok(!s.tab && !s.bar && !s.prof && s.on === '3d' && near(s.d3.w, s.v.w, 1), 'a file opened: the 3D view alone');
    await page.click(sel('[data-tab="3d"]'));
    await page.click(sel('.rc-newshape')); await page.click(sel('[data-shape-new=vase]')); await page.waitForTimeout(500); s = await st();
    ok(s.on === 'split', 'the next drawn shape opens split');

    for (const [w, h] of [[1100, 760], [1920, 1080]]) {
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(500);
      ok(await inside(), w + '×' + h + ', side by side: fits');
      await shot('split-cols-' + w);
      if (h < 800) { s = await st(); ok(s.v.h < 480 && s.d3.x > 0 && !(await page.isVisible(sel('.rc-splitbar button'))), 'too short to stack them: side by side only'); continue; }
      await page.click(sel('.rc-splitbar button')); await page.waitForTimeout(400);
      ok(await inside(), w + '×' + h + ', stacked: fits');
      await shot('split-rows-' + w);
      await page.click(sel('.rc-splitbar button')); await page.waitForTimeout(300);
    }
    ok(!errors.length, 'no errors in the console' + (errors.length ? ': ' + errors.slice(0, 4).join(' | ') : ''));
  } catch (e) { fails++; console.log('FAIL', e.stack); await shot('split-fail').catch(() => {}); }
  await browser.close(); srv.kill();
  console.log(fails ? fails + ' failed' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
