// 0.20.0: Threads: adding it, the size lists, custom sizes and My threads, the checks and their
// buttons, the thread on the part in the 3D view, the program and its simulation.
// node test/e2e-v42.cjs <outdir> [--dark] [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const { openGroups, addStrat, openStrat, strats } = require('./ui-helpers.cjs');
const [outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8842)), dark = process.argv.includes('--dark') ? '#dark' : '';
const sel = (s) => '#rcam-root ' + s, BASE = `http://localhost:${PORT}`;

fs.mkdirSync(outDir || 'out', { recursive: true });
(async () => {
  const srv = spawn('node', [path.join(__dirname, 'harness/serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
  await fetch(BASE + '/__test/units', { method: 'POST', body: 'imperial' });
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = []; let fails = 0;
  const ok = (c, w) => { if (!c) fails++; console.log((c ? 'PASS ' : 'FAIL ') + w); };
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/ReadPixels|status of 404|GPU stall/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message + e.stack));
  const shot = (n) => page.screenshot({ path: path.join(outDir || 'out', n + '.png') });
  const st = () => page.evaluate(() => { const S = window.RotaryCam.__state, r = document.querySelector('#rcam-root'); return { t: JSON.parse(JSON.stringify(S.job.thread)), mine: S.job.my_threads, problems: S.problems, msgs: [...r.querySelectorAll('.rc-msgs .rc-msg')].map((m) => m.textContent), pts: S.job.shape.pts, part: window.RotaryCam.thr && window.RotaryCam.thr.tris.length, prog: !!S.program, warnings: S.warnings, sim: S.simReport }; });
  const type = async (k, v) => { await page.fill(sel(`[data-k="thread.${k}"]`), v); await page.press(sel(`[data-k="thread.${k}"]`), 'Tab'); await page.waitForTimeout(350); };
  const val = (k) => page.$eval(sel(`[data-k="thread.${k}"]`), (e) => e.value);
  const pick = async (s, v) => { await page.selectOption(sel(s), v); await page.waitForTimeout(350); };
  try {
    await page.goto(BASE + '/' + dark);
    await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.tools.length > 0 && document.querySelector('#rcam-root .rc-side .rc-grp'), null, { timeout: 30000 });
    await page.waitForTimeout(1000);
    await page.click(sel('.rc-newshape')); await page.waitForTimeout(200);
    await page.click('[data-shape-new=dowel], [data-newshape=dowel], .rc-newmenu button:has-text("Dowel")'); await page.waitForTimeout(800);
    // a 1" dowel, 6" long: the tab goes to CAM setups by itself in openGroups
    await openGroups(page);
    const id = await addStrat(page, 'thread');
    let s = await st();
    ok((await strats(page)).some((x) => x.id === id && x.type === 'thread'), 'Threads is on the Add a strategy list');
    ok(/^(tapin|acme|unc|metalvise)-1x/.test(s.t.preset), 'on a 1″ rod it starts at a 1″ size: ' + s.t.preset);
    ok(s.t.library_id === 14 && s.t.tip_angle === 60, 'and with the 60° V bit from the library, its angle read from its name (' + s.t.library_id + ', ' + s.t.tip_angle + ')');
    ok(s.part > 20000, 'the part in the 3D view has the thread on it (' + s.part / 9 + ' triangles)');
    const opts = await page.$$eval(sel('[data-tool=thread] option'), (o) => o.map((x) => x.textContent));
    ok(opts.length === 3 && !opts.some((o) => /Tapered|Ball/.test(o)), 'the Tool list has V bits and flat end mills, no balls: ' + opts.join(' | '));
    await shot('1-added' + (dark ? '-dark' : ''));
    // the part's size: a note with a button
    ok(s.msgs.some((m) => /The part isn’t the thread’s diameter/.test(m)), 'the rod is the full 1″: a note says it has to be a little smaller');
    await page.click(sel('.rc-msgs [data-th-do=fit]')); await page.waitForTimeout(500);
    s = await st();
    ok(Math.abs(s.pts[0].r - (s.t.d - s.t.fit) / 2) < 1e-3 && !s.msgs.some((m) => /isn’t the thread’s diameter/.test(m)), 'Make the part fit does');
    // a size from the list
    await pick('#rc-th-kind', 'acme'); s = await st();
    ok(s.t.form === 'acme' && s.t.angle === 29 && /^acme-0.5x10$/.test(s.t.preset), 'Kind goes to the first of that kind');
    await pick('#rc-th-size', 'acme-1x5'); s = await st();
    ok(Math.abs(s.t.p - 5.08) < 1e-9 && (await val('p')) === '5' && (await val('d')) === '1', '1″ × 5 TPI Acme: 5 in the box');
    ok(s.problems.some((p) => /^Threads bit is too wide/.test(p)) && await page.$eval(sel('.rc-gen'), (b) => b.disabled), 'the 60° bit can’t cut it, so Generate waits: ' + s.problems[0]);
    await page.click(sel('.rc-msgs .rc-goto')); await page.waitForTimeout(300);
    ok(await page.evaluate(() => document.activeElement.getAttribute('data-k')) === 'thread.tip_angle', 'Show goes to the bit’s angle');
    // typed sizes
    await pick('#rc-th-kind', 'tapin'); await pick('#rc-th-size', 'tapin-1x6');
    s = await st(); ok(!s.problems.length, 'a wood tap size is fine with it' + (s.problems[0] ? ': ' + s.problems[0] : ''));
    const d0 = s.t.depth;
    await type('p', '4'); s = await st();
    ok(Math.abs(s.t.p - 6.35) < 1e-9 && s.t.depth > d0 && s.t.preset === '' && s.t.from === 'tapin-1x6', '4 TPI typed: the depth follows, and it’s a custom size');
    ok(/Custom, from 1″ × 6 TPI/.test(await page.$eval(sel('#rc-th-size'), (e) => e.selectedOptions[0].textContent)), 'Size says so');
    await page.click(sel('[data-th-do=save]')); await page.waitForTimeout(400); s = await st();
    ok(s.mine.length === 1 && s.t.preset === s.mine[0].id && /4 TPI/.test(s.mine[0].name), 'Save to My threads: ' + s.mine[0].name);
    await pick('#rc-th-kind', 'unc'); await pick('#rc-th-kind', 'mine'); s = await st();
    ok(Math.abs(s.t.p - 6.35) < 1e-9 && Math.abs(s.t.depth - s.mine[0].depth) < 1e-9, 'and it comes back as it was');
    // a V bit shorter than the groove is deep steps its way down
    await pick('#rc-th-kind', 'vise'); await pick('#rc-th-size', 'vise-2.5x2'); await type('tip_angle', '90'); await type('tool_dia', '0.375'); s = await st();
    ok(s.t.tool_dia === 9.525 && !s.problems.length && /goes down in 2 layers/.test(await page.$eval(sel('.rc-thinfo'), (e) => e.textContent)), '2-1/2″ × 2 TPI with a 3/8″ 90° bit: allowed, in 2 layers' + (s.problems[0] ? ': ' + s.problems[0] : ''));
    await (await page.$(sel('.rc-thpic'))).scrollIntoViewIfNeeded(); await shot('2b-layers' + (dark ? '-dark' : ''));
    await pick('#rc-th-kind', 'mine'); s = await st();
    ok(!s.problems.length && s.t.tip_angle === 60, 'back to My threads: the 60° bit again');
    // the ends, and where
    await pick('[data-k="thread.chuck"]', 'groove'); await type('x0', '1'); await type('x1', '5');
    s = await st(); ok(s.t.x0 === 25.4 && s.msgs.some((m) => /isn’t at the end of the part, so it can’t be chamfered/.test(m)), 'a chamfer away from the end of the part: a note');
    await type('x1', ''); s = await st(); ok(s.t.x1 === null && !s.msgs.some((m) => /can’t be chamfered/.test(m)), 'To emptied is the end of the part');
    await page.waitForTimeout(500);
    const el = await page.$(sel('.rc-thpic')); await el.scrollIntoViewIfNeeded(); await shot('2-panel' + (dark ? '-dark' : ''));
    await (await page.$(sel('.rc-thinfo'))).scrollIntoViewIfNeeded(); await shot('3-info' + (dark ? '-dark' : ''));
    const info = await page.$eval(sel('.rc-thinfo'), (e) => e.textContent);
    ok(/Down the middle/.test(info) && /Hole to bore/.test(info) && /Moves per turn0.25″/.test(info), 'how it’s cut, what you get and the nut');
    // the program
    const f = await page.$(sel('[data-k="thread.x1"]')); if (f) await f.evaluate((e) => e.blur());
    s = await st();
    if (s.problems.length) console.log(s.problems);
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => { const S = window.RotaryCam.__state; return !S.busy && S.program; }, null, { timeout: 300000 });
    await page.waitForTimeout(800); await shot('4-paths' + (dark ? '-dark' : ''));
    ok(await page.evaluate(() => { const S = window.RotaryCam.__state; return !!S.job.thread.enabled && document.querySelector('#rcam-root .rc-msgs').textContent.split('Thin in the middle').length === 2; }), 'a note about the thread shows once');
    s = await st(); ok(s.msgs.some((m) => /Threads depends on which way A turns/.test(m)) === !(await page.evaluate(() => window.RotaryCam.__state.job.a_checked)), 'it asks which way A turns until that’s been answered');
    await page.evaluate(() => document.querySelector('#rcam-root [data-tab=sim]').click());
    await page.waitForFunction(() => window.RotaryCam.__state.simReport, null, { timeout: 300000, polling: 300 });
    s = await st();
    console.log(JSON.stringify(s.sim));
    ok(s.sim.gouges === 0 && !s.sim.rapids && !(s.sim.holder && s.sim.holder.count), 'the whole program simulates clean');
    ok(await page.evaluate(() => { const p = window.RotaryCam.__state.program.paths.find((q) => q.type === 'thread'); return p && p.data.length > 4000; }), 'its toolpath is there');
    await page.evaluate(() => { const r = document.querySelector('#rcam-root .rc-simpos'); r.value = '9990'; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitForTimeout(6000);
    await shot('5-sim' + (dark ? '-dark' : ''));
    // the shape made the thread's size from the warning, the stock left alone
    await page.evaluate(() => { const s = window.RotaryCam.__state.job.stock; s.shape = 'square'; s.width = 73.66; });
    await page.evaluate(() => document.querySelector('#rcam-root [data-tab="3d"]').click());
    await pick('#rc-th-kind', 'vise'); await pick('#rc-th-size', 'vise-2.5x2'); await type('x0', ''); ok((await val('x0')) === '', 'From emptied stays empty'); await type('x1', '');
    const job = () => page.evaluate(() => { const S = window.RotaryCam.__state; return { stock: S.job.stock, rmax: S.mesh.rmax, types: S.job.setups[S.job.setup | 0].list.map((x) => x.type), lines: (window.RotaryCam.pathIds || []).length, top: document.querySelector('#rcam-root .rc-sb2').innerHTML }; });
    let j = await job();
    ok(j.lines === 0, 'the old toolpaths leave the 3D view when the thread changes');
    const btns = await page.$$eval(sel('.rc-msgs [data-th-do]'), (b) => b.map((x) => x.textContent));
    ok(btns.join() === 'Make the dowel Ø2.48″,My stock is a round Ø2.48″ dowel', 'the warning offers to make the dowel the right size: ' + btns.join(' | ')); await shot('6-dowel' + (dark ? '-dark' : ''));
    await page.click(sel('.rc-msgs [data-th-do=fit]')); await page.waitForTimeout(700); j = await job(); s = await st();
    ok(j.stock.shape === 'square' && j.stock.width === 73.66 && Math.abs(j.rmax - 31.5) < 0.01 && !s.problems.length && !s.msgs.some((m) => /isn’t the thread’s diameter/.test(m)), 'the shape is, all along, and the stock is still the square blank: ' + JSON.stringify(j.stock) + (s.problems[0] || ''));
    await shot('6b-shaped' + (dark ? '-dark' : ''));
    // a round stock that's the thread's size, set by hand: nothing left to turn
    await type('fit', '0'); await page.click(sel('.rc-msgs [data-th-do=dowel]')); await page.waitForTimeout(600); j = await job(); s = await st();
    ok(j.stock.shape === 'round' && Math.abs(j.stock.dia - 63.5) < 0.01 && Math.abs(j.rmax - 31.75) < 0.01 && !s.problems.length, 'My stock is a round dowel: the stock and the shape are that dowel: ' + JSON.stringify(j.stock));
    await type('fit', '0.0197'); await page.click(sel('.rc-msgs [data-th-do=fit]')); await page.waitForTimeout(600);
    await page.selectOption(sel('[data-k="stock.shape"]'), 'round'); await page.waitForTimeout(400);
    await page.fill(sel('[data-k="stock.dia"]'), '2.4803'); await page.press(sel('[data-k="stock.dia"]'), 'Tab'); await page.waitForTimeout(500); j = await job(); s = await st();
    ok(!s.problems.length && !/rc-short[^>]*>[^<]*Ø/.test(j.top), 'a round stock of that size, typed in, is thick enough' + (s.problems[0] ? ': ' + s.problems[0] : ''));
    ok(s.msgs.some((m) => /already a Ø2.48″ dowel, so Roughing and Finishing aren’t needed/.test(m)), 'Roughing and Finishing aren’t needed now: it says so'); await shot('7-dowel-set' + (dark ? '-dark' : ''));
    await page.click(sel('.rc-msgs [data-th-do=only]')); await page.waitForTimeout(700); j = await job(); s = await st();
    ok(j.types.join() === 'thread' && !s.msgs.some((m) => /^Threads/.test(m) && /dowel|diameter/.test(m)), 'removed: only Threads is left, and nothing more about its size (' + j.types.join() + ' ' + s.msgs.filter((m) => /^Threads/.test(m)).join(' | ') + ')');
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => { const S = window.RotaryCam.__state; return !S.busy && S.program; }, null, { timeout: 300000 });
    await page.evaluate(() => document.querySelector('#rcam-root [data-tab=sim]').click());
    await page.waitForFunction(() => window.RotaryCam.__state.simReport, null, { timeout: 300000, polling: 300 });
    s = await st(); ok(s.sim.gouges === 0 && !s.sim.rapids && !(s.sim.holder && s.sim.holder.count), 'threaded straight from the dowel, it simulates clean'); await shot('8-dowel-sim' + (dark ? '-dark' : ''));
    // kept: saved with the settings, and there after a reload
    const saved = await page.evaluate(() => window.RotaryCam.__state.job.my_threads.length);
    ok(saved === 1, 'My threads is still there after generating');
    await page.waitForTimeout(1500);
    await page.goto('about:blank'); await page.goto(BASE + '/' + dark); await page.click('#open');
    await page.waitForFunction(() => window.RotaryCam && window.RotaryCam.__state && window.RotaryCam.__state.mesh, null, { timeout: 30000 }); await page.waitForTimeout(1500);
    s = await st(); ok(s.mine.length === 1 && s.part > 20000, 'and after opening Rotary CAM again, on the part too');
    ok(!errors.length, 'no errors' + (errors.length ? ': ' + errors.slice(0, 3).join('\n') : ''));
  } catch (e) { fails++; console.log('FAIL ' + e.stack); await shot('fail'); console.log(errors.slice(0, 4)); }
  await browser.close(); srv.kill();
  console.log(fails ? fails + ' FAILED' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
