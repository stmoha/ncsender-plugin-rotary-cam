// Save as STEP (the menu beside Save project), the Start again from menu, the French rolling pin.
// node test/e2e-v44.cjs <part.stl> <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const UH = require('./ui-helpers.cjs');
const [stl, outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8844));
const sel = (s) => '#rcam-root ' + s;

fs.mkdirSync(outDir, { recursive: true });
(async () => {
  const srv = spawn('node', [path.join(__dirname, 'harness/serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  let fails = 0;
  const ok = (cond, what) => { if (!cond) fails++; console.log((cond ? 'PASS ' : 'FAIL ') + what); };
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 950 }, acceptDownloads: true })).newPage();
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/ReadPixels|status of 404|GPU stall/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const msgs = () => page.$$eval(sel('.rc-toasts .rc-msg, #rcam-root .rc-msgs .rc-msg'), (m) => m.map((x) => x.textContent).join(' | '));
  const step = async (name) => {
    await page.click(sel('.rc-savemore'));
    const [d] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click(sel('[data-save=step]'))]);
    const f = path.join(outDir, name + '.step'); await d.saveAs(f); await page.waitForTimeout(300);
    return { name: d.suggestedFilename(), text: fs.readFileSync(f, 'utf8'), msg: await msgs() };
  };
  const openFile = async (f) => { await page.setInputFiles(sel('.rc-openfile'), f); await page.waitForFunction(() => window.RotaryCam.__state.raw && !window.RotaryCam.__state.busy && !window.RotaryCam.__state.job.shape.on, null, { timeout: 60000 }); await page.waitForTimeout(300); };
  try {
    await page.goto(`http://localhost:${PORT}/`); await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(1000);
    await page.evaluate(() => { window.RotaryCam.noPicker = true; });   // a download, not the computer's Save As box
    ok(await page.$eval(sel('.rc-savemore'), (b) => b.disabled), 'nothing to save yet');
    await page.click(sel('.rc-newshape')); await page.click(sel('[data-shape-new=pin]')); await page.waitForTimeout(500);
    const pin = await page.evaluate(() => { const S = window.RotaryCam.__state, c = window.RotaryCamCore, k = S.units === 'in' ? 25.4 : 25, s = c.shapeSample(S.job.shape.pts), at = (x) => s.r[Math.round(x * k / s.dx)] / k; return { name: S.job.shape.name, len: s.len / k, mid: [at(7), at(10), at(13)], max: Math.max(...s.r) / k, end: at(0.2), sym: Math.max(...Array.from(s.r).map((r, i) => Math.abs(r - s.r[s.n - 1 - i]))) / k }; });
    ok(pin.name === 'French rolling pin' && Math.abs(pin.len - 20) < 1e-6 && pin.mid.every((r) => Math.abs(r - 0.875) < 1e-4) && pin.max < 0.8751 && pin.end < 0.52 && pin.sym < 1e-3, 'French rolling pin: 20 long, 1.75 thick and straight in the middle, the same taper to both ends');
    await page.screenshot({ path: path.join(outDir, 'v44-pin.png') });

    // ---- Start again from: one menu
    ok(!(await page.isVisible(sel('.rc-startpop'))) && (await page.$$(sel('.rc-startbtn'))).length === 1, 'Start again from is one button');
    await page.click(sel('.rc-startbtn')); await page.waitForTimeout(150);
    const items = await page.$$eval(sel('.rc-startpop button b'), (b) => b.map((x) => x.textContent));
    ok(items.length === 12 && items[11] === 'Model…', 'its menu: ' + items.join(', '));
    await page.screenshot({ path: path.join(outDir, 'v44-menu.png') });
    await page.keyboard.press('Escape'); ok(!(await page.isVisible(sel('.rc-startpop'))), 'Esc shuts it');
    await page.click(sel('.rc-startbtn')); await page.click(sel('.rc-name')); ok(!(await page.isVisible(sel('.rc-startpop'))), 'so does a click elsewhere');
    await page.click(sel('.rc-startbtn')); await page.click(sel('[data-shape-preset=column]')); await page.waitForTimeout(500);
    ok((await page.evaluate(() => window.RotaryCam.__state.job.shape.name)) === 'Fluted column' && !(await page.isVisible(sel('.rc-startpop'))), 'Fluted column picked: it’s the shape, the menu shuts');

    // ---- STEP
    let s = await step('column');
    ok(s.name === 'Fluted column.step' && /MANIFOLD_SOLID_BREP/.test(s.text) && /CONICAL_SURFACE/.test(s.text) && /smooth surfaces/.test(s.msg), 'saved as STEP: ' + s.msg.slice(0, 170));
    await openFile(path.join(outDir, 'column.step'));
    const back = await page.evaluate(() => { const S = window.RotaryCam.__state; return { solids: S.solids, len: S.mesh.max[0] - S.mesh.min[0], r: S.mesh.rmax }; });
    ok(Math.abs(back.len - 150) < 0.02 && Math.abs(back.r - 21.25) < 0.02, 'and Open… reads it back: ' + back.len.toFixed(2) + ' long, Ø' + (2 * back.r).toFixed(2));
    const again = await step('again');
    ok(again.text === s.text && /the STEP file you opened/.test(again.msg), 'a part opened from a STEP: that file again, as it was');
    await openFile(stl);
    await page.click(sel('.rc-savemore'));
    const got = page.waitForEvent('download', { timeout: 30000 }).then((d) => d.suggestedFilename(), () => null);
    await page.click(sel('[data-save=step]'));
    await page.waitForFunction(() => !window.RotaryCam.__state.busy && /flat faces|too many/.test(document.querySelector('#rcam-root').textContent), null, { timeout: 60000 });
    const m = await msgs(), big = /too many/.test(m);
    ok(big || /flat faces, as in the STL/.test(m), 'an STL: ' + (big ? 'refused, ' : await got + ', ') + m.slice(0, 200));
    ok(!errors.length, 'no errors in the console' + (errors.length ? ': ' + errors.slice(0, 4).join(' | ') : ''));
  } catch (e) { fails++; console.log('FAIL', e.stack); await page.screenshot({ path: path.join(outDir, 'v44-fail.png') }).catch(() => {}); }
  await browser.close(); srv.kill();
  console.log(fails ? fails + ' failed' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
