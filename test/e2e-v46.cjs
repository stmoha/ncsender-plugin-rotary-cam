// The Save menu: what it offers when, the G-code both ways, asking again about a Danger.
// node test/e2e-v46.cjs <part.stl, not used> <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const outDir = process.argv[3];
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8846));
const { addStrat } = require('./ui-helpers.cjs');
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
  const lines = () => page.$$eval(sel('.rc-savepop button:not([hidden])'), (b) => b.map((x) => ({ name: x.querySelector('b').textContent, off: x.disabled, says: x.querySelector('span').textContent })));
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

    // ---- threads: the STEP file with them or without
    await addStrat(page, 'thread');
    const fit = await page.$(sel('.rc-msgs [data-th-do=fit]')); if (fit) { await fit.click(); await page.waitForTimeout(500); }
    await open(); l = await lines();
    ok(l.length === 6 && /^STEP file with the threads/.test(l[3].name) && /^STEP file to cut the nut/.test(l[4].name) && /^STEP file without the threads/.test(l[5].name) && /^Subtract it from a block/.test(l[4].says), 'with Threads: a STEP file with them, for the nut, or without: ' + l.slice(3).map((x) => x.name).join(', '));
    await page.screenshot({ path: path.join(outDir, 'v46-threads.png') });
    await page.evaluate(() => { window.RotaryCam.noPicker = true; });
    const save = async (what) => { const [d] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click(sel(what))]); const f = path.join(outDir, d.suggestedFilename()); await d.saveAs(f); await page.waitForTimeout(300); return { name: d.suggestedFilename(), f: f, text: fs.readFileSync(f, 'utf8'), msg: await msgs() }; };
    const withT = await save('.rc-savethr'); await open(); const plain = await save('.rc-savestep');
    const faces = (t) => t.split('=ADVANCED_FACE(').length - 1;
    ok(withT.name === 'Dowel threaded.step' && faces(withT.text) > 40 && /MANIFOLD_SOLID_BREP/.test(withT.text) && /with the thread cut in it/.test(withT.msg), 'with: ' + withT.name + ', ' + faces(withT.text) + ' faces');
    ok(plain.name === 'Dowel.step' && faces(plain.text) < 6 && /without the threads/.test(plain.msg), 'without: ' + plain.name + ', ' + faces(plain.text) + ' faces');
    // the nut cutter, and its gap: a setting that leaves the program alone
    await open(); const cut = await save('.rc-savenut'), reach = (t) => Math.max(...[...t.matchAll(/CYLINDRICAL_SURFACE.*,([0-9.]+)[)];/g)].map((m) => Number(m[1])));
    ok(cut.name === 'Dowel nut cutter.step' && faces(cut.text) > 40 && /Subtract it from your block/.test(cut.msg), 'to cut the nut: ' + cut.name + ', ' + faces(cut.text) + ' faces');
    const setGap = (v) => page.evaluate((v) => { const S = window.RotaryCam.__state, i = document.querySelector('#rcam-root [data-k="thread.nut_gap"]'); S.program = S.program || { text: 'kept' }; const p = S.program; i.value = v; i.dispatchEvent(new Event('change', { bubbles: true })); return { kept: S.program === p, gap: S.job.thread.nut_gap }; }, v);
    const g1 = await setGap('0.5'); await page.waitForTimeout(400); await open(); const says = (await lines())[4].says, wide = await save('.rc-savenut');
    ok(g1.kept && g1.gap > 0.2 && /Leaves/.test(says) && Math.abs(reach(wide.text) - reach(cut.text) - (g1.gap - 0.2)) < 0.02, 'a bigger gap (' + g1.gap + ' mm) makes it that much bigger, and the program stays: ' + says);
    await setGap('0.2'); await page.evaluate(() => { const S = window.RotaryCam.__state; if (S.program && S.program.text === 'kept') S.program = null; });
    const load = async (f) => { await page.setInputFiles(sel('.rc-openfile'), f); await page.waitForFunction(() => { const S = window.RotaryCam.__state; return S.raw && !S.busy && !S.job.shape.on; }, null, { timeout: 60000 }); await page.waitForTimeout(500); return page.evaluate(() => { const S = window.RotaryCam.__state, r = window.RotaryCamCore.bandRadii(S.mesh.tris, S.mesh.min[0] + 0.01, S.mesh.max[0] - 0.01); return { len: S.mesh.max[0] - S.mesh.min[0], lo: r.lo, hi: r.hi }; }); };
    const back = await load(withT.f);
    ok(Math.abs(back.len - 150) < 0.02 && back.hi - back.lo > 1, 'Open… reads the threaded one back: ' + back.len.toFixed(2) + ' long, Ø' + (2 * back.hi).toFixed(2) + ' down to Ø' + (2 * back.lo).toFixed(2));
    await open(); await page.click(sel('.rc-savethr')); await page.waitForTimeout(800);
    ok(/only where the part is a plain round rod/.test(await msgs()), 'a part that isn’t a plain rod: it says so');
    await load(plain.f); await open();
    const rod = await save('.rc-savethr');
    ok(faces(rod.text) > 40, 'a plain rod opened from a file gets its threads too: ' + faces(rod.text) + ' faces');
    ok(!errors.length, 'no errors in the console' + (errors.length ? ': ' + errors.slice(0, 4).join(' | ') : ''));
  } catch (e) { fails++; console.log('FAIL', e.stack); await page.screenshot({ path: path.join(outDir, 'v46-fail.png') }).catch(() => {}); }
  await browser.close(); srv.kill();
  console.log(fails ? fails + ' failed' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
