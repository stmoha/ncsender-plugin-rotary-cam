// 0.19.0: the side panel's tabs (Part, CAM setups, Settings): one on show, one section open at a
// time, what each section is set to under its name, the line with the stock and the setup, the
// arrow keys, each tab's scroll, and checks that mark their tab and go to their setting.
// node test/e2e-v41.cjs <outdir> [--dark] [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const [outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8841)), dark = process.argv.includes('--dark') ? '#dark' : '';
const sel = (s) => '#rcam-root ' + s;

fs.mkdirSync(outDir || 'out', { recursive: true });
(async () => {
  const srv = spawn('node', [path.join(__dirname, 'harness/serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
  await fetch(`http://localhost:${PORT}/__test/units`, { method: 'POST', body: 'imperial' });
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  let fails = 0;
  const ok = (cond, what) => { if (!cond) fails++; console.log((cond ? 'PASS ' : 'FAIL ') + what); };
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/ReadPixels|status of 404|GPU stall/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = (n) => page.screenshot({ path: path.join(outDir || 'out', n + '.png') });
  const st = () => page.evaluate(() => {
    const r = document.querySelector('#rcam-root'), all = (s) => [...r.querySelectorAll(s)], seen = (e) => e.offsetParent !== null, S = window.RotaryCam.__state;
    const act = document.activeElement;
    return {
      on: all('.rc-sidetab[aria-selected=true]').map((b) => b.getAttribute('data-side')).join(),
      shown: all('.rc-grp').filter(seen).map((g) => g.getAttribute('data-grp')).join(),
      open: all('details[data-sec]').filter((d) => d.open && seen(d)).map((d) => d.getAttribute('data-sec')).join(),
      heads: all('details[data-sec] summary').filter(seen).map((d) => d.querySelector('b').textContent),
      sums: Object.fromEntries(all('[data-sum]').map((e) => [e.getAttribute('data-sum'), e.textContent])),
      line: r.querySelector('.rc-sidesum').textContent,
      marks: Object.fromEntries(all('.rc-mk-err,.rc-mk-warn').map((e) => [e.getAttribute('data-mk'), e.className.replace(/.*rc-mk-/, '')])),
      go: all('.rc-goto').map((b) => b.textContent), focus: act && (act.getAttribute('data-k') || act.getAttribute('data-side')), focusSeen: !!act && seen(act),
      strat: S.ui.strat, hit: all('.rc-hit').length, scroll: r.querySelector('.rc-side').scrollTop
    };
  });
  // (by where it is: Playwright's own click scrolls a panel to a button that's always in sight)
  const tab = async (k) => { const b = await (await page.$(sel(`[data-side=${k}]`))).boundingBox(); await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2); await page.waitForTimeout(150); };
  const head = async (k) => { await page.click(sel(`details[data-sec=${k}] > summary b`)); await page.waitForTimeout(200); };
  const type = async (k, v) => { await page.fill(sel(`[data-k="${k}"]`), v); await page.press(sel(`[data-k="${k}"]`), 'Tab'); await page.waitForTimeout(400); };
  const goTo = async (re) => {
    const i = await page.$$eval(sel('.rc-msgs .rc-goto'), (bs, r) => bs.findIndex((b) => new RegExp(r).test(b.closest('.rc-msg').textContent)), re.source);
    if (i < 0) return false;
    await (await page.$$(sel('.rc-msgs .rc-goto')))[i].click(); await page.waitForTimeout(350);
    return true;
  };
  try {
    await page.goto(`http://localhost:${PORT}/${dark}`);
    await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(1200);
    await page.setInputFiles('#rcam-root .rc-openfile', path.join(__dirname, 'horn.stl'));
    await page.waitForFunction(() => window.RotaryCam.__state.mesh && !window.RotaryCam.__state.busy, null, { timeout: 60000 });
    await page.waitForTimeout(600);

    // ---- the tabs
    let s = await st();
    ok(s.on === 'part' && s.shown === 'part' && s.open === 'part', 'starts on Part, with its first section open: ' + s.shown + ' / ' + s.open);
    ok(s.heads.join() === 'Part placement,Stock & rotary,Tenons', 'Part: ' + s.heads.join(', '));
    ok(/^Stock .*″.* long · .+, \d+ strateg/.test(s.line), 'the line under the tabs: ' + s.line);
    await shot('v41-part');
    await tab('settings');
    s = await st();
    ok(s.on === 'settings' && s.shown === 'settings' && !s.open, 'Settings: every section shut to start');
    ok(s.heads.join() === 'Chuck & headstock,Tailstock,Spindle,Tool changes,Machine', 'Settings: ' + s.heads.join(', '));
    ok(Object.values(s.sums).every((t) => t && !/NaN|undefined|null/.test(t)), 'each section says what it’s set to: ' + JSON.stringify(s.sums));
    await shot('v41-settings');

    // ---- one section at a time
    await head('rig'); await head('spindle');
    s = await st();
    ok(s.open === 'spindle', 'opening Spindle shuts Chuck & headstock: ' + s.open);
    await head('spindle');
    ok((await st()).open === '', 'clicking it again shuts it');
    await head('rig');
    await page.$eval(sel('.rc-side'), (e) => { e.scrollTop = 200; });
    const sc = (await st()).scroll;
    ok(sc > 50, 'Chuck & headstock scrolls');
    const top = await page.evaluate(() => { const a = document.querySelector('#rcam-root .rc-sidetop').getBoundingClientRect(), b = document.querySelector('#rcam-root .rc-side').getBoundingClientRect(); return Math.abs(a.top - b.top); });
    ok(top < 1.5, 'the tabs stay put while it scrolls');
    await tab('part');
    s = await st();
    ok(s.open === 'part' && s.scroll < 5, 'back on Part: its own section, from the top');
    await tab('settings');
    s = await st();
    ok(s.open === 'rig' && Math.abs(s.scroll - sc) < 2, 'Settings again: as it was left, scrolled too (' + sc + ' → ' + s.scroll + ')');

    // ---- the keyboard
    await page.focus(sel('[data-side=settings]'));
    await page.keyboard.press('ArrowRight');
    s = await st();
    ok(s.on === 'part' && s.focus === 'part', 'the right arrow goes round to Part');
    await page.keyboard.press('ArrowRight');
    ok((await st()).on === 'setups', 'and on to CAM setups');
    await shot('v41-setups');
    await tab('part');
    await page.focus(sel('details[data-sec=tenons] summary')); await page.keyboard.press('Enter'); await page.waitForTimeout(150);
    ok((await st()).open === 'tenons', 'Enter opens a section and shuts the other');
    const was = await page.isChecked(sel('[data-k="tenons.enabled"]'));
    await page.click(sel('[data-k="tenons.enabled"]')); await page.waitForTimeout(300);
    s = await st();
    ok(await page.isChecked(sel('[data-k="tenons.enabled"]')) !== was && s.open === 'tenons' && (s.sums.tenons === 'Off') === was, 'its tick turns it on or off without shutting it: ' + s.sums.tenons);
    await page.click(sel('[data-k="tenons.enabled"]')); await page.waitForTimeout(300);

    // ---- what's typed shows in the lines
    await head('stock');
    await type('stock.dia', '7');
    s = await st();
    ok(/Ø7″ round/.test(s.sums.stock) && /Ø7″ round/.test(s.line), 'a stock size typed: ' + s.sums.stock + ' | ' + s.line);

    // ---- a check marks its tab and its section, and goes there
    await type('stock.dia', '0.2');
    s = await st();
    ok(s.marks['tab:part'] === 'err' && s.marks.stock === 'err', 'stock too thin: Part and Stock & rotary are marked: ' + JSON.stringify(s.marks));
    await tab('settings');
    ok(await goTo(/The part is/), 'the check has a button to its setting');
    s = await st();
    ok(s.on === 'part' && s.open === 'stock' && s.focus === 'stock.dia' && s.focusSeen && s.hit === 1, 'it goes to Stock diameter: ' + [s.on, s.open, s.focus]);
    await shot('v41-goto');
    await type('stock.dia', '7');
    ok(!(await st()).marks.stock, 'fixed: the mark is gone');

    await tab('setups');
    const id = await page.evaluate(() => window.RotaryCamCore.curSetup(window.RotaryCam.__state.job).list.find((x) => x.type === 'rough').id);
    await page.click(sel(`[data-strat-open="${id}"]`)); await page.waitForTimeout(250);
    await type('rough.stickout', '0.1');
    s = await st();
    ok(s.marks['tab:setups'] === 'err' && s.marks['strat:' + id] === 'err', 'a stickout too short marks CAM setups and the strategy');
    await page.click(sel(`[data-strat-open="${id}"]`)); await tab('part');
    ok(await goTo(/Roughing stickout/), 'and has its button');
    s = await st();
    ok(s.on === 'setups' && s.strat === id && s.focus === 'rough.stickout' && s.focusSeen, 'it opens the strategy at Stickout');

    // ---- other ways in
    await tab('settings');
    await page.click(sel('.rc-stockbox')); await page.waitForTimeout(500);
    s = await st();
    ok(s.on === 'part' && s.open === 'stock', 'the stock in the header goes to Stock & rotary');
    await page.click(sel(`.rc-ops [data-strat-show="${id}"]`)); await page.waitForTimeout(400);
    ok((await st()).on === 'setups', 'a strategy’s button on the view goes to CAM setups');
    await page.setViewportSize({ width: 1000, height: 700 }); await page.waitForTimeout(300);
    const fit = await page.evaluate(() => { const e = document.querySelector('#rcam-root .rc-sidetabs'); return e.scrollWidth <= e.clientWidth + 1; });
    ok(fit, 'the tabs, marks and all, fit the narrow side panel');
    await shot('v41-narrow');
  } catch (e) {
    fails++; console.log('ERROR', e.message.split('\n')[0]);
    await shot('v41-error').catch(() => {});
  }
  ok(!errors.length, 'no errors in the console' + (errors.length ? ': ' + errors.join(' | ') : ''));
  console.log(fails ? fails + ' FAILED' : 'all good');
  await browser.close(); srv.kill();
  process.exit(fails ? 1 : 0);
})();
