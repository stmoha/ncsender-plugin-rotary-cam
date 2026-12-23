// 0.18.0: cross-sections on a drawn shape: the ones to start from, adding, typing, changing and
// removing them in the Shape section, undo, Flip ends, Length, the check for hollows the cutter is
// too fat for, a barley twist generated and simulated without a gouge, and all of it back after a reload.
// node test/e2e-v40.cjs <outdir> [--port N]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const UH = require('./ui-helpers.cjs');
const [outDir] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 8840));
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
    const S = window.RotaryCam.__state, r = document.querySelector('#rcam-root'), q = (s) => r.querySelector(s), box = [1e9, -1e9, 1e9, -1e9];
    for (let i = 0; S.raw && i < S.raw.length; i += 3) { box[0] = Math.min(box[0], S.raw[i + 1]); box[1] = Math.max(box[1], S.raw[i + 1]); box[2] = Math.min(box[2], S.raw[i + 2]); box[3] = Math.max(box[3], S.raw[i + 2]); }
    return {
      name: S.job.shape.name, secs: JSON.parse(JSON.stringify(S.job.shape.secs)), box, len: S.mesh && S.mesh.max[0] - S.mesh.min[0], rmax: S.mesh && S.mesh.rmax, program: !!S.program, undo: window.RotaryCam.pf.undo.length,
      cards: [...r.querySelectorAll('.rc-sec')].map((c) => Object.fromEntries([...c.querySelectorAll('[data-sec]')].map((e) => [e.getAttribute('data-sec'), e.value]))),
      read: q('.rc-pfread b').textContent, sil: !!q('.rc-pf-sil'), edges: ((q('.rc-pf-edge') || { getAttribute: () => '' }).getAttribute('d').match(/M/g) || []).length, hl: !!q('.rc-pf-hl'),
      msgs: [...r.querySelectorAll('.rc-msgs .rc-msg, .rc-toasts .rc-msg')].map((m) => m.textContent)
    };
  });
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
  const set = async (i, k, text) => type('[data-sec=' + k + '][data-i="' + i + '"]', text);
  try {
    await open();
    await newShape('dowel');
    let s = await st();
    ok(!s.cards.length && !s.sil && near(s.rmax, 12.5, 1e-3), 'a dowel: round, no cross-sections');

    // ---- one over the whole shape
    await page.click(sel('[data-sec-add=poly]')); await page.waitForTimeout(400);
    s = await st();
    ok(s.cards.length === 1 && s.cards[0].x0 === '0' && s.cards[0].x1 === '150' && s.cards[0].n === '4' && s.secs[0].x1 === null, '+ Flat sides: four, from one end to the other');
    ok(near(s.box[3], 12.5, 1e-3) && near(s.box[1], 12.5, 1e-3) && near(s.rmax, 12.5 * Math.SQRT2, 1e-3) && s.sil && /widest Ø35\.36 mm corner to corner/.test(s.read), 'the part is a 25 mm square bar, ' + s.read);
    await set(0, 'n', '6');
    s = await st();
    ok(s.secs[0].n === 6 && near(s.rmax, 12.5 / Math.cos(Math.PI / 6), 1e-3), 'Sides 6: a hexagon 25 mm across the flats');
    await set(0, 'x1', '60');
    s = await st();
    ok(s.secs[0].x1 === 60 && s.cards[0].x1 === '60', 'To 60: the rest is round');
    const u0 = s.undo;
    await set(0, 'turns', '');
    s = await st();
    ok(s.cards[0].turns === '0' && s.undo === u0, 'a box emptied goes back to what it was, nothing to undo');
    await set(0, 'x0', '80');
    s = await st();
    ok(s.secs[0].x0 === 59 && s.cards[0].x0 === '59', 'From can’t go past To: it stops 1 mm short');
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(400);
    s = await st();
    ok(s.secs[0].x0 === 0 && s.cards[0].x0 === '0', 'Undo puts it back');

    // ---- a second one, in the round part that's left
    await page.click(sel('[data-sec-add=reed]')); await page.waitForTimeout(400);
    s = await st();
    ok(s.cards.length === 2 && s.secs[1].x0 === 60 && s.secs[1].x1 === null && s.secs[1].kind === 'reed' && s.secs[1].depth > 0, '+ Reeds goes in the part that’s still round: from 60 to the end, ' + s.secs[1].n + ' of them, ' + s.secs[1].depth + ' mm deep');
    await page.click(sel('[data-sec-add=oval]')); await page.waitForTimeout(400);
    s = await st();
    ok(s.cards.length === 2 && s.msgs.some((m) => /no round part left/.test(m)), 'no room for a third: it says so');
    await set(1, 'turns', '0.5'); await page.focus(sel('[data-sec=turns][data-i="1"]')); await page.waitForTimeout(200);
    s = await st();
    ok(s.secs[1].turns === 0.5 && s.edges > 0 && s.hl, 'twisted half a turn, the valleys drawn in the Profile view; the stretch being set lights up');
    await page.screenshot({ path: path.join(outDir || 'out', 'v40-two.png') });
    await page.selectOption(sel('[data-sec=kind][data-i="1"]'), 'flute'); await page.waitForTimeout(400);
    s = await st();
    ok(s.secs[1].kind === 'flute' && s.secs[1].turns === 0.5 && s.secs[1].x0 === 60 && s.cards[1].width === '70', 'changed to Flutes: where it is and its twist stay');
    // how they end
    const E = '[data-sec=ends][data-i="1"]', fd = '[data-sec=fade][data-i="1"]';
    ok(s.secs[1].ends === 'round' && !(await page.$(sel(fd))), 'Ends: Rounded to start with, no Ease in over');
    await page.selectOption(sel(E), 'ease'); await page.waitForTimeout(400); s = await st();
    ok(s.secs[1].ends === 'ease' && s.secs[1].fade > 0 && !!(await page.$(sel(fd))), 'Eased in: over ' + s.secs[1].fade + ' mm, which can be set');
    await page.selectOption(sel(E), 'square'); await page.waitForTimeout(400); s = await st();
    ok(s.secs[1].ends === 'square' && !(await page.$(sel(fd))), 'Square');
    await page.click(sel('[data-pf=undo]')); await page.waitForTimeout(400); s = await st();
    ok(s.secs[1].ends === 'ease', 'Undo takes it back');
    await page.selectOption(sel(E), 'round'); await page.waitForTimeout(400);
    await set(1, 'n', '24'); await set(1, 'depth', '2');
    s = await st();
    const fat = s.msgs.find((m) => /too fat to get to the bottom of the 24 flutes/.test(m));
    ok(!!fat, 'too narrow for the ball: ' + (fat || '').slice(0, 200));
    await type('#rc-shape-len', '300');
    s = await st();
    ok(s.secs[0].x1 === 120 && s.secs[1].x0 === 120 && s.secs[1].x1 === null && s.cards[1].x1 === '300' && near(s.len, 300, 1e-2), 'Length 300: the stretches stretch with it');
    await page.click(sel('[data-pf=flip]')); await page.waitForTimeout(400);
    s = await st();
    ok(s.secs[0].kind === 'flute' && s.secs[0].x0 === 0 && s.secs[0].x1 === 180 && s.secs[0].turns === 0.5 && s.secs[1].kind === 'poly' && s.secs[1].x1 === null, 'Flip ends: the flutes are at the chuck now');
    await page.click(sel('[data-sec-del="0"]')); await page.waitForTimeout(400);
    s = await st();
    ok(s.cards.length === 1 && s.secs[0].kind === 'poly', 'removed: that stretch is round again');

    // ---- the ones to start from
    for (const [id, name, n] of [['leg', 'Table leg', 1], ['column', 'Fluted column', 1], ['oval', 'Oval handle', 1], ['barley', 'Barley twist', 3]]) {
      await newShape(id);
      s = await st();
      ok(s.name === name && s.cards.length === n && !s.msgs.some((m) => /too fat/.test(m)), name + ': ' + s.secs.map((q) => q.kind).join(', ') + ' · ' + s.read);
    }
    await page.click(sel('.rc-fitstock')).catch(() => {}); await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(outDir || 'out', 'v40-barley.png') });

    // ---- kept with the job: back after a reload
    const kept = JSON.stringify(s.secs);
    await page.waitForTimeout(1200);
    await open();
    await page.waitForFunction(() => window.RotaryCam.__state.mesh, null, { timeout: 30000 });
    s = await st();
    ok(JSON.stringify(s.secs) === kept && s.cards.length === 3 && near(s.rmax, 17.5 * Math.SQRT2, 1e-2), 'after a reload: the same barley twist, square ends and all');

    // ---- toolpaths, simulated
    await type('#rc-shape-len', '90');
    await page.evaluate(() => { window.RotaryCam.__state.job.angle_step_deg = 4; });
    await page.click(sel('.rc-gen'));
    await page.waitForFunction(() => window.RotaryCam.__state.program || (!window.RotaryCam.__state.busy && window.RotaryCam.__state.problems.length), null, { timeout: 300000, polling: 300 });
    const prog = await page.evaluate(() => { const S = window.RotaryCam.__state; return { lines: S.program && S.program.lines, problems: S.problems }; });
    ok(prog.lines > 200, 'Generate: ' + (prog.lines ? prog.lines + ' lines of G-code' : JSON.stringify(prog.problems)));
    await page.click(sel('[data-tab=sim]'));
    await page.waitForFunction(() => window.RotaryCam.__state.simReport, null, { timeout: 300000, polling: 300 });
    await page.waitForTimeout(800);
    const r = await page.evaluate(() => { const q = window.RotaryCam.__state.simReport; return { gouges: q.gouges, worst: q.worst, rapids: q.rapids, holder: q.holder.count, min: q.minutes }; });
    ok(!r.gouges && !r.rapids && !r.holder, 'simulated: ' + JSON.stringify(r));
    await page.screenshot({ path: path.join(outDir || 'out', 'v40-sim.png') });
    ok(!errors.length, 'no errors on the page' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
  } catch (e) { fails++; console.log('FAIL', e.message); await page.screenshot({ path: path.join(outDir || 'out', 'v40-fail.png') }).catch(() => {}); }
  await browser.close(); srv.kill();
  console.log(fails ? fails + ' FAILED' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
