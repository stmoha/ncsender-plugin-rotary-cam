// 0.15.3: Corners › Carry on until the stock is round. The tick box is in the Corners
// strategy, off to start with; ticked, Generate makes the four corners and then the narrower
// flats, and roughing starts from the round. node test/e2e-v37.cjs <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const UH = require('./ui-helpers.cjs');
const [outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8837));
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
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/ReadPixels|status of 404|GPU stall/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const F = (k) => sel(`[data-k="${k}"]`);
  const strat = (type) => page.evaluate((type) => { const c = window.RotaryCamCore, S = window.RotaryCam.__state; return c.curSetup(S.job).list.find((s) => s.type === type) || null; }, type);
  const generate = async () => {
    await page.evaluate(() => { window.RotaryCam.__state.program = null; });
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => window.RotaryCam.__state.program || (!window.RotaryCam.__state.busy && window.RotaryCam.__state.problems.length), null, { timeout: 900000, polling: 500 });
    await page.waitForTimeout(500);
  };
  // the Corners part of the program: how many angles A is locked at, and the lowest cut
  const cornersOf = () => page.evaluate(() => {
    const g = window.RotaryCam.__state.program.gcode.split('\n'), as = new Set(); let on = false, passes = 0;
    for (const l of g) {
      const m = l.match(/^\(OP (\w+)/);
      if (m) on = m[1] === 'corners';
      if (!on) continue;
      const a = l.match(/^G0 .*A(-?[\d.]+)/);
      if (a) as.add(Math.round((((Number(a[1]) % 360) + 360) % 360) * 1000) / 1000);
    }
    return { angles: as.size };
  });
  try {
    await page.goto(`http://localhost:${PORT}/`);
    await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(800);
    await UH.openGroups(page);
    // square stock, a part, a light job
    await page.setInputFiles('#rcam-root input[type=file]', path.join(__dirname, 'horn.stl'));
    await page.waitForFunction(() => window.RotaryCam.__state.mesh, null, { timeout: 120000 });
    await page.evaluate(() => { const S = window.RotaryCam.__state; S.job.stock.shape = 'square'; S.job.angle_step_deg = 6; });
    await page.selectOption(F('stock.shape'), 'square').catch(() => {});
    await page.waitForTimeout(400);
    await UH.openStrat(page, 'corners');
    await page.waitForTimeout(300);
    const box = await page.$(F('corners.round'));
    const lbl = box && await page.evaluate((e) => (e.closest('label, .rc-row') || e.parentElement).textContent, box);
    ok(box && !(await box.isChecked()) && /Carry on until the stock is round/.test(lbl || ''), 'Corners has Carry on until the stock is round, unticked: ' + (lbl || '').trim().slice(0, 50));
    ok((await strat('corners')).round === false, 'a Corners strategy starts with it off');
    // keep the job to Corners and Roughing: that's all this is about
    for (const s of await UH.strats(page)) if (s.type !== 'corners' && s.type !== 'rough') await page.evaluate((id) => { const c = window.RotaryCamCore, S = window.RotaryCam.__state, l = c.curSetup(S.job).list; l.splice(l.findIndex((q) => q.id === id), 1); }, s.id);
    await generate();
    const off = await cornersOf(), offStart = await page.evaluate(() => { const S = window.RotaryCam.__state; return (S.program.info.corners || {}).startR; });
    ok(off.angles === 4, `unticked: A is locked at the four corners (${off.angles} angles), as before`);
    await UH.openStrat(page, 'corners');
    await (await page.$(F('corners.round'))).click(); await page.waitForTimeout(400);
    ok((await strat('corners')).round === true, 'ticking it sets it on the Corners strategy');
    await generate();
    const on = await cornersOf(), info = await page.evaluate(() => { const S = window.RotaryCam.__state; return S.program.info.corners || {}; });
    const half = await page.evaluate(() => { const S = window.RotaryCam.__state, h = window.RotaryCamCore.stockHalf(S.job); return Math.min(h[0], h[1]); });
    ok(info.round && info.flats >= 20 && on.angles === 4 + info.flats, `ticked: the four corners, then ${info.flats} narrower flats (A locked at ${on.angles} angles in all)`);
    ok(info.startR > half - 1e-6 && info.startR <= half + 0.1 + 1e-6 && offStart > info.startR + 0.5, `the stock is left round: roughing starts at R${Number(info.startR).toFixed(2)} (half the stock’s width is ${half}; unticked it started at R${Number(offStart).toFixed(2)})`);
    await page.click(sel('[data-tab=sim]')).catch(() => {});
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(outDir || 'out', 'v37.png') });
  } catch (e) {
    fails++; console.log('ERROR', e.message.split('\n')[0]);
    await page.screenshot({ path: path.join(outDir || 'out', 'v37-error.png') }).catch(() => {});
  }
  const real = errors.filter((e) => !/favicon/.test(e));
  console.log('console errors/warnings:', real.length ? real.slice(0, 5) : 'none');
  if (real.length) fails++;
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED');
  await browser.close(); srv.kill();
  process.exit(fails ? 1 : 0);
})();
