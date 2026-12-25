// 0.20.1: the unit beside a field is a button (ncsender-unit-switch): lengths between in and mm,
// feeds through in/min, in/s, mm/s and mm/min, and the header's button for both. Only what's shown
// changes: the settings, the toolpaths and the program stay, and the choice is kept in this browser.
// node test/e2e-v47.cjs <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const UH = require('./ui-helpers.cjs');
const outDir = process.argv[2] || 'out';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8847));
const sel = (s) => '#rcam-root ' + s;

fs.mkdirSync(outDir, { recursive: true });
(async () => {
  const srv = spawn('node', [path.join(__dirname, 'harness/serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
  const H = (p, b) => fetch(`http://localhost:${PORT}${p}`, b === undefined ? {} : { method: 'POST', body: b }).then((r) => r.json());
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  let fails = 0;
  const ok = (cond, what) => { if (!cond) fails++; console.log((cond ? 'PASS ' : 'FAIL ') + what); };
  let page, ctx;
  const open = async (keep) => {
    if (page && !keep) await ctx.close();
    if (!keep) ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } }); else await page.close();
    page = await ctx.newPage();
    page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/ReadPixels|status of 404|GPU stall/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    await page.goto(`http://localhost:${PORT}/`);
    await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(800);
    await UH.openGroups(page);
  };
  const F = (k) => sel(`[data-k="${k}"]`);
  const job = (k) => page.evaluate((k) => k.split('.').reduce((o, p) => o && o[p], window.RotaryCam.__state.job), k);
  const box = (k) => page.$eval(F(k), (e) => e.value + ' ' + e.parentElement.querySelector('.rc-unit').textContent);
  const tap = async (k) => { await page.click(sel(`.rc-in:has([data-k="${k}"]) .nc-unit-switch`)); await page.waitForTimeout(250); };
  const type = async (k, text, key = 'Tab') => { await page.fill(F(k), text); await page.press(F(k), key); await page.waitForTimeout(300); };
  const head = () => page.$eval(sel('.rc-units'), (e) => e.textContent.trim());
  const jobText = () => page.evaluate(() => JSON.stringify(window.RotaryCam.__state.job));
  const prog = () => page.evaluate(() => { const p = window.RotaryCam.__state.program; return p && p.gcode; });
  const generate = async () => {
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => { const S = window.RotaryCam.__state; return !S.busy && S.program; }, null, { timeout: 240000 });
    await page.waitForTimeout(400);
  };
  const near = (a, b, t = 1e-6) => Math.abs(Number(a) - b) < t;
  try {
    // ---------------- a metric machine
    await open();
    ok(await head() === 'Millimetres', 'starts in ncSender’s units: ' + await head());
    // a dowel, so there's something to cut
    await page.click(sel('.rc-newshape')); await page.waitForTimeout(150);
    await page.click(sel('.rc-shapepop button >> nth=0'));
    await page.waitForFunction(() => window.RotaryCam.__state.mesh, null, { timeout: 20000 });
    await page.waitForTimeout(400);
    await UH.openGroups(page);
    await type('stock.dia', '44');
    await UH.openStrat(page, 'rough'); await page.waitForTimeout(300);
    await generate();
    const p0 = await prog(), j0 = await jobText();
    ok(/G21/.test(p0) && !/G20/.test(p0), 'the program is in mm (G21)');

    await tap('stock.dia');
    ok(await box('stock.dia') === '1.7323 in' && await head() === 'Inches', `a tap on mm shows lengths in inches (${await box('stock.dia')}, header ${await head()})`);
    ok(/mm\/min$/.test(await box('rough.feed')), 'feeds stay as they were: ' + await box('rough.feed'));
    ok(await jobText() === j0 && await prog() === p0, 'the settings and the program are untouched');
    ok(/″/.test(await page.$eval(sel('.rc-stockbox'), (e) => e.textContent)) && !/ mm\b/.test(await page.$eval(sel('.rc-stockbox'), (e) => e.textContent)), 'the header’s stock sizes follow');
    const mixed = await page.$$eval(sel('.rc-msgs .rc-msg'), (q) => q.map((e) => e.textContent).filter((t) => /\d mm(?![\/³])/.test(t)));
    ok(mixed.length === 0, 'no check still speaks in mm' + (mixed.length ? ': ' + mixed[0] : ''));
    await type('stock.dia', '1.75');
    ok(near(await job('stock.dia'), 44.45), `a plain number is in the unit shown: 1.75 in is 44.45 mm (${await job('stock.dia')})`);
    await type('stock.dia', '44mm');
    ok(near(await job('stock.dia'), 44) && await box('stock.dia') === '1.7323 in', `44mm is still 44 mm (${await job('stock.dia')})`);
    await generate();
    ok(await prog() === p0, 'made again while inches show, the program is the same, in mm');

    // a check the calculation wrote in the machine's units shows in the ones picked; a tool's 1/4\u2033 and a feed stay
    const says = await page.evaluate(() => { const S = window.RotaryCam.__state, was = S.warnings; S.warnings = ['It stops 12.7 mm short, near X25.4 mm, stock 50.8 \u00d7 76.2 mm, 1/4\u2033 ball, 10 mm/min.']; window.RotaryCam.session.hooks.refresh(true); const t = document.querySelector('#rcam-root .rc-msgs').textContent; S.warnings = was; window.RotaryCam.session.hooks.refresh(true); return t; });
    ok(/stops 0\.5\u2033 short, near X1\u2033, stock 2 \u00d7 3\u2033, 1\/4\u2033 ball, 10 mm\/min/.test(says), 'a check written in mm reads in inches: ' + (/It stops[^.]*\.[^.]*/.exec(says) || [''])[0]);

    await page.focus(F('rough.feed')); await page.keyboard.press('Tab');
    ok(await page.evaluate(() => document.activeElement.getAttribute('data-k')) === 'rough.plunge_feed', 'Tab goes from field to field, past the units');

    // ---------------- feeds
    const f0 = await job('rough.feed');
    const seen = [];
    for (let i = 0; i < 4; i++) { await tap('rough.feed'); seen.push((await box('rough.feed')).split(' ')[1]); }
    ok(seen.join() === 'in/min,in/s,mm/s,mm/min' && await job('rough.feed') === f0, 'a feed goes through ' + seen.join(', ') + ', and stays ' + f0 + ' mm/min');
    await tap('rough.feed'); await tap('rough.feed'); await tap('rough.feed');   // mm/s
    await type('rough.feed', '30');
    ok(near(await job('rough.feed'), 1800), `30 in mm/s is 1800 mm/min (${await job('rough.feed')})`);
    await type('rough.feed', '100ipm', 'Enter');
    ok(near(await job('rough.feed'), 2540, 0.01) && /^42\.33\d* mm\/s$/.test(await box('rough.feed')), `100ipm and Enter is 2540 mm/min, shown in mm/s (${await job('rough.feed')}, ${await box('rough.feed')})`);
    await type('rough.feed', '1200mm/min');
    ok(near(await job('rough.feed'), 1200, 0.01) && await box('rough.feed') === '20 mm/s', `1200mm/min and Tab shows as 20 mm/s (${await box('rough.feed')})`);
    await page.fill(F('rough.feed'), '1500mm/min'); await page.press(F('rough.feed'), 'ArrowUp'); await page.press(F('rough.feed'), 'Tab'); await page.waitForTimeout(300);
    ok(near(await job('rough.feed'), 1560, 0.01), `Up from 1500mm/min steps 1 mm/s (${await job('rough.feed')} mm/min)`);
    await page.screenshot({ path: path.join(outDir, 'v47-mixed.png') });

    // ---------------- kept, by the keyboard too, and Probe the chuck
    await open(true);
    ok(await head() === 'Inches' && await box('stock.dia') === '1.7323 in' && / mm\/s$/.test(await box('rough.feed').catch(async () => { await UH.openStrat(page, 'rough'); await page.waitForTimeout(300); return box('rough.feed'); })), 'opened again, the units picked are still on show');
    await page.focus(sel('.rc-in:has([data-k="stock.dia"]) .nc-unit-switch')); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
    ok(await box('stock.dia') === '44 mm' && await page.evaluate(() => document.activeElement.classList.contains('nc-unit-switch')), 'the keyboard switches it, and stays on the button');
    await page.click(sel('.rc-probechuck')); await page.waitForSelector(sel('.rc-pover .rc-pcard'));
    const pin = () => page.$eval('#rc-p-pin_dia', (e) => e.value + ' ' + e.parentElement.querySelector('.nc-unit-switch').textContent);
    await page.fill('#rc-p-pin_dia', '6.35'); await page.press('#rc-p-pin_dia', 'Tab'); await page.waitForTimeout(200);
    await page.click(sel('.rc-pin:has(#rc-p-pin_dia) .nc-unit-switch')); await page.waitForTimeout(300);
    ok(await pin() === '0.25 in', 'Probe the chuck’s sizes switch as well: ' + await pin());
    await page.screenshot({ path: path.join(outDir, 'v47-probe.png') });
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);

    // ---------------- an inch machine: the header's button does both, the program stays in inches
    await H('/__test/units', 'imperial');
    await open();
    ok(await head() === 'Inches', 'an inch machine starts in inches');
    const units = await job('units');
    await page.click(sel('.rc-units .nc-unit-switch')); await page.waitForTimeout(300);
    await UH.openStrat(page, 'rough'); await page.waitForTimeout(300);
    ok(await head() === 'Millimetres' && /mm$/.test(await box('stock.dia')) && /mm\/min$/.test(await box('rough.feed')), `the header’s button switches sizes and feeds (${await box('stock.dia')}, ${await box('rough.feed')})`);
    ok(units === 'in' && await job('units') === 'in', 'the program’s units are still the machine’s (inches)');
    const tip = await page.$eval(sel('.rc-units .nc-unit-switch'), (e) => e.title);
    ok(/program stays the same.*\(inches\)/.test(tip), 'and it says so: ' + tip);
    await page.screenshot({ path: path.join(outDir, 'v47-inch-machine.png') });
    await page.click(sel('.rc-units .nc-unit-switch')); await page.waitForTimeout(300);
    ok(await head() === 'Inches' && /in\/min$/.test(await box('rough.feed')), 'and back again');
  } catch (e) {
    fails++; console.log('ERROR', e && e.stack || e);
    await page.screenshot({ path: path.join(outDir, 'v47-error.png') }).catch(() => {});
  } finally {
    ok(errors.length === 0, 'no console errors' + (errors.length ? ': ' + errors.slice(0, 5).join(' | ') : ''));
    await browser.close(); srv.kill();
    console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
    process.exit(fails ? 1 : 0);
  }
})();
