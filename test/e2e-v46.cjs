// The Save menu: what it offers when, the G-code both ways, asking again about a Danger.
// node test/e2e-v46.cjs <part.stl, not used> <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const outDir = process.argv[3];
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8846));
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
  const lines = () => page.$$eval(sel('.rc-savepop button'), (b) => b.map((x) => ({ name: x.querySelector('b').textContent, off: x.disabled, says: x.querySelector('span').textContent })));
  const open = () => page.click(sel('.rc-savemenu')), shown = () => page.isVisible(sel('.rc-savepop'));
  try {
    await page.goto(`http://localhost:${PORT}/`); await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(1000);
    ok((await page.$$(sel('.rc-foot .rc-savewrap'))).length === 1 && await page.$eval(sel('.rc-savemenu'), (b) => b.disabled), 'one Save button, with nothing to save yet');
    await page.click(sel('.rc-newshape')); await page.click(sel('[data-shape-new=dowel]')); await page.waitForTimeout(500);
    await open();
    let l = await lines();
    ok(l.map((x) => x.name).join(', ') === 'Project (.rcam)…, G-code to File Manager, G-code to this computer (.nc), STEP file for CAD (.step)…', 'its menu: ' + l.map((x) => x.name).join(', '));
    ok(!l[0].off && l[1].off && l[2].off && !l[3].off && /Generate the toolpaths first/.test(l[1].says), 'before generating: the project and the STEP file; the G-code lines say what to do first');
    ok(await page.$eval(sel('.rc-savepop'), (p) => { const r = p.getBoundingClientRect(), e = document.elementFromPoint(r.left + 40, r.top + 20); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && p.contains(e); }), 'all of it is on the screen, on top');
    await page.screenshot({ path: path.join(outDir, 'v46-menu.png') });
    await page.keyboard.press('Escape'); ok(!(await shown()), 'Esc shuts it');
    await open(); await page.click(sel('.rc-name')); ok(!(await shown()), 'so does a click elsewhere');

    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => { const S = window.RotaryCam.__state; return !S.busy && (S.program || S.problems.length); }, null, { timeout: 90000 });
    await open(); l = await lines();
    ok(l.every((x) => !x.off) && !/Generate/.test(l[1].says + l[2].says), 'after generating: all four');
    await page.screenshot({ path: path.join(outDir, 'v46-ready.png') });
    await page.click(sel('.rc-save'));
    await page.waitForFunction(() => /Saved to File Manager/.test(document.querySelector('#rcam-root').textContent), null, { timeout: 30000 });
    const saved = Object.keys(await (await fetch(`http://localhost:${PORT}/__test/saved`)).json());
    ok(saved.some((f) => /^Rotary CAM\/.*\.nc$/.test(f)) && !(await shown()), 'G-code to File Manager: ' + saved.join(', '));

    // a Danger in the checks: the line asks again, and the menu stays open for it
    await page.evaluate(() => { window.RotaryCam.__state.warnings.push('!!A test Danger'); });
    let got = null; page.on('download', (d) => { got = d; });
    await open(); await page.click(sel('.rc-dl')); await page.waitForTimeout(700);
    l = await lines();
    ok(!got && await shown() && l[2].name === 'G-code to this computer (.nc) anyway' && /Press G-code to this computer \(\.nc\) anyway/.test(await msgs()), 'a Danger: it asks again first');
    ok(/^A download/.test(l[2].says) && await page.$eval(sel('.rc-dl'), (b) => getComputedStyle(b).backgroundColor) === 'rgb(214, 69, 69)', 'in red, with its second line, under the pointer too');
    await page.screenshot({ path: path.join(outDir, 'v46-anyway.png') });
    await page.click(sel('.rc-dl')); await page.waitForTimeout(1000);
    ok(got && /\.nc$/.test(got.suggestedFilename()) && !(await shown()), 'the second press downloads it: ' + (got && got.suggestedFilename()));
    ok((await lines())[2].name === 'G-code to this computer (.nc)', 'and its name is back');
    ok(!errors.length, 'no errors in the console' + (errors.length ? ': ' + errors.slice(0, 4).join(' | ') : ''));
  } catch (e) { fails++; console.log('FAIL', e.stack); await page.screenshot({ path: path.join(outDir, 'v46-fail.png') }).catch(() => {}); }
  await browser.close(); srv.kill();
  console.log(fails ? fails + ' failed' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
