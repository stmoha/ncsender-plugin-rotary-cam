// Profile: zoom with the wheel, drag the background to move, Fit; points still drag where they
// are on screen. The menus of shapes to start from: pointing at one shows it, leaving brings
// yours back untouched, a click uses it.
// node test/e2e-v45.cjs <part.stl> <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const [stl, outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8845));
const sel = (s) => '#rcam-root ' + s;

fs.mkdirSync(outDir, { recursive: true });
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
    const R = window.RotaryCam, S = R.__state, v = R.pf.v, q = (s) => document.querySelector('#rcam-root ' + s);
    return { v: v && { k: v.k, X0: v.X0, AY: v.AY }, cam: R.pf.cam, peek: R.pf.peek && R.pf.peek.id, shape: JSON.stringify([S.job.shape.pts, S.job.shape.secs, S.job.shape.name, S.job.shape.on]), pts: S.job.shape.pts, undo: R.pf.undo.length, read: q('.rc-pfread b').textContent, top: (q('.rc-pf-top') || { getAttribute: () => '' }).getAttribute('d'), name: q('.rc-name').textContent, fit: q('[data-pf=fit]').disabled, pill: !q('.rc-pfr').hidden, raw: S.raw && S.raw.length, model: JSON.stringify(S.job.model), tab: S.ui.tab };
  });
  const at = (x, r) => page.evaluate(([x, r]) => { const v = window.RotaryCam.pf.v, b = document.querySelector('#rcam-root .rc-pfsvg').getBoundingClientRect(); return [b.left + v.X0 + x * v.k, b.top + v.AY - r * v.k]; }, [x, r]);
  const pic = async () => (await page.locator(sel('.rc-3d')).screenshot()).toString('base64');
  const drag = async (a, b, button) => { await page.mouse.move(a[0], a[1]); await page.mouse.down({ button: button || 'left' }); await page.mouse.move((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, { steps: 3 }); await page.mouse.move(b[0], b[1], { steps: 3 }); await page.mouse.up({ button: button || 'left' }); await page.waitForTimeout(250); };
  try {
    await page.goto(`http://localhost:${PORT}/`); await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(1000);

    // ---- nothing open yet: the New shape menu shows them in 3D
    const bare = await pic();
    await page.click(sel('.rc-newshape')); await page.hover(sel('[data-shape-new=mallet]')); await page.waitForTimeout(900);
    let s = await st();
    ok(s.peek === 'mallet' && !s.raw && (await pic()) !== bare, 'nothing open: pointing at the mallet shows it in 3D');
    await page.screenshot({ path: path.join(outDir, 'v45-new.png') });
    await page.keyboard.press('Escape'); await page.waitForTimeout(500);
    ok(!(await st()).peek && !(await st()).raw, 'Esc: gone, and still nothing open');
    await page.click(sel('.rc-newshape')); await page.click(sel('[data-shape-new=vase]')); await page.waitForTimeout(600);

    // ---- zoom and move
    const s0 = await st(), p = s0.pts[4], a = (await at(p.x, p.r)).map(Math.round), a1 = await at(p.x, p.r);
    ok(s0.fit, 'Fit is off while it all shows');
    await page.mouse.move(a[0], a[1]); for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -120); await page.waitForTimeout(250);
    s = await st(); let b = await at(p.x, p.r);
    ok(s.v.k > 2.5 * s0.v.k && near(b[0] - a[0], (a1[0] - a[0]) * s.v.k / s0.v.k, 0.05) && near(b[1] - a[1], (a1[1] - a[1]) * s.v.k / s0.v.k, 0.05) && !s.fit, 'the wheel zooms in ' + (s.v.k / s0.v.k).toFixed(1) + '× and what’s under the pointer stays there');
    await page.screenshot({ path: path.join(outDir, 'v45-zoom.png') });
    await drag([a[0] + 40, a[1] + 70], [a[0] - 60, a[1] + 100]);
    let c = await at(p.x, p.r);
    ok(near(c[0] - b[0], -100, 1) && near(c[1] - b[1], 30, 1) && (await st()).shape === s0.shape, 'dragging the background moves the drawing, not the shape');
    await drag([c[0], c[1]], [c[0] + 50, c[1]], 'right');
    ok(near((await at(p.x, p.r))[0] - c[0], 50, 1) && (await st()).shape === s0.shape, 'the right button moves it from anywhere, even on a point');
    c = await at(p.x, p.r); const k = (await st()).v.k;
    await drag(c, [c[0], c[1] - 3 * k]);
    s = await st();
    ok(near(s.pts[4].r, p.r + 3, 0.51) && near(s.v.k, k, 1e-9) && s.undo === 1, 'zoomed in, a dragged point goes where it’s put (' + p.r + ' to ' + s.pts[4].r + ' mm) and the view stays');
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(300);
    await page.mouse.move(c[0] + 10, c[1] + 60); for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 200); await page.waitForTimeout(250);
    ok(near((await st()).v.k, 0.4 * s0.v.k, 1e-6), 'zooming out stops while the shape is still easy to find');
    await page.click(sel('[data-pf=fit]')); await page.waitForTimeout(200);
    s = await st();
    ok(near(s.v.k, s0.v.k, 1e-9) && near(s.v.X0, s0.v.X0, 1e-9) && s.fit && s.shape === s0.shape, 'Fit shows it all again');
    const n = s.pts.length, mid = await at((s.pts[2].x + s.pts[3].x) / 2, 8);
    await page.mouse.dblclick(mid[0], mid[1]); await page.waitForTimeout(400);
    ok((await st()).pts.length === n + 1, 'double-click still adds a point');
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(300);

    // ---- looking them over, Profile and 3D both on show
    await page.click(sel('[data-tab=split]')); await page.waitForTimeout(700);
    const own = await st(), mine = await pic();
    await page.click(sel('.rc-startbtn')); await page.waitForTimeout(200);
    const seen = [];
    for (const id of ['spindle', 'bat', 'leg', 'barley']) {
      await page.hover(sel(`[data-shape-preset=${id}]`)); await page.waitForFunction((id) => (window.RotaryCam.pf.peek || {}).id === id, id, { timeout: 5000 }); await page.waitForTimeout(400);
      s = await st(); seen.push(s.top);
      ok(s.shape === own.shape && s.raw === own.raw && s.undo === own.undo && s.top !== own.top && !s.pill && /not used yet/.test(s.read) && (await pic()) !== mine, 'pointing at ' + id + ' shows it in both views; yours isn’t touched: ' + s.read.slice(0, 110));
      await page.screenshot({ path: path.join(outDir, 'v45-' + id + '.png') });
    }
    ok(new Set(seen).size === 4, 'each its own outline');
    await page.hover(sel('[data-tab=split]')); await page.waitForTimeout(700);
    s = await st();
    ok(!s.peek && s.shape === own.shape && s.top === own.top && s.pill && s.read === own.read, 'off the menu: yours is back in the Profile' + (s.read !== own.read ? ': ' + s.read + ' / ' + own.read : ''));
    ok((await pic()) === mine, 'and in 3D, seen from where you were');
    await page.hover(sel('[data-shape-preset=bat]')); await page.waitForTimeout(400); await page.hover(sel('.rc-startpop [data-shape-model]')); await page.waitForTimeout(300);
    ok(!(await st()).peek, 'nothing to show for Model…');
    await page.focus(sel('.rc-startbtn')); await page.keyboard.press('Tab'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.waitForTimeout(500);
    ok((await st()).peek === 'pin', 'the arrow keys go through them too: ' + (await st()).peek);
    await page.keyboard.press('Escape'); await page.waitForTimeout(400);
    ok((await st()).shape === own.shape && !(await st()).peek, 'Esc: yours, as it was');
    await page.click(sel('.rc-startbtn')); await page.hover(sel('[data-shape-preset=spindle]')); await page.waitForTimeout(400); await page.click(sel('[data-shape-preset=spindle]')); await page.waitForTimeout(700);
    s = await st();
    ok(!s.peek && s.name === 'Spindle' && near(s.pts[5].x, 600, 1e-6) && s.pts.length === 6 && s.undo === own.undo + 1 && s.pill, 'a click uses it: Spindle, 24 long');
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(500);
    ok((await st()).shape === own.shape, 'and Undo brings yours back');

    // ---- a file open
    await page.setInputFiles(sel('.rc-openfile'), stl);
    await page.waitForFunction(() => window.RotaryCam.__state.raw && !window.RotaryCam.__state.busy && !window.RotaryCam.__state.job.shape.on, null, { timeout: 60000 }); await page.waitForTimeout(1200);
    const f = await st(), fp = await pic();
    await page.click(sel('.rc-newshape')); await page.hover(sel('[data-shape-new=vase]')); await page.waitForTimeout(700);
    s = await st();
    ok(s.peek === 'vase' && s.model === f.model && s.raw === f.raw && (await pic()) !== fp, 'with a file open, the New shape menu shows them in 3D');
    await page.keyboard.press('Escape'); await page.mouse.move(900, 860); await page.waitForTimeout(700);
    ok((await pic()) === fp, 'and the file’s part is back after');
    ok(!errors.length, 'no errors in the console' + (errors.length ? ': ' + errors.slice(0, 4).join(' | ') : ''));
  } catch (e) { fails++; console.log('FAIL', e.stack); await page.screenshot({ path: path.join(outDir, 'v45-fail.png') }).catch(() => {}); }
  await browser.close(); srv.kill();
  console.log(fails ? fails + ' failed' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
