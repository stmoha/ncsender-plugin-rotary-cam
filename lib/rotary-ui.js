/*
 * Rotary CAM - ncSender plugin dialog.
 * Loaded by config.html into the ncSender page (classic script, defines window.RotaryCam).
 * Heavy work runs in Web Workers: lib/cam-worker.js (OpenCAMLib WASM drop-cutter) and a
 * small STEP worker (occt-import-js). Toolpaths + G-code come from lib/cam-core.js.
 */
(function () {
  'use strict';
  var RC = window.RotaryCam = window.RotaryCam || {};
  var BUILD = '0.11.1-mvyhhyin';
  RC.build = BUILD;
  var PLUGIN_ID = 'com.cncdocs.rotary-cam';
  var MANUAL_URL = 'https://github.com/stmoha/ncsender-plugin-rotary-cam/blob/main/MANUAL.md';
  var STEP_OPTS = { linearUnit: 'millimeter', linearDeflectionType: 'absolute_value', linearDeflection: 0.01, angularDeflection: 0.05 };

  // ---------------------------------------------------------------- assets
  // Plugin files come from /api/plugins/<id>/icon?file=... as octet-stream, so scripts
  // are fetched as text and re-wrapped as text/javascript blobs (workers need that).
  var cache = RC.cache = RC.cache || {};
  function fetchText(host, name) {
    if (!cache['t:' + name]) cache['t:' + name] = fetch(host.file(name)).then(function (r) {
      if (!r.ok) throw new Error(name + ': ' + r.status);
      return r.text();
    });
    return cache['t:' + name];
  }
  function fetchBuffer(host, name) {
    if (!cache['b:' + name]) cache['b:' + name] = fetch(host.file(name)).then(function (r) {
      if (!r.ok) throw new Error(name + ': ' + r.status);
      return r.arrayBuffer();
    });
    return cache['b:' + name];
  }
  function blobUrl(host, name) {
    if (!cache['u:' + name]) cache['u:' + name] = fetchText(host, name).then(function (code) {
      return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    });
    return cache['u:' + name];
  }

  // ---------------------------------------------------------------- workers
  function WorkerPool(host, size) {
    this.host = host; this.size = size; this.workers = []; this.ready = null;
  }
  WorkerPool.prototype.start = function () {
    var self = this;
    if (this.ready) return this.ready;
    this.ready = Promise.all([blobUrl(this.host, 'lib/ocl.js'), blobUrl(this.host, 'lib/cam-worker.js')]).then(function (urls) {
      var made = [];
      for (var i = 0; i < self.size; i++) {
        made.push(new Promise(function (resolve, reject) {
          var w = new Worker(urls[1]);
          var timer = setTimeout(function () { reject(new Error('the CAM engine took too long to start')); }, 60000);
          w.onmessage = function (ev) {
            if (ev.data.type === 'ready') { clearTimeout(timer); resolve(w); }
            else if (ev.data.type === 'error') { clearTimeout(timer); reject(new Error(ev.data.message)); }
          };
          w.onerror = function (e) { clearTimeout(timer); reject(new Error(e.message || 'worker error')); };
          w.postMessage({ type: 'init', oclUrl: urls[0] });
        }));
      }
      return Promise.all(made).then(function (ws) { self.workers = ws; return self; });
    });
    this.ready.catch(function () { self.ready = null; });
    return this.ready;
  };
  WorkerPool.prototype.stop = function () {
    this.workers.forEach(function (w) { try { w.terminate(); } catch (e) {} });
    this.workers = []; this.ready = null;
  };
  // what the workers need of a plan
  function plainPlan(plan) {
    return { nAng: plan.nAng, angles: Array.from(plan.angles), halfW: plan.halfW, finLo: plan.finLo, finHi: plan.finHi, finNrev: plan.finNrev, finDx: plan.finDx, roughX: plan.roughX ? Array.from(plan.roughX) : null, wallTri: plan.wallTri };
  }
  // gives every worker this job (its tools) for the probes and drops that follow
  WorkerPool.prototype.load = function (tris, job, plan) {
    var plain = plainPlan(plan);
    return Promise.all(this.workers.map(function (w) {
      return new Promise(function (resolve, reject) {
        w.onmessage = function (ev) { if (ev.data.type === 'job-ready') resolve(); else if (ev.data.type === 'error') reject(new Error(ev.data.message)); };
        w.postMessage({ type: 'job', tris: tris, job: job, plan: plain });
      });
    }));
  };
  // Runs every angle; resolves { roughZ, finZ } or null if cancelled
  WorkerPool.prototype.run = function (tris, job, plan, onProgress, isCancelled) {
    var ws = this.workers, nAng = plan.nAng;
    var maps = { roughZ: new Array(nAng), finZ: new Array(nAng) };
    var next = 0, done = 0, failed = null;
    var plain = plainPlan(plan);
    return new Promise(function (resolve, reject) {
      var active = 0;
      function finish() {
        if (failed) reject(failed);
        else if (isCancelled()) resolve(null);
        else resolve(maps);
      }
      function feed(w) {
        if (failed || isCancelled() || next >= nAng) {
          if (active === 0) finish();
          return;
        }
        active++;
        w.postMessage({ type: 'angle', j: next++ });
      }
      ws.forEach(function (w) {
        w.onmessage = function (ev) {
          var m = ev.data;
          if (m.type === 'job-ready') { feed(w); return; }
          if (m.type === 'error') { failed = new Error(m.message); active--; feed(w); return; }
          if (m.type === 'angle') {
            active--;
            if (m.rough) maps.roughZ[m.j] = m.rough;
            if (m.fin) maps.finZ[m.j] = m.fin;
            done++;
            onProgress(done, nAng);
            feed(w);
          }
        };
        w.postMessage({ type: 'job', tris: tris, job: job, plan: plain });
      });
    });
  };

  // Finish-tool drops at arbitrary angles, spread over the workers. groups: [{ a, xs }]
  WorkerPool.prototype.probe = function (groups, isCancelled, onFrac, op) {
    var ws = this.workers, out = new Array(groups.length), next = 0, active = 0, failed = null, got = 0;
    return new Promise(function (resolve, reject) {
      function feed(w) {
        if (failed || isCancelled() || next >= groups.length) {
          if (active === 0) { if (failed) reject(failed); else if (isCancelled()) resolve(null); else resolve(out); }
          return;
        }
        var id = next++;
        active++;
        w.postMessage({ type: 'probe', id: id, a: groups[id].a, xs: groups[id].xs, op: op || 'finish' });
      }
      ws.forEach(function (w) {
        w.onmessage = function (ev) {
          var m = ev.data;
          active--;
          if (m.type === 'error') failed = new Error(m.message);
          else if (m.type === 'probe') { out[m.id] = m.z; got++; if (onFrac) onFrac(got / groups.length, got, groups.length); }
          feed(w);
        };
        feed(w);
      });
    });
  };

  // Indexed drops (A locked, ball at machine X, Y), spread over the workers. groups: [{ a, xy }].
  // A big batch is cut into one piece per worker (runs of neighbouring points, so each
  // looks at its own part of the mesh) and put back together in order.
  // onFrac(f): how much of the batch is back (a big one is cut into more pieces than there are
  // workers, so it keeps every worker busy to the end and says how far it's got)
  WorkerPool.prototype.drop = function (groups, isCancelled, onFrac) {
    var nw = this.workers.length, parts = [], whole = groups, all = 0;
    groups.forEach(function (g, gi) {
      var n = g.xy.length / 2, k = n >= 800 ? Math.max(nw > 1 ? Math.min(nw, Math.ceil(n / 400)) : 1, Math.ceil(n / 1500)) : 1, per = Math.ceil(n / k);
      all += n;
      for (var c = 0; c < k; c++) { var a0 = c * per, a1 = Math.min(n, a0 + per); if (a1 > a0) parts.push({ a: g.a, xy: g.xy.slice(2 * a0, 2 * a1), gi: gi, at: a0, ball: g.ball }); }
    });
    var got = 0, tick = onFrac ? function (i, list) { got += list[i].xy.length / 2; onFrac(got / Math.max(1, all)); } : null;
    if (parts.length === groups.length) return this.dropParts(groups, isCancelled, tick);
    return this.dropParts(parts, isCancelled, tick).then(function (res) {
      if (!res) return null;
      var out = whole.map(function (g) { return new Float64Array(g.xy.length / 2); });
      parts.forEach(function (p, i) { out[p.gi].set(res[i], p.at); });
      return out;
    });
  };
  WorkerPool.prototype.dropParts = function (groups, isCancelled, tick) {
    var ws = this.workers, out = new Array(groups.length), next = 0, active = 0, failed = null;
    return new Promise(function (resolve, reject) {
      function feed(w) {
        if (failed || isCancelled() || next >= groups.length) {
          if (active === 0) { if (failed) reject(failed); else if (isCancelled()) resolve(null); else resolve(out); }
          return;
        }
        var id = next++;
        active++;
        w.postMessage({ type: 'drop', id: id, a: groups[id].a, xy: groups[id].xy, ball: groups[id].ball || 0 });
      }
      ws.forEach(function (w) {
        w.onmessage = function (ev) {
          var m = ev.data;
          active--;
          if (m.type === 'error') failed = new Error(m.message);
          else if (m.type === 'drop') { out[m.id] = m.z; if (tick) try { tick(m.id, groups); } catch (e) { /* progress only */ } }
          feed(w);
        };
        feed(w);
      });
    });
  };

  function readStep(host, bytes) {
    return Promise.all([blobUrl(host, 'lib/cam-core.js'), blobUrl(host, 'lib/occt-import-js.js'), fetchBuffer(host, 'lib/occt-import-js.wasm')]).then(function (r) {
      var src = [
        'self.onmessage = function (e) {',
        '  var d = e.data;',
        '  try {',
        '    importScripts(d.coreUrl, d.occtUrl);',
        '    occtimportjs({ wasmBinary: d.wasm }).then(function (occt) {',
        '      try {',
        '        var res = occt.ReadStepFile(new Uint8Array(d.bytes), d.opts);',
        '        var r = RotaryCamCore.trisFromOcct(res);',
        '        self.postMessage({ ok: true, tris: r.tris, solids: r.solids, skipped: r.skipped }, [r.tris.buffer]);',
        '      } catch (err) { self.postMessage({ ok: false, error: String(err && err.message || err) }); }',
        '    }, function (err) { self.postMessage({ ok: false, error: "STEP reader failed to start: " + err }); });',
        '  } catch (err) { self.postMessage({ ok: false, error: String(err && err.message || err) }); }',
        '};'
      ].join('\n');
      return new Promise(function (resolve, reject) {
        var w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
        w.onmessage = function (ev) {
          w.terminate();
          if (ev.data.ok) resolve(ev.data); else reject(new Error(ev.data.error));
        };
        w.onerror = function (e) { w.terminate(); reject(new Error(e.message || 'STEP worker error')); };
        w.postMessage({ coreUrl: r[0], occtUrl: r[1], wasm: r[2].slice(0), bytes: bytes, opts: STEP_OPTS }, [bytes]);
      });
    });
  }

  // ---------------------------------------------------------------- browser storage
  // The last part and its toolpaths, kept in this browser so Rotary CAM reopens where
  // it was left even after a page reload. Fails quietly.
  var DB = 'rotary-cam', STORE = 'kv';
  function idb(mode, fn) {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE); };
      req.onerror = function () { reject(req.error); };
      req.onsuccess = function () {
        var db = req.result, tx = db.transaction(STORE, mode), r = fn(tx.objectStore(STORE));
        tx.oncomplete = function () { db.close(); resolve(r && r.result); };
        tx.onerror = tx.onabort = function () { db.close(); reject(tx.error); };
      };
    });
  }
  var store = {
    load: function (k) { try { return idb('readonly', function (s) { return s.get(k); }).catch(function () { return null; }); } catch (e) { return Promise.resolve(null); } },
    save: function (k, v) { try { return idb('readwrite', function (s) { return s.put(v, k); }).catch(function () {}); } catch (e) { return Promise.resolve(); } },
    drop: function (k) { try { return idb('readwrite', function (s) { return s.delete(k); }).catch(function () {}); } catch (e) { return Promise.resolve(); } }
  };

  // ---------------------------------------------------------------- helpers
  function get(o, path) { return path.split('.').reduce(function (a, k) { return a == null ? a : a[k]; }, o); }
  function set(o, path, v) {
    var ks = path.split('.'), last = ks.pop();
    ks.reduce(function (a, k) { return a[k] = a[k] || {}; }, o)[last] = v;
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function fmt(v, d) { return Number(v).toLocaleString(undefined, { maximumFractionDigits: d === undefined ? 1 : d }); }
  function cssVar(el, name, fallback) {
    var v = getComputedStyle(el).getPropertyValue(name);
    return (v && v.trim()) || fallback;
  }
  function normColor(c, fallback) {
    try { var g = document.createElement('canvas').getContext('2d'); g.fillStyle = fallback; g.fillStyle = c; return g.fillStyle; } catch (e) { return fallback; }
  }
  function toolKind(t) {
    var s = String(t.type || '').toLowerCase().replace(/[-_]/g, ' ');
    if (s.indexOf('ball') === 0) return 'ball';
    if (s.indexOf('flat') === 0 || s === 'endmill' || s === 'end mill') return 'flat';
    if (s.indexOf('bull') === 0) return 'bull';
    return s || 'flat';
  }

  // ---------------------------------------------------------------- units
  // Everything is stored and calculated in mm; the dialog shows and takes values in the units
  // picked with the buttons beside the fields (ncsender-unit-switch, lib/unit-switch.js), to
  // begin with ncSender's. The program is always posted in ncSender's (G20 / G21).
  var Q = {
    len: { mm: ['mm', 1, 3, 0.1], in: ['in', 25.4, 4, 0.01] },
    feed: { mm: ['mm/min', 1, 0, 10], in: ['in/min', 25.4, 1, 1] },
    deg: { mm: ['°', 1, 2, 1], in: ['°', 1, 2, 1] },
    degmin: { mm: ['°/min', 1, 0, 100], in: ['°/min', 1, 0, 100] },
    rpm: { mm: ['rpm', 1, 0, 100], in: ['rpm', 1, 0, 100] },
    pct: { mm: ['%', 0.01, 2, 1], in: ['%', 0.01, 2, 1] },
    n: { mm: ['', 1, 0, 1], in: ['', 1, 0, 1] },
    pitch: { mm: ['mm', 1, 3, 0.1], in: ['TPI', 1, 3, 0.5] }        // a thread's: threads per inch in inches
  };
  // the units shown: len 'in' or 'mm', feed one of the switch's speeds
  var SHOWN = { len: 'mm', feed: 'mm/min' };
  function speedOf() { return window.NcUnitSwitch.speed.unitOf(SHOWN.feed, SHOWN.len === 'in'); }
  var STEPS = { 'in/min': [1, 1], 'mm/min': [0, 10], 'in/s': [3, 0.1], 'mm/s': [2, 1] };   // decimals, step
  function qd(q, u) {
    if (q === 'feed' && window.NcUnitSwitch) { var w = speedOf(); return [w.id, w.mm, STEPS[w.id][0], STEPS[w.id][1]]; }
    return (Q[q] || Q.n)[u === 'in' ? 'in' : 'mm'];
  }
  function toDisp(v, q, u) { var d = qd(q, u); return v === null || v === undefined || v === '' ? '' : +(q === 'pitch' && u === 'in' ? 25.4 / Number(v) : Number(v) / d[1]).toFixed(d[2]); }
  function fromDisp(v, q, u) { return q === 'pitch' && u === 'in' ? 25.4 / Number(v) : Number(v) * qd(q, u)[1]; }
  function unitLabel(q, u) { return qd(q, u)[0]; }
  // Lengths and feeds also take a unit or a sum (t0n3's ncsender-unit-input, lib/unit-input.js):
  // 1/4", 6.35mm, 1-1/2 in, 100ipm, 8mm*2. A plain number is in the units shown. They're text
  // fields, as a number field throws 1/4" away before it can be read.
  var UNITK = { len: 'length', feed: 'feed' };
  function unitKind(q) { return window.NcUnitInput && UNITK[q] || null; }
  // a number field's type and step for setting q
  function numAttrs(q, step) { var k = unitKind(q); return k ? 'type="text" data-unit="' + k + '" autocomplete="off" spellcheck="false"' : 'type="number" step="' + step + '"'; }
  // what's typed in a field, in the units shown; NaN when it's empty or can't be read
  function typedNum(el, q, u) {
    var t = String(el.value).trim(), k = unitKind(q);
    if (t === '') return NaN;
    if (!k) return Number(t);
    var read = window.NcUnitInput.parseUnitValue;
    if (k === 'feed' && window.NcUnitSwitch) {
      // a number alone is in the speed shown; one with its unit (100ipm) is turned into that
      var sp = window.NcUnitSwitch.speed;
      if (sp.bare(read, t)) return read(t, false, k);
      var mmMin = read(t, false, k);
      return mmMin === null ? NaN : +(mmMin / speedOf().mm).toFixed(4);
    }
    var v = read(t, u === 'in', k);
    return v === null ? NaN : v;
  }
  // a number in the units shown, to mm: 0.2362 in comes back as the 6 mm it showed, not 5.99948
  function shownToMm(n, q, u) {
    if (q === 'feed') {
      // the shortest number that shows the same: 42.3333 mm/s is the 2540 mm/min it came from
      var m = speedOf().mm, same = +Number(n).toFixed(4);
      for (var d = 0; d <= 4; d++) { var r = +(n * m).toFixed(d); if (+(r / m).toFixed(4) === same) return r; }
      return n * m;
    }
    return unitKind(q) && u === 'in' ? window.NcUnitInput.displayToMm(n, true) : fromDisp(n, q, u);
  }
  // why a field's text can't be read, in plain words
  function unreadable(el) {
    var why = window.NcUnitInput && window.NcUnitInput.unitValueProblem(el.value);
    return why ? why.charAt(0).toUpperCase() + why.slice(1) + '.' : 'Can’t read “' + String(el.value).trim() + '”. Type a number, or one with a unit: 6.35, 1/4", 6mm, 1-1/2 in' + (el.getAttribute('data-unit') === 'feed' ? ', 100ipm, 2540mm/min' : '') + '.';
  }
  function markUnread(el, bad) {
    if (!bad && !el.classList.contains('rc-unread')) return;
    el.classList.toggle('rc-unread', !!bad);
    if (bad) { if (!el.hasAttribute('data-tip')) el.setAttribute('data-tip', el.getAttribute('title') || ''); el.title = unreadable(el); }
    else { var t = el.getAttribute('data-tip'); if (t) el.title = t; else el.removeAttribute('title'); el.removeAttribute('data-tip'); }
  }

  // ---------------------------------------------------------------- form schema
  var CENTRES = [['bbox', 'Centre of the part'], ['chuck_end', 'Centre of the chuck end'], ['tail_end', 'Centre of the tailstock end'], ['origin', 'Model origin']];
  var SHAPES = [['round', 'Round'], ['square', 'Square'], ['rect', 'Rectangular']];
  var sameTenons = function (j) { return j.tenons.ends === 'both' && !!j.tenons.same; };
  // the tailstock tenon's own sizes: Tailstock end only, or both ends not the same
  var ownTailstock = function (j) { return j.tenons.ends === 'tailstock' || (j.tenons.ends === 'both' && !j.tenons.same); };
  var TENON_COLOR = '#4ade80';
  // what Parting cuts: the tenons, to their diameter over their whole length
  var partingNote = function (j, L) {
    var T = j.tenons, core = window.RotaryCamCore;
    if (!T || !T.enabled) return 'Parting cuts the tenons down to size, so it needs them: turn on Tenons.';
    var ends = T.ends === 'chuck' ? ['chuck'] : T.ends === 'tailstock' ? ['tailstock'] : ['chuck', 'tailstock'];
    var bits = ends.map(function (side) {
      var t = (T.same && T.ends !== 'tailstock' ? T.chuck : T[side]) || {}, len = core && core.tenonExt ? core.tenonExt(j, side) : 0;
      return 'the ' + side + ' end tenon to \u00d8' + L(Number(t.dia) || 0) + (j.parting.single ? '' : len > 0 ? ' over ' + L(len) : '');
    }).reverse();
    return 'After finishing, Parting cuts ' + bits.join(', then ') + (j.parting.single ? ', each with one cut a cutter wide beside the part' : '') + (bits.length > 1 ? ' (the chuck end last: it drives the part, so it stays whole until the other end is done)' : '') + '. Set them under Tenons. Until then the tenons stay thick past the room the tools need, so the part is held firmly while it\u2019s carved.';
  };
  var isShape = function (s) { return function (j) { return (j.stock && j.stock.shape || 'round') === s; }; };
  var FIELDS = {
    part: [
      { k: 'model.axis', label: 'Turning axis in the model', type: 'select', opts: [['x', 'Model X'], ['y', 'Model Y'], ['z', 'Model Z']], remesh: true, tip: 'Which axis of the model lies along the rotary. A new file starts on its longest side.' },
      { k: 'model.flip', label: 'Turn end for end', type: 'check', remesh: true, tip: 'Swap which end of the part goes in the chuck.' },
      { k: 'model.centre', label: 'On the rotary axis', type: 'select', opts: CENTRES, remesh: true, tip: 'What sits on the rotary centreline. Centre of the chuck end suits a part with a round base, like a chess piece. Model origin keeps the model where it was drawn.' },
      { k: 'model.roll', label: 'Turn about the axis', q: 'deg', remesh: true, tip: 'Turns the part about the rotary axis, which sets what faces up at A0. You can also click the part in the 3D view to bring that side to the top.' },
      { k: 'model.part_start_x', label: 'Part starts at X', q: 'len', remesh: true, tip: 'Distance from the chuck jaw face to where the work starts: the chuck end tenon (or the parting neck) when there is one, then the part. The part moves along when the tenon gets longer, so you only set this once. Keep it at least the keep-away from the jaws.' },
      { k: 'model.scale', label: 'Scale', q: 'pct', remesh: true, tip: 'Size of the part compared with the model as drawn. 100% is as drawn; a model drawn in inches but read as millimetres needs 2540%.' },
      { type: 'button', act: 'fitscale', label: 'Scale model to fit the stock', tip: 'The largest size that fits the stock with 1 mm to spare all round, and leaves the operations room before the tailstock. To keep the part’s size and make the stock fit it instead, use Size the stock to fit the part under Stock & rotary.' }
    ],
    stock: [
      { k: 'stock.shape', label: 'Stock shape', type: 'select', opts: SHAPES, tip: 'Round bar, or square / rectangular blanks. The first roughing layers start at the corners and take them off. The part turns red in 3D if it doesn’t fit.' },
      { k: 'stock.dia', label: 'Stock diameter', q: 'len', show: isShape('round'), tip: 'Diameter of the round bar.' },
      { k: 'stock.width', label: 'Stock width', q: 'len', show: isShape('square'), tip: 'Width of the square blank, across any side.' },
      { k: 'stock.width', label: 'Width (Y at A0)', q: 'len', show: isShape('rect'), tip: 'Size across the machine (Y) with A at 0.' },
      { k: 'stock.height', label: 'Height (Z at A0)', q: 'len', show: isShape('rect'), tip: 'Size up and down (Z) with A at 0.' },
      { k: 'tailstock_x', label: 'Stock length', q: 'len', plus: 'stock.clamp', tip: 'The whole length of the stock, the part held in the jaws included. The live centre goes in its far end: clamping distance + jaw face to the tailstock centre.' },
      { k: 'stock.clamp', label: 'Clamping distance', q: 'len', tip: 'How far the stock goes into the chuck jaws, past the jaw face (X0). Changing it keeps the stock length, so the tailstock centre moves.' },
      { k: 'chuck_clearance', label: 'Keep away from the jaws', q: 'len', tip: 'The cutter edge never comes closer than this to the jaw face (1/8\u2033 is a good start), and the cutter\u2019s centre never goes past the work zero (Settings › Chuck & headstock \u203a Work zero in front of the jaws). If the jaws stick out past the face X was set from, put how far under Settings › Chuck & headstock \u203a Jaws stick out past X\u2019s face: that\u2019s added.' },
      { k: 'tailstock_clearance', label: 'Keep away from the tailstock', q: 'len', tip: 'The cutter edge never comes closer than this to the live centre.' },
      { k: 'safe_clearance', label: 'Retract above the stock', q: 'len', tip: 'Rapid height above the largest stock radius.' },
      { k: 'angle_step_deg', label: 'Angle step', q: 'deg', tip: 'How often around the part the surface is sampled. Smaller is finer and slower to calculate; sharp features get extra points automatically.' },
      { k: 'below_axis', label: 'Deepest below the axis', q: 'len', auto: true, tip: 'How far roughing and finishing may take the tool tip past the rotary axis. Some spots can only be reached that way: the middle of a slot or hole through the part, the bottom of a hole that goes past the axis, the inside of a curl. Empty (auto): only there, and only as deep as each spot needs; everywhere else the tool stays above the axis. Type a number to set the most it may go, or 0 to keep the tool above the axis everywhere (Indexed can clean up those spots instead).' },
      { type: 'button', act: 'fitstock', label: 'Size the stock to fit the part', tip: 'Sets the stock size and the Stock length for the part as it is now: 1 mm to spare all round, and long enough for the part, the tailstock end tenon (or room for the tools past the end) and the keep-away from the tailstock. The part, its scale and the clamping distance stay. To make the part fit the stock instead, use Scale to fit the stock under Part placement.' }
    ],
    tenons: [
      { k: 'tenons.ends', label: 'Ends', type: 'select', opts: [['both', 'Both ends'], ['chuck', 'Chuck end only'], ['tailstock', 'Tailstock end only']], tip: 'Which ends of the part get a tenon.' },
      { k: 'tenons.same', label: 'Same at both ends', type: 'check', show: function (j) { return j.tenons.ends === 'both'; }, tip: 'One size for both tenons. Untick to give the chuck and tailstock ends their own diameter, depth and length.' },
      { k: 'tenons.chuck.dia', label: function (j) { return sameTenons(j) || j.tenons.ends === 'chuck' ? 'Diameter' : 'Chuck end: diameter'; }, q: 'len', show: function (j) { return j.tenons.ends !== 'tailstock'; }, tip: 'Diameter of the tenon. Bigger is stiffer, but it\u2019s more to trim off the part afterwards. 1/2 in is a good start.' },
      { k: 'tenons.chuck.depth', label: function (j) { return sameTenons(j) || j.tenons.ends === 'chuck' ? 'Into the part' : 'Chuck end: into the part'; }, q: 'len', show: function (j) { return j.tenons.ends !== 'tailstock'; }, tip: 'How far the tenon reaches into the part from its end. Reach past any thin or off-centre spot near the end, so solid material holds the part.' },
      { k: 'tenons.chuck.len', label: function (j) { return sameTenons(j) || j.tenons.ends === 'chuck' ? 'Length out of the part' : 'Chuck end: length out'; }, q: 'len', auto: true, show: function (j) { return j.tenons.ends !== 'tailstock'; }, tip: 'How long the tenon is between the end of the part and the rest of the stock, which stays full size. Leave it empty (auto) for just the room the tools need to reach the end of the part (with Parting on, at least one parting cutter). With Parting on, roughing leaves this thick until Parting cuts it down to the tenon\u2019s diameter at the end, so the part is held firmly while it\u2019s carved. Scale to fit leaves this much at each end (at the chuck end the part starts no closer than this plus the keep-away from the jaws).' },
      { k: 'tenons.tailstock.dia', label: function (j) { return j.tenons.ends === 'tailstock' ? 'Diameter' : 'Tailstock end: diameter'; }, q: 'len', show: ownTailstock, tip: 'Diameter of the tailstock end tenon. Bigger is stiffer, but it\u2019s more to trim off the part afterwards.' },
      { k: 'tenons.tailstock.depth', label: function (j) { return j.tenons.ends === 'tailstock' ? 'Into the part' : 'Tailstock end: into the part'; }, q: 'len', show: ownTailstock, tip: 'How far the tailstock end tenon reaches into the part from its end.' },
      { k: 'tenons.tailstock.len', label: function (j) { return j.tenons.ends === 'tailstock' ? 'Length out of the part' : 'Tailstock end: length out'; }, q: 'len', auto: true, show: ownTailstock, tip: 'How long the tailstock end tenon is between the part and the rest of the stock. Empty (auto): just the room the tools need (with Parting on, at least one parting cutter). Scale to fit leaves this much, plus the keep-away, before the tailstock.' }
    ],
    corners: [
      { k: 'corners.tool', label: 'Tool', type: 'tool', kind: 'flat', tip: 'A flat end mill. A bigger one than the roughing tool makes this faster.' },
      { k: 'corners.tool_dia', label: 'Diameter', q: 'len', tip: 'Cutter diameter.' },
      { k: 'corners.tool_length', label: 'Flute length', q: 'len', tip: 'Cutting length of the flutes.' },
      { k: 'corners.stickout', label: 'Stickout', q: 'len', tip: 'How far the tool sticks out of the collet nut, to its tip. The nut and spindle above it are kept off the part, the uncut stock and the rotary; too short and the operation has to stay up off the part where the nut would hit (it says where).' },
      { k: 'corners.tool_number', label: 'Tool number', q: 'n', tip: 'The T number for M6. The same number as the next operation means no tool change.' },
      { k: 'corners.rpm', label: 'Spindle', q: 'rpm', tip: 'Spindle speed.' },
      { k: 'corners.feed', label: 'Feed', q: 'feed', tip: 'Feed along the facing passes (ordinary units per minute, not inverse time).' },
      { k: 'corners.plunge_feed', label: 'Plunge', q: 'feed', tip: 'Feed for stepping down, beside the stock.' },
      { k: 'corners.stepdown', label: 'Stepdown', q: 'len', tip: 'Depth of each facing level.' },
      { k: 'corners.stepover', label: 'Stepover', q: 'len', pct: true, tip: 'Sideways step between facing passes. About 60% of the cutter diameter. Type it as a length, or as a % of the tool diameter in the box below.' },
      { k: 'corners.leave', label: 'Keep away from the part', q: 'len', tip: 'The flats never come closer than this to the part. Otherwise each corner is faced down to where its flat just touches the largest round that fits the stock.' },
      { k: 'corners.round', label: 'Carry on until the stock is round', type: 'check', tip: 'Unticked, Corners faces the four corners flat and stops: square stock is left eight-sided. Ticked, it carries on with narrower and narrower flats, A locked for each, until the stock is round: a cylinder as wide as the stock (the short side of rectangular stock), to within 0.1 mm (0.004″). On 3″ stock that’s 56 more flats and nearly twice the passes. Roughing then starts from a round blank, with no corners left to knock off. Where the part comes closer to a flat than Keep away from the part, that flat stays that far off it.' }
    ],
    rough: [
      { k: 'rough.tool', label: 'Tool', type: 'tool', kind: 'flat', tip: 'Pick a flat end mill from the Tool Library, or type one in below.' },
      { k: 'rough.tool_dia', label: 'Diameter', q: 'len', tip: 'Cutter diameter.' },
      { k: 'rough.tool_length', label: 'Flute length', q: 'len', tip: 'Cutting length of the flutes.' },
      { k: 'rough.stickout', label: 'Stickout', q: 'len', tip: 'How far the tool sticks out of the collet nut, to its tip. The nut and spindle above it are kept off the part, the uncut stock and the rotary; too short and the operation has to stay up off the part where the nut would hit (it says where).' },
      { k: 'rough.tool_number', label: 'Tool number', q: 'n', tip: 'The T number for M6.' },
      { k: 'rough.rpm', label: 'Spindle', q: 'rpm', tip: 'Spindle speed.' },
      { k: 'rough.feed', label: 'Feed', q: 'feed', tip: 'Cutting speed along the surface. The program turns it into inverse-time (G93) feeds so it holds at every diameter.' },
      { k: 'rough.plunge_feed', label: 'Plunge', q: 'feed', tip: 'Feed for the move down into each pass.' },
      { k: 'rough.stepdown', label: 'Stepdown', q: 'len', tip: 'Radial depth of each roughing layer.' },
      { k: 'rough.pitch', label: 'Stepover per turn', q: 'len', pct: true, tip: 'How far the spiral moves along X for each turn of A (its stepover, also called advance per turn). Type it as a length, or as a % of the tool diameter in the box below. Keep it under the cutter diameter.' },
      { k: 'rough.leave', label: 'Leave for finishing', q: 'len', tip: 'Material left on the part for the finishing pass, measured square to the surface.' },
      { k: 'rough.relief', label: 'Make room for the collet nut at the ends', type: 'check', tip: 'Where the collet nut would hit the stock beside an end of the part while the tools work there, that stock is taken down, out to Keep away from the jaws at the chuck, and at the tailstock to the end of the stock when the tip stays well above the live centre. On square stock Corners takes its corners off as deep as over the part (staying up only where its own collet nut would come too close to the chuck or the tailstock); roughing turns what’s left round, only as far as the nut needs. The rest stays full size and stiff. Untick to leave the stock past the part alone: the tools then stay up where the nut would hit.' }
    ],
    finish: [
      { k: 'finish.tool', label: 'Tool', type: 'tool', kind: 'ball', flat: true, taper: true, tip: 'Pick any end mill: a ball (smooth curves), a flat end mill (crisp flat faces and square shoulders, but it leaves small steps on curves), or a tapered ball (in the Tool Library as a V-bit). Or type one in below.' },
      { k: 'finish.shape', label: 'Shape', type: 'select', opts: [['ball', 'Ball'], ['flat', 'Flat end mill'], ['taper', 'Tapered ball']], tip: 'Ball for smooth curves; a flat end mill for flat faces and square shoulders (on curves it leaves small steps, so use a fine stepover). A tapered ball has a small ball tip on a cone that widens to the shank: fine detail, but the cone reaches out sideways. Its taper and tip are set here; ncSender\u2019s Tool Library doesn\u2019t store them yet (a V-bit there is fine).' },
      { k: 'finish.tool_dia', label: function (j) { return j.finish.shape === 'taper' ? 'Tip diameter' : 'Diameter'; }, q: 'len', tip: 'Cutter diameter. For a tapered ball, the diameter of the ball at its tip.' },
      { k: 'finish.taper_deg', label: 'Taper (per side)', q: 'deg', show: function (j) { return j.finish.shape === 'taper'; }, tip: 'Angle of the cone from the tool\u2019s axis, one side. Makers often quote it per side (a 3.6\u00b0 taper); if yours gives the included angle, halve it.' },
      { k: 'finish.shank_dia', label: 'Shank diameter', q: 'len', show: function (j) { return j.finish.shape === 'taper'; }, tip: 'Where the cone stops widening. The whole cone and shank are kept off the part and out of the uncut stock, and the keep-away distances are measured from the shank.' },
      { k: 'finish.tool_length', label: 'Flute length', q: 'len', tip: 'Cutting length of the flutes.' },
      { k: 'finish.stickout', label: 'Stickout', q: 'len', tip: 'How far the tool sticks out of the collet nut, to its tip. The nut and spindle above it are kept off the part, the uncut stock and the rotary; too short and the operation has to stay up off the part where the nut would hit (it says where).' },
      { k: 'finish.tool_number', label: 'Tool number', q: 'n', tip: 'The T number for M6.' },
      { k: 'finish.rpm', label: 'Spindle', q: 'rpm', tip: 'Spindle speed.' },
      { k: 'finish.feed', label: 'Feed', q: 'feed', tip: 'Cutting speed along the surface (inverse-time feeds in the program).' },
      { k: 'finish.plunge_feed', label: 'Plunge', q: 'feed', tip: 'Feed for the move down to start the spiral.' },
      { k: 'finish.pattern', label: 'Pattern', type: 'select', opts: [['spiral', 'Round the part (spiral)'], ['lines', 'Along the part (lines)']], tip: 'Round the part: A turns all the time while the tool creeps along X, one stepover per turn (the cut runs across the grain of a blank whose grain runs along the rotary). Along the part: the tool runs the length of the part and back, and A turns a stepover between the lines, so the cut runs along the grain: cleaner on wood, and A only goes round once. Both follow the same surface with the same tool.' },
      { k: 'finish.pitch', label: function (j) { return j.finish.pattern === 'lines' ? 'Stepover between lines' : 'Stepover per turn'; }, q: 'len', pct: true, tip: 'Round the part: how far the finishing spiral moves along X for each turn of A (also called advance per turn); it\u2019s a distance along the part, so it\u2019s the same at any diameter, and wider apart on the surface where the part slopes along X. Along the part: the distance between two lines on the surface where the part is widest; A turns less between lines where the part is wide and more where it\u2019s thin, so the lines are never further apart than this. Type it as a length, or as a % of the tool diameter in the box below. Smaller leaves smaller scallops.' },
      { k: 'finish.tolerance', label: 'Tolerance', q: 'len', tip: 'How far a straight move may stray from the surface before a point is added. Matters on sharp features.' }
    ],
    finish2: [
      { k: 'finish2.min_left', label: 'Only where at least', q: 'len', tip: 'It cuts only where finishing left at least this much that this tool can reach, and lifts over the rest. Short gaps between those spots (under two tool widths) it rides over, so the surface stays even.' },
      { k: 'finish2.tool', label: 'Tool', type: 'tool', kind: 'ball', flat: true, taper: true, tip: 'Usually a flat end mill, for the square shoulders, flat floors and corners a ball or tapered ball can\u2019t get into; or a ball smaller than the finishing tool, for creases. Or type one in below.' },
      { k: 'finish2.shape', label: 'Shape', type: 'select', opts: [['flat', 'Flat end mill'], ['ball', 'Ball'], ['taper', 'Tapered ball']], tip: 'Ball for smooth curves; a flat end mill for flat faces and square shoulders (on curves it leaves small steps, so use a fine stepover). A tapered ball has a small ball tip on a cone that widens to the shank: fine detail, but the cone reaches out sideways. Its taper and tip are set here; ncSender\u2019s Tool Library doesn\u2019t store them yet (a V-bit there is fine).' },
      { k: 'finish2.tool_dia', label: function (j) { return j.finish2.shape === 'taper' ? 'Tip diameter' : 'Diameter'; }, q: 'len', tip: 'Cutter diameter. For a tapered ball, the diameter of the ball at its tip.' },
      { k: 'finish2.taper_deg', label: 'Taper (per side)', q: 'deg', show: function (j) { return j.finish2.shape === 'taper'; }, tip: 'Angle of the cone from the tool\u2019s axis, one side. Makers often quote it per side (a 3.6\u00b0 taper); if yours gives the included angle, halve it.' },
      { k: 'finish2.shank_dia', label: 'Shank diameter', q: 'len', show: function (j) { return j.finish2.shape === 'taper'; }, tip: 'Where the cone stops widening. The whole cone and shank are kept off the part and out of the uncut stock.' },
      { k: 'finish2.tool_length', label: 'Flute length', q: 'len', tip: 'Cutting length of the flutes.' },
      { k: 'finish2.stickout', label: 'Stickout', q: 'len', tip: 'How far the tool sticks out of the collet nut, to its tip. The nut and spindle above it are kept off the part, the uncut stock and the rotary; too short and it has to stay up off the part where the nut would hit (it says where).' },
      { k: 'finish2.tool_number', label: 'Tool number', q: 'n', tip: 'The T number for M6.' },
      { k: 'finish2.rpm', label: 'Spindle', q: 'rpm', tip: 'Spindle speed.' },
      { k: 'finish2.feed', label: 'Feed', q: 'feed', tip: 'Cutting speed along the surface (inverse-time feeds in the program).' },
      { k: 'finish2.plunge_feed', label: 'Plunge', q: 'feed', tip: 'Feed for the move down at the start of each stretch.' },
      { k: 'finish2.pitch', label: 'Stepover per turn', q: 'len', pct: true, tip: 'How far its spiral moves along X for each turn of A. Type it as a length, or as a % of the tool diameter in the box below. Smaller leaves smaller steps and scallops.' },
      { k: 'finish2.stepdown', label: 'Stepdown', q: 'len', tip: 'Where a lot was left (a slot the finishing tool couldn\u2019t get into), it goes down in layers this deep instead of cutting it all at once.' }
    ],
    index: [
      { k: 'index.what', label: 'Clean up', type: 'select', opts: [['all', 'Overhangs and creases'], ['overhangs', 'Overhangs only']], tip: 'What to go after. Overhangs: material hidden under the part from every line through the axis, like under a chin or a jaw. Creases: corners the finishing ball was too big for (a smaller ball here reaches them).' },
      { k: 'index.auto', label: 'Pick the angles for me', type: 'check', tip: 'Tries A every 15\u00b0 and picks the fewest angles that reach the most. Much slower than listing your own: all 24 are tried before any is planned. Leave it off and list the angles, as in Fusion, for speed.' },
      { type: 'note', warn: true, show: function (j) { return j.index.auto !== false; }, text: 'Picking the angles takes much longer: every 15\u00b0 is tried first, so a detailed part can take minutes instead of seconds. List your own angles for speed.' },
      { k: 'index.max_angles', label: 'Most angles', q: 'n', show: function (j) { return j.index.auto !== false; }, tip: 'At most this many A angles. Each one is a separate patch of 3-axis passes with A locked.' },
      { k: 'index.angle_list', label: 'A angles', type: 'text', show: function (j) { return j.index.auto === false; }, tip: 'A angles to lock at, in degrees, like 90, 270. Each one runs passes over whatever it can reach.' },
      { type: 'angles' },
      { k: 'index.min_left', label: 'Ignore less than', q: 'len', tip: 'Material thinner than this is left alone, so the passes go where they count.' },
      { k: 'index.side_finish', label: 'Finish the whole side it faces', type: 'check', tip: 'After cleaning up what the rotary passes left, each angle runs one even finishing pass over the whole side of the part it faces: line by line along the part, a stepover apart, the tool riding the surface (up to 55\u00b0 steep; the next angle round does the steeper parts). A smooth, even surface instead of cleaning up spot by spot. Takes longer to calculate and to cut.' },
      { k: 'index.tool', label: 'Tool', type: 'tool', kind: 'ball', flat: true, taper: true, tip: 'Any end mill. Usually a ball smaller than the finishing tool, so it gets into tighter spots. A flat end mill gets into square corners and leaves flat floors flat; tapered balls (V-bits in the Tool Library) work too.' },
      { k: 'index.shape', label: 'Shape', type: 'select', opts: [['ball', 'Ball'], ['flat', 'Flat end mill'], ['taper', 'Tapered ball']], tip: 'Ball for smooth curves; a flat end mill for flat faces and square shoulders (on curves it leaves small steps, so use a fine stepover). A tapered ball has a small ball tip on a cone that widens to the shank: fine detail, but the cone reaches out sideways. Its taper and tip are set here; ncSender\u2019s Tool Library doesn\u2019t store them yet (a V-bit there is fine).' },
      { k: 'index.tool_dia', label: function (j) { return j.index.shape === 'taper' ? 'Tip diameter' : 'Diameter'; }, q: 'len', tip: 'Cutter diameter. For a tapered ball, the diameter of the ball at its tip.' },
      { k: 'index.taper_deg', label: 'Taper (per side)', q: 'deg', show: function (j) { return j.index.shape === 'taper'; }, tip: 'Angle of the cone from the tool\u2019s axis, one side. Makers often quote it per side (a 3.6\u00b0 taper); if yours gives the included angle, halve it.' },
      { k: 'index.shank_dia', label: 'Shank diameter', q: 'len', show: function (j) { return j.index.shape === 'taper'; }, tip: 'Where the cone stops widening. The whole cone and shank are kept off the part and out of the uncut stock, and the keep-away distances are measured from the shank.' },
      { k: 'index.tool_length', label: 'Flute length', q: 'len', tip: 'Cutting length of the flutes. The passes never take the tool deeper than the part lets the shank go.' },
      { k: 'index.stickout', label: 'Stickout', q: 'len', tip: 'How far the tool sticks out of the collet nut, to its tip. The nut and spindle above it are kept off the part, the uncut stock and the rotary; too short and the operation has to stay up off the part where the nut would hit (it says where).' },
      { k: 'index.tool_number', label: 'Tool number', q: 'n', tip: 'The T number for M6.' },
      { k: 'index.rpm', label: 'Spindle', q: 'rpm', tip: 'Spindle speed.' },
      { k: 'index.feed', label: 'Feed', q: 'feed', tip: 'Feed along the passes (ordinary units per minute).' },
      { k: 'index.plunge_feed', label: 'Plunge', q: 'feed', tip: 'Feed for the last bit down into each pass.' },
      { k: 'index.stepover', label: 'Stepover', q: 'len', pct: true, tip: 'Distance between passes. Smaller leaves a smoother surface. Type it as a length, or as a % of the tool diameter in the box below.' },
      { k: 'index.stepdown', label: 'Stepdown', q: 'len', tip: 'Where a lot was left, the passes go down in layers this deep.' }
    ],
    thread: [
      { type: 'sub', label: 'Thread' },
      { type: 'threadpick' },
      { type: 'threadpic' },
      { type: 'sub', label: 'Its sizes (change any of them)' },
      { k: 'thread.d', label: 'Outside diameter', q: 'len', tip: 'The thread’s size by name, across the tops of the threads. The rod itself is a little smaller: see Make it smaller by.' },
      { k: 'thread.p', label: function () { return SHOWN.len === 'in' ? 'Threads per inch' : 'Pitch'; }, q: 'pitch', tip: 'How close the grooves are. Changing it works out the depth and the flat on top again.' },
      { k: 'thread.starts', label: 'Starts', type: 'select', num: true, opts: [[1, '1'], [2, '2 (faster)'], [3, '3'], [4, '4']], tip: 'How many threads run side by side. With two starts the screw moves twice as far for each turn. The nut needs the same number.' },
      { k: 'thread.hand', label: 'Turns', type: 'select', opts: [['R', 'Right-hand'], ['L', 'Left-hand']], tip: 'Right-hand is the usual one: it goes in when you turn it clockwise. It comes out right only if Which way A turns is right (Settings › Machine).' },
      { k: 'thread.form', label: 'Shape', type: 'select', opts: [['wood', 'V for wood'], ['v60', 'Standard 60° V'], ['acme', 'Acme (29°)'], ['tr', 'Trapezoidal (30°)']], tip: 'The shape of the groove. Changing it works out the angle, the depth and the flat on top again.' },
      { k: 'thread.angle', label: 'Angle of the groove', q: 'deg', tip: 'Between the two sides of the groove: 90° is 45° a side. The bit must be this angle or less.' },
      { k: 'thread.depth', label: 'Depth', q: 'len', tip: 'From the outside of the rod to the bottom of the groove.' },
      { k: 'thread.crest', label: 'Flat on top', q: 'len', tip: 'How wide each thread is left at the outside. A sharp edge breaks off in wood.' },
      { k: 'thread.fit', label: 'Make it smaller by', q: 'len', tip: 'Taken off the diameter so the screw turns freely in its nut. Wood swells, so it needs more than metal.' },
      { k: 'thread.nut_gap', label: 'Gap round it in the nut', q: 'len', tip: 'Only for Save › STEP file to cut the nut: the space left all round between this screw and the nut. It doesn’t change the toolpaths.' },
      { type: 'sub', label: 'Where on the part (from its chuck end)' },
      { k: 'thread.x0', label: 'From', q: 'len', auto: true, ph: function () { return 'start'; }, tip: 'Where the thread starts, measured from the part’s chuck end. Empty: the chuck end itself.' },
      { k: 'thread.x1', label: 'To', q: 'len', auto: true, ph: function () { return 'end'; }, tip: 'Where the thread stops, measured from the part’s chuck end. Empty: the far end of the part.' },
      { k: 'thread.chuck', label: 'Chuck end', type: 'select', opts: [['fade', 'Fade out'], ['groove', 'Stop in a groove'], ['chamfer', 'Chamfer']], tip: 'Fade out: the groove gets shallower over the last half turn. Stop in a groove: it ends in a ring as deep as the thread, so a nut can run right up to it. Chamfer: the end is sloped so the nut starts easily; only at the very end of the part.' },
      { k: 'thread.tail', label: 'Tailstock end', type: 'select', opts: [['fade', 'Fade out'], ['groove', 'Stop in a groove'], ['chamfer', 'Chamfer']], tip: 'Fade out: the groove gets shallower over the last half turn. Stop in a groove: it ends in a ring as deep as the thread, so a nut can run right up to it. Chamfer: the end is sloped so the nut starts easily; only at the very end of the part.' },
      { type: 'sub', label: 'Tool' },
      { k: 'thread.tool', label: 'Tool', type: 'tool', kind: 'v bit', flat: true, tip: 'A V bit with the thread’s angle is quickest. A narrower one works too, from side to side; so does a small flat end mill for Acme and trapezoidal threads.' },
      { k: 'thread.tip_angle', label: 'Bit angle (0: flat)', q: 'deg', tip: 'The whole angle between the bit’s two sides, as V bits are sold: 60° or 90°. 0 for a flat end mill. The Tool Library doesn’t keep it, so it’s read from the tool’s name when that has it.' },
      { k: 'thread.tip_dia', label: 'Flat at its tip', q: 'len', show: function (j) { return Number(j.thread.tip_angle) > 0; }, tip: 'How wide the bit is at its very tip. 0 for a sharp point.' },
      { k: 'thread.tool_dia', label: 'Diameter', q: 'len', tip: 'Across the bit at its widest. With its angle, that sets how deep its sloped sides reach. For a deeper groove it goes down in layers.' },
      { k: 'thread.tool_length', label: 'Flute length', q: 'len', tip: 'How much of the bit cuts. The shank above it is kept off the part.' },
      { k: 'thread.stickout', label: 'Stickout', q: 'len', tip: 'How far the tool sticks out of the collet nut, to its tip. The nut and spindle above it are kept off the part, the uncut stock and the rotary; too short and the operation has to stay up off the part where the nut would hit (it says where).' },
      { k: 'thread.tool_number', label: 'Tool number', q: 'n', tip: 'The T number for M6.' },
      { k: 'thread.rpm', label: 'Spindle', q: 'rpm', tip: 'Spindle speed.' },
      { k: 'thread.feed', label: 'Feed', q: 'feed', tip: 'Cutting speed along the groove (inverse-time feeds in the program).' },
      { k: 'thread.plunge_feed', label: 'Plunge', q: 'feed', tip: 'Feed for the move down at the start of each trip.' },
      { k: 'thread.stepdown', label: 'Stepdown', q: 'len', tip: 'How much deeper each trip goes. With a bit narrower than the groove it also sets how smooth the sides are.' },
      { k: 'thread.spring', label: 'Last trip again, to clean up', type: 'check', tip: 'Runs the last trip a second time at the same depth. It takes off what the bit bent away from, and the fuzz.' },
      { type: 'threadinfo' }
    ],
    parting: [
      { type: 'note', id: 'parting', text: partingNote },
      { type: 'button', act: 'opentenons', label: 'Tenon settings', always: true, tip: 'Parting cuts the tenons: their ends, diameter and length are set under Tenons.' },
      { k: 'parting.tool', label: 'Tool', type: 'tool', kind: 'flat', tip: 'A flat end mill. The roughing tool works.' },
      { k: 'parting.tool_dia', label: 'Diameter', q: 'len', tip: 'Cutter diameter.' },
      { k: 'parting.tool_length', label: 'Flute length', q: 'len', tip: 'Cutting length of the flutes. Must reach from the stock surface down to the tenon.' },
      { k: 'parting.stickout', label: 'Stickout', q: 'len', tip: 'How far the tool sticks out of the collet nut, to its tip. The nut and spindle above it are kept off the part, the uncut stock and the rotary; too short and the operation has to stay up off the part where the nut would hit (it says where).' },
      { k: 'parting.tool_number', label: 'Tool number', q: 'n', tip: 'The T number for M6.' },
      { k: 'parting.rpm', label: 'Spindle', q: 'rpm', tip: 'Spindle speed.' },
      { k: 'parting.feed', label: 'Feed', q: 'feed', tip: 'Cutting speed along the surface (inverse-time feeds in the program). The cut is a full-width slot, so go slower than roughing.' },
      { k: 'parting.plunge_feed', label: 'Plunge', q: 'feed', tip: 'Feed for the move down to the stock.' },
      { k: 'parting.stepdown', label: 'Depth per turn', q: 'len', tip: 'How much deeper the neck gets on each turn of A as it spirals in.' },
      { k: 'parting.single', label: 'One cut only', type: 'check', tip: 'Off: Parting cuts the tenon down along its whole length, one slot beside the next. On: one slot only, a cutter wide, right beside the part; the rest of the tenon stays as thick as roughing left it. Quicker, and enough to saw the part off. (A tenon is never shorter than the room the tools need to reach the end of the part, so one set to the cutter\u2019s width can still take two slots with this off.)' }
    ],
    rig: [
      { type: 'sub', label: 'Chuck' },
      { k: 'rig.chuck.dia', label: 'Diameter, jaws included', q: 'len', tip: 'Across the chuck at its widest, jaws and all, as it turns.' },
      { k: 'rig.chuck.len', label: 'Length, back from the jaw face', q: 'len', tip: 'From the jaw face (X0) back to where the headstock starts.' },
      { k: 'rig.chuck.jaws_out', label: 'Jaws stick out past X’s face', q: 'len', tip: 'Rotary CAM measures X from the front of the jaws. If you set X from the front of the chuck body instead, and the jaws stand out past it, put how far here: Keep away from the jaws is kept from the jaws themselves, and the collision checks see them. 0 when X was set on the jaws (Probe the chuck does that).' },
      { k: 'rig.x0_ahead', label: 'Work zero (X0) in front of the jaws', q: 'len', tip: 'Programs have their X0 this far in front of the jaw face, toward the part, and no cutter’s centre comes closer to the jaws than that. Probe the chuck sets X0 there. Why: ncSender stops a jog at a keep-out zone by the centre of the bit, not its edge, and it starts every program at X0. With X0 out here, Rotary CAM\u2019s headstock zone can reach to 0.1 mm short of X0, and a jog toward the chuck stops with the bit\u2019s centre that far off the jaws: 5/16\u2033 stops a 1/2\u2033 bit just short of them. Use more for bigger bits; 0 puts X0 on the jaw face. Settings here still measure from the jaw face. Change it, and zero X again before running a program.' },
      { k: 'rig.look', label: '3D view of the rotary', type: 'select', opts: [['model', 'From ncSender'], ['simple', 'Simple shapes']], show: function () { return !!(RC.fx && RC.fx.info); }, tip: 'How the rotary is drawn in 3D. From ncSender: the model of the rotary set in ncSender\u2019s Settings (4th axis fixture), as ncSender draws it: the tailstock where it\u2019s set here, and the jaws open on the step that keeps them in closest to the chuck. Simple shapes are drawn from the sizes below. Only the drawing changes: the checks and the keep-out zones always go by the sizes below.' },
      { k: 'rig.chuck.jaws', label: 'Jaws', type: 'select', opts: [['4', '4 jaws'], ['3', '3 jaws']], tip: 'How the chuck is drawn in 3D: 4 jaws (independent, holds square stock on its flats) or 3 (self-centring). (Collisions use the chuck\u2019s diameter either way.)' },
      { type: 'sub', label: 'Headstock: housing, motor and drive behind the chuck' },
      { k: 'rig.head.len', label: 'Length along X', q: 'len', tip: 'The headstock is kept out as one box from these four numbers: make it just big enough to take in the housing, motor and belt drive, no need to model each. Length: from the back of the chuck to the far end (belt cover and all). Or jog the spindle to that side, to where the edge of the keep-out zone should be (a pendant, your phone or another computer lets you jog while you watch it up close), and press the target button beside it: it takes where the spindle is now, from the work zero (probe the chuck first). Bigger is on the safe side: the collision checks keep the spindle off this box as well.', grab: true },
      { k: 'rig.head.front', label: 'Reach to the front (\u2212Y)', q: 'len', tip: 'From the rotary axis to the furthest point of the headstock toward the front of the machine (\u2212Y). Or jog the spindle to that side, to where the edge of the keep-out zone should be (a pendant, your phone or another computer lets you jog while you watch it up close), and press the target button beside it: it takes where the spindle is now, from the work zero (probe the chuck first). Bigger is on the safe side: the collision checks keep the spindle off this box as well.', grab: true },
      { k: 'rig.head.back', label: 'Reach to the back (+Y)', q: 'len', tip: 'From the rotary axis to the furthest point toward the back (+Y): a motor or pulley mounted behind counts. Set the front and back separately so the box only grows on the side that needs it. Or jog the spindle to that side, to where the edge of the keep-out zone should be (a pendant, your phone or another computer lets you jog while you watch it up close), and press the target button beside it: it takes where the spindle is now, from the work zero (probe the chuck first). Bigger is on the safe side: the collision checks keep the spindle off this box as well.', grab: true },
      { k: 'rig.head.top', label: 'Top, above the axis', q: 'len', tip: 'How high the highest point of the headstock (a motor on top included) stands above the rotary axis.' }
    ],
    tail: [
      { type: 'sub', label: 'Live centre' },
      { k: 'rig.centre.dia', label: 'Diameter', q: 'len', tip: 'Across the back of its cone, and the round body behind it. Its point goes in the end of the stock.' },
      { k: 'rig.centre.len', label: 'Cone length', q: 'len', tip: 'From its point back to where the taper ends.' },
      { k: 'rig.centre.total', label: 'Total length', q: 'len', auto: true, ph: function (j, core, u) { return 'auto ' + toDisp(j.rig.centre.len, 'len', u); }, tip: 'From its point back to the tailstock body: the cone, then the round body (bearing housing, quill) at its diameter. The tailstock\u2019s box starts there. Empty: the cone goes straight into the body.' },
      { type: 'sub', label: 'Tailstock: body, lock lever and handwheel' },
      { k: 'rig.tail.len', label: 'Length along X', q: 'len', tip: 'The tailstock is kept out as one box from these four numbers: make it just big enough to take in the body, lock lever and handwheel, no need to model each. Length: from the face of the tailstock body to the end of its handwheel. Or jog the spindle to that side, to where the edge of the keep-out zone should be (a pendant, your phone or another computer lets you jog while you watch it up close), and press the target button beside it: it takes where the spindle is now, from the work zero (probe the chuck first). Bigger is on the safe side: the collision checks keep the spindle off this box as well.', grab: true },
      { k: 'rig.tail.front', label: 'Reach to the front (\u2212Y)', q: 'len', tip: 'From the rotary axis to the furthest point of the tailstock toward the front (\u2212Y): base, lever, handwheel. Or jog the spindle to that side, to where the edge of the keep-out zone should be (a pendant, your phone or another computer lets you jog while you watch it up close), and press the target button beside it: it takes where the spindle is now, from the work zero (probe the chuck first). Bigger is on the safe side: the collision checks keep the spindle off this box as well.', grab: true },
      { k: 'rig.tail.back', label: 'Reach to the back (+Y)', q: 'len', tip: 'From the rotary axis to the furthest point toward the back (+Y): a lock lever sticking out the back counts. Set the front and back separately so the box only grows on the side that needs it. Or jog the spindle to that side, to where the edge of the keep-out zone should be (a pendant, your phone or another computer lets you jog while you watch it up close), and press the target button beside it: it takes where the spindle is now, from the work zero (probe the chuck first). Bigger is on the safe side: the collision checks keep the spindle off this box as well.', grab: true },
      { k: 'rig.tail.top', label: 'Top, above the axis', q: 'len', tip: 'How high the highest point of the tailstock (lever included) stands above the rotary axis.' }
    ],
    spindle: [
      { type: 'sub', label: 'Collet nut and spindle' },
      { k: 'rig.nut.dia', label: 'Collet nut diameter', q: 'len', tip: 'Across the collet nut (ER20 is about 35 mm, ER11 about 19 mm).' },
      { k: 'rig.nut.len', label: 'Collet nut length', q: 'len', tip: 'From the face of the nut up to the spindle body.' },
      { k: 'rig.spindle.dia', label: 'Spindle diameter', q: 'len', tip: 'The spindle body above the nut (an 80 mm 2.2 kW spindle is 80).' },
      { k: 'rig.clear', label: 'Keep the holder clear by', q: 'len', tip: 'The nut and spindle never come closer than this to the part, the stock or the rotary.' },
      { type: 'sub', label: 'Keep-out zones in ncSender', show: function () { return !!RC.pro; } },
      { k: 'keepout.on', label: 'Keep zones round the rotary', type: 'check', show: function () { return !!RC.pro; }, tip: 'Rotary CAM keeps two keep-out zones in ncSender: one round the chuck and headstock, one round the live centre and tailstock. ncSender then won’t jog into them or start a program that goes through them. They follow the sizes above and the stock length, and they\u2019re placed from the rotary\u2019s work zero. Switch one off in ncSender\u2019s settings and it stays off; delete both there and this turns off.' },
      { k: 'keepout.margin', label: 'Extra room round them', q: 'len', show: function (j) { return !!RC.pro && j.keepout.on; }, tip: 'How much bigger than the rotary the zones are, on every side except the one facing the part (the tool works right up to the jaw face and the end of the stock).' },
      { type: 'zoneinfo', show: function () { return !!RC.pro; } }
    ],
    toolchange: [
      { k: 'rig.tc.route', label: 'Go round the rotary', type: 'check', tip: 'Before each tool change the program goes up to ncSender\u2019s safe Z and round the chuck, headstock and tailstock to the tool change position, and back the same way after. ncSender\u2019s straight moves could pass over a rotary taller than a long tool clears.' },
      { type: 'tcinfo' },
      { k: 'rig.tc.zero.x', label: 'Rotary zero (G54) X', q: 'len', machine: true, tip: 'Machine X of the work zero: the jaw face. Read from the controller\u2019s G54 when ncSender is connected.' },
      { k: 'rig.tc.zero.y', label: 'Rotary zero (G54) Y', q: 'len', machine: true, tip: 'Machine Y of the work zero: the rotary axis.' },
      { k: 'rig.tc.change.x', label: 'Tool change X', q: 'len', machine: true, tip: 'Machine X of the tool change position. Read from the Manual Tool Changer when it\u2019s installed.' },
      { k: 'rig.tc.change.y', label: 'Tool change Y', q: 'len', machine: true, tip: 'Machine Y of the tool change position.' },
      { k: 'rig.tc.setter.x', label: 'Tool setter X', q: 'len', machine: true, tip: 'Machine X of the tool setter, to check ncSender\u2019s own move to it.' },
      { k: 'rig.tc.setter.y', label: 'Tool setter Y', q: 'len', machine: true, tip: 'Machine Y of the tool setter.' },
      { k: 'rig.tc.zsafe', label: 'Safe Z (machine)', q: 'len', machine: true, tip: 'ncSender\u2019s Safe Z (Settings), in machine coordinates: where tool changes travel.' },
      { k: 'rig.tc.ztop', label: 'Top of Z above the axis', q: 'len', machine: true, tip: 'How far above the rotary axis the tool tip is with Z at the top of its travel (machine Z0), for the tool in the spindle: read from the work offset when ncSender is connected. Nothing in the program goes higher (ncSender flags a program that does), and a tool that sticks out further than this one has that much less room.' },
      { k: 'rig.tc.zso', label: 'Stickout of the tool in the spindle', q: 'len', machine: true, auto: true, ph: function (j, core, u) { var r = core.zRefInfo(j); return r.so > 0 && r.how !== 'typed' ? 'auto ' + toDisp(r.so, 'len', u) : 'auto'; }, tip: 'How far the tool in the spindle now sticks out: the one whose length is in ncSender\u2019s work offset, so the top of Z above the axis is for it. Left empty, it\u2019s the stickout set here (or in the Tool Library) for the tool ncSender says is in, or else the first operation\u2019s tool. Set it when that guess is wrong.' }
    ],
    zero: [
      { type: 'sub', label: 'Probe the chuck' },
      { type: 'probebtn' },
      { type: 'sub', label: 'Or from a corner of the rotary' },
      { type: 'zeroinfo' },
      { type: 'sub', label: 'From the corner to the work zero (measured once)' },
      { k: 'rig.corner.dx', label: 'X, corner to the jaw face', q: 'len', signed: true, tip: 'The work zero\u2019s X minus the corner\u2019s X (measure both in machine coordinates). Positive when the corner is behind the jaw face, on the headstock. Measure it exactly: this is not the headstock\u2019s keep-out box, which can stay as generous as you like.' },
      { k: 'rig.corner.dy', label: 'Y, corner to the axis', q: 'len', signed: true, tip: 'The rotary axis\u2019s Y minus the corner\u2019s Y. Positive for a corner on the front (\u2212Y side) of the headstock.' },
      { k: 'rig.corner.dz', label: 'Z, corner to the axis', q: 'len', signed: true, tip: 'The rotary axis\u2019s Z minus the corner\u2019s Z. Negative for a corner above the axis, as on top of the headstock housing.' },
      { type: 'zeromeasure' }
    ],
    machine: [
      { type: 'sub', label: 'Which way A turns' },
      { k: 'a_sign', label: 'A+90 turns the top of the stock', type: 'select', opts: [['1', 'to you (\u2212Y)'], ['-1', 'away (+Y)']], tip: 'Which way the top of the stock goes when A turns +90\u00b0 (Turn A +90\u00b0 below shows you). Getting this wrong mirrors the part, and Indexed cuts the wrong side: 180\u00b0 off at A90 and A270.' },
      { type: 'adir' },
      { type: 'sub', label: 'Axis rates and tool change' },
      { k: 'machine.a_max_deg_min', label: 'A max rate', q: 'degmin', fw: '113', tip: 'Fastest the A axis can turn ($113). Read from the controller when connected.' },
      { k: 'machine.x_max_mm_min', label: 'X max rate', q: 'feed', fw: '110', tip: 'Fastest X can move ($110). Read from the controller when connected.' },
      { k: 'machine.y_max_mm_min', label: 'Y max rate', q: 'feed', fw: '111', tip: 'Fastest Y can move ($111). Only the corners operation moves Y.' },
      { k: 'machine.z_max_mm_min', label: 'Z max rate', q: 'feed', fw: '112', tip: 'Fastest Z can move ($112). Read from the controller when connected.' },
      { k: 'dust', label: 'Dust collection / dust boot', type: 'select', opts: [['off', 'Off'], ['m8', 'M8 (flood)'], ['m7', 'M7 (mist)'], ['m7m8', 'M7 + M8']], tip: 'Off: the program doesn\u2019t switch it. Otherwise it\u2019s switched on after the spindle starts in each operation, and off (M9, a dust boot goes up) before every tool change and at the end. A lowered dust boot isn\u2019t in the collision checks: make sure it clears the chuck, jaws, tailstock and stock.' },
      { k: 'tool_change', label: 'Tool change', type: 'select', opts: [['m6', 'M6 (ncSender tool change)'], ['m0', 'M0 pause']], tip: 'M6 runs ncSender’s tool change routine. M0 just pauses so you can swap the tool and re-touch Z.' }
    ]
  };
  var ALL_FIELDS = [].concat(FIELDS.part, FIELDS.stock, FIELDS.tenons, FIELDS.corners, FIELDS.rough, FIELDS.finish, FIELDS.finish2, FIELDS.index, FIELDS.thread, FIELDS.parting, FIELDS.zero, FIELDS.rig, FIELDS.tail, FIELDS.spindle, FIELDS.toolchange, FIELDS.machine);
  var OPS = ['corners', 'rough', 'finish', 'finish2', 'index', 'thread', 'parting'];
  var OP_NAMES = { corners: 'Corners', rough: 'Roughing', finish: 'Finishing', finish2: 'Rest finishing', index: 'Indexed', thread: 'Threads', parting: 'Parting' };
  // operations: the name, what it does (the tool shows on the right, from the settings)
  var SECTIONS = [['part', 'Part placement'], ['stock', 'Stock & rotary'], ['tenons', 'Tenons'], ['corners', 'Corners — square to round'], ['rough', 'Roughing — takes off the bulk'], ['finish', 'Finishing — the final surface'], ['finish2', 'Rest finishing — what finishing left'], ['index', 'Indexed — side cuts at set angles'], ['thread', 'Threads — a screw thread on a plain rod'], ['parting', 'Parting — cuts the tenons'], ['zero', 'Work zero — probe the chuck or a corner'], ['rig', 'Chuck & headstock'], ['tail', 'Tailstock'], ['spindle', 'Spindle'], ['toolchange', 'Tool changes'], ['machine', 'Machine']];
  // hovering over an operation: what it does, and which tools suit it
  var SEC_TIPS = {
    tenons: 'Stubs of stock left at each end of the part, so the chuck and tailstock hold it while it’s carved. Parting cuts them down at the end.',
    corners: 'Takes the corners off square stock with A locked at each corner, turning it into an octagon, so roughing spends less time cutting air. With Carry on until the stock is round ticked, it goes on with narrower flats until the stock is a cylinder as wide as the stock.\n\nTool: a sturdy flat end mill. The roughing tool is the usual choice (same tool number, no tool change); a bigger one is quicker on large stock if your spindle can drive it.',
    rough: 'Spirals round the part in layers and leaves a little for finishing. Here speed matters more than detail.\n\nTool: the biggest flat end mill that suits the part, usually 1/4″ (6 mm). Bigger is quicker but leaves more in narrow grooves for finishing. Stick it out only as far as the depth needs: a long stickout chatters.',
    finish: 'One spiral round the part that gives it its final shape and surface. The stepover per turn sets how smooth it is and how long it takes: half the stepover, about twice the time.\n\nWhich tool:\n• Ball end mill (1/8″ to 1/4″): smooth curves, sturdy and quick. Can’t get into gaps narrower than itself.\n• Tapered ball: a small tip on a stiff shank, for fine detail (faces, lettering) and deep narrow features. A small tip needs a small stepover, so it’s slower. Its cone keeps it out of square inside corners.\n• Flat end mill: crisp flat faces and square shoulders, but small steps on curves.',
    finish2: 'A second spiral with another tool, cutting only where finishing left something this tool can reach. Everywhere else it stays clear, so it’s quick.\n\nGood pairs:\n• Tapered ball finish, then a small flat end mill: squares up inside corners, slot ends and flat floors the cone couldn’t reach.\n• A big ball finish, then a small ball or tapered ball: gets into the creases and fine detail the big ball skipped.\n\nWhat no tool can reach from above as A turns (under a chin, say) is Indexed’s job. Air-cut it first.',
    index: 'Locks A at the angles you list and cuts there like a 3-axis machine, with the tool coming in beside the part. It reaches what the spiral passes can’t: material hidden under overhangs, and creases the finishing tool was too big for.\n\nTool: a small flat end mill (1/8″) for flat faces and square shoulders, or a small ball for curved hollows. Use the stickout it needs and no more. More angles reach more, and take longer.',
    thread: 'Cuts a screw thread: the bit follows the groove round while A turns, a little deeper each trip. For vise screws, clamps, threaded dowels and legs. The part has to be a plain round rod there first (Roughing and Finishing make it).\n\nTool: a V bit with the thread’s own angle. A narrower V bit works too, from side to side, and a small flat end mill does Acme and trapezoidal threads.',
    parting: 'Cuts the tenons down at the very end, leaving thin necks you saw or snap through, so the part comes off clean.\n\nTool: a flat end mill long enough to reach the neck. The roughing tool usually does it (no tool change).'
  };
  // the tool on the right of an operation's heading: T2 · 1/8″ tapered ball
  function sizeTxt(mm, u) {
    if (u !== 'in') return fmt(mm, 3) + ' mm';
    var v = mm / 25.4, w = Math.floor(v + 1e-9), f = v - w;
    for (var d = 2; d <= 64; d *= 2) {
      var n = Math.round(f * d);
      if (Math.abs(f - n / d) < 0.0015) {
        if (n === 0) return w + '″';
        if (n === d) return (w + 1) + '″';
        return (w ? w + '-' : '') + n + '/' + d + '″';
      }
    }
    return fmt(v, 3) + '″';
  }

  var CSS = [
    // own the whole dialog, like ncCAM: no ncSender title bar, nearly full screen
    '.plugin-dialog:has(#rcam-root) .plugin-dialog-header{display:none!important}',
    '.plugin-dialog-content:has(#rcam-root){padding:0!important;overflow:hidden!important}',
    '.plugin-dialog-container:has(#rcam-root){max-height:none!important;max-width:none!important}',
    '#rcam-root{--rc-accent:var(--color-accent,#1abc9c);--rc-text:var(--color-text-primary,#1e2a32);--rc-muted:var(--color-text-secondary,#5e6b75);--rc-surface:var(--color-surface,#fff);--rc-surface2:var(--color-surface-muted,#eef2f6);--rc-border:var(--color-border,rgba(20,20,20,.08));--rc-line:color-mix(in srgb,var(--rc-text) 22%,transparent);--rc-rough:#f59e0b;--rc-finish:#38bdf8;' +
      'width:calc(100vw - 48px);height:calc(100vh - 48px);display:flex;flex-direction:column;color:var(--rc-text);background:var(--rc-surface);font:13.5px/1.4 system-ui,-apple-system,sans-serif;text-align:left;overflow:hidden}',
    '#rcam-root *{box-sizing:border-box}',
    // header
    '#rcam-root .rc-head{display:flex;align-items:center;gap:14px;padding:12px 18px;border-bottom:1px solid var(--rc-border);background:var(--rc-surface2)}',
    '#rcam-root .rc-logo{width:38px;height:38px;border-radius:10px;flex:none}',
    '#rcam-root .rc-eyebrow{font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--rc-accent)}',
    '#rcam-root .rc-title{font-size:17px;font-weight:650;line-height:1.1}',
    '#rcam-root .rc-beta{margin-left:4px;font-size:.55em;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--rc-accent);vertical-align:super}',
    '#rcam-root button.rc-beta{border:0;background:none;padding:0;font-family:inherit;line-height:1;cursor:pointer}',
    '#rcam-root button.rc-beta:hover{text-decoration:underline}',
    '#rcam-root .rc-fp{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(10,14,18,.55)}',
    '#rcam-root .rc-fpcard{width:100%;max-width:640px;max-height:100%;overflow:auto;padding:22px 26px;border-radius:14px;background:var(--rc-surface);color:var(--rc-text);border:1px solid var(--rc-line);box-shadow:0 18px 50px rgba(0,0,0,.35);font-size:14px;line-height:1.5}',
    '#rcam-root .rc-fpcard h2{margin:0 0 10px;font-size:19px;line-height:1.25}',
    '#rcam-root .rc-fpcard p{margin:8px 0}',
    '#rcam-root .rc-fpcard ul{margin:10px 0;padding-left:20px}',
    '#rcam-root .rc-fpcard li{margin:7px 0}',
    '#rcam-root .rc-fpbtns{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:18px}',
    '#rcam-root .rc-filebox{display:flex;align-items:center;gap:12px;margin-left:18px;min-width:0;flex:1;padding:6px 10px;border:1.5px dashed transparent;border-radius:10px}',
    '#rcam-root .rc-filebox.rc-drag{border-color:var(--rc-accent)}',
    '#rcam-root .rc-name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#rcam-root .rc-meta{color:var(--rc-muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    (window.NcUnitSwitch ? window.NcUnitSwitch.css('#rcam-root') : ''),
    '#rcam-root .rc-units{white-space:nowrap}#rcam-root .rc-units button.nc-unit-switch{font-size:12px;min-height:28px;margin:0;padding:0 11px}',
    '#rcam-root .rc-unit button.nc-unit-switch{margin:0;padding:0 5px;gap:3px;min-width:42px;min-height:24px;font-size:11px}',
    '#rcam-root .rc-unit button.nc-unit-switch svg,#rcam-root .rc-pin button.nc-unit-switch svg,#rcam-root .rc-sub button.nc-unit-switch svg{width:9px;height:9px}',
    '#rcam-root .rc-sub button.nc-unit-switch{margin:-3px 0 -3px 4px;padding:0 7px;font-size:11px;text-transform:none;letter-spacing:0}',
    '#rcam-root .rc-pin button.nc-unit-switch{position:absolute;right:5px;margin:0;padding:0 6px;gap:3px;font-size:11px}#rcam-root .rc-pin button.nc-unit-switch span{position:static;color:inherit;font-size:inherit}',
    // the version under the name and its update tag, like ncSender's own
    '#rcam-root .rc-brand{position:relative}',
    '#rcam-root .rc-verrow{display:flex;align-items:center;gap:6px;margin-top:1px}',
    '#rcam-root .rc-version{font-size:12px;font-weight:500;color:var(--rc-muted);opacity:.6}',
    '#rcam-root .rc-manual{font-size:12px;font-weight:600;color:var(--rc-accent);text-decoration:none}',
    '#rcam-root .rc-manual:hover{text-decoration:underline}',
    '#rcam-root .rc-fpman{color:var(--rc-muted);font-size:13px}',
    '#rcam-root .rc-fpman a{color:var(--rc-accent);font-weight:600}',
    '#rcam-root .rc-update{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;padding:0;border:none;border-radius:50%;background:var(--rc-accent);color:#fff;cursor:pointer;animation:rcUpdPulse 2.4s ease-in-out infinite}',
    '#rcam-root .rc-update[hidden]{display:none}',
    '@keyframes rcUpdPulse{0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--rc-accent) 55%,transparent)}50%{box-shadow:0 0 0 5px transparent}}',
    '#rcam-root .rc-updpop{position:absolute;top:calc(100% + 8px);left:0;z-index:40;width:300px;padding:12px 14px;border-radius:10px;background:var(--rc-surface);border:1px solid var(--rc-line);box-shadow:0 8px 24px rgba(0,0,0,.18);font-size:12.5px;line-height:1.45}',
    '#rcam-root .rc-updpop .rc-updbtns{display:flex;flex-direction:column;gap:6px;margin-top:9px}',
    '#rcam-root .rc-updpop .rc-btn{padding:6px 10px;font-size:12.5px;text-align:center}',
    '#rcam-root .rc-updpop a{color:var(--rc-accent)}',
    // the stock at a glance
    '#rcam-root .rc-stockbox{display:flex;flex-direction:column;align-items:flex-start;gap:1px;min-width:0;max-width:44%;padding:5px 11px;border:1px solid var(--rc-line);border-radius:9px;background:var(--rc-surface);color:var(--rc-text);font:inherit;font-size:12px;text-align:left;cursor:pointer}',
    '#rcam-root .rc-stockbox:hover{border-color:var(--rc-accent)}',
    '#rcam-root .rc-stockbox span{display:block;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#rcam-root .rc-sb1{font-weight:600}',
    '#rcam-root .rc-sb2{color:var(--rc-muted)}',
    '#rcam-root .rc-stockbox .rc-short{color:#d64545;font-weight:600}',
    // buttons: high contrast everywhere (ncSender styles every dialog button, so be specific)
    '#rcam-root .rc-btn{border:1px solid var(--rc-line);background:var(--rc-surface2);color:var(--rc-text);border-radius:9px;padding:9px 16px;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap;opacity:1;transition:border-color .12s,background .12s}',
    '#rcam-root .rc-btn:hover:not(:disabled){border-color:var(--rc-accent);background:color-mix(in srgb,var(--rc-accent) 10%,var(--rc-surface2))}',
    '#rcam-root .rc-btn.rc-primary{background:var(--rc-accent);border-color:var(--rc-accent);color:#fff}',
    '#rcam-root .rc-btn.rc-primary:hover:not(:disabled){background:color-mix(in srgb,var(--rc-accent) 85%,#000)}',
    '#rcam-root .rc-btn:disabled{opacity:.4;cursor:default}',
    '#rcam-root .rc-close{display:flex;align-items:center;gap:8px}',
    // body
    '#rcam-root .rc-body{flex:1;display:flex;gap:16px;padding:14px 18px;min-height:0}',
    '#rcam-root .rc-side{width:340px;flex:none;overflow-y:auto;padding-right:6px}',
    '#rcam-root .rc-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px;min-height:0}',
    '#rcam-root details{background:var(--rc-surface2);border-radius:10px;margin:0 0 8px;padding:0 12px}',
    '#rcam-root summary{cursor:pointer;font-weight:600;padding:10px 0;display:flex;align-items:center;gap:8px;list-style:none}',
    '#rcam-root summary::-webkit-details-marker{display:none}',
    '#rcam-root summary .rc-chev{margin-left:auto;color:var(--rc-muted);font-size:10px}',
    '#rcam-root details[open] summary .rc-chev{transform:rotate(90deg)}',
    '#rcam-root summary .rc-swatch{width:10px;height:10px;border-radius:50%;flex:none}',
    '#rcam-root summary .rc-sname{flex:1 1 auto;min-width:0}',
    '#rcam-root summary .rc-sname b{font-weight:inherit}',
    '#rcam-root summary .rc-sdesc{display:block;font-weight:400;font-size:12px;color:var(--rc-muted);line-height:1.3}',
    '#rcam-root summary .rc-ttag{flex:none;font-size:11.5px;font-weight:500;color:var(--rc-muted);white-space:nowrap;padding:1px 7px;border:1px solid var(--rc-border);border-radius:10px}',
    '#rcam-root summary .rc-ttag:empty{display:none}',
    // the three tabs (Part, CAM setups, Settings): one on show, the tabs and the line under them stay put
    '#rcam-root .rc-side{scroll-padding-top:86px}',
    '#rcam-root .rc-sidetop{position:sticky;top:0;z-index:2;background:var(--rc-surface);margin:0 0 8px}',
    '#rcam-root .rc-sidetabs{display:flex;border-bottom:1px solid var(--rc-line)}',
    '#rcam-root .rc-sidetab{flex:1 1 auto;min-height:42px;padding:6px 4px;margin:0 0 -1px;border:none;border-bottom:3px solid transparent;border-radius:6px 6px 0 0;background:transparent;color:var(--rc-muted);font:inherit;font-size:14px;font-weight:600;white-space:nowrap;cursor:pointer}',
    '#rcam-root .rc-sidetab:hover{color:var(--rc-text);background:var(--rc-surface2)}',
    '#rcam-root .rc-sidetab[aria-selected=true]{color:var(--rc-text);border-bottom-color:var(--rc-accent)}',
    '#rcam-root .rc-sidetab:focus-visible{outline:2px solid var(--rc-accent);outline-offset:-2px}',
    '#rcam-root .rc-sidesum{padding:7px 4px;font-size:12px;color:var(--rc-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#rcam-root .rc-grp[hidden]{display:none}',
    // a check is about something in here
    '#rcam-root .rc-mk{display:none;flex:none;width:9px;height:9px;border-radius:50%}',
    '#rcam-root .rc-mk.rc-mk-err{display:inline-block;background:#d64545}#rcam-root .rc-mk.rc-mk-warn{display:inline-block;background:#d99a1e}',
    '#rcam-root .rc-sidetab .rc-mk{margin-left:6px;vertical-align:1px}',
    '#rcam-root .rc-sh .rc-mk{margin:0 4px}',
    '#rcam-root .rc-msg .rc-goto{display:inline;border:none;background:none;padding:0;margin:0;color:var(--rc-text);font:inherit;font-weight:600;text-decoration:underline;text-underline-offset:2px;cursor:pointer;white-space:nowrap}',
    '#rcam-root .rc-hit{outline:2px solid var(--rc-accent);outline-offset:2px;border-radius:7px}',
    '#rcam-root .rc-setups{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}',
    '#rcam-root .rc-setup{min-height:32px;padding:0 12px;border-radius:16px;border:1px solid var(--rc-line);background:transparent;color:var(--rc-text);font:inherit;cursor:pointer}',
    '#rcam-root .rc-setup.on{background:var(--rc-accent);border-color:var(--rc-accent);color:#fff;font-weight:650}',
    '#rcam-root .rc-setuprow{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:6px;align-items:end;margin:0 0 10px}',
    '#rcam-root .rc-setuprow label{display:flex;flex-direction:column;gap:3px;font-size:12px;color:var(--rc-muted)}',
    '#rcam-root .rc-setuprow .rc-btn{padding:6px 9px}',
    '#rcam-root .rc-strathead{display:flex;align-items:baseline;gap:8px;margin:0 0 6px}',
    '#rcam-root .rc-strathead span{font-size:12px;color:var(--rc-muted)}',
    '#rcam-root .rc-strats{display:flex;flex-direction:column;gap:6px;margin:0 0 8px}',
    '#rcam-root .rc-strat{border:1px solid var(--rc-border);border-radius:9px;background:var(--rc-surface2)}',
    '#rcam-root .rc-strat.open{border-color:color-mix(in srgb,var(--opc) 70%,transparent)}',
    '#rcam-root .rc-strat.rc-dragging{opacity:.45}',
    '#rcam-root .rc-strat.rc-dropb{box-shadow:0 -3px 0 var(--rc-accent)}',
    '#rcam-root .rc-strat.rc-dropa{box-shadow:0 3px 0 var(--rc-accent)}',
    '#rcam-root .rc-sh{display:flex;align-items:center;gap:2px;padding:2px 4px 2px 0}',
    '#rcam-root .rc-grip{flex:none;width:26px;height:40px;display:flex;align-items:center;justify-content:center;border:none;background:transparent;color:var(--rc-muted);cursor:grab;padding:0;border-radius:6px}',
    '#rcam-root .rc-grip:active{cursor:grabbing}',
    '#rcam-root .rc-stog{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:7px;min-height:40px;border:none;background:transparent;color:var(--rc-text);font:inherit;cursor:pointer;text-align:left;padding:0}',
    '#rcam-root .rc-snum{flex:none;width:14px;font-size:12px;color:var(--rc-muted)}',
    '#rcam-root .rc-stog .rc-swatch{width:11px;height:11px;border-radius:50%;flex:none}',
    '#rcam-root .rc-stog .rc-sname{display:flex;flex-direction:column;min-width:0}',
    '#rcam-root .rc-stog .rc-sname b{font-weight:650}',
    '#rcam-root .rc-stog .rc-sdesc{font-size:12px;color:var(--rc-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#rcam-root .rc-mode{flex:none;font-size:11px;font-weight:650;padding:1px 7px;border-radius:9px;background:var(--rc-surface);color:var(--rc-muted);border:1px solid var(--rc-border)}',
    '#rcam-root .rc-mode.rest{color:var(--rc-text);border-color:color-mix(in srgb,var(--opc) 60%,transparent);background:color-mix(in srgb,var(--opc) 18%,transparent)}',
    '#rcam-root .rc-sbtn{flex:none;width:30px;height:30px;display:flex;align-items:center;justify-content:center;border:none;border-radius:6px;background:transparent;color:var(--rc-muted);cursor:pointer;padding:0}',
    '#rcam-root .rc-sbtn:hover,#rcam-root .rc-grip:hover{background:var(--rc-surface);color:var(--rc-text)}',
    '#rcam-root .rc-sbody{padding:2px 10px 8px 12px;border-top:1px solid var(--rc-border)}',
    '#rcam-root .rc-modeseg{display:inline-flex;margin:6px 0 2px}',
    '#rcam-root .rc-modeseg button{min-width:64px}',
    '#rcam-root .rc-addmenu{display:flex;flex-direction:column;gap:2px;padding:6px;margin:0 0 6px;border:1px solid var(--rc-line);border-radius:9px;background:var(--rc-surface2)}',
    '#rcam-root .rc-addmenu button{display:flex;align-items:center;gap:10px;min-height:42px;padding:4px 10px;border:none;border-radius:7px;background:transparent;color:var(--rc-text);font:inherit;text-align:left;cursor:pointer}',
    '#rcam-root .rc-addmenu button:hover{background:var(--rc-surface)}',
    '#rcam-root .rc-addmenu .rc-dot{width:11px;height:11px;border-radius:50%;flex:none}',
    '#rcam-root .rc-addmenu span span{display:block;font-size:12px;color:var(--rc-muted)}',
    '#rcam-root .rc-addstrat{width:100%;margin:0 0 8px;border-style:dashed;color:var(--rc-accent);font-weight:650}',
    '#rcam-root .rc-ordernote{margin:0 0 8px;padding:7px 9px;border-radius:8px;background:color-mix(in srgb,#f59e0b 14%,transparent);color:var(--rc-text);font-size:12px}',
    '#rcam-root .rc-empty{padding:14px;border:1px dashed var(--rc-line);border-radius:9px;color:var(--rc-muted);text-align:center}',
    '#rcam-root .rc-row{display:grid;grid-template-columns:1fr 132px;align-items:center;gap:8px;padding:3px 0}',
    '#rcam-root .rc-row[hidden]{display:none}',
    '#rcam-root .rc-row.rc-wide{grid-template-columns:1fr}',
    '#rcam-root .rc-row label{color:var(--rc-text);display:flex;align-items:center;gap:5px}',
    '#rcam-root .rc-info{color:var(--rc-muted);font-size:11px;cursor:help;border:1px solid var(--rc-line);border-radius:50%;width:15px;height:15px;display:inline-flex;align-items:center;justify-content:center;flex:none;font-weight:600}',
    '#rcam-root .rc-thpick{grid-template-columns:44px 1fr}#rcam-root .rc-thpick select{width:100%;min-width:0}',
    '#rcam-root .rc-btn.rc-thbtn{padding:3px 8px;font-size:11.5px;border-radius:7px;margin-top:4px}',
    '#rcam-root .rc-thpic svg{display:block;width:100%;height:auto;margin:6px 0 4px;border:1px solid var(--rc-border);border-radius:9px;background:var(--rc-surface);font-size:11px}',
    '#rcam-root .rc-thinfo{margin:10px 0 2px;padding:9px 11px;border-radius:9px;background:var(--rc-surface2);font-size:12px}#rcam-root .rc-thinfo p{margin:2px 0 8px}#rcam-root .rc-thinfo:empty{display:none}',
    '#rcam-root .rc-thinfo dl{display:grid;grid-template-columns:1fr auto;gap:2px 10px;margin:3px 0 8px}#rcam-root .rc-thinfo dt{color:var(--rc-muted)}#rcam-root .rc-thinfo dd{margin:0;font-weight:600;text-align:right}#rcam-root .rc-thinfo .rc-hint{margin:0}',
    '#rcam-root .rc-hint{grid-column:1/-1;color:var(--rc-muted);font-size:11.5px;margin-top:-2px}',
    '#rcam-root .rc-zero-btns{display:flex!important;gap:8px;flex-wrap:wrap}',
    // the probe dialog: laid out and styled like ncSender's own (ProbeDialog.vue)
    '#rcam-root .rc-pover{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(10,14,18,.55);--ps:var(--rc-muted);--py:color-mix(in srgb,#3d8fd9 72%,var(--rc-muted));--px:color-mix(in srgb,#a877dc 72%,var(--rc-muted))}',
    '#rcam-root .rc-pcard>*{flex-shrink:0}',
    '#rcam-root .rc-pcard>.rc-pcols{flex:1 1 auto;min-height:0}',
    '#rcam-root .rc-pcard{width:100%;max-width:1360px;max-height:100%;overflow:auto;display:flex;flex-direction:column;border-radius:14px;background:var(--rc-surface);color:var(--rc-text);border:1px solid var(--rc-line);box-shadow:0 18px 50px rgba(0,0,0,.35)}',
    '#rcam-root .rc-pcols{display:grid;grid-template-columns:minmax(340px,400px) minmax(0,1fr);grid-template-rows:minmax(0,1fr);padding:10px 24px}',
    '#rcam-root .rc-pconn{display:flex;align-items:center;gap:10px;padding:6px 12px;border:1px solid var(--rc-line);border-radius:9px;background:var(--rc-surface2)}',
    // the picture: flat fills, thin lines, the accent only for what's lit and where it touches
    '#rcam-root .rc-ppicbox{background:var(--rc-surface2);border-radius:10px;padding:6px 4px;margin-top:20px}',
    '#rcam-root .rc-ppic{display:block;width:100%;height:auto;max-height:clamp(220px,calc(100vh - 500px),580px);--pl:color-mix(in srgb,var(--rc-muted) 60%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic text{font-size:11px;fill:var(--rc-muted);paint-order:stroke;stroke:var(--rc-surface2);stroke-width:3.5px;stroke-linejoin:round}',
    '#rcam-root .rc-ppic .rc-ptitle{font-size:12px;font-weight:650;fill:var(--rc-text)}',
    '#rcam-root .rc-ppic .rc-pax{font-size:10.5px;font-weight:700;fill:var(--rc-text)}',
    '#rcam-root .rc-ppic .rc-pcap{font-size:10px}',
    '#rcam-root .rc-ppic .rc-pchuck{fill:color-mix(in srgb,var(--rc-muted) 26%,var(--rc-surface2));stroke:var(--pl);stroke-width:1}',
    '#rcam-root .rc-ppic .rc-pchuck.on{stroke:var(--rc-accent);stroke-width:2}',
    '#rcam-root .rc-ppic .rc-pjaw{fill:color-mix(in srgb,var(--rc-muted) 58%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .rc-pjaw.far{opacity:.45}',
    '#rcam-root .rc-ppic .rc-pstock{fill:color-mix(in srgb,#c8a26b 52%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .rc-pcl{stroke:var(--pl);stroke-width:.8;stroke-dasharray:10 3 2 3}',
    '#rcam-root .rc-ppic .rc-pref{stroke:var(--rc-muted);stroke-width:.7;stroke-dasharray:2 2.5}',
    '#rcam-root .rc-ppic .rc-ptl .pin{fill:color-mix(in srgb,var(--rc-text) 72%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .rc-ptl .hold{fill:color-mix(in srgb,var(--rc-text) 38%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .rc-ptl .on{stroke:var(--rc-accent);stroke-width:1.8}',
    '#rcam-root .rc-ppic .rc-ptl.ghost{opacity:.4}',
    '#rcam-root .rc-ppic .rc-ptouch polygon{fill:var(--rc-accent)}',
    '#rcam-root .rc-ppic .rc-pd line{stroke:var(--rc-muted);stroke-width:.9}',
    '#rcam-root .rc-ppic .rc-pd line.w{stroke-width:.6}',
    '#rcam-root .rc-ppic .rc-pd line.c{stroke-dasharray:10 3 2 3}',
    '#rcam-root .rc-ppic .rc-pd polygon{fill:var(--rc-muted)}',
    '#rcam-root .rc-ppic .rc-pd.on line{stroke:var(--rc-accent);stroke-width:1.6}',
    '#rcam-root .rc-ppic .rc-pd.on line.w{stroke-width:.9}',
    '#rcam-root .rc-ppic .rc-pd.on polygon{fill:var(--rc-accent)}',
    '#rcam-root .rc-ppic .rc-pd.on text{fill:var(--rc-accent);font-weight:700}',
    '#rcam-root .rc-ppic .rc-pd.bad line{stroke:#d64545}',
    '#rcam-root .rc-ppic .rc-pd.bad polygon{fill:#d64545}',
    '#rcam-root .rc-ppic .rc-pd.bad text{fill:#d64545;font-weight:700}',
    '#rcam-root .rc-ppic .rc-ppath polyline{fill:none;stroke:var(--rc-muted);stroke-width:1.1;stroke-dasharray:5 3.5}',
    '#rcam-root .rc-ppic .rc-ppath polygon{fill:var(--rc-muted)}',
    '#rcam-root .rc-ppic .rc-ppath.on polyline{stroke:var(--rc-accent);stroke-width:1.7}',
    '#rcam-root .rc-ppic .rc-ppath.on polygon{fill:var(--rc-accent)}',
    '#rcam-root .rc-ppic .rc-ppath.on text{fill:var(--rc-accent);font-weight:700}',
    // the jog controls: one centred stack
    '#rcam-root .rc-pjogwrap{flex:1 0 auto;display:flex;align-items:center;align-content:center;justify-content:center;gap:20px 40px;padding:26px 0 12px;flex-wrap:wrap}',
    '#rcam-root .rc-pjogcol{display:flex;flex-direction:column;align-items:center;gap:16px}',
    '#rcam-root .rc-pjogsteps{display:flex;align-items:center;justify-content:center;gap:6px}',
    '#rcam-root .rc-pjogsteps .rc-plabel{margin:0 6px 0 0}',
    '#rcam-root .rc-pjogpad{display:flex;gap:12px;justify-content:center;align-items:center}',
    '#rcam-root .rc-papos{font-size:12.5px;color:var(--rc-muted);font-variant-numeric:tabular-nums}',
    '#rcam-root .rc-papos:empty{display:none}',
    '#rcam-root .rc-pastep{margin:0 6px 0 14px!important}',
    '#rcam-root .rc-papos b{color:var(--rc-text)}',
    '#rcam-root .rc-pzones{display:flex;flex-direction:column;gap:8px;margin:4px 0 14px}',
    '#rcam-root .rc-pzones:empty{display:none}',
    '#rcam-root .rc-pzones .rc-pzrow{display:flex;flex-wrap:wrap;gap:8px 22px}',
    '#rcam-root .rc-pa0{display:flex;flex-direction:column;align-items:flex-start;gap:6px;max-width:230px}',
    // portrait or narrow: one column; the picture first, then the settings, the jog controls, the notes
    '@media (max-width:1040px),(orientation:portrait){#rcam-root .rc-pcols{display:flex;flex-direction:column;gap:14px;overflow-y:auto}#rcam-root .rc-pcols>*>*{flex-shrink:0}#rcam-root .rc-pcols .rc-pleft,#rcam-root .rc-pcols .rc-pright{display:contents}' +
      '#rcam-root [data-part=pic]{order:1;margin-top:0}#rcam-root .rc-ppic{max-height:62vh}#rcam-root [data-part=form]{order:2}#rcam-root [data-part=jog]{order:3;padding:14px 0 6px}#rcam-root [data-part=derived]{order:4}}',
    '#rcam-root .rc-phead{padding:22px 24px 10px}',
    '#rcam-root .rc-phead h2{margin:0 0 6px;font-size:17px}',
    '#rcam-root .rc-phead p{margin:0;font-size:13.5px;font-style:italic;line-height:1.5;color:var(--rc-muted)}',
    '#rcam-root .rc-pleft{padding-right:18px;border-right:1px solid var(--rc-line);display:flex;flex-direction:column;min-height:0;overflow-y:auto}',
    '#rcam-root .rc-pright{padding-left:18px;display:flex;flex-direction:column;gap:10px;min-height:0;overflow-y:auto}',
    '#rcam-root .rc-prow{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:8px}',
    '#rcam-root .rc-plabel{display:block;margin-bottom:4px;font-size:12px;line-height:16px;font-weight:600;color:var(--rc-text)}',
    '#rcam-root .rc-pgroup select,#rcam-root .rc-pin input{width:100%;min-width:0;padding:6px 10px;font:inherit;font-size:13px;background:var(--rc-surface2);color:var(--rc-text);border:1px solid var(--rc-line);border-radius:7px}',
    '#rcam-root .rc-pin{position:relative;display:flex;align-items:center}',
    '#rcam-root .rc-pin input{text-align:right;padding-right:54px}',
    '#rcam-root .rc-pin.rc-pwide input{padding-right:80px}',
    '#rcam-root .rc-pin span{position:absolute;right:9px;color:var(--rc-muted);font-size:11.5px;pointer-events:none}',
    '#rcam-root .rc-pin.rc-pbad input{border-color:#d64545}',
    '#rcam-root .rc-pgroup select:focus,#rcam-root .rc-pin input:focus{outline:none;border-color:var(--rc-accent)}',
    '#rcam-root .rc-pswrow{align-items:center;margin-top:6px}',
    '#rcam-root .rc-pswitch{display:inline-flex;align-items:center;gap:10px;cursor:pointer;position:relative;padding:3px 7px;margin:-3px -7px;border-radius:7px}',
    '#rcam-root .rc-pswitch .rc-plabel{margin:0}',
    '#rcam-root .rc-pswitch input{position:absolute;opacity:0;width:0;height:0}',
    '#rcam-root .rc-pslider{width:38px;height:21px;border-radius:21px;background:var(--rc-line);position:relative;transition:background .15s;flex:none}',
    '#rcam-root .rc-pslider::after{content:"";position:absolute;left:3px;top:3px;width:15px;height:15px;border-radius:50%;background:#fff;transition:transform .15s}',
    '#rcam-root .rc-pswitch input:checked+.rc-pslider{background:var(--rc-accent)}',
    '#rcam-root .rc-pswitch input:checked+.rc-pslider::after{transform:translateX(17px)}',
    '#rcam-root .rc-pswitch input:focus-visible+.rc-pslider{outline:2px solid var(--rc-accent);outline-offset:2px}',
    '#rcam-root .rc-pnote{margin-top:10px;padding:9px 12px;font-size:12.5px;font-style:italic;text-align:center;color:#ff9800;background:rgba(255,152,0,.1);border:1px solid rgba(255,152,0,.3);border-radius:7px}',
    '#rcam-root .rc-perr{margin-top:6px;padding:8px 11px;font-size:12.5px;color:#d64545;background:rgba(214,69,69,.08);border:1px solid rgba(214,69,69,.3);border-radius:7px}',
    '#rcam-root .rc-psteps{list-style:none;margin:10px 0 0;padding:0;font-size:12px;color:var(--rc-muted)}',
    '#rcam-root .rc-psteps li{display:flex;align-items:baseline;gap:6px;margin:1px 0;padding:2px 6px;border-radius:6px;cursor:default}',
    '#rcam-root .rc-plight{width:13px;height:13px;border-radius:50%;background:var(--rc-line);box-shadow:inset 0 0 0 1px rgba(0,0,0,.15)}',
    '#rcam-root .rc-plight.on{background:#22c55e;box-shadow:0 0 8px #22c55e}',
    '#rcam-root .rc-pconnmsg{font-size:12px;color:var(--rc-muted);min-width:150px}',
    '#rcam-root .rc-pstep,#rcam-root .rc-pjog{border:1px solid var(--rc-line);background:var(--rc-surface2);color:var(--rc-text);border-radius:7px;padding:5px 9px;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer}',
    '#rcam-root .rc-pstep.on{background:var(--rc-accent);border-color:var(--rc-accent);color:#fff}',
    '#rcam-root .rc-pjog:hover:not(:disabled),#rcam-root .rc-pstep:hover{border-color:var(--rc-accent)}',
    '#rcam-root .rc-pjog:disabled{opacity:.4;cursor:default}',
    '#rcam-root .rc-pjogxy{display:grid;grid-template-columns:repeat(3,52px);grid-template-rows:repeat(3,40px);gap:5px}',
    '#rcam-root .rc-pjogz{display:flex;flex-direction:column;gap:5px}',
    '#rcam-root .rc-pjogz .rc-pjog{width:52px;height:62px}',
    '#rcam-root .rc-pjogc{display:flex;align-items:center;justify-content:center;padding:0;border:1px solid #dc2626;border-radius:7px;background:#dc2626;color:#fff;cursor:pointer}',
    '#rcam-root .rc-pjogc:hover{background:#b91c1c}',
    '#rcam-root .rc-pjogc svg{width:20px;height:20px}',
    '#rcam-root .rc-psub{margin-top:3px;font-size:11.5px;color:var(--rc-muted)}',
    '#rcam-root .rc-pnut{margin:-2px 0 6px}',
    '#rcam-root .rc-pxmove{margin-top:8px;padding:7px 10px;font-size:12px;border-radius:7px;background:var(--rc-surface2);border:1px solid var(--rc-line)}',
    '#rcam-root .rc-pgroup,#rcam-root .rc-pxmove,#rcam-root .rc-pnut{transition:box-shadow .12s,background .12s;border-radius:7px}',
    '#rcam-root .rc-plit{box-shadow:0 0 0 2px color-mix(in srgb,var(--rc-accent) 55%,transparent);background:color-mix(in srgb,var(--rc-accent) 9%,transparent)}',
    '#rcam-root .rc-pa0 .rc-btn{padding:6px 12px;font-size:12.5px}',
    '#rcam-root .rc-pmsg{margin:0 24px;padding:9px 12px;border-radius:7px;font-size:13px;background:var(--rc-surface2)}',
    '#rcam-root .rc-pmsg.rc-pok{background:color-mix(in srgb,#22c55e 12%,var(--rc-surface));border:1px solid color-mix(in srgb,#22c55e 40%,transparent)}',
    '#rcam-root .rc-pmsg.rc-pwarn{color:color-mix(in srgb,#b45309 85%,var(--rc-text));background:color-mix(in srgb,#f59e0b 12%,transparent);border:1px solid rgba(245,158,11,.35)}',
    '#rcam-root .rc-pfbtns{display:flex;gap:10px}',
    '#rcam-root .rc-psteps li b{flex:none;min-width:15px;text-align:right;font-weight:600}',
    '#rcam-root .rc-psteps li.rc-pkey b{display:none}',
    '#rcam-root .rc-psteps li.rc-plit{box-shadow:none;background:color-mix(in srgb,var(--rc-accent) 13%,transparent);color:var(--rc-text)}',
    '#rcam-root .rc-pdot{flex:none;align-self:center;width:9px;height:9px;border-radius:50%}',
    '#rcam-root .rc-pdot.ph-start{background:var(--ps)}',
    '#rcam-root .rc-pdot.ph-yz{background:var(--py)}',
    '#rcam-root .rc-pdot.ph-x{background:var(--px)}',
    // the picture: the tool in a colour for each part of the run; what can be clicked
    '#rcam-root .rc-ppic [data-h]{cursor:pointer}',
    '#rcam-root .rc-ppic .rc-pd line.hit{stroke:transparent;stroke-width:14;pointer-events:stroke}',
    '#rcam-root .rc-ppic .rc-pd[data-h]:hover line:not(.hit){stroke:var(--rc-accent)}',
    '#rcam-root .rc-ppic .rc-pd[data-h]:hover polygon{fill:var(--rc-accent)}',
    '#rcam-root .rc-ppic .rc-pd[data-h]:hover text{fill:var(--rc-accent)}',
    '#rcam-root .rc-ppic .ph-start .pin{fill:color-mix(in srgb,var(--ps) 80%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .ph-start .hold{fill:color-mix(in srgb,var(--ps) 46%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .ph-yz .pin{fill:color-mix(in srgb,var(--py) 82%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .ph-yz .hold{fill:color-mix(in srgb,var(--py) 46%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .ph-x .pin{fill:color-mix(in srgb,var(--px) 82%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .ph-x .hold{fill:color-mix(in srgb,var(--px) 46%,var(--rc-surface2))}',
    '#rcam-root .rc-ppic .rc-plab{font-size:10.5px;font-weight:600}',
    '#rcam-root .rc-ppic .ph-start .rc-plab{fill:var(--ps)}',
    '#rcam-root .rc-ppic .ph-yz .rc-plab{fill:var(--py)}',
    '#rcam-root .rc-ppic .ph-x .rc-plab{fill:var(--px)}',
    '#rcam-root .rc-ppic .ph-x polyline{stroke:var(--px)}',
    '#rcam-root .rc-ppic .rc-ppath:where(.ph-x) polygon{fill:var(--px)}',
    '#rcam-root .rc-ppic .back{opacity:.2}',
    '#rcam-root .rc-ppic .rc-pstock.on{stroke:var(--rc-accent);stroke-width:2}',
    '#rcam-root .rc-ppic .rc-pstock.bad{stroke:#d64545;stroke-width:2}',
    '#rcam-root .rc-pfoot{display:flex;justify-content:flex-end;align-items:center;flex-wrap:wrap;gap:10px 16px;padding:14px 24px 18px;position:sticky;bottom:0;background:var(--rc-surface);border-radius:0 0 14px 14px}',
    '#rcam-root .rc-btn.rc-pstop{background:#d64545;border-color:#d64545;color:#fff}',
    '#rcam-root .rc-hint.rc-warn{color:color-mix(in srgb,#b45309 85%,var(--rc-text));background:color-mix(in srgb,#f59e0b 12%,transparent);border-radius:6px;padding:6px 8px}',
    '#rcam-root .rc-in{display:flex;align-items:center;gap:4px}',
    '#rcam-root .rc-in input,#rcam-root select{width:100%;min-width:0;padding:6px 8px;border:1px solid var(--rc-line);border-radius:7px;background:var(--rc-surface);color:var(--rc-text);font:inherit}',
    '#rcam-root select option{background:var(--rc-surface);color:var(--rc-text)}',
    '#rcam-root .rc-in input[type=number],#rcam-root .rc-in input[data-unit]{text-align:right}',
    '#rcam-root .rc-in input:focus,#rcam-root select:focus{outline:none;border-color:var(--rc-accent)}',
    '#rcam-root input.rc-unread,#rcam-root input.rc-unread:focus{border-color:#d64545;box-shadow:0 0 0 1px #d64545}',
    '#rcam-root .rc-unit{color:var(--rc-muted);font-size:11.5px;min-width:42px;flex:none}',
    '#rcam-root .rc-btn.rc-armed{background:#d64545;border-color:#d64545;color:#fff}',
    '#rcam-root .rc-grab{margin:0;padding:0;width:28px;height:28px;flex:none;display:inline-flex;align-items:center;justify-content:center}',
    '#rcam-root .rc-in-grab .rc-unit{min-width:0;flex:none}',
    '#rcam-root .rc-fw{color:var(--rc-accent);font-size:11px}',
    '#rcam-root input[type=checkbox]{width:17px;height:17px;accent-color:var(--rc-accent)}',
    '#rcam-root .rc-chips{display:flex;flex-wrap:wrap;gap:6px;padding:4px 0 2px}',
    '#rcam-root .rc-sub{font-size:11.5px;font-weight:650;color:var(--rc-muted);margin:10px 0 2px;letter-spacing:.01em}',
    '#rcam-root .rc-row.rc-hl{box-shadow:inset 3px 0 0 var(--rc-accent);background:color-mix(in srgb,var(--rc-accent) 11%,transparent);border-radius:6px;margin:0 -6px;padding:3px 6px}',
    '#rcam-root .rc-chip{display:inline-flex;align-items:stretch;border:1px solid color-mix(in srgb,#facc15 60%,var(--rc-line));border-radius:16px;overflow:hidden;background:var(--rc-surface)}',
    '#rcam-root .rc-chip button{border:0;background:none;color:var(--rc-text);font:inherit;font-weight:600;padding:4px 9px;cursor:pointer;opacity:1}',
    '#rcam-root .rc-chip button+button{border-left:1px solid var(--rc-line);padding:4px 8px;color:var(--rc-muted);font-weight:500}',
    '#rcam-root .rc-chip.on{background:color-mix(in srgb,#facc15 30%,var(--rc-surface));border-color:#d9a90a}',
    '#rcam-root .rc-chip button:hover{background:color-mix(in srgb,#facc15 18%,transparent)}',
    '#rcam-root .rc-chip.rc-add{border-style:dashed}',
    // 3D view + overlays
    '#rcam-root .rc-filebox{position:relative;min-width:min-content}',
    '#rcam-root .rc-namebox{flex:1 1 0;width:0;min-width:96px}#rcam-root .rc-brand{flex-shrink:0}',
    '#rcam-root .rc-shapepop,#rcam-root .rc-startpop,#rcam-root .rc-savepop{position:absolute;top:calc(100% + 6px);left:10px;z-index:40;width:300px;padding:6px;border-radius:10px;background:var(--rc-surface);border:1px solid var(--rc-line);box-shadow:0 8px 24px rgba(0,0,0,.18);display:flex;flex-direction:column;gap:2px}',
    '#rcam-root .rc-shapepop{max-height:calc(100vh - 130px);overflow-y:auto}',
    '#rcam-root .rc-shapepop[hidden],#rcam-root .rc-startpop[hidden],#rcam-root .rc-savepop[hidden]{display:none}',
    '#rcam-root .rc-startrow{position:relative}#rcam-root .rc-startpop{top:calc(100% + 4px);left:0;right:0;width:auto;max-height:340px;overflow-y:auto;z-index:6}#rcam-root .rc-startbtn{padding:6px 12px}',
    '#rcam-root .rc-savewrap{position:relative;display:inline-flex;flex:none}#rcam-root .rc-savepop{top:auto;bottom:calc(100% + 8px);left:auto;right:0;max-width:calc(100vw - 36px)}#rcam-root .rc-savepop button[hidden]{display:none}#rcam-root .rc-savepop button:disabled{opacity:.45;cursor:default;background:none}#rcam-root .rc-savepop button.rc-armed,#rcam-root .rc-savepop button.rc-armed:hover,#rcam-root .rc-savepop button.rc-armed:focus-visible{background:#d64545;color:#fff}#rcam-root .rc-savepop button.rc-armed span{color:#fff}',
    '#rcam-root .rc-shapepop button,#rcam-root .rc-startpop button,#rcam-root .rc-savepop button{display:flex;flex-direction:column;align-items:flex-start;gap:1px;border:0;background:none;color:var(--rc-text);font:inherit;text-align:left;padding:7px 10px;border-radius:7px;cursor:pointer}',
    '#rcam-root .rc-shapepop button:hover,#rcam-root .rc-shapepop button:focus-visible,#rcam-root .rc-startpop button:hover,#rcam-root .rc-startpop button:focus-visible,#rcam-root .rc-savepop button:hover,#rcam-root .rc-savepop button:focus-visible{background:var(--rc-surface2)}',
    '#rcam-root .rc-shapepop button span,#rcam-root .rc-startpop button span,#rcam-root .rc-savepop button span{color:var(--rc-muted);font-size:11.5px}',
    '#rcam-root .rc-pchip{border:1px solid var(--rc-line);border-radius:16px;background:var(--rc-surface);color:var(--rc-text);font:inherit;font-weight:600;font-size:12px;padding:4px 10px;cursor:pointer}',
    '#rcam-root .rc-pchip:hover{border-color:var(--rc-accent)}',
    '#rcam-root .rc-shape input[data-shape=name]{text-align:left}',
    '#rcam-root .rc-pts{max-height:300px;overflow-y:auto;margin:2px -4px 0;padding:0 4px}',
    '#rcam-root .rc-pt{display:grid;grid-template-columns:16px 1fr 1fr 58px 26px;gap:5px;align-items:center;padding:2px 3px;border-radius:7px}',
    '#rcam-root .rc-pt.on{background:color-mix(in srgb,var(--rc-accent) 18%,transparent)}',
    '#rcam-root .rc-pth{font-size:11px;color:var(--rc-muted)}',
    '#rcam-root .rc-ptn{font-size:11.5px;color:var(--rc-muted);text-align:right}',
    '#rcam-root .rc-pt input{width:100%;min-width:0;padding:5px 7px;border:1px solid var(--rc-line);border-radius:7px;background:var(--rc-surface);color:var(--rc-text);font:inherit;text-align:right}',
    '#rcam-root .rc-pt input:focus{outline:none;border-color:var(--rc-accent)}',
    '#rcam-root .rc-pt input:disabled{opacity:.5}',
    '#rcam-root .rc-ptk{border:1px solid var(--rc-line);border-radius:7px;background:var(--rc-surface);color:var(--rc-text);font:inherit;font-size:11.5px;padding:5px 0;cursor:pointer}',
    '#rcam-root .rc-ptk:hover{border-color:var(--rc-accent)}',
    '#rcam-root .rc-pt .rc-sbtn{width:26px;height:26px}',
    '#rcam-root .rc-hbox{margin-top:8px;padding:2px 8px 8px;border:1px solid var(--rc-line);border-radius:9px}',
    '#rcam-root .rc-hbox [hidden]{display:none!important}',
    '#rcam-root .rc-hrow{display:grid;grid-template-columns:1fr 62px 70px;gap:5px;align-items:center;padding:2px 0;font-size:12px}',
    '#rcam-root .rc-hhead{font-size:11px;color:var(--rc-muted);text-align:right}',
    '#rcam-root .rc-hrow input{width:100%;min-width:0;padding:5px 7px;border:1px solid var(--rc-line);border-radius:7px;background:var(--rc-surface);color:var(--rc-text);font:inherit;text-align:right}',
    '#rcam-root .rc-hrow input:focus{outline:none;border-color:var(--rc-accent)}',
    '#rcam-root .rc-hline{display:flex;align-items:center;gap:7px;margin:6px 0 2px;font-size:12px;cursor:pointer}',
    '#rcam-root .rc-hbtn{padding:5px 10px;margin-top:6px}',
    '#rcam-root .rc-sec{margin:8px 0;padding:8px;border:1px solid var(--rc-line);border-radius:9px}',
    '#rcam-root .rc-sec:focus-within{border-color:var(--rc-accent)}',
    '#rcam-root .rc-sechead{display:grid;grid-template-columns:46px 1fr 26px;gap:8px;align-items:center;margin-bottom:6px}',
    '#rcam-root .rc-sechead svg.rc-secpic{width:46px;height:46px}',
    '#rcam-root .rc-secpic path{fill:#d4a876;stroke:var(--rc-text);stroke-width:1.5;stroke-linejoin:round;vector-effect:non-scaling-stroke}',
    '#rcam-root .rc-secpic circle{fill:none;stroke:var(--rc-muted);stroke-width:1;stroke-dasharray:2 2;vector-effect:non-scaling-stroke}',
    '#rcam-root .rc-sechead .rc-sbtn{width:26px;height:26px}',
    '#rcam-root .rc-secgrid{display:grid;grid-template-columns:1fr 1fr;gap:6px 8px}',
    '#rcam-root .rc-secgrid label{display:flex;flex-direction:column;gap:2px;font-size:11.5px;color:var(--rc-muted);min-width:0}',
    '#rcam-root .rc-sec input,#rcam-root .rc-sec select{width:100%;min-width:0;box-sizing:border-box;padding:5px 7px;border:1px solid var(--rc-line);border-radius:7px;background:var(--rc-surface);color:var(--rc-text);font:inherit;font-size:13px}',
    '#rcam-root .rc-sec input{text-align:right}',
    '#rcam-root .rc-sec input:focus,#rcam-root .rc-sec select:focus{outline:none;border-color:var(--rc-accent)}',
    '#rcam-root .rc-pt .rc-sbtn:disabled{opacity:.25;cursor:default}',
    '#rcam-root.rc-drawn .rc-orient{display:none}',
    '#rcam-root .rc-prof{position:absolute;inset:0}',
    '#rcam-root .rc-tb .rc-pfread{flex-basis:100%;display:flex;flex-direction:column;align-items:center;gap:2px;pointer-events:none;font-size:12.5px;text-align:center;padding-top:2px}',
    '#rcam-root .rc-pfread span{color:var(--rc-muted);font-size:11.5px}',
    '@container (max-width: 700px){#rcam-root .rc-pfread span{display:none}}',
    '@media (max-width:1300px){#rcam-root .rc-filebox{gap:8px}#rcam-root .rc-filebox .rc-btn{padding-left:11px;padding-right:11px}}',
    '#rcam-root .rc-prof[hidden]{display:none}',
    // Split: the drawing and the 3D view together, either side of a bar that's dragged (--rc-at: where it is)
    '#rcam-root .rc-splitbar{display:none;position:absolute;z-index:1;background:var(--rc-line);touch-action:none;outline:none;align-items:center;justify-content:center}',
    '#rcam-root .rc-split .rc-splitbar{display:flex}',
    '#rcam-root .rc-splitbar:hover,#rcam-root .rc-splitbar:focus-visible{background:var(--rc-accent)}',
    '#rcam-root .rc-splitbar button{flex:none;width:30px;height:22px;padding:0;border:1px solid var(--rc-line);border-radius:7px;background:var(--rc-surface);color:var(--rc-text);cursor:pointer;opacity:1;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 4px rgba(0,0,0,.18)}',
    '#rcam-root .rc-splitbar button[hidden]{display:none}',
    '#rcam-root .rc-splitbar button:hover{border-color:var(--rc-accent);color:var(--rc-accent)}',
    '#rcam-root .rc-rows .rc-splitbar{left:0;right:0;top:calc(var(--rc-at) - 3px);height:6px;cursor:row-resize}',
    '#rcam-root .rc-rows .rc-prof{bottom:calc(100% - var(--rc-at) + 3px)}#rcam-root .rc-rows .rc-3d{top:calc(var(--rc-at) + 3px)}',
    '#rcam-root .rc-cols .rc-splitbar{top:0;bottom:0;left:calc(var(--rc-at) - 3px);width:6px;cursor:col-resize}',
    '#rcam-root .rc-cols .rc-prof{right:calc(100% - var(--rc-at) + 3px)}#rcam-root .rc-cols .rc-3d{left:calc(var(--rc-at) + 3px)}',
    '#rcam-root .rc-cols .rc-tb.rc-profonly{right:calc(100% - var(--rc-at) + 10px)}',
    '#rcam-root .rc-split .rc-pfread span{display:none}',
    '#rcam-root .rc-pfsvg{position:absolute;inset:0;width:100%;height:100%;outline:none;touch-action:none;user-select:none;-webkit-user-select:none;cursor:crosshair}',
    '#rcam-root .rc-pf-grid{fill:none;stroke:var(--rc-line);stroke-width:1;opacity:.55}',
    '#rcam-root .rc-pf-stock{fill:none;stroke:var(--rc-muted);stroke-width:1.2;stroke-dasharray:7 5}',
    '#rcam-root .rc-pf-tenon{fill:color-mix(in srgb,' + TENON_COLOR + ' 30%,transparent);stroke:' + TENON_COLOR + ';stroke-width:1}',
    '#rcam-root .rc-pf-band{stroke:none}',
    '#rcam-root .rc-pf-left{fill:#e5484d;fill-opacity:.88;stroke:#e5484d;stroke-width:1}',
    '#rcam-root .rc-pf-sil{fill:#b28d63;stroke:var(--rc-text);stroke-width:1;stroke-linejoin:round}',
    '#rcam-root .rc-pf-edge{fill:none;stroke:#4c3c2a;stroke-width:1.4;stroke-linejoin:round;opacity:.8}',
    '#rcam-root .rc-pf-hl{fill:color-mix(in srgb,var(--rc-accent) 22%,transparent);stroke:var(--rc-accent);stroke-width:1;stroke-dasharray:3 3}',
    '#rcam-root .rc-pf-axis{fill:none;stroke:var(--rc-text);stroke-width:1;stroke-dasharray:14 4 2 4;opacity:.7}',
    '#rcam-root .rc-pf-top{fill:none;stroke:var(--rc-text);stroke-width:2;stroke-linejoin:round}',
    '#rcam-root .rc-pf-bot{fill:none;stroke:var(--rc-text);stroke-width:1;opacity:.45}',
    '#rcam-root .rc-pf-drop{fill:none;stroke:var(--rc-muted);stroke-width:1;stroke-dasharray:2 3;opacity:.7}',
    '#rcam-root .rc-pf-base{fill:none;stroke:var(--rc-muted);stroke-width:1}',
    '#rcam-root .rc-pf-sel{fill:none;stroke:var(--rc-accent);stroke-width:1.3}',
    '#rcam-root .rc-pf-arr{fill:var(--rc-accent);stroke:none}',
    '#rcam-root .rc-pf-ring{fill:none;stroke:var(--rc-accent);stroke-width:2}',
    '#rcam-root .rc-pf-pt{fill:var(--rc-surface);stroke:var(--rc-text);stroke-width:1.8;cursor:grab}',
    '#rcam-root .rc-pf-hline{fill:none;stroke:var(--rc-accent);stroke-width:1.5}',
    '#rcam-root .rc-pf-grip{fill:var(--rc-accent);stroke:var(--rc-surface);stroke-width:1.8;cursor:grab}',
    '#rcam-root .rc-pf-tool{fill:color-mix(in srgb,var(--rc-accent) 22%,transparent);stroke:var(--rc-accent);stroke-width:1.2;pointer-events:none}',
    '#rcam-root .rc-pf-hair{fill:none;stroke:var(--rc-accent);stroke-width:1;stroke-dasharray:3 3;pointer-events:none}',
    '#rcam-root .rc-pf-t{font-size:11.5px;fill:var(--rc-text);text-anchor:middle;pointer-events:none;paint-order:stroke;stroke:var(--rc-surface2);stroke-width:3px;stroke-linejoin:round}',
    '#rcam-root .rc-pf-t.m{fill:var(--rc-muted)}#rcam-root .rc-pf-t.b{font-size:12.5px;font-weight:600}#rcam-root .rc-pf-t.e{text-anchor:end}#rcam-root .rc-pf-t.s{text-anchor:start}',
    '#rcam-root .rc-pfpill{position:absolute;transform:translate(-50%,-50%);display:flex;align-items:center;gap:4px;padding:2px 7px 2px 8px;border:1.5px solid var(--rc-accent);border-radius:8px;background:var(--rc-surface);font-size:12px;font-weight:600;color:var(--rc-accent);box-shadow:0 2px 8px rgba(0,0,0,.18);z-index:1}',
    '#rcam-root .rc-pfpill[hidden]{display:none}',
    '#rcam-root .rc-pfpill input{width:62px;border:0;background:none;color:var(--rc-text);font:inherit;font-weight:600;text-align:right;padding:3px 0;outline:none}',
    '#rcam-root .rc-view{flex:1;min-height:260px;position:relative;border-radius:12px;background:var(--rc-surface2);overflow:hidden;container-type:inline-size}',
    '#rcam-root canvas{position:absolute;inset:0;width:100%;height:100%}',
    '#rcam-root .rc-3d{position:absolute;inset:0}',
    '#rcam-root .rc-tb,#rcam-root .rc-bb{position:absolute;left:10px;right:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;pointer-events:none;z-index:2}',
    '#rcam-root .rc-tb{top:10px}#rcam-root .rc-bb{bottom:10px}',
    '#rcam-root .rc-tb>*,#rcam-root .rc-bb>*{pointer-events:auto}',
    '#rcam-root .rc-spacer{flex:1;pointer-events:none!important}',
    '#rcam-root .rc-seg{display:inline-flex;align-items:stretch;background:var(--rc-surface);border:1px solid var(--rc-line);border-radius:9px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.14)}',
    '#rcam-root .rc-seg button{border:0;border-radius:0;background:none;color:var(--rc-text);font:inherit;font-weight:600;padding:6px 11px;cursor:pointer;white-space:nowrap;opacity:1}',
    '#rcam-root .rc-seg button+button{border-left:1px solid var(--rc-line)}',
    '#rcam-root .rc-seg button:hover:not(:disabled){background:var(--rc-surface2)}',
    '#rcam-root .rc-seg button.on{background:var(--rc-accent);color:#fff}',
    '#rcam-root .rc-seg button:disabled{opacity:.4;cursor:default}',
    '#rcam-root .rc-seg .rc-lab{padding:6px 4px 6px 11px;color:var(--rc-muted);font-size:12px;align-self:center;white-space:nowrap}',
    '#rcam-root .rc-seg select{border:0;border-radius:0;width:auto;font-weight:600;padding:5px 8px}',
    '#rcam-root .rc-seg input[type=range]{width:150px;margin:0 8px;accent-color:var(--rc-accent);align-self:center}',
    // operation pills, styled like G-code Explorer's categories
    '#rcam-root .rc-ops{display:inline-flex;gap:6px;background:var(--rc-surface);border:1px solid var(--rc-line);border-radius:10px;padding:4px;box-shadow:0 1px 4px rgba(0,0,0,.14)}',
    '#rcam-root .rc-op{display:flex;align-items:center;gap:7px;padding:5px 9px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--rc-muted);font:inherit;font-weight:500;cursor:pointer;opacity:1}',
    '#rcam-root .rc-op:hover{background:var(--rc-surface2);color:var(--rc-text)}',
    '#rcam-root .rc-op .rc-dot{width:9px;height:9px;border-radius:50%}',
    '#rcam-root .rc-shows{display:inline-flex;gap:6px;background:var(--rc-surface);border:1px solid var(--rc-line);border-radius:10px;padding:4px;box-shadow:0 1px 4px rgba(0,0,0,.14)}',
    '#rcam-root .rc-shows .rc-op:not(.on) .rc-dot{background:transparent!important;box-shadow:inset 0 0 0 1.5px var(--opc)}',
    '#rcam-root .rc-op.on{background:color-mix(in srgb,var(--opc) 16%,transparent);border-color:color-mix(in srgb,var(--opc) 55%,transparent);color:var(--rc-text);font-weight:650}',
    // simulation
    '#rcam-root .rc-simbar{display:flex;align-items:center;gap:8px;background:var(--rc-surface);border:1px solid var(--rc-line);border-radius:10px;padding:4px 8px;box-shadow:0 1px 4px rgba(0,0,0,.14);flex:1000 1 440px;min-width:280px}',
    // the timeline: the slider over a strip with one coloured piece per pass
    '#rcam-root .rc-simtrack{flex:1;min-width:80px;display:flex;flex-direction:column;gap:1px;padding:2px 0}',
    '#rcam-root .rc-simbar .rc-simtrack input[type=range]{flex:none;width:100%;margin:0}',
    '#rcam-root .rc-simtrack.rc-busy input[type=range]{cursor:progress}',
    '#rcam-root .rc-simpasses{position:relative;height:9px;margin:0 8px}',
    '#rcam-root .rc-simpass{position:absolute;top:2px;bottom:2px;border-radius:2px;cursor:pointer;opacity:.55;box-shadow:inset -1px 0 0 var(--rc-surface)}',
    '#rcam-root .rc-simpass:hover{opacity:.85;top:0;bottom:0}',
    '#rcam-root .rc-simpass.on{opacity:1;top:0;bottom:0}',
    '#rcam-root .rc-simstop{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--rc-muted);white-space:nowrap;cursor:pointer}',
    '#rcam-root .rc-simstop input{width:auto;margin:0;accent-color:var(--rc-accent)}',
    '#rcam-root .rc-simmark{position:absolute;top:-2px;bottom:-2px;width:4px;margin-left:-2px;background:#ef4444;border-radius:2px;z-index:2;cursor:pointer;box-shadow:0 0 0 1px var(--rc-surface)}',
    '#rcam-root .rc-simmark.rc-span{margin-left:0;min-width:4px;background:color-mix(in srgb,#ef4444 45%,transparent);box-shadow:inset 0 0 0 1px #ef4444}',
    '#rcam-root .rc-simmark:hover{background:#b91c1c}',
    '#rcam-root .rc-simlag{position:absolute;top:0;bottom:0;z-index:1;pointer-events:none;border-radius:2px;background:repeating-linear-gradient(-45deg,rgba(255,255,255,.55) 0 3px,transparent 3px 6px);animation:rc-lag .6s linear infinite;background-size:8.5px 8.5px}',
    '@keyframes rc-lag{to{background-position:8.5px 0}}',
    '#rcam-root .rc-simbusy{font-size:12px;color:var(--rc-accent);white-space:nowrap;display:inline-flex;align-items:center;gap:5px}',
    '#rcam-root .rc-simbusy::before{content:"";width:10px;height:10px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:rc-spin .7s linear infinite}',
    '@keyframes rc-spin{to{transform:rotate(360deg)}}',
    '#rcam-root .rc-simbusy[hidden]{display:none}',
    '#rcam-root .rc-simbar button{border:1px solid var(--rc-line);border-radius:7px;background:var(--rc-surface2);color:var(--rc-text);font:inherit;font-weight:700;padding:4px 10px;cursor:pointer;opacity:1;min-width:34px}',
    '#rcam-root .rc-simbar button:hover{border-color:var(--rc-accent)}',
    '#rcam-root .rc-simbar input[type=range]{flex:1;min-width:80px;accent-color:var(--rc-accent)}',
    '#rcam-root .rc-simbar select{width:auto;min-width:70px;flex:none;padding:3px 6px}',
    '#rcam-root .rc-simtime{font-variant-numeric:tabular-nums;color:var(--rc-muted);font-size:12px;white-space:nowrap}',
    '#rcam-root .rc-simline{background:var(--rc-surface);border:1px solid var(--rc-line);border-radius:8px;padding:5px 10px;font:12px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--rc-text);box-shadow:0 1px 4px rgba(0,0,0,.14);max-width:min(640px,70%);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#rcam-root .rc-simline b{font-family:system-ui,sans-serif;margin-right:6px}',
    '#rcam-root .rc-sima{font-weight:700;margin-right:10px;padding-right:10px;border-right:1px solid var(--rc-line)}',
    '#rcam-root .rc-sima i{font-style:normal;font-weight:400;color:var(--rc-muted)}',
    '#rcam-root .rc-legend{display:flex;gap:10px;background:var(--rc-surface);border:1px solid var(--rc-line);border-radius:8px;padding:5px 10px;font-size:12px;color:var(--rc-muted);box-shadow:0 1px 4px rgba(0,0,0,.14)}',
    '#rcam-root .rc-legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}',
    '#rcam-root .rc-simmsg{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:var(--rc-surface);border:1px solid var(--rc-line);border-radius:10px;padding:12px 18px;box-shadow:0 2px 10px rgba(0,0,0,.2);z-index:3}',
    '#rcam-root .rc-op .rc-off{font-size:11px;color:var(--rc-muted);font-weight:500}',
    '@container (max-width: 780px){#rcam-root .rc-seg .rc-lab{display:none}#rcam-root .rc-seg button{padding:5px 8px}#rcam-root .rc-seg input[type=range]{width:90px}#rcam-root .rc-seg .rc-aval{display:inline!important}#rcam-root .rc-tb,#rcam-root .rc-bb{gap:5px;left:6px;right:6px}#rcam-root .rc-tb{top:6px}#rcam-root .rc-bb{bottom:6px}}',
    // messages, stats, footer
    '#rcam-root .rc-msgs:empty{display:none}',
    '#rcam-root .rc-msgs{max-height:30%;overflow-y:auto;flex:none}',
    '#rcam-root .rc-msg{padding:8px 11px;border-radius:9px;margin-bottom:6px;font-size:12.5px;display:flex;gap:8px;align-items:center}',
    '#rcam-root .rc-msg b{flex:none}',
    '#rcam-root .rc-xat{text-decoration:underline dotted;text-underline-offset:3px;cursor:help;border-radius:3px;white-space:nowrap}',
    '#rcam-root .rc-xat:hover{background:color-mix(in srgb,var(--rc-accent) 22%,transparent);text-decoration-style:solid}',
    '#rcam-root .rc-err{background:rgba(220,60,60,.14);border-left:3px solid #d64545}',
    '#rcam-root .rc-warn{background:rgba(230,160,30,.15);border-left:3px solid #d99a1e}',
    '#rcam-root .rc-ok{background:color-mix(in srgb,var(--rc-accent) 14%,transparent);border-left:3px solid var(--rc-accent)}',
    '#rcam-root .rc-msg .rc-btn{padding:4px 11px;margin-left:auto;flex:none}',
    '#rcam-root .rc-stats{display:flex;gap:22px;flex-wrap:wrap;color:var(--rc-muted);font-size:12px;flex:none}',
    '#rcam-root .rc-stats:empty{display:none}',
    '#rcam-root .rc-stats b{color:var(--rc-text);font-size:14px;display:block}',
    '#rcam-root .rc-foot{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 18px;border-top:1px solid var(--rc-border);background:var(--rc-surface2)}',
    '#rcam-root .rc-prog{flex:1;min-width:120px;max-width:340px;height:8px;gap:3px;display:none}',
    '#rcam-root .rc-prog i{display:block;flex:1;height:100%;background:var(--rc-surface);border-radius:4px;overflow:hidden}',
    '#rcam-root .rc-prog i b{display:block;height:100%;width:0;background:var(--rc-accent);opacity:.75;transition:width .15s}',
    '#rcam-root .rc-prog i.rc-now b{opacity:1}',
    '#rcam-root .rc-status{color:var(--rc-muted);font-size:12.5px}',
    // the checks: below the view (portrait, narrow windows); a column right of it on wide
    // landscape screens, which shuts to a strip; notices float over the view there
    '#rcam-root .rc-notes{display:contents}',
    '#rcam-root .rc-noteshead{display:none}',
    '#rcam-root .rc-toasts{position:absolute;top:58px;right:12px;width:min(380px,calc(100% - 24px));z-index:3;pointer-events:none}',
    '#rcam-root .rc-toasts:empty{display:none}',
    '#rcam-root .rc-toasts .rc-msg{margin:0;box-shadow:0 6px 18px rgba(0,0,0,.22)}',
    '#rcam-root .rc-toasts .rc-ok{background:color-mix(in srgb,var(--rc-accent) 16%,var(--rc-surface))}',
    '#rcam-root .rc-toasts .rc-warn{background:color-mix(in srgb,#e6a01e 18%,var(--rc-surface))}',
    '#rcam-root .rc-toasts .rc-err{background:color-mix(in srgb,#dc3c3c 16%,var(--rc-surface))}',
    '#rcam-root .rc-nb{font-style:normal;font-size:11.5px;font-weight:700;min-width:20px;padding:1px 6px;border-radius:10px;text-align:center;line-height:16px}',
    '#rcam-root .rc-nb-err{background:#d64545;color:#fff}#rcam-root .rc-nb-warn{background:#d99a1e;color:#1e1406}#rcam-root .rc-nb-ok{background:color-mix(in srgb,var(--rc-accent) 30%,transparent);color:var(--rc-text)}',
    '@media (orientation:landscape) and (min-width:1200px){' +
      '#rcam-root .rc-main{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-rows:minmax(0,1fr) auto;column-gap:12px;row-gap:10px}' +
      '#rcam-root .rc-view{grid-column:1;grid-row:1}#rcam-root .rc-stats{grid-column:1;grid-row:2}' +
      '#rcam-root .rc-notes{display:flex;flex-direction:column;grid-column:2;grid-row:1/span 2;width:clamp(260px,22vw,360px);min-height:0;border:1px solid var(--rc-border);border-radius:12px;background:var(--rc-surface2);overflow:hidden}' +
      '#rcam-root .rc-notes.rc-none{display:none}#rcam-root .rc-main.rc-nonotes{grid-template-columns:minmax(0,1fr)}' +
      '#rcam-root .rc-noteshead{display:flex;align-items:center;gap:6px;flex:none;width:100%;padding:9px 12px;border:0;border-bottom:1px solid var(--rc-border);background:none;color:var(--rc-text);font:inherit;font-weight:650;text-align:left;cursor:pointer}' +
      '#rcam-root .rc-noteshead:hover{background:color-mix(in srgb,var(--rc-text) 5%,transparent)}' +
      '#rcam-root .rc-notestitle{margin-right:auto}#rcam-root .rc-nchev{color:var(--rc-muted);font-size:15px;line-height:1;margin-left:4px}' +
      '#rcam-root .rc-notes .rc-msgs{max-height:none;flex:1;min-height:0;overflow-y:auto;padding:8px}' +
      '#rcam-root .rc-notes .rc-msg{flex-wrap:wrap;align-items:flex-start;row-gap:6px}' +
      '#rcam-root .rc-notes .rc-msg>span{flex:1 1 170px;min-width:0}' +
      '#rcam-root .rc-notes .rc-msg .rc-btn{margin-left:0}' +
      '#rcam-root .rc-notes.rc-shut{width:44px}' +
      '#rcam-root .rc-notes.rc-shut .rc-noteshead{flex-direction:column;justify-content:flex-start;height:100%;padding:10px 0;gap:8px;border-bottom:0}' +
      '#rcam-root .rc-notes.rc-shut .rc-notestitle{writing-mode:vertical-rl;transform:rotate(180deg);margin:0}' +
      '#rcam-root .rc-notes.rc-shut .rc-nchev{order:-1;margin:0}' +
      '#rcam-root .rc-notes.rc-shut .rc-msgs{display:none}' +
    '}',
    '@media (max-width:1100px){#rcam-root .rc-side{width:290px}#rcam-root .rc-filebox .rc-meta{display:none}#rcam-root .rc-filebox{margin-left:6px}}',
    '@media (max-height:640px){#rcam-root .rc-head{padding:8px 14px}#rcam-root .rc-body{padding:8px 12px}#rcam-root .rc-foot{padding:8px 14px}#rcam-root .rc-logo{width:30px;height:30px}}'
  ].join('\n');

  // A press that starts inside the dialog and ends outside fires its click on the
  // backdrop, and ncSender closes the dialog on any backdrop click. Only let a click
  // through when the press also started on the backdrop.
  if (!RC.guarded) {
    RC.guarded = true;
    var downOnBackdrop = false;
    var isBackdrop = function (el) { return !!(el && el.classList && el.classList.contains('plugin-dialog-backdrop')); };
    window.addEventListener('pointerdown', function (e) { downOnBackdrop = isBackdrop(e.target); }, true);
    window.addEventListener('mousedown', function (e) { downOnBackdrop = isBackdrop(e.target); }, true);
    window.addEventListener('click', function (e) {
      if (isBackdrop(e.target) && document.getElementById('rcam-root') && !downOnBackdrop) { e.stopPropagation(); e.preventDefault(); }
    }, true);
  }

  // ---------------------------------------------------------------- app
  RC.mount = function (root, host) {
    var core = window.RotaryCamCore;
    var OPC = (window.RotaryCamViewer && window.RotaryCamViewer.OP_COLORS) || { corners: '#a78bfa', rough: '#f59e0b', finish: '#38bdf8', finish2: '#2dd4bf', index: '#facc15', thread: '#fb7185', parting: '#f472b6' };
    // Same page, dialog opened again: carry on exactly where we were
    var S = RC.session && RC.session.build === BUILD ? RC.session.S : null;
    var resumed = !!S;
    if (!S) {
      var saved = (host.initial && host.initial.job) || null;
      S = {
        job: core.prepareJob(migrate(core.deepMerge(core.DEFAULTS, saved || {}), saved)),
        units: 'mm', mach: 'mm', tools: [], numbering: 'slot', fw: {}, fwFields: {},
        fileName: '', raw: null, mesh: null, sil: null, plan: null, maps: null, program: null, resultKey: null,
        problems: [], warnings: [], toast: null, busy: '', cancel: false,
        indexLeft: null,
        ui: { tab: '3d', op: 'finish', a: 0, idxSel: -1, cam: null, side: 'part', open: { part: true }, scrolls: {} }
      };
      RC.session = { build: BUILD, S: S };
    }
    // the job on another computer (see noteSession): which of ncSender's this browser has
    RC.sync = RC.sync || { id: null, at: 0, dirty: false, out: null, known: null, busy: false, pulling: false };
    if (!(S.busy && RC.pool)) S.busy = '';
    // the checks column (wide landscape): open or shut, remembered in this browser
    // the strategy open for editing (the side panel's tab is S.ui.side)
    if (S.ui.strat === undefined) S.ui.strat = null;
    if (!S.ui.notes) { try { S.ui.notes = localStorage.getItem('rcam.notes') === 'shut' ? 'shut' : 'open'; } catch (e) { S.ui.notes = 'open'; } }
    var LAND = window.matchMedia ? window.matchMedia('(orientation: landscape) and (min-width: 1200px)') : null;   // a calculation started before closing carries on
    function migrate(job, saved, project) {
      // settings saved before stock shapes existed only had a radius
      if (saved && !saved.stock && saved.stock_radius) job.stock = { shape: 'round', dia: 2 * saved.stock_radius, width: 2 * saved.stock_radius, height: 2 * saved.stock_radius };
      if (core.migrateRig) core.migrateRig(job, saved);
      // Part starts at X now includes the chuck end tenon: older settings keep the part where it was
      if (core.migrateStart) core.migrateStart(core.prepareJob(job), saved);
      // a project keeps what it was made with; this machine's settings get the new default
      if (!project && core.migrateIndex) core.migrateIndex(job, saved);
      // 0.13.0: setups; older jobs become one setup of the operations they had on
      if (core.migrateSetups) core.migrateSetups(job, saved);
      return job;
    }
    // The units shown (S.units for lengths, SHOWN.feed for feeds) and the machine's own (S.mach:
    // ncSender's setting, which the program and the controller go by). What's picked is kept in this browser.
    var UP = null, SW = window.NcUnitSwitch;
    try { UP = JSON.parse(localStorage.getItem('rcam.units') || 'null'); } catch (e) {}
    if (!UP || typeof UP !== 'object') UP = {};
    function takeUnits() {
      var inch = S.mach === 'in';
      S.units = SHOWN.len = SW.length.unitOf(UP.len, inch).id;
      SHOWN.feed = SW.speed.unitOf(UP.feed, inch).id;
    }
    takeUnits();
    var U = function () { return S.units; };
    var MM_NAME = { 'in': 'inches', mm: 'millimetres' };
    // the unit beside a field: a button for a length or a feed. Tab goes from field to field, past
    // them; the header's is there for the keyboard.
    function unitBtn(q) {
      if (q === 'feed') return noTab(SW.button({ unit: SHOWN.feed, kind: 'speed', tip: SW.tip(SW.speed.UNITS, SHOWN.feed, 'Feeds') }));
      return noTab(SW.button({ unit: unitLabel(q, U()), kind: 'length', tip: SW.tip(SW.length.UNITS, U(), 'Lengths') }));
    }
    function noTab(html) { return html.replace('<button ', '<button tabindex="-1" '); }
    function unitHtml(q) { return q === 'len' || q === 'feed' || q === 'pitch' ? unitBtn(q) : esc(unitLabel(q, U())); }
    // A message written in other units than the ones shown (the calculation writes in the
    // machine's): its lengths in the ones shown. Only once units have been switched here, so a
    // machine that never does keeps its messages word for word. Fractions (a 1/4\u2033 tool) stay.
    var LEN_IN = /(^|[^\d.\/])(\d+(?:\.\d+)?)(?:( ?[\u00d7\u2013] ?)(\d+(?:\.\d+)?))?(\u2033| mm(?![\w\/\u00b2\u00b3]))/g;
    function said(text) {
      if (!UP.used) return text;
      var inch = U() === 'in';
      return String(text).replace(LEN_IN, function (all, pre, a, x, b, unit) {
        if ((unit === '\u2033') === inch) return all;
        var mm = inch ? 1 : 25.4;
        return pre + (x ? L(a * mm).replace(/( mm|\u2033)$/, '') + x + L(b * mm) : L(a * mm));
      });
    }
    // A tap on a unit: a length's changes every length, a feed's every feed, and the one in the
    // header both. Only what's shown changes, so the toolpaths and the program stay.
    function switchUnits(kind, scope) {
      if (PR && PR.busy) return;
      settleFocus();
      var inch = S.mach === 'in', pick = {};
      if (kind === 'length') pick.len = SW.length.next(U(), inch);
      else pick.feed = SW.speed.next(SHOWN.feed, inch);
      if (scope === 'all') pick.feed = SW.speed.ownId(pick.len === 'in');
      if (pick.len) { if (pick.len === S.mach) delete UP.len; else UP.len = pick.len; }
      if (pick.feed) { if (pick.feed === SW.speed.ownId(inch)) delete UP.feed; else UP.feed = pick.feed; }
      UP.used = true;
      try { localStorage.setItem('rcam.units', JSON.stringify(UP)); } catch (e) {}
      takeUnits();
      S.problems = S.problems.map(said);
      if (S.toast) S.toast.text = said(S.toast.text);
      if (RC.sim && RC.sim.marks) { RC.sim.marks.forEach(function (m) { m.texts = m.texts.map(said); }); RC.sim.passRoot = null; if (S.ui.tab === 'sim') simShow(true); }
      renderForm();
      refresh(true);
      draw();
      if (shapeOn()) { syncShapeInputs(true); drawProfile(); }
      if (PR) { PR.jog = U() === 'in' ? 2.54 : 1; PR.msg = said(PR.msg || ''); PR.el.innerHTML = ''; probeRender(); }
    }
    // Enter, the arrows and leaving a field read a feed as in/min or mm/min (ncsender-unit-input's
    // two): one typed with its unit is put in the speed shown before that
    function bareFeed(e) {
      var el = e.target;
      if (!el || !el.getAttribute || el.getAttribute('data-unit') !== 'feed') return;
      if (e.type === 'keydown' && !/^(Enter|ArrowUp|ArrowDown)$/.test(e.key)) return;
      var t = String(el.value).trim(), n = typedNum(el, 'feed', U());
      if (t === '' || !isFinite(n) || String(n) === t) return;
      el.value = n;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    root.addEventListener('keydown', bareFeed, true);
    root.addEventListener('blur', bareFeed, true);
    SW.onTap(root, function (kind, scope, b) {
      // the keyboard stays on the button (the form is drawn again)
      var kbd = document.activeElement === b, box = b.closest('.rc-in,.rc-pin'), inp = box && box.querySelector('input'), id = inp && inp.id;
      switchUnits(kind, scope);
      if (!kbd) return;
      var again = id ? document.getElementById(id) : null, nb = again ? again.parentNode.querySelector('.nc-unit-switch') : scope === 'all' ? $('.rc-units .nc-unit-switch') : null;
      if (nb) nb.focus({ preventScroll: true });
    });
    function L(vmm, d) { var q = qd('len', U()); return fmt(vmm / q[1], d === undefined ? (U() === 'in' ? 3 : 2) : d) + (U() === 'in' ? '″' : ' ' + q[0]); }
    function Ls(vmm) { return (vmm < 0 ? '\u2212' : '+') + L(Math.abs(vmm), U() === 'in' ? 4 : 3); }

    root.innerHTML = '<style>' + CSS + '</style>' +
      '<header class="rc-head">' +
      '  <img class="rc-logo" alt="" src="' + esc(host.file('icon.png')) + '">' +
      '  <div class="rc-brand"><div class="rc-eyebrow">Plugin</div><div class="rc-title">Rotary CAM<button class="rc-beta" type="button" title="Beta software: read the fine print">beta</button></div>' +
      '    <div class="rc-verrow"><span class="rc-version" title="Rotary CAM version">v' + esc(core.VERSION) + '</span>' +
      '      <button class="rc-update" type="button" hidden title="A newer Rotary CAM is out"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12l7 7 7-7"/></svg></button>' +
      '      <a class="rc-manual" href="' + MANUAL_URL + '" target="_blank" rel="noopener" title="The manual: setting up the controller and the rotary, and what to check before the first carve (opens in a new tab)">Manual</a></div>' +
      '    <div class="rc-updpop" hidden></div></div>' +
      '  <div class="rc-filebox" title="Drop a .stl, .step, .stp or .rcam file here">' +
      '    <button class="rc-btn rc-open" type="button" title="Open an STL or STEP part, or a Rotary CAM project (.rcam). You can also drop the file here.">Open…</button>' +
      '    <button class="rc-btn rc-newshape" type="button" aria-haspopup="true" aria-expanded="false" title="Draw a turned shape here instead of opening a file: a dowel, a taper, a spindle, a handle. You set its outline in the Profile view, with every size typed or dragged.">New shape ▾</button><div class="rc-shapepop" hidden></div>' +
      '    <div class="rc-namebox"><div class="rc-name">No part loaded</div><div class="rc-meta">Drop a .stl, .step, .stp or .rcam file here.</div></div>' +
      '    <input class="rc-openfile" type="file" accept=".stl,.step,.stp,.rcam" hidden><input class="rc-modelfile" type="file" accept=".stl,.step,.stp" hidden>' +
      '  </div>' +
      '  <button class="rc-stockbox" type="button" title="Stock & rotary: the stock you\u2019ve set, the least the part needs, and how much room Z has above the rotary axis. Click to open its settings."><span class="rc-sb1"></span><span class="rc-sb2"></span></button>' +
      '  <span class="rc-units"></span>' +
      '  <button class="rc-btn rc-close" type="button" title="Close Rotary CAM. Your part, settings and toolpaths are kept for next time."><span style="font-size:15px;line-height:1">✕</span> Close</button>' +
      '</header>' +
      '<div class="rc-body">' +
      '  <aside class="rc-side"></aside>' +
      '  <main class="rc-main">' +
      '    <div class="rc-view">' +
      '      <div class="rc-3d"></div><canvas class="rc-2d" hidden></canvas>' +
      '      <div class="rc-prof" hidden><svg class="rc-pfsvg" tabindex="0" role="img" aria-label="The shape\u2019s outline seen from the side. Drag a point, or move the chosen one with the arrow keys."></svg>' +
      '        <label class="rc-pfpill rc-pfx" title="How far along the part the chosen point is, from its chuck end"><span>X</span><input data-shape="x" data-sel data-q="len" ' + numAttrs('len', 0.01) + ' aria-label="The chosen point: X along the part"></label>' +
      '        <label class="rc-pfpill rc-pfr" title="How far the chosen point is from the rotary axis (or the diameter there)"><span class="rc-pfrl">R</span><input data-shape="r" data-sel data-q="len" ' + numAttrs('len', 0.01) + ' aria-label="The chosen point: distance from the axis"></label></div>' +
      '      <div class="rc-splitbar" role="separator" tabindex="0" aria-label="Between the Profile and the 3D view" title="Drag to give one view more room. Double-click: half each."><button type="button"></button></div>' +
      '      <div class="rc-toasts" aria-live="polite"></div>' +
      '      <div class="rc-tb rc-profonly" style="display:none">' +
      '        <div class="rc-seg" title="Show each point\u2019s size as its distance from the rotary axis, or as the diameter there"><button type="button" data-pf="r">From the axis</button><button type="button" data-pf="d">Diameter</button></div>' +
      '        <div class="rc-seg"><button type="button" data-pf="all" title="Show every point\u2019s sizes on the drawing, or only the chosen point\u2019s">Sizes on every point</button><button type="button" data-pf="snap" title="Dragged points land on round sizes. Sizes you type are kept as typed.">Snap</button></div>' +
      '        <div class="rc-seg"><span class="rc-lab rc-ptlab">Point</span><button type="button" data-pf="smooth" title="The outline curves through this point">Smooth</button><button type="button" data-pf="sharp" title="The outline turns a corner at this point. Between two sharp points it\u2019s a straight line.">Sharp corner</button><button type="button" data-pf="handles" title="Advanced: give this point two handles. They set which way the outline leaves the point and how far it holds that way. Smooth and Sharp work that out for you.">Handles</button><button type="button" data-pf="line" style="display:none" title="On: the two handles stay in one line, so the outline runs smoothly through the point. Off: each handle moves on its own, which makes a corner.">In line</button><button type="button" data-pf="del" title="Remove this point (Delete on the drawing)">Remove</button></div>' +
      '        <div class="rc-seg"><button type="button" data-pf="flip" title="Swap which end of the shape goes in the chuck">⇄ Flip ends</button><button type="button" data-pf="undo" title="Take back the last change to the shape (Ctrl+Z on the drawing)">↶ Undo</button><button type="button" data-pf="fit" title="Show the whole shape again (0 on the drawing). Scroll to zoom in where the pointer is; drag the background to move the drawing.">Fit</button></div>' +
      '        <div class="rc-pfread"><b></b><span>Drag a point or type its sizes · double-click the outline to add one, a point for smooth or sharp · scroll to zoom</span></div>' +
      '      </div>' +
      '      <div class="rc-tb rc-3donly rc-placing">' +
      '        <div class="rc-seg rc-axis rc-orient" title="Which model axis lies along the rotary"><span class="rc-lab">Turning axis</span><button type="button" data-axis="x" title="Model X along the rotary">X</button><button type="button" data-axis="y" title="Model Y along the rotary">Y</button><button type="button" data-axis="z" title="Model Z along the rotary">Z</button></div>' +
      '        <div class="rc-seg rc-orient"><button type="button" data-act="flip" title="Swap which end goes in the chuck">⇄ Flip ends</button></div>' +
      '        <div class="rc-seg rc-orient" title="Turn the part about the rotary axis: sets what faces up at A0"><span class="rc-lab">Turn</span><button type="button" data-act="roll-" title="Turn the part 90° one way">↺ 90°</button><button type="button" data-act="roll+" title="Turn the part 90° the other way">↻ 90°</button></div>' +
      '        <div class="rc-seg rc-orient" title="What sits on the rotary centreline"><span class="rc-lab">On axis</span><select class="rc-centre">' + CENTRES.map(function (c) { return '<option value="' + c[0] + '">' + c[1] + '</option>'; }).join('') + '</select></div>' +
      '      </div>' +
      '      <div class="rc-tb rc-simonly"><div class="rc-simline">Line —</div><span class="rc-spacer"></span>' +
      '        <div class="rc-legend"><span><i style="background:#c79e6b"></i>Stock</span><span><i style="background:#e3c99e"></i>Cut</span><span><i style="background:#80a6db"></i>At the part</span><span><i style="background:#db4545"></i>Below the part</span><span class="rc-tenonkey"><i style="background:' + TENON_COLOR + '"></i>Tenon</span><span class="rc-ovkey" style="display:none"><i style="background:#facc15"></i>Left to clean</span></div></div>' +
      '      <div class="rc-simmsg rc-simonly" hidden></div>' +
      '      <div class="rc-bb">' +
      '        <div class="rc-seg rc-views rc-viewonly"><button type="button" data-view="iso" title="Fit the part, with the chuck beside it">Fit part</button><button type="button" data-view="front" title="Look straight at the front (along +Y), with Ortho on">Front</button><button type="button" data-view="top" title="Look straight down from above, with Ortho on">Top</button><button type="button" data-view="end" title="Look straight along the axis from the tailstock end, with Ortho on">End</button><button type="button" data-view="whole" title="Fit the whole rotary setup, chuck to tailstock">Fit setup</button></div>' +
      '        <div class="rc-seg rc-viewonly"><button type="button" class="rc-ortho" aria-pressed="false" title="Ortho: a flat view with no perspective. Things that line up look lined up and nothing shrinks with distance, so you can check moves against the work zero and the machine. Front, Top and End turn it on; click it to go back to perspective.">Ortho</button></div>' +
      '        <div class="rc-seg rc-3donly" title="Turns the part the way the rotary will. Click the part to bring that side to the top at A0."><span class="rc-lab">A</span><input class="rc-a" type="range" min="0" max="360" step="1" value="0"><span class="rc-lab rc-aval" style="min-width:40px;padding-right:11px">0°</span></div>' +
      '        <div class="rc-ops rc-3donly" title="Pick which strategy’s tool and toolpath to show"></div>' +
      '        <div class="rc-shows rc-viewonly"><button type="button" class="rc-op on" data-show="rotary" aria-pressed="true" style="--opc:#9aa3ad" title="Show or hide the rotary: chuck, jaws, headstock, tailstock and base"><span class="rc-dot" style="background:#9aa3ad"></span>Rotary</button>' +
      '<button type="button" class="rc-op on" data-show="zones" aria-pressed="true" style="--opc:#d64545" hidden title="Show or hide ncSender’s keep-out zones"><span class="rc-dot" style="background:#d64545"></span>Zones</button></div>' +
      '        <div class="rc-simbar rc-simonly"><button type="button" class="rc-play" title="Play / pause">▶</button><button type="button" class="rc-rewind" title="Back to the start">⏮</button>' +
      '          <div class="rc-simtrack"><input type="range" class="rc-simpos" min="0" max="10000" step="1" value="0" title="Drag to any point in the program">' +
      '            <div class="rc-simpasses" title="Where each pass starts and ends: click one to go to its start"><div class="rc-simlag" hidden></div></div></div>' +
      '          <span class="rc-simbusy" hidden title="The stock model is catching up with where you dragged to">Catching up…</span>' +
      '          <span class="rc-simtime">0:00 / 0:00</span>' +
      '          <select class="rc-simspeed" title="Playback speed">' + [1, 5, 20, 50, 100, 250, 1000].map(function (v) { return '<option value="' + v + '">' + v + '×</option>'; }).join('') + '</select>' +
      '          <label class="rc-simstop" title="While playing, pause at each problem the simulation found (the red marks on the timeline)"><input type="checkbox" class="rc-simstopbox"> Stop at problems</label></div>' +
      '        <span class="rc-spacer"></span>' +
      '        <div class="rc-seg rc-tabs"><button type="button" data-tab="prof" class="rc-proftab" hidden title="Draw the shape: its outline from the side, with every point\u2019s sizes">Profile</button><button type="button" data-tab="3d" class="on" title="3D view of the setup">3D</button><button type="button" data-tab="split" class="rc-splittab" hidden title="The Profile and the 3D view together: change the outline in one and see the part in the other">Split</button><button type="button" data-tab="sim" title="Play the G-code against a model of the stock">Simulate</button><button type="button" data-tab="2d" title="The finish surface unrolled flat, and the side profile">Unrolled</button></div>' +
      '      </div>' +
      '    </div>' +
      '    <aside class="rc-notes"><button class="rc-noteshead" type="button"></button><div class="rc-msgs"></div></aside>' +
      '    <div class="rc-stats"></div>' +
      '  </main>' +
      '</div>' +
      '<footer class="rc-foot">' +
      '  <button class="rc-btn rc-probechuck" type="button" title="Set the work zero by touching off the chuck with a probe: X0 at the jaw face, Y0 and Z0 on the rotary axis. The same for every setup.">Probe the chuck</button>' +
      '  <button class="rc-btn rc-primary rc-gen" type="button" disabled title="Calculate the toolpaths of the setup on show">Generate toolpaths</button>' +
      '  <button class="rc-btn rc-cancel" type="button" hidden>Cancel</button>' +
      '  <div class="rc-prog"></div><span class="rc-status"></span><span style="flex:1"></span>' +
      '  <div class="rc-savewrap"><button class="rc-btn rc-savemenu" type="button" disabled aria-haspopup="true" aria-expanded="false" title="Save the project, the G-code, or the part as a STEP file for a CAD program">Save ▾</button>' +
      '<div class="rc-savepop" hidden>' +
      '<button class="rc-saveproj" type="button" title="The part, every setting, the tools, and the G-code and toolpaths if they\u2019re generated. Open it again with Open\u2026"><b>Project (.rcam)…</b><span>The whole job, to open again here</span></button>' +
      '<button class="rc-save" type="button"><b>G-code to File Manager</b><span data-ready="In ncSender, in the Rotary CAM folder"></span></button>' +
      '<button class="rc-dl" type="button"><b>G-code to this computer (.nc)</b><span data-ready="A download, for a USB stick or another sender"></span></button>' +
      '<button class="rc-savethr" type="button" hidden><b>STEP file with the threads (.step)…</b><span>The part with its threads cut, to work on in a CAD program</span></button>' +
      '<button class="rc-savenut" type="button" hidden><b>STEP file to cut the nut (.step)…</b><span></span></button>' +
      '<button class="rc-savestep" type="button"><b>STEP file for CAD (.step)…</b><span>The part alone, to work on in a CAD program</span></button>' +
      '</div></div>' +
      '  <button class="rc-btn rc-load" type="button" disabled title="Load the program into ncSender and close Rotary CAM">Load into ncSender</button>' +
      '</footer>';
    var $ = function (sel) { return root.querySelector(sel); };
    root.querySelector('.rc-probechuck').addEventListener('click', function () { if (!S.busy) probeOpen(); });
    var side = $('.rc-side'), canvas = $('canvas.rc-2d'), fileInput = $('.rc-openfile'), modelInput = $('.rc-modelfile');
    var PF = RC.pf = { sel: 1, hover: null, drag: null, undo: [], hl: null, v: null, reach: null, typing: null, cam: null, peek: null };
    var viewer = null;

    var api = {
      get: function (p) { return fetch(host.base + p).then(function (r) { if (!r.ok) throw new Error(p + ': ' + r.status); return r.json(); }); },
      post: function (p, body) { return fetch(host.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    };
    function closeDialog() { saveUi(); if (saveTimer || saving) flushSave(); window.postMessage({ type: 'close-plugin-dialog' }, '*'); }
    $('.rc-close').addEventListener('click', closeDialog);

    // ---------- the fine print: on opening until it's accepted (saved with the settings, so once
    // per ncSender), and any time from the beta badge. Same words as README.md and MANUAL.md.
    var FINEPRINT = 1;                     // raise when the words change enough to ask again
    var FP = {
      title: '\u26a0\ufe0f The fine print (worth the 30 seconds)',
      intro: 'Rotary CAM is <b>beta software</b>. A hobbyist wrote it for his own machine and shares it in case it helps with yours. It writes G-code that swings a spinning cutter around a spinning part. When everything\u2019s right, that\u2019s magic. When something\u2019s wrong, it\u2019s a broken bit, a ruined part, a crashed rotary, or worse.',
      items: [
        ['You\u2019re the machinist.', 'Rotary CAM is a tool, not a supervisor. Check every program before you run it: simulate it, read the warnings, and air-cut the first one on any new setup. Check that zero is on the axis, A turns the way the plugin thinks, and nothing is in the cutter\u2019s way.'],
        ['Safety is on you.', 'Use solid workholding and eye and hearing protection, keep a hand near the E-stop, and don\u2019t leave a running machine alone.'],
        ['No warranty, none at all.', 'It\u2019s provided \u201cas is\u201d under the GNU General Public License v3 (GPL-3.0), without warranty of any kind, including that it works or suits your purpose. It has bugs; some have been found the exciting way, and some are surely still waiting.'],
        ['No liability.', 'The author and contributors aren\u2019t liable for any damage, loss or injury from using it: to your machine, tooling, stock, shop, wallet or self. Whoever presses Cycle Start owns what happens next.'],
        ['Not official.', 'It\u2019s an independent plugin, not made, endorsed or supported by ncSender, Sienci Labs or your machine\u2019s maker.']
      ],
      outro: 'By installing or using Rotary CAM, you accept all of the above. Now go make chips, carefully. \ud83d\ude42'
    };
    function finePrintDue() { return !(Number(S.job.fineprint) >= FINEPRINT); }
    function finePrint(review) {
      var old = root.querySelector('.rc-fp');
      if (old) old.remove();
      var d = document.createElement('div');
      d.className = 'rc-fp'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-labelledby', 'rc-fp-title');
      d.innerHTML = '<div class="rc-fpcard"><h2 id="rc-fp-title">' + FP.title + '</h2><p>' + FP.intro + '</p><ul>' +
        FP.items.map(function (it) { return '<li><b>' + it[0] + '</b> ' + it[1] + '</li>'; }).join('') + '</ul><p>' + FP.outro + '</p>' +
        '<p class="rc-fpman">New to Rotary CAM? <a href="' + MANUAL_URL + '" target="_blank" rel="noopener">Read the manual</a>: setting up, and what to check before the first carve.</p>' +
        '<div class="rc-fpbtns">' + (review
          ? '<button class="rc-btn rc-primary" type="button" data-fp="ok">Close</button>'
          : '<button class="rc-btn" type="button" data-fp="no" title="Close Rotary CAM without accepting. This shows again next time.">Close Rotary CAM</button>' +
            '<button class="rc-btn rc-primary" type="button" data-fp="yes">I understand \u2014 let\u2019s make chips</button>') + '</div></div>';
      root.appendChild(d);
      d.addEventListener('click', function (e) {
        var b = e.target.closest('[data-fp]');
        if (!b) { if (review && e.target === d) d.remove(); return; }
        var a = b.getAttribute('data-fp');
        d.remove();
        if (a === 'yes') { S.job.fineprint = FINEPRINT; persist(0); }
        else if (a === 'no') closeDialog();
      });
      if (review) d.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); d.remove(); } });
      var f = d.querySelector('.rc-primary');
      if (f) f.focus();
    }
    $('.rc-beta').addEventListener('click', function () { finePrint(true); });

    // ---------- settings persistence (shared by every browser on this ncSender)
    var saveTimer = null;
    // Every change is saved to ncSender as it's made (a moment's pause for typing) and when the
    // dialog closes. Other computers can have Rotary CAM open on the same ncSender, so a save
    // doesn't write this window's whole copy over theirs: it reads what's there, keeps their
    // changes to anything this window hasn't changed since it last saw it, and adds this
    // window's changes on top (three-way, setting by setting). Their changes come in here too.
    var saving = null, saveAgain = false, saveRetry = null;
    if (!S.saveBase) S.saveBase = JSON.parse(JSON.stringify((host.initial && host.initial.job) || {}));
    var same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b); };
    var plain = function (v) { return v && typeof v === 'object' && !Array.isArray(v); };
    function merge3(base, mine, theirs) {
      if (same(mine, base)) return theirs === undefined ? mine : theirs;
      if (same(theirs, base) || theirs === undefined) return mine;
      if (plain(mine) && plain(theirs)) {
        var out = {}, b = plain(base) ? base : {};
        Object.keys(mine).concat(Object.keys(theirs)).forEach(function (k) {
          if (k in out) return;
          var v = merge3(b[k], mine[k], theirs[k]);
          if (v !== undefined) out[k] = v;
        });
        return out;
      }
      return mine;           // both changed the same setting: this window's is the newer
    }
    // changes made on another computer, now in this window: say what, and drop toolpaths
    // that no longer match the settings
    function takeIn(mine, merged) {
      var what = changedLabels(mine, merged), placed = what.model;
      S.job = core.prepareJob(merge3(mine, S.job, merged));
      project();
      if (!document.body.contains(root)) return;
      var typing = side.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
      if (typing) S.formStale = true; else renderForm();
      var had = !!S.program;
      if (what.shape) shapeTaken();
      else if (placed && S.raw) { placeModel(); S.partDirty = true; }
      if (S.program && S.resultKey !== jobKey()) { invalidate(false); showPaths(); }
      syncViewer(!!(placed || what.shape));
      var list = what.labels.length ? what.labels.slice(0, 4).join(', ') + (what.labels.length > 4 ? ' and ' + (what.labels.length - 4) + ' more' : '') : 'settings';
      if (had && !S.program) S.toast = S.dropNote = { kind: 'warn', text: 'Settings were changed on another computer (' + list + '), so the toolpaths no longer matched them and were dropped: generate again.' };
      else if (what.labels.length) S.toast = { kind: 'ok', text: 'Picked up changes made on another computer: ' + list + '.' };
      refresh();
    }
    // the settings that differ, by their names in the side panel
    function changedLabels(a, b) {
      var labels = [], model = false, shape = false;
      (function walk(x, y, path) {
        if (same(x, y)) return;
        if (plain(x) && plain(y)) { Object.keys(x).concat(Object.keys(y)).forEach(function (k, i, all) { if (all.indexOf(k) === i) walk(x[k], y[k], path ? path + '.' + k : k); }); return; }
        if (/^model\./.test(path)) model = true;
        if (/^shape\./.test(path)) shape = true;
        var f = ALL_FIELDS.filter(function (q) { return q.k === path; })[0];
        if (!f) return;                                     // something kept behind the scenes
        var lab = typeof f.label === 'function' ? f.label(S.job) : f.label, op = path.split('.')[0];
        labels.push((OP_NAMES[op] ? OP_NAMES[op] + ' ' + lab.charAt(0).toLowerCase() + lab.slice(1) : lab));
      })(a, b, '');
      return { labels: labels, model: model, shape: shape };
    }
    var zoneTimer = null;
    function persist(delay) {
      if (S.pro) { clearTimeout(zoneTimer); zoneTimer = setTimeout(function () { if (document.body.contains(root)) syncZones(); }, 500); }
      S.savePending = true;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flushSave, delay === undefined ? 300 : delay);
    }
    function putSettings(job, keepalive) {
      return fetch(host.base + '/api/plugins/' + PLUGIN_ID + '/settings', { method: 'PUT', keepalive: !!keepalive, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job: job, session: RC.sync.out || RC.sync.known || undefined }) })
        .then(function (r) { if (!r.ok) throw new Error('ncSender said ' + r.status); });
    }
    // Sync with ncSender: read its copy, merge, and write back only when this window has
    // changed something. Run after every change, before every command, every few seconds
    // while the dialog is open and when the window comes back to the front, so a change made
    // on another computer is here before anything is generated, loaded or saved.
    function flushSave() { return syncSettings(); }
    function syncSettings() {
      clearTimeout(saveTimer); saveTimer = null;
      if (saving) { saveAgain = true; return saving; }
      clearTimeout(saveRetry);
      var mine = JSON.parse(JSON.stringify(S.job)), pulled = false;
      saving = api.get('/api/plugins/' + PLUGIN_ID + '/settings').then(function (srv) { pulled = true; return srv; }, function () { return null; }).then(function (srv) {
        var theirs = srv && srv.job ? srv.job : null;
        var merged = theirs ? merge3(S.saveBase, mine, theirs) : mine;
        // which part and toolpaths are current (the job on another computer, below): ncSender's,
        // or this computer's when it has just put its own there
        var Y = RC.sync, pub = Y.out, had = Y.id, theirJob = srv && srv.session ? srv.session : null;
        if (srv) Y.known = theirJob || Y.known || null;
        var write = !theirs || !same(merged, theirs) || (pub && !(theirJob && theirJob.id === pub.id)) ? putSettings(merged) : (pulled ? Promise.resolve() : Promise.reject(new Error('no answer')));
        return write.then(function () {
          if (pub && Y.out === pub) { Y.out = null; Y.known = pub; }
          S.saveBase = JSON.parse(JSON.stringify(merged));
          S.saveFailed = false;
          if (!saveTimer && !saveAgain) S.savePending = false;
          // someone else's changes: take them in (anything changed here meanwhile stays)
          if (!same(merged, mine)) takeIn(mine, merged);
          // (not what ncSender had before this computer put its own there)
          if (theirJob && !pub && Y.id === had) noteSession(theirJob);
        });
      }).catch(function () {
        // ncSender didn't take it: keep trying, and say so if it goes on
        S.saveFailed = true;
        saveRetry = setTimeout(flushSave, 4000);
        if (document.body.contains(root)) refresh();
      }).then(function () {
        saving = null;
        if (saveAgain) { saveAgain = false; flushSave(); }
      });
      return saving;
    }
    var pollTimer = setInterval(function () {
      if (!document.body.contains(root)) { clearInterval(pollTimer); return; }
      if (S.busy || saving || RC.__noPoll || document.visibilityState === 'hidden') return;
      syncSettings();
      pollNcSender();
    }, 4000);
    // the Tool Library and (Pro) the keep-out zones as ncSender has them now
    var polling = false;
    function pollNcSender() {
      if (polling) return;
      polling = true;
      Promise.all([api.get('/api/tools').catch(function () { return null; }), S.pro ? api.get('/api/settings').catch(function () { return null; }) : null,
        S.pro ? api.get('/api/keepout/session').catch(function () { return null; }) : null]).then(function (r) {
        if (!document.body.contains(root) || S.busy) return;
        takeLibrary(r[0]);
        // zones switched off for this session in ncSender's view: it doesn't hold a program to them
        var off = r[2] && Array.isArray(r[2].off) ? r[2].off : [];
        if (JSON.stringify(off) !== JSON.stringify(ZONES.off || [])) { ZONES.off = off; refresh(); }
        if (r[1]) { takeZones(r[1]); if (!PR && (S.ui.zonesOff || []).length) zonesBack(); return syncZones(); }
      }).then(function () { polling = false; }, function () { polling = false; });
    }
    var lastFront = 0, onFront = function () {
      if (!document.body.contains(root) || S.busy || document.visibilityState === 'hidden' || Date.now() - lastFront < 1000) return;
      lastFront = Date.now(); syncSettings(); pollNcSender();
    };
    window.addEventListener('focus', onFront);
    document.addEventListener('visibilitychange', onFront);
    // the page going away (closed, reloaded) with a save still waiting: send it as it is
    window.addEventListener('pagehide', function () { if (saveTimer || S.saveFailed) putSettings(S.job, true).catch(function () {}); });

    // ---------- the same job on another computer
    // The settings live in ncSender, so every computer has them. The part and its toolpaths
    // are kept in each browser, so until now another computer still showed the part it had
    // last. Now each change to the part or the toolpaths (a part opened, a project opened,
    // toolpaths generated) is also put in ncSender as a project file, and the settings say
    // which one is current (session: { id, name, at, size, by, key }); a computer that sees
    // an id it doesn't have takes that file in. It's kept out of sight in ncSender's G-code
    // folder: names that start with a dot aren't listed in the File Manager.
    //   This computer wins only while it has a change it hasn't put there yet (dirty), so
    // nothing depends on two computers' clocks agreeing; a part from before this was added
    // isn't put there until something changes, so an old copy can't replace a newer job.
    var SESSION_PATH = '.rotary-cam/last-job.rcam.b64', pubTimer = null;
    var clientId = (function () {
      var v = null;
      try { v = localStorage.getItem('rcam.client'); if (!v) { v = Math.random().toString(36).slice(2, 10); localStorage.setItem('rcam.client', v); } } catch (e) {}
      return v || Math.random().toString(36).slice(2, 10);
    })();
    function b64(bytes) {
      var out = '', CH = 0x8000;
      for (var i = 0; i < bytes.length; i += CH) out += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      return btoa(out);
    }
    function unb64(text) {
      var bin = atob(text), out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function keepSync() { var Y = RC.sync; store.save('sync', { id: Y.id, at: Y.at, dirty: Y.dirty }); }
    // the part or the toolpaths changed here: put them in ncSender shortly
    function touchSession() {
      var Y = RC.sync;
      Y.at = Date.now(); Y.dirty = true; keepSync();
      clearTimeout(pubTimer); pubTimer = setTimeout(publishSession, 1500);
    }
    function publishSession() {
      clearTimeout(pubTimer); pubTimer = null;
      var Y = RC.sync;
      if (!PJ || !S.raw || !Y.dirty) return;
      if (S.busy || Y.busy || Y.pulling || RC.__noSession) { pubTimer = setTimeout(publishSession, 2000); return; }
      Y.busy = true;
      var at = Y.at, key = S.program ? S.resultKey : null, name = S.fileName;
      PJ.save({
        name: S.fileName, tris: S.raw, solids: S.solids, skipped: S.skipped,
        source: S.source && /\.ste?p$/i.test(S.source.name) ? S.source : null,
        job: S.job, tools: usedTools(), units: S.mach, app: 'Rotary CAM ' + core.VERSION, programName: programName(),
        result: S.program ? { plan: S.plan, maps: S.maps, program: S.program, seconds: S.seconds, warnings: S.warnings, left: S.indexLeft } : null
      }).then(function (bytes) {
        return api.post('/api/gcode-files/file/save', { path: SESSION_PATH, content: b64(bytes) }).then(function (r) {
          if (!r.ok) throw new Error('ncSender said ' + r.status);
          return bytes.length;
        });
      }).then(function (size) {
        Y.busy = false;
        Y.id = clientId + '-' + at.toString(36);
        Y.out = { id: Y.id, name: name, at: at, size: size, by: clientId, key: key };
        if (Y.at === at) Y.dirty = false;
        keepSync();
        syncSettings();
        if (Y.dirty) pubTimer = setTimeout(publishSession, 1500);
      }).catch(function () { Y.busy = false; pubTimer = setTimeout(publishSession, 15000); });
    }
    // ncSender's current job (from its settings): take it in if it isn't the one here
    function noteSession(sess) {
      var Y = RC.sync;
      if (!sess || !sess.id || sess.id === Y.id || Y.dirty || Y.out || Y.busy || Y.pulling || !PJ || RC.__noSession) return;
      if (S.busy || !document.body.contains(root)) return;      // at the next sync
      Y.pulling = true;
      fetch(host.base + '/api/gcode-files/file?path=' + encodeURIComponent(SESSION_PATH)).then(function (r) {
        if (!r.ok) throw new Error('ncSender said ' + r.status);
        return r.json();
      }).then(function (d) { return PJ.load(unb64(d.content)); }).then(function (pr) {
        Y.pulling = false;
        if (S.busy || Y.dirty || !document.body.contains(root)) return;   // something started here meanwhile
        S.fileName = pr.name; S.raw = pr.tris; S.solids = pr.solids; S.skipped = pr.skipped; S.source = pr.source;
        if (S.program || RC.sim) { S.program = null; S.plan = null; S.maps = null; S.resultKey = null; if (RC.sim) dropSim(); }
        S.warnings = []; S.indexLeft = null; S.simReport = null;
        if (shapeOn()) shapeMesh();                      // the settings say a shape drawn here is the part: it's made from its points
        store.save('last', { name: S.fileName, tris: S.raw, solids: S.solids, skipped: S.skipped, source: S.source, from: sess.id });
        S.partDirty = true;
        placeModel();
        // its toolpaths, if they were made with the settings as they are here now
        var r = pr.result;
        if (r && r.program && sess.key) {
          S.resultKey = sess.key;
          if (S.resultKey === jobKey()) { S.plan = r.plan; S.maps = r.maps; S.program = r.program; S.seconds = r.seconds; S.warnings = r.warnings || []; S.indexLeft = r.left || null; }
          else S.resultKey = null;
        }
        if (S.program) store.save('result', { key: S.resultKey, plan: S.plan, maps: S.maps, program: S.program, seconds: S.seconds, warnings: S.warnings, left: S.indexLeft });
        else store.drop('result');
        Y.id = sess.id; Y.at = sess.at || Date.now(); Y.dirty = false; keepSync();
        S.toast = { kind: 'ok', text: 'Picked up ' + pr.name + (S.program ? ' and its toolpaths' : r && r.program ? ' (its toolpaths were made with other settings: generate again)' : '') + ' from another computer.' };
        S.ui.camUser = false; S.ui.cam = null;
        // a field being typed in keeps its place: the form is redrawn when it's left (as for settings)
        var typing = side.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
        if (typing) S.formStale = true; else renderForm();
        showPaths(); refresh();
        if (viewer) viewer.view(S.mesh ? 'iso' : 'whole');
      }).catch(function () { Y.pulling = false; });   // not there, or not readable: again at the next sync
    }
    // what the toolpaths depend on: everything but the corner zero (setting up the machine)
    function jobJson(job, forKey) {
      return JSON.stringify(job, function (k, v) {
        if (forKey && ((this === job && core.SLOTS.indexOf(k) >= 0) || (k === 'enabled' && this && this.id && this.type))) return undefined;
        return ((k === 'corner' || k === 'probe') && this && this.tc !== undefined) || k === 'a_checked' || k === 'my_threads' || k === 'fineprint' || k === 'x0_set' || (forKey && k === 'look' && this === job.rig) || (forKey && k === 'keepout' && this === job) ? undefined : v;
      });
    }
    // (the gap in the nut is only for its STEP file, so changing it leaves the program as it is)
    function jobKey() { project(); return JSON.stringify({ j: JSON.parse(jobJson(S.job, true)), f: S.fileName, n: S.raw ? S.raw.length : 0 }, function (k, v) { return k === 'nut_gap' ? undefined : v; }); }
    function saveUi() {
      if (viewer && S.ui.camUser) S.ui.cam = viewer.getCamera();
      S.ui.scrolls[S.ui.side] = side.scrollTop;
      side.querySelectorAll('details[data-sec]').forEach(function (d) { S.ui.open[d.getAttribute('data-sec')] = d.open; });
    }

    // ---------- theme
    function themeInfo() {
      var surf = normColor(cssVar(root, '--color-surface', '#ffffff'), '#ffffff');
      var n = parseInt(surf.slice(1), 16), lum = ((n >> 16 & 255) * 0.299 + (n >> 8 & 255) * 0.587 + (n & 255) * 0.114) / 255;
      return { dark: lum < 0.45, accent: normColor(cssVar(root, '--color-accent', '#1abc9c'), '#1abc9c'), ink: normColor(cssVar(root, '--color-text-primary', '#1e2a32'), '#1e2a32'), muted: normColor(cssVar(root, '--color-text-secondary', '#5e6b75'), '#5e6b75') };
    }
    var TH = themeInfo();
    root.style.colorScheme = TH.dark ? 'dark' : 'light';   // native dropdown lists follow the theme

    // ---------- 3D view
    if (RC.viewer) { try { RC.viewer.dispose(); } catch (e) {} RC.viewer = null; }
    try {
      if (window.RotaryCamViewer) {
        viewer = RC.viewer = window.RotaryCamViewer.create($('.rc-3d'), { onPick: pickTop, onPickSetting: pickSetting, preserveDrawingBuffer: !!host.test, onUserCamera: function () { S.ui.camUser = true; },
          onIndexPick: function (i) { pickAngle(i); }, onIndexDrag: function (i, a, done) { dragAngle(i, a, done); } });
        viewer.setTheme(TH);
        if (RC.fx && RC.fx.buf && viewer.setFixture) viewer.setFixture(RC.fx.buf, RC.fx.info);
      }
    } catch (e) { viewer = null; }
    // the 3D view flat (orthographic) or in perspective, remembered in this browser
    if (S.ui.ortho === undefined) { try { S.ui.ortho = localStorage.getItem('rcam.ortho') === '1'; } catch (e) { S.ui.ortho = false; } }
    function setOrtho(on) {
      S.ui.ortho = !!on;
      try { localStorage.setItem('rcam.ortho', S.ui.ortho ? '1' : '0'); } catch (e) {}
      if (viewer && viewer.setOrtho) viewer.setOrtho(S.ui.ortho);
      var ob = $('.rc-ortho');
      if (ob) { ob.classList.toggle('on', S.ui.ortho); ob.setAttribute('aria-pressed', S.ui.ortho ? 'true' : 'false'); }
    }
    setOrtho(S.ui.ortho);
    // what the 3D view shows: the rotary, the keep-out zones; remembered in this browser
    if (!S.ui.show) { try { S.ui.show = JSON.parse(localStorage.getItem('rcam.show') || 'null'); } catch (e) {} if (!S.ui.show || typeof S.ui.show !== 'object') S.ui.show = {}; }
    function setShows(v) {
      Object.assign(S.ui.show, v || {});
      try { localStorage.setItem('rcam.show', JSON.stringify(S.ui.show)); } catch (e) {}
      if (viewer && viewer.setShow) viewer.setShow({ rotary: S.ui.show.rotary !== false, zones: S.ui.show.zones !== false });
      syncShows();
    }
    function syncShows() {
      ['rotary', 'zones'].forEach(function (k) {
        var b = root.querySelector('[data-show=' + k + ']'), on = S.ui.show[k] !== false;
        if (b) { b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
      });
      var zb = root.querySelector('[data-show=zones]'), zn = zonesShown().length;
      if (zb && zb.hidden !== !zn) zb.hidden = !zn;
    }
    setShows();
    // Split: Profile and 3D together, while the part is a shape drawn here. On or off, which way
    // it's split and where, remembered in this browser
    var SP = S.ui.split;
    if (!SP) { try { SP = JSON.parse(localStorage.getItem('rcam.split') || 'null'); } catch (e) {} if (!SP || typeof SP !== 'object') SP = {}; S.ui.split = SP; }
    function saveSplit() { try { localStorage.setItem('rcam.split', JSON.stringify(SP)); } catch (e) {} }
    function splitFor(t) { return !!(SP.on && viewer && shapeOn() && (t === '3d' || t === 'prof')); }
    function splitShown() { return $('.rc-view').classList.contains('rc-split'); }
    function splitShort() { return $('.rc-view').clientHeight < 480; }   // too short to stack them
    function splitRows() {
      // a turned part is long: one above the other gives both the full width, if there's the height
      var v = $('.rc-view');
      if (splitShort()) return false;
      return SP.dir ? SP.dir === 'rows' : v.clientWidth <= 2.4 * v.clientHeight;
    }
    function splitAt() { return Math.max(0.2, Math.min(0.8, Number(SP.at) || 0.5)); }
    var fitTimer = null;
    function layoutSplit(on) {
      var v = $('.rc-view'), rows = splitRows(), bar = $('.rc-splitbar'), b = bar.querySelector('button');
      var was = v.className;
      v.classList.toggle('rc-split', on); v.classList.toggle('rc-rows', on && rows); v.classList.toggle('rc-cols', on && !rows);
      v.style.setProperty('--rc-at', (splitAt() * 100).toFixed(2) + '%');
      if (on) {
        bar.setAttribute('aria-orientation', rows ? 'horizontal' : 'vertical');
        bar.setAttribute('aria-valuemin', 20); bar.setAttribute('aria-valuemax', 80); bar.setAttribute('aria-valuenow', Math.round(splitAt() * 100));
        b.hidden = splitShort();
        b.title = rows ? 'Put the two views side by side' : 'Put the two views one above the other';
        b.setAttribute('aria-label', b.title);
        b.innerHTML = '<svg width="16" height="12" viewBox="0 0 16 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="1" y="1" width="14" height="10" rx="1.5"/><path d="' + (rows ? 'M8 1v10' : 'M1 6h14') + '"/></svg>';
      }
      if (was !== v.className) fitSplit();
    }
    // the part fitted to the view's new size, unless the view was turned by hand
    function fitSplit() {
      clearTimeout(fitTimer);
      fitTimer = setTimeout(function () { if (viewer && !S.ui.camUser && S.ui.tab !== 'sim' && document.body.contains(root)) viewer.view(S.mesh ? 'iso' : 'whole'); }, 60);
    }
    (function () {
      var bar = $('.rc-splitbar'), drag = false;
      function moved(at) { SP.at = at; SP.at = splitAt(); layoutSplit(true); }
      function done() { if (!drag) return; drag = false; saveSplit(); fitSplit(); }
      bar.addEventListener('pointerdown', function (e) {
        if (e.button || e.target.closest('button')) return;
        e.preventDefault(); bar.focus({ preventScroll: true });
        drag = true;
        try { bar.setPointerCapture(e.pointerId); } catch (x) {}
      });
      bar.addEventListener('pointermove', function (e) {
        if (!drag) return;
        var r = $('.rc-view').getBoundingClientRect();
        moved(splitRows() ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width);
      });
      bar.addEventListener('pointerup', done); bar.addEventListener('pointercancel', done);
      bar.addEventListener('dblclick', function (e) { if (e.target.closest('button')) return; moved(0.5); saveSplit(); fitSplit(); });
      bar.addEventListener('keydown', function (e) {
        if (e.target !== bar) return;
        var d = e.key === (splitRows() ? 'ArrowUp' : 'ArrowLeft') ? -0.05 : e.key === (splitRows() ? 'ArrowDown' : 'ArrowRight') ? 0.05 : 0;
        if (!d) return;
        e.preventDefault(); moved(splitAt() + d); saveSplit(); fitSplit();
      });
      bar.querySelector('button').addEventListener('click', function () { SP.dir = splitRows() ? 'cols' : 'rows'; saveSplit(); setTab(S.ui.tab); });
      if (window.ResizeObserver) new ResizeObserver(function () { if (splitShown()) layoutSplit(true); }).observe($('.rc-view'));
    })();
    if (!viewer) {
      S.ui.tab = '2d';
      $('.rc-tabs').hidden = true;
    }
    // Deepest below the axis for the 3D view: the most it may go (null: auto), and how deep
    // the last program went
    function belowShown() {
      var cap = core.belowCap(S.job), b = S.maps && S.maps.below, used = 0;
      if (b) ['rough', 'finish'].forEach(function (op) { if (b[op] && b[op].depth > used) used = b[op].depth; });
      return { cap: isFinite(cap) ? cap : null, used: used };
    }
    function syncViewer(partChanged) {
      if (!viewer || peekCam) return;   // (a shape being looked over is on show; peekEnd does this)
      var j = S.job;
      viewer.setSetup({
        chuckX: j.chuck_face_x, tailX: j.tailstock_x, stockR: j.stock_radius, clamp: Number(j.stock && j.stock.clamp) || 0,
        stockShape: (j.stock && j.stock.shape) || 'round', stockHalf: core.stockHalf(j),
        chuckClear: core.chuckKeep(j), x0Ahead: core.x0Ahead(j), tailClear: j.tailstock_clearance, aSign: j.a_sign, clear: j.safe_clearance, lead: S.lead || 0,
        tools: {
          corners: { dia: j.corners.tool_dia, len: j.corners.tool_length, ball: false },
          rough: { dia: j.rough.tool_dia, len: j.rough.tool_length, ball: false },
          finish: { dia: j.finish.tool_dia, len: j.finish.tool_length, ball: j.finish.shape !== 'flat', taper: j.finish.shape === 'taper' ? j.finish.taper_deg * Math.PI / 180 : 0, shank: j.finish.shank_dia },
          finish2: { dia: j.finish2.tool_dia, len: j.finish2.tool_length, ball: j.finish2.shape !== 'flat', taper: j.finish2.shape === 'taper' ? j.finish2.taper_deg * Math.PI / 180 : 0, shank: j.finish2.shank_dia },
          index: { dia: j.index.tool_dia, len: j.index.tool_length, ball: j.index.shape !== 'flat', taper: j.index.shape === 'taper' ? j.index.taper_deg * Math.PI / 180 : 0, shank: j.index.shank_dia },
          thread: { dia: j.thread.tool_dia, len: j.thread.tool_length, ball: false, vee: Number(j.thread.tip_angle) > 0 ? { tip: Math.max(0, Number(j.thread.tip_dia) || 0) / 2, k: Math.tan(Number(j.thread.tip_angle) * Math.PI / 360) } : null },
          parting: { dia: j.parting.tool_dia, len: j.parting.tool_length, ball: false }
        },
        toolX: S.mesh ? (S.mesh.min[0] + S.mesh.max[0]) / 2 : null,
        rig: j.rig, fixtures: core.fixtures(j), tc: core.tcInfo(j),
        stickout: { corners: j.corners.stickout, rough: j.rough.stickout, finish: j.finish.stickout, finish2: j.finish2.stickout, index: j.index.stickout, thread: j.thread.stickout, parting: j.parting.stickout },
        // what the pass settings measure, drawn at the tool while one is edited
        steps: {
          corners: { stepdown: j.corners.stepdown, stepover: j.corners.stepover, leave: j.corners.leave },
          rough: { stepdown: j.rough.stepdown, pitch: j.rough.pitch, leave: j.rough.leave },
          finish: { pitch: j.finish.pitch },
          finish2: { pitch: j.finish2.pitch, stepdown: j.finish2.stepdown },
          index: { stepdown: j.index.stepdown, stepover: j.index.stepover },
          thread: { stepdown: j.thread.stepdown },
          parting: { stepdown: j.parting.stepdown }
        },
        angleStep: j.angle_step_deg,
        below: belowShown(),
        look: j.rig.look, zones: zonesShown()
      });
      RC.zonesSig = JSON.stringify(zonesShown());
      RC.toolSig = toolSig();
      var pt = partTris();
      if (partChanged || (S.mesh && !viewer.hasPart()) || RC.partShown !== pt) viewer.setPart(pt, { crease: partCrease() });
      RC.partShown = pt;
      if (viewer.setTenons) viewer.setTenons(S.mesh ? core.tenonList(j, S.mesh) : []);
      viewer.setPartBad(!!(S.mesh && S.problems.some(function (p) { return /^The part (is|needs)/.test(p); })));
    }
    // each strategy's toolpath in its own colour (one on show at a time)
    function showPaths() {
      if (!viewer) return;
      var p = S.program && S.program.paths, list = stratList(), cols = stratColors(list);
      (RC.pathIds || []).concat(OPS).forEach(function (id) { viewer.setToolpath(id, null); });
      RC.pathIds = [];
      if (Array.isArray(p)) p.forEach(function (q) {
        var i = -1;
        list.forEach(function (x, n) { if (x.id === q.id) i = n; });
        viewer.setToolpath(q.id, q.data && q.data.length ? q.data : null, i >= 0 ? cols[i] : OPC[q.type]);
        RC.pathIds.push(q.id);
      });
      setOp(S.ui.op);
    }
    function setOp(op) {
      S.ui.op = op;
      root.querySelectorAll('.rc-op[data-strat-show]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-strat-show') === S.ui.shown); });
      if (viewer) viewer.setOp(op, S.ui.shown || op);
      syncIndex();
    }

    // ---------- Indexed angles: shown in 3D while Indexed is the operation on show
    // The angles on show: your own, or the ones the last calculation picked
    function shownAngles() {
      var ix = S.job.index;
      if (!ix.enabled) return [];
      if (ix.auto === false) return core.indexAngles(S.job);
      var ii = S.program && S.program.info && S.program.info.index;
      return ii && ii.angles ? ii.angles.slice() : [];
    }
    function syncIndex() {
      if (!viewer || !viewer.setIndexAngles) return;
      var on = S.ui.op === 'index' && !!S.mesh && !!S.job.index.enabled;
      var list = on ? shownAngles() : [];
      if (!(S.ui.idxSel < list.length)) S.ui.idxSel = -1;
      var j = S.job, L0 = S.indexLeft, x = null;
      if (L0 && L0.n) { var sx = 0; for (var i = 0; i < L0.n; i++) sx += L0.x[i]; x = sx / L0.n; }
      else if (S.mesh) x = (S.mesh.min[0] + S.mesh.max[0]) / 2;
      viewer.setIndexAngles(list.map(function (a) { return { a: a }; }), {
        tool: { dia: j.index.tool_dia, len: j.index.tool_length, ball: j.index.shape !== 'flat', taper: j.index.shape === 'taper' ? j.index.taper_deg * Math.PI / 180 : 0, shank: j.index.shank_dia },
        x: x, rTip: j.stock_radius + j.safe_clearance, pick: S.ui.idxSel, editable: true
      });
      if (viewer.setLeftover) viewer.setLeftover(on && L0 ? L0 : null);
    }
    // where the tool change and tool setter are, and the way round to them (once generated)
    function syncToolChanges() {
      if (!viewer || !viewer.setToolChanges) return;
      var info = core.tcInfo(S.job), tcp = S.program && S.program.toolChanges;
      if (!info) { viewer.setToolChanges(null); return; }
      var plan = core.tcPlan(S.job, null);
      viewer.setToolChanges({ change: info.change, setter: info.setter, paths: tcp ? tcp.paths : [], setterHits: plan.setterHits && plan.setterHits.length });
    }
    function setAngleList(list, keepSel) {
      S.job.index.auto = false;
      S.job.index.angle_list = list.map(function (a) { return String(Math.round(a * 100) / 100); }).join(', ');
      if (!keepSel) S.ui.idxSel = -1;
      renderForm(); persist(); invalidate(false);
    }
    function turnTo(a) {
      S.ui.a = Math.round(((a % 360) + 360) % 360);
      $('.rc-a').value = S.ui.a; $('.rc-aval').textContent = S.ui.a + '°';
      if (viewer) viewer.setA(S.ui.a);
      var add = side.querySelector('[data-idx-add]');
      if (add) add.textContent = '+ A' + S.ui.a + '°';
    }
    // pick an angle: turn the part to it (its tool straight down) and shade what it can't see
    function pickAngle(i) {
      var list = shownAngles();
      if (i < 0 || i >= list.length) return;
      S.ui.idxSel = S.ui.idxSel === i ? -1 : i;
      if (S.ui.idxSel >= 0) turnTo(list[i]);
      if (S.ui.op !== 'index') setOp('index'); else syncIndex();
      side.querySelectorAll('.rc-chip[data-i]').forEach(function (c) { c.classList.toggle('on', Number(c.getAttribute('data-i')) === S.ui.idxSel); });
    }
    function dragAngle(i, a, done) {
      var chip = side.querySelector('.rc-chip[data-i="' + i + '"] [data-idx-pick]');
      if (chip) chip.textContent = 'A' + fmt(a, 1) + '°';
      if (!done) return;
      var list = shownAngles();
      list[i] = a;
      // the same angle twice is one angle
      var uniq = []; list.forEach(function (v) { if (uniq.indexOf(v) < 0) uniq.push(v); });
      S.ui.idxSel = S.ui.idxSel === i ? uniq.indexOf(a) : -1;
      setAngleList(uniq, true);
      if (S.ui.idxSel >= 0) turnTo(a);
    }
    function anglesHtml() {
      var ix = S.job.index, list = shownAngles(), own = ix.auto === false;
      var chips = list.map(function (a, i) {
        return '<span class="rc-chip' + (i === S.ui.idxSel ? ' on' : '') + '" data-i="' + i + '"><button type="button" data-idx-pick="' + i + '" title="Turn the part to A' + fmt(a, 1) + '° and shade what this angle\u2019s tool can\u2019t see">A' + fmt(a, 1) + '°</button>' +
          '<button type="button" data-idx-del="' + i + '" title="Remove this angle">\u2715</button></span>';
      }).join('');
      var add = '<span class="rc-chip rc-add"><button type="button" data-idx-add title="Add the angle the A slider (under the 3D view) is at: turn the part until the spot you want faces straight up, then add it">+ A' + S.ui.a + '°</button></span>';
      var hint = own || list.length
        ? 'Click an angle to turn the part to it: its tool points straight down and the part shows dark where that tool can\u2019t see. Drag a tool in the 3D view to change its angle (5° steps, Shift for 1°).' + (own ? '' : ' These are the angles the last calculation picked; changing them makes them your own.')
        : 'Generate to see the angles it picks, or add your own: turn the part with the A slider until the spot faces up, then press + A.';
      if (S.indexLeft && S.indexLeft.n && ix.enabled) hint += ' Yellow: what the rotary passes leave for Indexed.';
      return '<div class="rc-row rc-wide"><div class="rc-chips">' + chips + add + '</div><div class="rc-hint">' + hint + '</div></div>';
    }
    function syncToolbar() {
      var m = S.job.model;
      root.querySelectorAll('.rc-axis button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-axis') === m.axis); });
      root.querySelector('[data-act=flip]').classList.toggle('on', !!m.flip);
      $('.rc-centre').value = core.centreMode(m);
      root.querySelectorAll('.rc-orient button, .rc-orient select').forEach(function (b) { b.disabled = !S.mesh || !!S.busy; });
      // a shape drawn here is always along the rotary and on its axis: no placing it, and it has its Profile view
      var drawn = shapeOn();
      root.classList.toggle('rc-drawn', drawn);
      $('.rc-proftab').hidden = $('.rc-splittab').hidden = !drawn;
      if (!drawn && S.ui.tab === 'prof') setTab('3d');
      else if (splitShown() !== splitFor(S.ui.tab)) setTab(S.ui.tab);
      // one button per strategy of the setup, in its colour
      var list = stratList(), cols = stratColors(list), titles = core.stratTitles(list);
      var bar = root.querySelector('.rc-ops'), sig = JSON.stringify([list.map(function (x) { return x.id + x.type; }), titles, cols]);
      if (bar && bar.getAttribute('data-sig') !== sig) {
        bar.setAttribute('data-sig', sig);
        var firstOf = {};
        bar.innerHTML = list.map(function (x, i) { var sl = core.slotOf(x), dop = firstOf[sl] ? '' : ' data-op="' + sl + '"'; firstOf[sl] = 1; return '<button type="button" class="rc-op"' + dop + ' data-strat-show="' + x.id + '" style="--opc:' + cols[i] + '" title="Show ' + esc(titles[i]) + '’s tool and toolpath, and open its settings"><span class="rc-dot" style="background:' + cols[i] + '"></span>' + esc(titles[i]) + '</button>'; }).join('');
        bar.hidden = !list.length;
      }
      root.querySelectorAll('.rc-op[data-strat-show]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-strat-show') === S.ui.shown); });
      var simTab = root.querySelector('[data-tab=sim]');
      simTab.disabled = !S.program || !!S.busy || !window.RotaryCamSim;
      simTab.title = S.program ? 'Play the G-code against a model of the stock' : 'Generate toolpaths first, then play them here';
    }
    // corners only matter for square / rectangular stock; parting only when it's on
    function visibleOps() {
      return OPS.filter(function (o) {
        if (o === 'corners') return !!core.stockHalf(S.job);
        if (o === 'parting') return !!S.job.parting.enabled;
        if (o === 'index') return !!S.job.index.enabled;
        if (o === 'thread') return !!S.job.thread.enabled;
        if (o === 'finish2') return !!S.job.finish2.enabled;
        return true;
      });
    }
    function setModel(k, v) {
      S.job.model[k] = v;
      renderForm(); persist(); invalidate(true);
    }
    // A click on a piece of the setup in the 3D view (the chuck, the tailstock, the tool, the
    // collet nut, the stock, a tenon...) goes to the setting it's drawn from: its section
    // opens and the field is ready to type in. Pointing at a setting already lights its piece.
    function pickSetting(key) {
      if (S.busy || !key) return;
      var op = key.split('.')[0];
      var keys = key === 'stock' ? ['stock.dia', 'stock.width', 'stock.shape']
        : /^tenons\./.test(key) ? [key, 'tenons.chuck.dia', 'tenons.ends']
        : /\.tool$/.test(key) ? [key, op + '.tool_dia']
        : /\.x$/.test(key) ? [key, 'tool_change'] : [key];
      var el = null;
      keys.some(function (k) { el = side.querySelector('[data-k="' + k + '"]') || (/\.tool$/.test(k) ? side.querySelector('[data-tool="' + k.replace(/\.tool$/, '') + '"]') : null); return !!el; });
      if (!el && /^(corners|rough|finish|finish2|index|thread|parting)\./.test(key)) {
        // an operation's setting: open the first strategy of that kind
        var want = null;
        stratList().forEach(function (x) { if (!want && core.slotOf(x) === op) want = x; });
        if (want) { S.ui.strat = want.id; S.ui.shown = want.id; renderForm(); syncToolbar(); }
        keys.some(function (k) { el = side.querySelector('[data-k="' + k + '"]') || (/\.tool$/.test(k) ? side.querySelector('[data-tool="' + k.replace(/\.tool$/, '') + '"]') : null); return !!el; });
      }
      if (!el) return;
      reveal(el);
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (el.select && (el.type === 'number' || el.type === 'text')) el.select();
    }
    function pickTop(p) {
      if (S.busy || shapeOn()) return;                    // a turned shape is the same all the way round
      var phi = Math.atan2(p.z, p.y) * 180 / Math.PI;
      var roll = (Number(S.job.model.roll) || 0) + (90 - phi);
      roll = ((roll + 180) % 360 + 360) % 360 - 180;
      S.toast = { kind: 'ok', text: 'Turned the part ' + fmt(90 - phi, 1) + '° so the side you clicked faces up at A0.' };
      setModel('roll', Math.round(roll * 10) / 10);
    }
    var roll90 = function (d) { return Math.round((((Number(S.job.model.roll) || 0) + d + 540) % 360 - 180) * 10) / 10; };
    $('.rc-tb').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.hasAttribute('data-axis')) setModel('axis', b.getAttribute('data-axis'));
      else if (b.getAttribute('data-act') === 'flip') setModel('flip', !S.job.model.flip);
      else if (b.getAttribute('data-act') === 'roll-') setModel('roll', roll90(-90));
      else if (b.getAttribute('data-act') === 'roll+') setModel('roll', roll90(90));
    });
    $('.rc-centre').addEventListener('change', function (e) { setModel('centre', e.target.value); });
    function setTab(t) {
      if (t === 'sim' && (!S.program || !viewer || !window.RotaryCamSim)) t = '3d';
      if (t === 'prof' && !shapeOn()) t = '3d';
      var was = S.ui.tab;
      S.ui.tab = t;
      var both = splitFor(t), prof = both || t === 'prof', td = both || t === '3d';
      root.querySelectorAll('.rc-tabs button').forEach(function (x) { x.classList.toggle('on', x.getAttribute('data-tab') === (both ? 'split' : t)); });
      layoutSplit(both);
      $('.rc-3d').hidden = !td && t !== 'sim'; canvas.hidden = t !== '2d'; $('.rc-prof').hidden = !prof;
      root.querySelectorAll('.rc-3donly').forEach(function (el) { el.style.display = td ? '' : 'none'; });
      root.querySelectorAll('.rc-viewonly').forEach(function (el) { el.style.display = td || t === 'sim' ? '' : 'none'; });
      root.querySelectorAll('.rc-profonly').forEach(function (el) { el.style.display = prof ? '' : 'none'; });
      $('.rc-toasts').style.top = '';
      if (prof) { PF.v = null; syncShapeInputs(true); drawProfile(); }
      root.querySelectorAll('.rc-simonly').forEach(function (el) { el.style.display = t === 'sim' ? '' : 'none'; });
      if (t === 'sim') enterSim();
      else if (was === 'sim') leaveSim();
      draw();
    }
    $('.rc-bb').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.hasAttribute('data-tab')) {
        var tab = b.getAttribute('data-tab');
        // simulating a program: with the latest settings, or not at all
        if (tab === 'sim' && S.ui.tab !== 'sim') { syncSettings().then(function () { setTab(S.program ? 'sim' : '3d'); }); return; }
        // Split stays on until Profile or 3D is picked on its own
        if (tab === 'split') { SP.on = true; saveSplit(); setTab('prof'); return; }
        if ((tab === 'prof' || tab === '3d') && shapeOn() && SP.on) { SP.on = false; saveSplit(); }
        setTab(tab); return;
      }
      if (b.classList.contains('rc-play')) { simPlay(); return; }
      if (b.classList.contains('rc-rewind')) { simSeek(0); return; }
      if (b.hasAttribute('data-strat-show')) {
        var sid = b.getAttribute('data-strat-show');
        S.ui.shown = sid; S.ui.strat = sid;
        showSide('setups'); renderForm(); syncToolbar(); syncViewer(false); setOp(S.ui.op); saveUi();
        var card = side.querySelector('[data-strat="' + sid + '"]');
        if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
      if (b.classList.contains('rc-ortho')) { setOrtho(!S.ui.ortho); return; }
      if (b.hasAttribute('data-show')) { var sk = b.getAttribute('data-show'), sv = {}; sv[sk] = S.ui.show[sk] === false; setShows(sv); return; }
      if (viewer && b.hasAttribute('data-view')) {
        var vw = b.getAttribute('data-view');
        if (/^(front|top|end)$/.test(vw)) setOrtho(true);   // elevations: flat, to line things up
        viewer.view(vw); S.ui.camUser = true;
      }
    });
    $('.rc-a').addEventListener('input', function (e) {
      S.ui.a = Number(e.target.value);
      $('.rc-aval').textContent = S.ui.a + '°';
      if (viewer) viewer.setA(S.ui.a);
      var add = side.querySelector('[data-idx-add]');
      if (add) add.textContent = '+ A' + S.ui.a + '°';
    });
    // ---------- simulation: play the posted G-code against a model of the stock
    var SIMSPEED = RC.simSpeed || 50, simRaf = 0, lastFrame = 0, lastMesh = 0;
    $('.rc-simspeed').value = String(SIMSPEED);
    $('.rc-simspeed').addEventListener('change', function (e) { SIMSPEED = RC.simSpeed = Number(e.target.value); });
    $('.rc-simstopbox').checked = S.ui.simStop !== false;
    $('.rc-simstopbox').addEventListener('change', function (e) { S.ui.simStop = e.target.checked; });
    function fmtT(min) {
      var s = Math.max(0, Math.round(min * 60)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = s % 60;
      return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(ss).padStart(2, '0');
    }
    function simMsg(text) {
      var el = $('.rc-simmsg');
      el.hidden = !text; el.textContent = text || '';
    }
    function dropSim() {
      if (RC.sim) { RC.sim.playing = false; RC.sim = null; }
      S.simReport = null;
      if (viewer) { viewer.simSet(null); viewer.simOverlay(null); viewer.simGhost(false); }
    }
    function enterSim() {
      if (!viewer) return;
      viewer.simMode(true);
      var R = RC.sim;
      var tk = $('.rc-tenonkey');
      if (tk) tk.style.display = S.mesh && core.tenonList(S.job, S.mesh).length ? '' : 'none';
      if (R && R.program === S.program) {
        if (R.viewer !== viewer) { viewer.simSet({ index: R.index, pos: R.pos, col: R.col, count: R.count }); if (viewer.simPart) viewer.simPart(R.smooth); R.viewer = viewer; R.ovRef = null; }
        if (R.checked) { simMsg(''); simShow(true); } else simMsg('Simulating the whole program\u2026');
        return;
      }
      dropSim();
      simMsg('Preparing the simulation\u2026');
      var program = S.program;
      setTimeout(function () {
        if (S.program !== program) return;
        try {
          var prog = window.RotaryCamSim.parseProgram(program.gcode, S.job);
          var sim = new window.RotaryCamSim.Sim(S.job, S.mesh, prog);
          sim.smooth = true;      // where the stock is down to the part, the part's own mesh is drawn (viewer.simPart)
          var surf = sim.surface();
          R = RC.sim = { program: program, sim: sim, prog: prog, t: prog.total, playing: false, rapids: [], checked: false, index: surf.index, count: surf.count, pos: surf.pos, col: surf.col, smooth: surf.smooth, viewer: null };
        } catch (e) { simMsg('Couldn\u2019t simulate this program: ' + (e.message || e)); return; }
        // run the whole program once, in slices, to check it; then show the finished result
        var step = function () {
          if (RC.sim !== R) return;
          var done = R.sim.runToBudget(R.prog.count, 60, function (k, mm) { R.rapids.push({ k: k, line: R.prog.line[k] + 1, mm: mm }); });
          if (!done) {
            simMsg('Simulating the whole program\u2026 ' + Math.round(100 * R.sim.k / R.prog.count) + '%');
            setTimeout(step, 0);
            return;
          }
          R.checked = true;
          R.marks = simMarks(R);
          var g = R.sim.gouges(0.1), tc = R.sim.tenonCheck ? R.sim.tenonCheck(0.1) : { count: 0, sides: [] }, hc = R.sim.holderCheck ? R.sim.holderCheck() : { count: 0 };
          S.simReport = { holder: hc, tenon: tc, index: R.sim.overlayLeft ? R.sim.overlayLeft() : null, rapids: R.rapids.length, rapidLine: R.rapids.length ? R.rapids[0].line : null, rapidMm: R.rapids.length ? Math.max.apply(null, R.rapids.map(function (r) { return r.mm; })) : 0, gouges: g.count, worst: g.worst, gx: g.x, minutes: R.prog.total };
          // the dialog may have been closed and opened again meanwhile: tell the one showing now
          if (RC.session.hooks.simReady) RC.session.hooks.simReady();
        };
        step();
      }, 30);
    }
    function simReady() {
      var R = RC.sim;
      if (!R || !document.body.contains(root)) return;
      simMsg('');
      if (viewer && S.ui.tab === 'sim') { viewer.simSet({ index: R.index, pos: R.pos, col: R.col, count: R.count }); if (viewer.simPart) viewer.simPart(R.smooth); R.viewer = viewer; R.ovRef = null; simShow(true); }
      refresh();
    }
    function leaveSim() {
      if (RC.sim) RC.sim.playing = false;
      if (simRaf) { cancelAnimationFrame(simRaf); simRaf = 0; }
      simMsg('');
      if (viewer) { viewer.simMode(false); viewer.setA(S.ui.a); }
    }
    // what a pass is called and its colour (its strategy's, as in the list)
    function simLook(op) {
      if (!op) return { name: 'Start', color: 'inherit' };
      var stp = op.step && S.program && S.program.steps ? S.program.steps[op.step - 1] : null, sl = stratList(), sc = stratColors(sl), si = -1;
      if (stp) sl.forEach(function (x, n) { if (x.id === stp.id) si = n; });
      return { name: stp ? stp.title : OP_NAMES[op.name] || op.name, color: si >= 0 ? sc[si] : OPC[op.name] || '#888888' };
    }
    // What went wrong in the simulation, and when, for the timeline: rapids into the stock and
    // the holder hitting something (the move it happened on), cuts below the part and into a
    // tenon (the stretch of moves it happened in). Close ones together; each goes to where
    // it's done, so it shows.
    function simMarks(R) {
      var P = R.prog, sim = R.sim, raw = [], tot = Math.max(1e-9, P.total);
      var tAt = function (k) { return k <= 0 ? 0 : P.t[Math.min(P.count - 1, k - 1)]; };
      var ln = function (k) { return 'line ' + (P.line[Math.min(P.count - 1, Math.max(0, k))] + 1); };
      R.rapids.forEach(function (r) { if (r.k !== undefined) raw.push({ t0: tAt(r.k), t1: tAt(r.k + 1), text: 'A rapid move cuts into the stock, up to ' + L(r.mm) + ' (' + ln(r.k) + ')' }); });
      (sim.holderHits || []).forEach(function (h) { raw.push({ t0: tAt(h.k), t1: tAt(h.k + 1), text: 'The ' + (h.comp || 'holder') + ' hits ' + (h.what === 'stock' ? 'the stock' : 'the ' + (h.what || 'rotary')) + ', ' + L(h.pen) + ' in (' + ln(h.k) + ')' }); });
      (sim.cutEvents ? sim.cutEvents(0.1) : []).forEach(function (e) {
        raw.push({ t0: tAt(e.k0), t1: tAt(e.k1), text: (e.kind === 'gouge' ? 'Cuts below the part' : 'Cuts into the tenon') + ', up to ' + L(e.worst) + (e.x !== null ? ' near X' + L(e.x, 1) : '') + ', somewhere in this stretch' });
      });
      raw.sort(function (a, b) { return a.t0 - b.t0; });
      var out = [];
      raw.forEach(function (m) {
        var last = out[out.length - 1];
        if (last && m.t0 <= last.t1 + tot * 0.003) { last.t1 = Math.max(last.t1, m.t1); last.texts.push(m.text); }
        else out.push({ t0: m.t0, t1: m.t1, texts: [m.text] });
      });
      out.forEach(function (m) { m.go = m.t1; });
      return out;
    }
    // the strip under the slider: one piece per pass, from its first move to its last
    function simPasses(R) {
      var P = R.prog, out = [], cur = null;
      for (var k = 0; k < P.count; k++) {
        var o = P.op[k];
        if (o < 0) continue;
        if (!cur || cur.op !== o) { cur = { op: o, t0: k ? P.t[k - 1] : 0, t1: P.t[k] }; out.push(cur); }
        else cur.t1 = P.t[k];
      }
      var box = $('.rc-simpasses'), lag = $('.rc-simlag'), tot = Math.max(1e-9, P.total);
      box.querySelectorAll('.rc-simpass').forEach(function (el) { el.remove(); });
      out.forEach(function (p, n) {
        var L = simLook(P.ops[p.op]), el = document.createElement('div');
        el.className = 'rc-simpass'; el.setAttribute('data-pass', String(n));
        el.style.left = (100 * p.t0 / tot) + '%'; el.style.width = Math.max(0.2, 100 * (p.t1 - p.t0) / tot) + '%';
        el.style.background = L.color;
        el.title = L.name + ': ' + fmtT(p.t0) + ' to ' + fmtT(p.t1) + ' (' + fmtT(p.t1 - p.t0) + '). Click to go to its start.';
        box.insertBefore(el, lag);
      });
      R.passes = out; R.passEls = box.querySelectorAll('.rc-simpass'); R.passOn = -1; R.passRoot = root;
      // what went wrong, in red over the strip: a click goes there
      (R.marks || []).forEach(function (m, n) {
        var el = document.createElement('div');
        el.className = 'rc-simmark' + (m.t1 - m.t0 > tot * 0.004 ? ' rc-span' : '');
        el.setAttribute('data-mark', String(n));
        el.style.left = (100 * m.t0 / tot) + '%';
        if (m.t1 - m.t0 > tot * 0.004) el.style.width = (100 * (m.t1 - m.t0) / tot) + '%';
        el.title = m.texts.slice(0, 4).join('\n') + (m.texts.length > 4 ? '\n\u2026and ' + (m.texts.length - 4) + ' more' : '') + '\nClick to go there.';
        box.appendChild(el);
      });
    }
    // bring the stock model, tool and readouts up to RC.sim.t; false while the model is still
    // catching up with a drag (it runs in slices so the page keeps answering)
    function simShow(force, budget) {
      var R = RC.sim;
      if (!R || !R.checked || !viewer) return true;
      if (R.passRoot !== root) simPasses(R);
      var sim = R.sim, k = sim.indexAt(R.t);
      var done = sim.runToBudget(k, budget || 1e9);
      if (!done && R.playing) { R.t = sim.k ? R.prog.t[sim.k - 1] : 0; done = true; }   // the model fell behind: let playback wait for it
      var now = performance.now();
      if (force || now - lastMesh > 70 || (done && sim.version !== R.meshVer)) {
        var sf = sim.surface(R.pos, R.col); R.index = sf.index; R.count = sf.count; R.smooth = sf.smooth; viewer.simUpdate(sf.index, sf.count); if (viewer.simPart) viewer.simPart(sf.smooth); lastMesh = now; R.meshVer = sim.version;
        // from the start of Indexed: the part, a ghost of the stock, and what's left to clean
        var ov = sim.ov, ok = $('.rc-ovkey');
        if (ov) {
          if (R.ovRef !== ov || R.ovVersion !== ov.version) { viewer.simOverlay(ov); R.ovRef = ov; R.ovVersion = ov.version; }
          viewer.simGhost(true);
        } else if (R.ovRef) { viewer.simOverlay(null); R.ovRef = null; viewer.simGhost(false); }
        if (ok) ok.style.display = ov ? '' : 'none';
      }
      var pose = sim.poseAt(R.t), op = pose.op >= 0 ? R.prog.ops[pose.op] : null;
      if (op) {
        var len = (S.job[op.name] && S.job[op.name].tool_length) || 20;
        viewer.simToolAt({ dia: op.dia, len: len, ball: op.kind === 'ball', taper: op.taper || 0, vee: op.vee || null, shank: op.shank || 0, stickout: op.stickout || (S.job[op.name] && S.job[op.name].stickout) }, op.name, pose.x, pose.y, pose.z);
      } else viewer.simToolAt(null);
      viewer.setA(pose.a);
      var tot = Math.max(1e-9, R.prog.total);
      $('.rc-simpos').value = String(Math.round(10000 * R.t / tot));
      $('.rc-simtime').textContent = fmtT(R.t) + ' / ' + fmtT(R.prog.total);
      // the pass the tool is in stands out on the strip
      var on = -1;
      if (R.passes) for (var p = 0; p < R.passes.length; p++) if (R.passes[p].op === pose.op && R.t >= R.passes[p].t0 - 1e-9 && R.t <= R.passes[p].t1 + 1e-9) { on = p; break; }
      if (on !== R.passOn) { if (R.passOn >= 0 && R.passEls[R.passOn]) R.passEls[R.passOn].classList.remove('on'); if (on >= 0 && R.passEls[on]) R.passEls[on].classList.add('on'); R.passOn = on; }
      // still catching up: say so, and hatch the stretch of the strip the model still has to run
      var lag = $('.rc-simlag');
      $('.rc-simbusy').hidden = done; $('.rc-simtrack').classList.toggle('rc-busy', !done); lag.hidden = done;
      if (!done) {
        var tm = sim.k ? R.prog.t[sim.k - 1] : 0, a = Math.min(tm, R.t), b = Math.max(tm, R.t);
        lag.style.left = (100 * a / tot) + '%'; lag.style.width = Math.max(0.5, 100 * (b - a) / tot) + '%';
      }
      var ln = R.prog.line[Math.min(pose.k, R.prog.count - 1)], L = simLook(op);
      // A as the program has it (it keeps counting up), and where that is within one turn: jog A
      // to that from 0 to line the stock up with this point of the model
      var aTurn = ((pose.a % 360) + 360) % 360;
      if (aTurn > 359.95) aTurn = 0;
      $('.rc-simline').innerHTML = '<b style="color:' + L.color + '">' + esc(L.name) + '</b><span class="rc-sima" title="Where A is within one turn (0 to 360°), and in all as the program counts it. To line the stock up with this point, go to A0 and turn A by the first number.">A ' + aTurn.toFixed(1) + '° <i>(' + pose.a.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '° in all)</i></span>Line ' + (ln + 1) + ': ' + esc((R.prog.lines[ln] || '').trim());
      $('.rc-play').textContent = R.playing ? '\u275a\u275a' : '\u25b6';
      return done;
    }
    function simFrame(now) {
      var R = RC.sim;
      if (!R || S.ui.tab !== 'sim' || !document.body.contains(root)) { simRaf = 0; return; }
      if (R.playing) {
        var was = R.t;
        R.t = Math.min(R.prog.total, R.t + (lastFrame ? (now - lastFrame) / 60000 * SIMSPEED : 0));
        if (R.t >= R.prog.total) R.playing = false;
        // Stop at problems: pause where one shows (the end of its move, or of its stretch)
        if (S.ui.simStop !== false && R.marks) for (var mi = 0; mi < R.marks.length; mi++) {
          var mk = R.marks[mi];
          if (mk.go > was + 1e-9 && mk.go <= R.t) {
            R.t = mk.go; R.playing = false;
            flash('warn', 'Stopped at a problem: ' + mk.texts[0] + (mk.texts.length > 1 ? ' (and ' + (mk.texts.length - 1) + ' more here)' : '') + '. Press play to go on.');
            break;
          }
        }
      }
      lastFrame = now;
      var done = simShow(false, 30);
      simRaf = R.playing || !done ? requestAnimationFrame(simFrame) : 0;
    }
    function simPlay() {
      var R = RC.sim;
      if (!R || !R.checked) return;
      R.playing = !R.playing;
      if (R.playing && R.t >= R.prog.total - 1e-9) R.t = 0;
      lastFrame = 0;
      if (R.playing && !simRaf) simRaf = requestAnimationFrame(simFrame);
      simShow(true, 30);
    }
    function simSeek(t) {
      var R = RC.sim;
      if (!R || !R.checked) return;
      R.t = Math.max(0, Math.min(R.prog.total, t));
      // the model runs to there in slices, a frame at a time, so a drag never freezes the page
      if (!simRaf) simRaf = requestAnimationFrame(simFrame);
    }
    $('.rc-simpos').addEventListener('input', function (e) {
      var R = RC.sim;
      if (R) simSeek(Number(e.target.value) / 10000 * R.prog.total);
    });
    $('.rc-simpasses').addEventListener('click', function (e) {
      var mk = e.target.closest('[data-mark]'), R = RC.sim;
      if (mk && R && R.marks) { var m = R.marks[Number(mk.getAttribute('data-mark'))]; if (m) { if (R.playing) simPlay(); simSeek(m.go); } return; }
      var el = e.target.closest('[data-pass]');
      if (el && R && R.passes) simSeek(R.passes[Number(el.getAttribute('data-pass'))].t0);
    });

    // stop the 3D view and the workers once the dialog is gone
    var watch = setInterval(function () {
      if (document.body.contains(root)) { saveUi(); return; }
      clearInterval(watch);
      if (saveTimer) flushSave();          // closed some other way with a save waiting
      clearInterval(pollTimer); window.removeEventListener('focus', onFront); document.removeEventListener('visibilitychange', onFront);
      if (viewer) { try { viewer.dispose(); } catch (e) {} if (RC.viewer === viewer) RC.viewer = null; viewer = null; }
      if (RC.pool && !S.busy) { RC.pool.stop(); RC.pool = null; }
    }, 1000);

    // ---------- form
    function fieldValue(f) {
      var v = get(S.job, f.k);
      if (f.k === 'rig.tc.zso' && !(S.job.rig.tc.typed || {}).zso) v = null;   // auto: shown as the placeholder
      if (f.plus && v !== null && v !== undefined && v !== '') v = Number(v) + (Number(get(S.job, f.plus)) || 0);   // stock length: clamp + to the centre
      if (f.q) return toDisp(v, f.q, U());
      return v === null || v === undefined ? '' : v;
    }
    function info(f) { return f.tip ? '<span class="rc-info" title="' + esc(f.tip) + '">?</span>' : ''; }
    function rowHtml(f) {
      if (f.show && !f.show(S.job)) return '';
      if (f.type === 'sub') return '<div class="rc-sub">' + esc(f.label) + '</div>';
      if (f.type === 'angles') return anglesHtml();
      if (f.type === 'tcinfo') return tcInfoHtml();
      if (f.type === 'zoneinfo') return zoneInfoHtml();
      if (f.type === 'zeroinfo') return zeroInfoHtml();
      if (f.type === 'probebtn') return probeBtnHtml();
      if (f.type === 'adir') return adirHtml();
      if (f.type === 'threadpick') return threadPickHtml();
      if (f.type === 'threadpic') return '<div class="rc-thpic"></div>';
      if (f.type === 'threadinfo') return '<div class="rc-thinfo"></div>';
      if (f.type === 'note') return '<div class="rc-row rc-wide"><div class="rc-hint' + (f.warn ? ' rc-warn' : '') + '"' + (f.id ? ' data-note="' + f.id + '"' : '') + ' style="margin:0">' + esc(typeof f.text === 'function' ? f.text(S.job, L) : f.text) + '</div></div>';
      if (f.type === 'zeromeasure') return zeroMeasureHtml();
      if (f.type === 'button') return '<div class="rc-row rc-wide"' + (f.tip ? ' title="' + esc(f.tip) + '"' : '') + '><button class="rc-btn rc-act" type="button" data-act="' + f.act + '"' + ((S.mesh || f.always) && !S.busy ? '' : ' disabled') + '>' + esc(f.label) + '</button></div>';
      var id = 'rc-' + f.k.replace(/\./g, '-') + (f.show && /^stock\./.test(f.k) ? '-' + (S.job.stock.shape) : '');
      var v = fieldValue(f), h, tip = f.tip ? ' title="' + esc(f.tip) + '"' : '';
      var label = typeof f.label === 'function' ? f.label(S.job) : f.label;
      if (f.type === 'check') {
        h = '<div class="rc-row"' + tip + '><label for="' + id + '">' + esc(label) + info(f) + '</label><div class="rc-in"><input id="' + id + '" data-k="' + f.k + '" type="checkbox"' + (v ? ' checked' : '') + '></div>';
      } else if (f.type === 'select') {
        h = '<div class="rc-row"' + tip + '><label for="' + id + '">' + esc(label) + info(f) + '</label><div class="rc-in"><select id="' + id + '" data-k="' + f.k + '">' +
          f.opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(v) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select></div>';
      } else if (f.type === 'text') {
        h = '<div class="rc-row"' + tip + '><label for="' + id + '">' + esc(label) + info(f) + '</label><div class="rc-in"><input id="' + id + '" data-k="' + f.k + '" type="text" value="' + esc(v) + '"></div>';
      } else if (f.type === 'tool') {
        var op = f.k.split('.')[0];
        var rank = function (t) { return t.kind === f.kind ? 0 : f.flat && t.kind === 'flat' ? 1 : 2; };
        var list = S.tools.filter(function (t) { return t.kind === f.kind || (f.flat && t.kind === 'flat') || (f.taper && t.kind === 'v bit'); }).filter(function (t) { return op !== 'thread' || !/ball/i.test(t.name); })
          .sort(function (a, b) { return rank(a) - rank(b); });
        var cur = get(S.job, op + '.library_id');
        h = '<div class="rc-row rc-wide"' + tip + '><div class="rc-in"><select id="rc-' + op + '-tool" data-tool="' + op + '">' +
          '<option value="">Custom tool (type it in below)</option>' +
          list.map(function (t) { return '<option value="' + esc(t.id) + '"' + (String(cur) === String(t.id) ? ' selected' : '') + '>' + esc('T' + t.number + ' · ' + t.name + ' · Ø' + toDisp(t.diameter, 'len', U()) + ' ' + unitLabel('len', U()) + (op === 'thread' ? '' : t.kind === 'v bit' ? ' (as a tapered ball)' : f.flat && t.kind === 'flat' ? ' (flat end)' : '')) + '</option>'; }).join('') +
          '</select></div>' + (list.length ? '' : '<div class="rc-hint">No ' + (op === 'thread' ? 'V bits or ' : f.flat ? '' : f.kind === 'ball' ? 'ball ' : 'flat ') + 'end mills in the Tool Library yet.</div>');
      } else {
        h = '<div class="rc-row"' + tip + '><label for="' + id + '">' + esc(label) + info(f) + (f.fw && S.fwFields[f.fw] ? ' <span class="rc-fw" title="Read from the controller">$' + f.fw + '</span>' : '') + '</label>' +
          '<div class="rc-in' + (f.grab ? ' rc-in-grab' : '') + '"><input id="' + id + '" data-k="' + f.k + '" data-q="' + f.q + '" ' + numAttrs(f.q, qd(f.q, U())[3]) + ' value="' + esc(v) + '"' + (f.auto ? ' placeholder="' + esc(f.ph ? f.ph(S.job, core, U()) : 'auto') + '"' : '') + '><span class="rc-unit">' + unitHtml(f.q) + '</span>' +
          (f.grab ? '<button class="rc-btn rc-grab" type="button" data-grab="' + f.k + '" title="Here: take where the spindle is now. Jog the spindle to this side first, to where the edge of the keep-out zone should be: use a pendant, your phone or another computer to jog while you set it, so you can see it up close. Probe the chuck before you start." aria-label="Here: take where the spindle is now"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="6"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/></svg></button>' : '') + '</div>';
      }
      if (f.pct) h += '</div><div class="rc-row" data-hl="' + f.k + '" title="' + esc('The same, as a share of the tool\u2019s diameter. Type either one and the other follows. Typed as a %, it stays that % when you change the tool.') + '">' +
        '<label for="' + id + '-pct">As % of the tool diameter</label><div class="rc-in"><input id="' + id + '-pct" data-pct="' + f.k + '" type="number" step="1" value="' + esc(pctShown(f.k)) + '"><span class="rc-unit">%</span></div>';
      return h + '</div>';
    }
    // ---------- Threads: the size picked from a list or typed in, a picture of one groove with
    // the bit in it, how it's cut, and what to make the nut to. Checks about it have buttons.
    function threadMine() { return Array.isArray(S.job.my_threads) ? S.job.my_threads : []; }
    function threadPick(id) { return core.threadPreset(id) || threadMine().filter(function (q) { return q.id === id; })[0] || null; }
    function threadKind(t) {
      var id = t.preset || t.from;
      if (threadMine().some(function (q) { return q.id === id; })) return 'mine';
      for (var i = 0; i < core.THREAD_KINDS.length; i++) if (core.THREAD_KINDS[i].list.some(function (q) { return q.id === id; })) return core.THREAD_KINDS[i].id;
      return core.THREAD_KINDS[0].id;
    }
    function threadPitch(p) { return U() === 'in' ? fmt(25.4 / p, 3) + ' TPI' : fmt(p, 3) + ' mm'; }
    function threadSize(t) {
      var n = Math.round(Number(t.starts)) || 1;
      return 'Ø' + L(Number(t.d)) + ' × ' + threadPitch(Number(t.p)) + (n > 1 ? ', ' + n + ' starts' : '');
    }
    function threadPickHtml() {
      var t = S.job.thread, kind = threadKind(t), mine = threadMine(), list = kind === 'mine' ? mine : core.THREAD_KINDS.filter(function (k) { return k.id === kind; })[0].list;
      var q = t.preset ? threadPick(t.preset) : null, from = !q && t.from ? threadPick(t.from) : null;
      var opt = function (v, s, on) { return '<option value="' + esc(v) + '"' + (on ? ' selected' : '') + '>' + esc(s) + '</option>'; };
      var row = function (id, lab, body, tip) { return '<div class="rc-row rc-thpick" title="' + esc(tip) + '"><label for="' + id + '">' + lab + '</label><div class="rc-in"><select id="' + id + '" data-th="' + lab.toLowerCase() + '">' + body + '</select></div></div>'; };
      return row('rc-th-kind', 'Kind', core.THREAD_KINDS.map(function (k) { return opt(k.id, k.name, k.id === kind); }).join('') + (mine.length ? opt('mine', 'My threads', kind === 'mine') : ''), 'Where the size comes from: a standard, a tap you can buy for the nut, or a vise screw.') +
        row('rc-th-size', 'Size', list.map(function (x) { return opt(x.id, x.name, q && x.id === q.id); }).join('') + (q ? '' : opt('', from ? 'Custom, from ' + from.name : 'Custom', true)), 'Fills in the sizes below. Change any of them and it becomes a custom size.') +
        '<div class="rc-row rc-wide"><div class="rc-hint" style="margin:0">' + (q ? esc(q.own ? 'Saved by you.' : q.src) + (q.own ? ' <button type="button" class="rc-btn rc-thbtn" data-th-do="forget">Remove it from My threads</button>' : '')
          : 'Changed from the list. <button type="button" class="rc-btn rc-thbtn" data-th-do="save" title="Keeps these sizes in the Kind list, for any part">Save to My threads</button>') + '</div></div>';
    }
    // one groove cut through, the bit in it, and a dot where its tip goes on each trip
    function threadSvg(t) {
      var g = core.threadGeo(t), b = core.threadBit(t), W = 300, H = 176;
      if (!(g.p > 0) || !(g.D > 0) || !(Number(t.angle) > 0) || !(b.dia > 0) || g.root < -0.01) return '';
      var k = Math.min((W - 30) / (2.3 * g.p), (H - 92) / g.D), top = 46, mid = W / 2, X = function (x) { return (mid + x * k).toFixed(1); }, Y = function (d) { return (top + d * k).toFixed(1); };
      var r = Math.max(0, g.root) / 2, wood = 'M0 ' + H, nut = [], nn = Math.ceil(W / 2 / k / g.p) + 1;
      for (var n = -nn; n <= nn; n++) [[-g.w, 0], [-r, g.D], [r, g.D], [g.w, 0]].forEach(function (q) { wood += 'L' + X(n * g.p + q[0]) + ' ' + Y(q[1]); nut.push(X(n * g.p + q[0]) + ',' + Y(q[1] - (Number(t.fit) || 0) / 2)); });
      var bh = b.a > 0 ? b.reach : 0, bw = b.dia / 2, tr = core.threadTrips(t);
      var bit = function (o, css) { return '<polygon clip-path="url(#rc-thcl)" points="' + [[-b.tip / 2, g.D], [b.tip / 2, g.D], [bw, g.D - bh], [bw, -999], [-bw, -999], [-bw, g.D - bh]].map(function (q) { return X(q[0] + o) + ',' + Y(q[1]); }).join(' ') + '" ' + css + '/>'; };
      return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="One groove of the thread cut through, with the bit in it"><defs><clipPath id="rc-thcl"><rect x="0" y="4" width="' + W + '" height="' + H + '"/></clipPath></defs>' +
        '<path d="' + wood + 'L' + W + ' ' + H + 'Z" fill="#dcae7c" stroke="#8a5a2b"/><polyline points="' + nut.join(' ') + '" fill="none" stroke="var(--rc-muted)" stroke-dasharray="4 3"/>' +
        (tr.list.length ? bit(0, 'fill="' + OPC.thread + '" fill-opacity=".28" stroke="' + OPC.thread + '"') : '') +
        (tr.side ? [-tr.side, tr.side].map(function (o) { return bit(o, 'fill="none" stroke="' + OPC.thread + '" stroke-dasharray="3 3"'); }).join('') : '') +
        tr.list.slice(0, 400).map(function (q) { return '<circle cx="' + X(q.x) + '" cy="' + Y(q.d) + '" r="2" fill="' + OPC.thread + '"/>'; }).join('') +
        '<path d="M' + X(-g.p) + ' ' + (H - 24) + 'H' + X(0) + 'M' + X(-g.p) + ' ' + (H - 28) + 'v8M' + X(0) + ' ' + (H - 28) + 'v8" stroke="#3b2614" fill="none"/>' +
        '<text x="' + X(-g.p / 2) + '" y="' + (H - 9) + '" text-anchor="middle" fill="#3b2614">' + esc(U() === 'in' ? L(g.p) : fmt(g.p, 2) + ' mm') + ' apart</text>' +
        '<text x="' + X(g.p / 2) + '" y="' + (H - 9) + '" text-anchor="middle" fill="#3b2614">' + esc(L(g.D)) + ' deep</text></svg>' +
        '<div class="rc-hint">Pink: the bit. Dots: one trip along the thread each. Dashes: the nut.</div>';
    }
    function threadHow(t) {
      var g = core.threadGeo(t), tr = core.threadTrips(t), n = tr.depths;
      if (!tr.list.length) return 'This bit can’t cut this thread. See the checks.';
      return (tr.same && tr.layers > 1 ? 'The bit’s sloped sides are shorter than the groove is deep, so it goes down in ' + tr.layers + ' layers, up to ' + L(tr.reach) + ' each: down the middle, then out to both sides, then on down.'
        : tr.same ? 'Down the middle in ' + n + (n > 1 ? ' depths. ' : ' depth. ') + (tr.side ? 'The bottom is wider than the bit’s tip, so at full depth it also moves over, up to ' + L(tr.side) + ' to each side.' : 'The bit is the shape of the groove, so that clears both sides and the bottom.')
        : 'The bit is narrower than the groove, so it works from side to side at each of ' + n + ' depths. Smaller stepdown, smoother sides.') +
        (t.spring ? ' Then the last trip again, to clean up.' : '') + (g.starts > 1 ? ' All of it ' + g.starts + ' times, once for each start.' : '');
    }
    function threadInfoHtml() {
      var t = S.job.thread, g = core.threadGeo(t), tr = core.threadTrips(t), dl = function (a, b) { return '<dt>' + a + '</dt><dd>' + esc(b) + '</dd>'; };
      if (!(g.p > 0) || !(g.D > 0) || !(g.R > 0)) return '';
      var o = S.mesh ? core.threadOn(t, S.mesh) : null, trips = (tr.list.length + (t.spring ? 1 : 0)) * g.starts;
      return '<b>How it’s cut</b><p>' + esc(threadHow(t)) + '</p><b>What you get</b><dl>' + dl('Moves per turn', L(g.lead)) + dl('Solid middle', 'Ø' + L(Math.max(0, 2 * g.core))) + dl('Slope of the thread', fmt(g.slope, 1) + '°') +
        (o ? dl('Rod it’s cut on', 'Ø' + L(2 * g.R)) + dl('Turns of thread', fmt(Math.max(0, o.x1 - o.x0) / g.lead, 1)) : '') + (tr.list.length ? dl('Trips along the thread', trips) : '') + '</dl>' + '<b>For the nut</b><dl>' +
        dl('Hole to bore', 'Ø' + L(core.threadNutBore(t))) + dl('Thread', 'Ø' + L(Number(t.d)) + ' × ' + threadPitch(g.p)) + dl('Starts, direction', g.starts + ', ' + (g.hand > 0 ? 'right' : 'left') + '-hand') + dl('Room left on the diameter', L(Number(t.fit) || 0)) +
        '</dl><div class="rc-hint">Rotary CAM cuts the screw only. These are the sizes to make or buy a nut to. To draw your own, <b>Save › STEP file to cut the nut</b> is a body to subtract from any block in your CAD program.</div>';
    }
    // the picture and the figures follow the sizes as they're typed; so do the sizes worked out from others
    function syncThread(el) {
      var a = side.querySelector('.rc-thpic'), b = side.querySelector('.rc-thinfo'), h;
      if (a && a.rcHtml !== (h = threadSvg(S.job.thread))) { a.innerHTML = h; a.rcHtml = h; }
      if (b && b.rcHtml !== (h = threadInfoHtml())) { b.innerHTML = h; b.rcHtml = h; }
      if (el) ['p', 'angle', 'depth', 'crest', 'fit', 'stepdown'].forEach(function (k) {
        var f = side.querySelector('[data-k="thread.' + k + '"]');
        if (f && f !== el) f.value = toDisp(S.job.thread[k], f.getAttribute('data-q'), U());
      });
    }
    // the library's tools that can cut it, the best first: the thread's own angle, then the widest tip
    function threadTools(t) {
      return S.tools.map(function (q) { return { q: q, a: threadBitOf(q) }; }).filter(function (x) {
        if (!x.a) return false;
        x.t = Object.assign({}, t, x.a); x.b = core.threadBit(x.t);
        return !core.threadBitBad(x.t);
      }).sort(function (x, y) { return y.b.a - x.b.a || y.b.tip - x.b.tip; });
    }
    // a library tool as a thread's bit; null when it can't be one, or its angle isn't known
    function threadBitOf(q) {
      if (q.kind === 'flat') return { tip_angle: 0, tip_dia: 0, tool_dia: q.diameter, tool_length: q.fluteLength || 3 * q.diameter };
      var a = q.kind === 'v bit' ? core.vBitAngle(q.name, q.taperAngle) : 0;
      return a ? { tip_angle: a, tip_dia: 2 * (q.tipRadius || 0), tool_dia: q.diameter } : null;
    }
    // a new Threads: the size nearest the part's own if it's a plain rod, the best bit in the
    // library, or one the shape of the groove to type over
    function threadNew(ns, list) {
      var r = S.mesh && core.bandRadii(S.mesh.tris, S.mesh.min[0] + 0.01, S.mesh.max[0] - 0.01), best = null, gap = 0.02;
      if (r && r.hi - r.lo < 0.2) core.THREAD_KINDS.forEach(function (k) { k.list.forEach(function (q) {
        [q.d, q.d - core.THREAD_FORMS[q.form].fit].forEach(function (d) { var e = Math.abs(2 * r.hi - d) / d; if (e < gap - 1e-6) { gap = e; best = q; } });
      }); });
      core.threadApply(ns, best || core.threadPreset('vise-2.5x2'));
      ns.tool_number = list.reduce(function (m, x) { return Math.max(m, Number(x.tool_number) || 0); }, 0) + 1;
      var fit = threadTools(ns)[0];
      if (fit) { ns.library_id = fit.q.id; applyLibraryTool('thread', fit.q, false, ns); }
      else threadOwnBit(ns);
      return ns;
    }
    function threadOwnBit(t) {
      t.library_id = null; t.tip_angle = t.angle; t.tip_dia = 0;
      var need = 2 * t.depth * Math.tan(t.angle * Math.PI / 360) * 1.1;
      t.tool_dia = [6.35, 9.525, 12.7, 19.05, 25.4, 38.1].filter(function (d) { return d >= need; })[0] || Math.ceil(need);
      t.tool_length = Math.max(12, Math.ceil(t.depth + 2));
      t.tool_desc = toolText('thread', t);
    }
    function toolText(o, t) { var j = {}; j[o] = t; var k = core.toolKind(j, o); return fmt(t.tool_dia, 3) + 'mm ' + k + (/bit$/.test(k) ? '' : ' end mill'); }
    function threadDone() { core.prepareJob(S.job); renderForm(); persist(); syncToolbar(); invalidate(false); }
    // buttons: under the size, and on a check (which may be about a thread that isn't open)
    function threadAct(what, id) {
      var t = id ? stratById(id) : S.job.thread, mine = threadMine();
      if (!t || S.busy) return;
      if (what === 'save') {
        var q = { id: 'my-' + Date.now().toString(36), own: true, name: threadSize(t) };
        ['d', 'p', 'starts', 'form', 'angle', 'depth', 'crest', 'fit'].forEach(function (k) { q[k] = Number(t[k]) === t[k] || k === 'form' ? t[k] : Number(t[k]); });
        S.job.my_threads = mine.concat([q]); t.preset = q.id; delete t.from;
        threadDone();
        flash('ok', 'Saved to My threads: ' + q.name + '. It’s in the Kind list from now on, for any part.');
      } else if (what === 'forget') {
        S.job.my_threads = mine.filter(function (q) { return q.id !== t.preset; }); t.preset = ''; delete t.from;
        threadDone();
      } else if (what === 'tool') {
        var b = threadTools(t)[0];
        if (!b) return;
        t.library_id = b.q.id; applyLibraryTool('thread', b.q, false, t);
        threadDone();
      } else if (what === 'only' && S.mesh) {
        var ex = core.threadStock(S.job, t, S.mesh).extra;
        setupNow().list = stratList().filter(function (s) { return ex.indexOf(s) < 0; });
        if (!stratById(S.ui.strat)) S.ui.strat = t.id;
        S.ui.shown = t.id;
        stratsChanged();
        flash('ok', 'Removed. Threads now cuts straight into the dowel.');
      } else if ((what === 'fit' || what === 'dowel') && shapeOn() && S.mesh) {
        var g = core.threadGeo(t), len = S.mesh.max[0] - S.mesh.min[0], a = t.x0 == null ? 0 : Number(t.x0), z = t.x1 == null ? len : Number(t.x1);
        if (core.threadStock(S.job, t, S.mesh).plain) { a = 0; z = len; }      // a plain dowel stays one, all along
        if (what === 'dowel') { S.job.stock.shape = 'round'; S.job.stock.dia = 2 * g.R; core.prepareJob(S.job); }
        pfMark();
        var made = core.shapeBand(S.job.shape.pts, S.job.shape.secs, a, z, g.R);
        S.job.shape.pts = made.pts; S.job.shape.secs = made.secs;
        shapeCommit(); renderForm();
        if (what === 'dowel') flash('ok', 'The stock is now a round Ø' + L(2 * g.R) + ' dowel, and so is the shape. Only run this with a round dowel of that size in the chuck, not a square blank.');
        else flash('ok', 'The shape is now Ø' + L(2 * g.R) + (z - a < len - 0.01 ? ' where the thread goes' : '') + '. The stock is as it was. Undo in the Profile view brings the old outline back.');
      }
    }
    function threadField(el) {
      var t = S.job.thread, w = el.getAttribute('data-th'), q = null;
      if (S.busy) return;
      if (w === 'kind') q = el.value === 'mine' ? threadMine()[0] : core.THREAD_KINDS.filter(function (k) { return k.id === el.value; })[0].list[0];
      else q = threadPick(el.value);
      if (!q) return;
      core.threadApply(t, q);
      if (t.library_id == null && core.threadBitBad(t)) { var b = threadTools(t)[0]; if (b) { t.library_id = b.q.id; applyLibraryTool('thread', b.q, false, t); } else threadOwnBit(t); }
      threadDone();
      var again = side.querySelector('#rc-th-' + w); if (again) again.focus({ preventScroll: true });
    }
    // what's worth knowing about each thread, live, with its button
    function threadMsgs() {
      if (!S.mesh) return [];
      var list = stratList(), titles = core.stratTitles(list), out = [];
      list.forEach(function (x, i) {
        if (x.type !== 'thread') return;
        core.threadNotes(Object.assign({}, S.job, { thread: x }), S.mesh, L).forEach(function (n) {
          var btn = '', best;
          if (n.k === 'size') {
            var w = core.threadStock(S.job, x, S.mesh);
            btn = shapeOn() ? '<button class="rc-btn" type="button" style="margin-left:0" data-th-do="fit" data-th-id="' + x.id + '" title="Changes the shape under Part. The stock stays as it is, and the strategies above Threads cut it down to this.">' + (w.plain ? 'Make the dowel Ø' + esc(L(2 * w.R)) : 'Make the shape Ø' + esc(L(2 * w.R)) + ' there') + '</button>' + threadRoundBtn(x, w) : '';
          }
          if (n.k === 'stock') btn = threadRoundBtn(x, core.threadStock(S.job, x, S.mesh));
          if (n.k === 'extra') btn = '<button class="rc-btn" type="button" style="margin-left:0" data-th-do="only" data-th-id="' + x.id + '" title="Takes them out of this setup">Remove ' + (core.threadStock(S.job, x, S.mesh).extra.length > 1 ? 'them' : 'it') + '</button>';
          if (n.k === 'steps' && (best = threadTools(x)[0]) && Math.abs(best.b.a - Number(x.angle)) < 1.5) btn = threadToolBtn(x, best);
          mark({ strat: x.id }, 'warn');
          out.push('<div class="rc-msg rc-warn"><b>' + esc(titles[i]) + '</b><span>' + esc(n.text) + '</span>' + btn + '</div>');
        });
      });
      return out;
    }
    // for someone who starts from a round dowel of the thread's size, not a blank to cut down
    function threadRoundBtn(x, w) {
      return shapeOn() && w.plain && !w.stockOk ? '<button class="rc-btn" type="button" style="margin-left:0" data-th-do="dowel" data-th-id="' + x.id + '" title="Only if the wood in the chuck really is a round dowel of this size. It changes Stock & rotary to that dowel. With a square blank, the first cuts would go too deep.">My stock is a round Ø' + esc(L(2 * w.R)) + ' dowel</button>' : '';
    }
    function threadToolBtn(x, best) { return '<button class="rc-btn" type="button" style="margin-left:0" data-th-do="tool" data-th-id="' + x.id + '" title="From the Tool Library">Use T' + esc(String(best.q.number)) + ' · ' + esc(best.q.name) + '</button>'; }
    // the button on a problem with the bit
    function threadFix(p, go) {
      var x = go && go.strat && stratById(go.strat), b;
      if (!x || x.type !== 'thread' || !/^tip_|^tool_dia$/.test(String(go.k).split('.')[1])) return '';
      b = threadTools(x)[0];
      return b ? threadToolBtn(x, b) : '';
    }
    // edges sharper than this (degrees) are drawn as edges: a drawn shape's mesh is fine enough for
    // shallow ones to show, like the rim of a flute
    function partCrease() { return shapeOn() ? 18 : 35; }
    // the part as it's shown: with its threads cut
    function partTris() {
      if (!S.mesh) return null;
      var L0 = [];
      try { L0 = core.threadsOf(S.job, S.mesh); } catch (e) { L0 = []; }
      var key = JSON.stringify(L0.map(function (o) { return [o.x0, o.x1, o.g, o.ends, o.cLo, o.cHi]; }));
      if (!RC.thr || RC.thr.mesh !== S.mesh || RC.thr.key !== key) RC.thr = { mesh: S.mesh, key: key, tris: L0.length ? core.threadTris(S.mesh, L0) : S.mesh.tris };
      return RC.thr.tris;
    }
    function section(key, title, toggle) {
      var open = !!S.ui.open[key];
      var what = key === 'tenons' ? 'the tenons' : 'this operation';
      var name = '<span class="rc-sname"><b>' + esc(title) + '</b> <span class="rc-sdesc" data-sum="' + key + '">' + esc(secSum(key)) + '</span></span><span class="rc-mk" data-mk="' + key + '"></span>';
      var tip = (SEC_TIPS[key] ? SEC_TIPS[key] + '\n\n' : '') + (toggle ? 'Click to show or hide. The tick includes or skips ' + what + '.' : '');
      var head = toggle
        ? '<summary title="' + esc(tip) + '"><input type="checkbox" data-k="' + key + '.enabled"' + (S.job[key].enabled ? ' checked' : '') + ' title="Include ' + what + '"><span class="rc-swatch" style="background:' + (OPC[key] || TENON_COLOR) + '"></span>' + name + '<span class="rc-chev">▶</span></summary>'
        : '<summary' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + name + '<span class="rc-chev">▶</span></summary>';
      // a shape drawn here: its points in place of how a file's model is placed
      var body = key === 'part' && shapeOn() ? shapeHtml() + FIELDS.part.filter(function (f) { return f.k === 'model.part_start_x'; }).map(rowHtml).join('') : FIELDS[key].map(rowHtml).join('');
      return '<details' + (open ? ' open' : '') + ' data-sec="' + key + '">' + head + body + '</details>';
    }
    // a stepover as a % of its tool's diameter: as typed, or worked out from the length
    function pctShown(k) {
      var o = k.split('.')[0], key = k.split('.')[1], p = core.pctOf(S.job, o, key), d = Number(S.job[o].tool_dia);
      if (p !== null) return p;
      return d > 0 ? Math.round(Number(S.job[o][key]) / d * 1000) / 10 : '';
    }
    // after a tool size changes: lengths typed as a % follow it, and every % box shows the
    // share it is now (the box being typed in is left alone)
    function syncPctInputs() {
      core.syncPct(S.job);
      core.PCT_FIELDS.forEach(function (pf) {
        var k = pf[0] + '.' + pf[1], li = side.querySelector('[data-k="' + k + '"]'), pi = side.querySelector('[data-pct="' + k + '"]');
        if (li && li !== document.activeElement) li.value = toDisp(S.job[pf[0]][pf[1]], 'len', U());
        if (pi && pi !== document.activeElement) pi.value = pctShown(k);
      });
    }
    // ---------- setups: the setup on show, its strategies and the one open for editing. The
    // open strategy sits in its operation's slot of S.job (S.job.rough...) itself, so its fields
    // write straight into it; the other slots hold the first strategy of that kind.
    var STRAT_DESC = { corners: 'Square stock to an octagon or a round, A locked at each flat', rough: 'Spirals off the bulk in layers, leaves a little', finish: 'The final surface, round the part or along it', index: 'A locked at set angles, cuts from the side', thread: 'A screw thread on a plain rod: vise screws, clamps, dowels', parting: 'Cuts the tenons down at the very end' };
    var GRIP_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>';
    var COPY_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
    var DEL_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>';
    function setupNow() { return core.curSetup(S.job); }
    function stratList() { return setupNow().list; }
    function allStrats() { var out = []; (S.job.setups || []).forEach(function (u) { out = out.concat(u.list); }); return out; }
    function stratById(id) { var l = stratList(); for (var i = 0; i < l.length; i++) if (l[i].id === id) return l[i]; return null; }
    function project() {
      var list = stratList(), open = stratById(S.ui.strat);
      if (!open) S.ui.strat = null;
      core.SLOTS.forEach(function (slot) {
        var pick = open && core.slotOf(open) === slot ? open : null;
        for (var i = 0; i < list.length && !pick; i++) if (core.slotOf(list[i]) === slot) pick = list[i];
        if (pick) { pick.enabled = true; S.job[slot] = pick; }
        else S.job[slot] = Object.assign(core.deepMerge(core.DEFAULTS[slot], {}), { enabled: false });
      });
      core.syncPct(S.job);
      var shown = stratById(S.ui.shown) || open;
      if (!shown) for (var k = 0; k < list.length && !shown; k++) if (list[k].type === 'finish') shown = list[k];
      if (!shown) shown = list[0] || null;
      S.ui.shown = shown ? shown.id : null;
      if (shown) S.ui.op = core.slotOf(shown);
    }
    // each strategy's colour: its kind's, lighter or darker for the second, third...
    function shadeHex(hex, k) {
      if (!k || !/^#[0-9a-f]{6}$/i.test(hex)) return hex;
      var t = k % 2 ? 0.45 : 0.3, to = k % 2 ? 255 : 0, a = parseInt(hex.slice(1), 16);
      var ch = function (v) { return Math.round(v * (1 - t) + to * t); };
      return '#' + ((1 << 24) + (ch((a >> 16) & 255) << 16) + (ch((a >> 8) & 255) << 8) + ch(a & 255)).toString(16).slice(1);
    }
    function stratColors(list) { var seen = {}; return list.map(function (x) { var k = seen[x.type] || 0; seen[x.type] = k + 1; return shadeHex(OPC[x.type] || '#888888', k); }); }
    function stratTag(x) {
      if (!(Number(x.tool_dia) > 0)) return '';
      var o = {}; o[core.slotOf(x)] = x;
      if (x.type === 'thread') return threadSize(x) + ' · T' + x.tool_number;
      return 'T' + x.tool_number + ' · ' + sizeTxt(Number(x.tool_dia), U()) + ' ' + core.toolKind(o, core.slotOf(x));
    }
    function modeHelp(x) {
      if (x.mode !== 'rest') return 'Cuts the whole part, as if nothing had run before it.';
      return x.type === 'rough' ? 'Cuts only where the strategies above left stock this tool can reach (a smaller tool into what a bigger one couldn’t), and lifts over the rest, so it’s quick.'
        : 'Cuts only where the strategies above left at least “Only where at least” that this tool can reach, and lifts over the rest, so it’s quick.';
    }
    // the side panel's tabs: one group of settings on show at a time
    var SIDES = [['part', 'Part'], ['setups', 'CAM setups'], ['settings', 'Settings']];
    function tabsHtml() {
      return '<div class="rc-sidetop"><div class="rc-sidetabs" role="tablist" aria-label="Settings">' + SIDES.map(function (t) {
        var on = t[0] === S.ui.side;
        return '<button type="button" class="rc-sidetab" role="tab" id="rc-side-' + t[0] + '" data-side="' + t[0] + '" aria-controls="rc-grp-' + t[0] + '" aria-selected="' + on + '" tabindex="' + (on ? 0 : -1) + '">' + t[1] + '<span class="rc-mk" data-mk="tab:' + t[0] + '"></span></button>';
      }).join('') + '</div><div class="rc-sidesum">' + esc(sideSum()) + '</div></div>';
    }
    function grpHtml(key, body) {
      return '<section class="rc-grp" id="rc-grp-' + key + '" data-grp="' + key + '" role="tabpanel" aria-labelledby="rc-side-' + key + '"' + (key === S.ui.side ? '' : ' hidden') + '>' + body + '</section>';
    }
    // another tab: where the one before was scrolled to is kept for when it's back
    function showSide(key) {
      if (S.ui.side === key) return;
      S.ui.scrolls[S.ui.side] = side.scrollTop;
      S.ui.side = key;
      side.querySelectorAll('.rc-grp').forEach(function (g) { g.hidden = g.getAttribute('data-grp') !== key; });
      side.querySelectorAll('.rc-sidetab').forEach(function (b) { var on = b.getAttribute('data-side') === key; b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; });
      side.scrollTop = S.ui.scrolls[key] || 0;
    }
    // one section open at a time in a tab
    function openOnly(d) {
      var g = d.closest('.rc-grp');
      (g || side).querySelectorAll('details[data-sec]').forEach(function (o) { if (o !== d) o.open = false; S.ui.open[o.getAttribute('data-sec')] = o === d; });
      d.open = true;
    }
    // brings a field or a section on show: its tab, and its section open
    function reveal(el) {
      if (!el) return;
      var g = el.closest('.rc-grp'), d = el.closest('details[data-sec]');
      if (g) showSide(g.getAttribute('data-grp'));
      if (d && !d.open) openOnly(d);
    }
    // ---------- from a check to the setting it's about: { k: field, sec: section, strat: id, has:
    // the check has a button of its own for it }, or null when there's no one setting to go to
    var FIELD_SAID = [['tool_dia', /^tool dia/], ['plunge_feed', /^plunge feed/], ['feed', /^feed/], ['stepdown', /^stepdown/], ['pitch', /^(pitch|stepover per turn)/], ['stepover', /^stepover/], ['min_left', /^only where at least/],
      ['taper_deg', /^taper must/], ['shank_dia', /^shank diameter/], ['rpm', /^spindle speed/], ['angles', /^list at least one A angle/], ['stickout', /^(stickout|\(T\d+, [^)]*\) (can only rise|asks Z to go lower)|stays up|can’t (get down to it|cut the tenon all))/]];
    var THREAD_SAID = [['tip_angle', /^bit is too wide/], ['tip_dia', /^bit tip is/], ['tool_length', /^bit isn’t long/], ['x1', /^(are too short|run past)/], ['depth', /^(sizes don’t fit|groove depth)/], ['d', /^(diameter|The part isn’t)/], ['p', /^pitch/], ['angle', /^angle/], ['tool_dia', /^tool diameter/]];
    function goOf(p) {
      p = p.replace(/^!!/, '');
      var st = S.job.stock || {}, m;
      if (/^The part (is|needs)/.test(p)) return { sec: 'stock', k: st.shape === 'round' || !st.shape ? 'stock.dia' : 'stock.width' };
      if (/^Scale must/.test(p)) return { sec: 'part', k: 'model.scale' };
      if (/^The part reaches into the chuck|^Part starts at X is inside/.test(p) || (/^Parting (can’t cut the|only cut part of the) .*Part starts at X/.test(p))) return { sec: 'part', k: 'model.part_start_x' };
      if (/^The Stock length is too short/.test(p) || /^Parting (can’t cut the|only cut part of the) .*Make the stock longer/.test(p)) return { sec: 'stock', k: 'tailstock_x' };
      if (/^Angle step/.test(p)) return { sec: 'stock', k: 'angle_step_deg' };
      if (/^The cutter comes within .* of the jaw face/.test(p)) return { sec: 'stock', k: 'chuck_clearance' };
      if (/only works on square or rectangular stock/.test(p)) return { sec: 'stock', k: 'stock.shape' };
      if (/^Parting cuts the tenons down to size/.test(p)) return { sec: 'tenons', has: true };
      if ((m = p.match(/^(Tenon|Chuck end tenon|Tailstock end tenon) (diameter|depth|length)/))) return { sec: 'tenons', k: 'tenons.' + (m[1] === 'Tailstock end tenon' ? 'tailstock' : 'chuck') + '.' + { diameter: 'dia', depth: 'depth', length: 'len' }[m[2]] };
      if (/^Collet nut diameter/.test(p)) return { sec: 'spindle', k: 'rig.nut.dia' };
      if (/^Spindle diameter/.test(p)) return { sec: 'spindle', k: 'rig.spindle.dia' };
      if (/^Keep the holder clear by/.test(p)) return { sec: 'spindle', k: 'rig.clear' };
      if ((m = p.match(/^(Headstock|Tailstock) reach (toward|away)/))) return { sec: m[1] === 'Headstock' ? 'rig' : 'tail', k: 'rig.' + (m[1] === 'Headstock' ? 'head' : 'tail') + (m[2] === 'toward' ? '.front' : '.back') };
      if (/^Dust collection is on/.test(p)) return { sec: 'machine', k: 'dust' };
      if (isDir(p)) return { sec: 'machine', has: true };
      if (/^This setup has no strategies/.test(p)) return { tab: 'setups' };
      var list = stratList(), titles = core.stratTitles(list), i;
      var toolNo = function (n) { for (var q = 0; q < list.length; q++) if (String(list[q].tool_number) === n) return list[q]; return null; };
      var card = function (x, f, has) { return x ? { strat: x.id, k: core.slotOf(x) + '.' + f, has: has } : null; };
      if (/^Z travel: /.test(p)) { m = p.match(/^Too long: .*? T(\d+) \(/m); return (m && card(toolNo(m[1]), 'stickout')) || { sec: 'toolchange', has: true }; }
      if ((m = p.match(/^T(\d+)( is | sticks out |’s flutes )/))) return card(toolNo(m[1]), m[2] === ' is ' ? 'tool_number' : /sticks/.test(m[2]) ? 'stickout' : 'tool_length', m[2] !== ' is ');
      // "Finishing 2 stickout must be…": the strategy by its name, and what's said about it
      var said = p.replace(/^The part won’t come out as drawn .*?: (?=[A-Z])/, ''), best = -1;
      for (i = 0; i < titles.length; i++) if (said.indexOf(titles[i]) === 0 && /[ :]/.test(said.charAt(titles[i].length)) && (best < 0 || titles[i].length > titles[best].length)) best = i;
      if (best < 0) return null;
      var rest = said.slice(titles[best].length).replace(/^:? /, '');
      var SAID = list[best].type === 'thread' ? THREAD_SAID.concat(FIELD_SAID) : FIELD_SAID;
      for (i = 0; i < SAID.length; i++) if (SAID[i][1].test(rest)) return card(list[best], SAID[i][0]);
      return null;
    }
    function goLabel(g) {
      var f = g.k && ALL_FIELDS.filter(function (x) { return x.k === g.k && (!x.show || x.show(S.job)); })[0];
      var lab = f && (typeof f.label === 'function' ? f.label(S.job) : f.label);
      return lab || (g.strat ? 'its settings' : g.sec ? secTitle(g.sec) : 'CAM setups');
    }
    // the marks on the tabs, the sections and the strategies with something to look at
    function mark(g, kind) {
      if (!g) return;
      var tab = g.strat || g.tab === 'setups' ? 'setups' : /^(part|stock|tenons)$/.test(g.sec) ? 'part' : 'settings';
      ['tab:' + tab, g.strat ? 'strat:' + g.strat : g.sec].forEach(function (k) { if (k && RC.marks[k] !== 'err') RC.marks[k] = kind; });
    }
    function goHtml(g) { return g && !g.has ? ' <button class="rc-goto" type="button" data-go="' + esc(JSON.stringify(g)) + '" title="Go to this setting">Show ' + esc(goLabel(g)) + '</button>' : ''; }
    function syncMarks() {
      var m = RC.marks || {};
      side.querySelectorAll('.rc-mk').forEach(function (el) {
        var k = m[el.getAttribute('data-mk')], cls = 'rc-mk' + (k ? ' rc-mk-' + k : '');
        if (el.className === cls) return;
        el.className = cls;
        if (k) { var t = k === 'err' ? 'Something to fix in here' : 'Something to check in here'; el.title = t; el.setAttribute('role', 'img'); el.setAttribute('aria-label', t); }
        else ['title', 'role', 'aria-label'].forEach(function (a) { el.removeAttribute(a); });
      });
    }
    var hitTimer = null;
    function goTo(g) {
      if (g.strat && stratById(g.strat) && S.ui.strat !== g.strat) { S.ui.strat = g.strat; S.ui.shown = g.strat; S.ui.adding = false; renderForm(); syncToolbar(); syncViewer(false); setOp(S.ui.op); }
      var el = (g.k && side.querySelector('[data-k="' + g.k + '"]')) || (g.strat && side.querySelector('[data-strat="' + g.strat + '"]')) || (g.sec && side.querySelector('details[data-sec=' + g.sec + ']'));
      if (!el) { if (g.tab) showSide(g.tab); return; }
      reveal(el);
      var row = el.closest('.rc-row') || el;
      row.scrollIntoView({ block: 'center' });
      side.querySelectorAll('.rc-hit').forEach(function (x) { x.classList.remove('rc-hit'); });
      row.classList.add('rc-hit');
      clearTimeout(hitTimer); hitTimer = setTimeout(function () { row.classList.remove('rc-hit'); }, 2500);
      if (el.matches('input,select')) { el.focus({ preventScroll: true }); if (el.select && el.type !== 'checkbox') el.select(); }
      saveUi();
    }
    function cardHtml(x, i, titles, cols) {
      var h = '';
        var open = x.id === S.ui.strat, slot = core.slotOf(x), tip = (SEC_TIPS[slot] || SEC_TIPS[x.type] || '') + '\n\nClick to show or hide its settings.';
      h += '<div class="rc-strat' + (open ? ' open' : '') + '" data-strat="' + x.id + '" style="--opc:' + cols[i] + '">' +
        '<div class="rc-sh" draggable="true" data-strat-drag="' + x.id + '">' +
        '<button type="button" class="rc-grip" data-strat-grip="' + x.id + '" title="Drag to change the order (or press ↑ ↓ here)" aria-label="Move ' + esc(titles[i]) + ': drag, or press the up and down arrow keys">' + GRIP_SVG + '</button>' +
        '<button type="button" class="rc-stog" data-strat-open="' + x.id + '" aria-expanded="' + open + '" title="' + esc(tip) + '"><span class="rc-snum">' + (i + 1) + '</span><span class="rc-swatch" style="background:' + cols[i] + '"></span><span class="rc-sname"><b>' + esc(titles[i]) + '</b><span class="rc-sdesc">' + esc(stratTag(x)) + '</span></span></button><span class="rc-mk" data-mk="strat:' + x.id + '"></span>' +
        (core.REST_OK[x.type] ? '<span class="rc-mode' + (x.mode === 'rest' ? ' rest' : '') + '" title="' + esc(modeHelp(x)) + '">' + (x.mode === 'rest' ? 'Rest' : 'Full') + '</span>' : '') +
        '<button type="button" class="rc-sbtn" data-strat-dup="' + x.id + '" title="Copy: the same again right after it' + (core.REST_OK[x.type] ? ', set to Rest (a second pass with another tool)' : '') + '" aria-label="Copy ' + esc(titles[i]) + '">' + COPY_SVG + '</button>' +
        '<button type="button" class="rc-sbtn" data-strat-del="' + x.id + '" title="Remove it from this setup" aria-label="Remove ' + esc(titles[i]) + '">' + DEL_SVG + '</button></div>';
      if (open) {
        h += '<div class="rc-sbody">';
        if (core.REST_OK[x.type]) h += '<div class="rc-row rc-wide"><div class="rc-seg rc-modeseg" role="group" aria-label="Full or rest"><button type="button" data-strat-mode="full" aria-pressed="' + (x.mode !== 'rest') + '" class="' + (x.mode !== 'rest' ? 'on' : '') + '">Full</button><button type="button" data-strat-mode="rest" aria-pressed="' + (x.mode === 'rest') + '" class="' + (x.mode === 'rest' ? 'on' : '') + '">Rest</button></div><div class="rc-hint" style="margin:2px 0 4px">' + esc(modeHelp(x)) + '</div></div>';
        h += FIELDS[slot].map(rowHtml).join('') + '</div>';
      }
      h += '</div>';
      return h;
    }
    function setupsHtml() {
      var u = setupNow(), list = u.list, titles = core.stratTitles(list), cols = stratColors(list);
      var h = '<div class="rc-setups" role="group" aria-label="Setups">' + S.job.setups.map(function (x, i) { var on = i === S.job.setup; return '<button type="button" class="rc-setup' + (on ? ' on' : '') + '" data-setup-pick="' + i + '" aria-pressed="' + on + '" title="Show this setup: Generate makes its program">' + esc(x.name) + '</button>'; }).join('') + '</div>';
      h += '<div class="rc-setuprow"><label>Setup name<input type="text" data-setup-name value="' + esc(u.name) + '"></label>' +
        '<button type="button" class="rc-btn" data-setup-act="new" title="A new setup for this part: roughing and finishing to start with">New</button>' +
        '<button type="button" class="rc-btn" data-setup-act="copy" title="A copy of this setup, to try another way of cutting the part">Copy</button>' +
        '<button type="button" class="rc-btn" data-setup-act="del"' + (S.job.setups.length < 2 ? ' disabled' : '') + ' title="Delete this setup (a part keeps at least one)">Delete</button></div>';
      h += '<div class="rc-strathead"><b>Strategies</b><span>run top to bottom · drag to reorder</span></div><div class="rc-strats">';
      list.forEach(function (x, i) { h += cardHtml(x, i, titles, cols); });
      if (!list.length) h += '<div class="rc-empty">No strategies yet. Add one below.</div>';
      h += '</div>';
      if (S.ui.adding) h += '<div class="rc-addmenu">' + core.STRATS.map(function (t) { return '<button type="button" data-strat-add="' + t + '" title="' + esc(SEC_TIPS[t] || '') + '"><span class="rc-dot" style="background:' + OPC[t] + '"></span><span><b>' + OP_NAMES[t] + '</b><span>' + esc(STRAT_DESC[t]) + '</span></span></button>'; }).join('') + '</div>';
      h += '<button type="button" class="rc-btn rc-addstrat" data-strat-addmenu>' + (S.ui.adding ? 'Cancel' : '+ Add a strategy') + '</button>';
      core.orderNotes(S.job).forEach(function (n) { h += '<div class="rc-ordernote">' + esc(n) + '</div>'; });
      return h;
    }
    function secTitle(key) {
      if (key === 'part' && shapeOn()) return 'Shape';
      if (key === 'spindle' && RC.pro) return 'Spindle & keep-out zones';
      for (var i = 0; i < SECTIONS.length; i++) if (SECTIONS[i][0] === key) return SECTIONS[i][1];
      return key;
    }
    // the stock in a few words
    function stockSum() {
      var st = S.job.stock || {}, len = Number(S.job.tailstock_x) + (Number(st.clamp) || 0);
      return (st.shape === 'square' ? L(st.width) + ' square' : st.shape === 'rect' ? L(st.width) + ' × ' + L(st.height) : 'Ø' + L(2 * S.job.stock_radius) + ' round') + ' × ' + L(len) + ' long';
    }
    // the line under the tabs: the stock and the setup, whichever tab is on show
    function sideSum() {
      var u = setupNow(), n = u.list.length;
      return 'Stock ' + stockSum() + ' · ' + u.name + ', ' + n + ' strateg' + (n === 1 ? 'y' : 'ies');
    }
    // the line under a section's name: what it's set to, so it needn't be opened to see
    function secSum(key) {
      var j = S.job, g = j.rig, m = j.model, t = j.tenons;
      if (key === 'part') return shapeOn() ? 'Drawn here · starts at X' + L(m.part_start_x)
        : 'Axis ' + String(m.axis).toUpperCase() + ' · starts at X' + L(m.part_start_x) + (Math.abs(core.scaleOf(m) - 1) > 1e-9 ? ' · ' + fmt(100 * core.scaleOf(m), 1) + '%' : '');
      if (key === 'stock') return stockSum();
      if (key === 'tenons') {
        if (!t.enabled) return 'Off';
        if (t.ends !== 'both') return (t.ends === 'tailstock' ? 'Tailstock' : 'Chuck') + ' end only, Ø' + L(t[t.ends].dia);
        return 'Both ends, Ø' + L(t.chuck.dia) + (sameTenons(j) ? '' : ' and Ø' + L(t.tailstock.dia));
      }
      if (key === 'rig') return 'Chuck Ø' + L(g.chuck.dia) + ' · X0 ' + (core.x0Ahead(j) > 0 ? L(core.x0Ahead(j)) + ' in front of the jaws' : 'on the jaw face');
      if (key === 'tail') return 'Live centre Ø' + L(g.centre.dia) + ' · tailstock ' + L(g.tail.len) + ' long';
      if (key === 'spindle') return 'Collet nut Ø' + L(g.nut.dia) + ' · spindle Ø' + L(g.spindle.dia);
      if (key === 'toolchange') return g.tc.route ? 'Goes round the rotary' : 'Straight to the tool change';
      if (key === 'machine') return 'A max ' + fmt(j.machine.a_max_deg_min, 0) + '°/min' + (j.dust && j.dust !== 'off' ? ' · dust collection on' : '');
      return '';
    }
    function syncSums() {
      var set = function (el, t) { if (el && el.textContent !== t) el.textContent = t; };
      set(side.querySelector('.rc-sidesum'), sideSum());
      side.querySelectorAll('[data-sum]').forEach(function (el) { set(el, secSum(el.getAttribute('data-sum'))); });
    }
    function renderForm() {
      project();
      var sc = side.scrollTop;
      side.querySelectorAll('details[data-sec]').forEach(function (d) { S.ui.open[d.getAttribute('data-sec')] = d.open; });
      var act = document.activeElement, tabbed = act && act.closest && act.closest('.rc-sidetab');
      side.innerHTML = tabsHtml() +
        grpHtml('part', ['part', 'stock', 'tenons'].map(function (k) { return section(k, secTitle(k), k === 'tenons'); }).join('')) +
        grpHtml('setups', setupsHtml()) +
        grpHtml('settings', ['rig', 'tail', 'spindle', 'toolchange', 'machine'].map(function (k) { return section(k, secTitle(k), false); }).join(''));
      if (tabbed) side.querySelector('[data-side=' + S.ui.side + ']').focus({ preventScroll: true });
      syncMarks();
      side.scrollTop = sc;
      // the Shape section's boxes for the chosen point (its handles, if it has any)
      if (shapeOn() && S.job.shape.pts) syncShapeInputs();
    }
    // after the list or setup changes: save, redraw, drop toolpaths that no longer match
    function stratsChanged(keepScroll) {
      persist(); renderForm(); invalidate(false); syncToolbar(); syncViewer(false); showPaths(); refresh();
    }
    function openStrat(id) {
      var was = S.ui.strat, menu = S.ui.adding;
      S.ui.strat = S.ui.strat === id ? null : id;
      if (S.ui.strat) S.ui.shown = id;
      S.ui.adding = false;
      if (menu) renderForm();
      else {
        project();
        var list = stratList(), titles = core.stratTitles(list), cols = stratColors(list);
        [was, S.ui.strat].forEach(function (cid) {
          var el = cid && side.querySelector('[data-strat="' + cid + '"]'), i = -1;
          list.forEach(function (x, n) { if (x.id === cid) i = n; });
          if (el && i >= 0) el.outerHTML = cardHtml(list[i], i, titles, cols);
        });
      }
      syncMarks(); syncToolbar(); saveUi();
      // the tool on show in 3D: rebuilt only when it's a different one (after the panel has drawn)
      setTimeout(function () { if (toolSig() !== RC.toolSig) syncViewer(false); setOp(S.ui.op); }, 0);
    }
    // what syncViewer draws of the tools: a cheap way to tell whether they changed
    function toolSig() {
      return JSON.stringify(core.SLOTS.map(function (sl) { var t = S.job[sl] || {}; return [t.tool_dia, t.tool_length, t.shape, t.taper_deg, t.shank_dia, t.stickout, t.stepdown, t.pitch, t.stepover, t.leave, t.tip_dia, t.tip_angle]; }));
    }
    function moveStrat(id, to) {
      var list = stratList(), from = -1;
      list.forEach(function (x, i) { if (x.id === id) from = i; });
      if (from < 0 || to < 0 || to >= list.length || to === from) return false;
      var it = list.splice(from, 1)[0];
      list.splice(to, 0, it);
      return true;
    }
    function stratClick(e) {
      var b = e.target.closest('[data-side],[data-setup-pick],[data-setup-act],[data-strat-open],[data-strat-dup],[data-strat-del],[data-strat-mode],[data-strat-addmenu],[data-strat-add]');
      if (!b) return false;
      if (b.hasAttribute('data-side')) { showSide(b.getAttribute('data-side')); saveUi(); return true; }
      if (b.hasAttribute('data-strat-open')) { openStrat(b.getAttribute('data-strat-open')); return true; }
      if (S.busy) return true;
      var list = stratList();
      if (b.hasAttribute('data-setup-pick')) {
        var i = Number(b.getAttribute('data-setup-pick'));
        if (i === S.job.setup) return true;
        S.job.setup = i; S.ui.strat = null; S.ui.shown = null; S.ui.adding = false;
        stratsChanged(); return true;
      }
      if (b.hasAttribute('data-setup-act')) {
        var act = b.getAttribute('data-setup-act'), u = setupNow();
        if (act === 'new') {
          var fresh = [];
          if (core.cornersActive(Object.assign({}, S.job, { corners: { enabled: true } }))) fresh.push(core.newStrategy('corners'));
          fresh.push(core.newStrategy('rough'), core.newStrategy('finish'));
          S.job.setups.push({ id: 'u' + Date.now().toString(36), name: 'Setup ' + (S.job.setups.length + 1), list: fresh });
        } else if (act === 'copy') {
          var c = JSON.parse(JSON.stringify(u));
          c.id = 'u' + Date.now().toString(36); c.name = u.name + ' copy';
          c.list.forEach(function (x) { x.id = core.newStrategy(x.type).id; });
          S.job.setups.push(c);
        } else if (act === 'del') {
          if (S.job.setups.length < 2) return true;
          if (!window.confirm('Delete the setup “' + u.name + '” and its strategies?')) return true;
          S.job.setups.splice(S.job.setup, 1);
          S.job.setup = Math.max(0, S.job.setup - 1);
          stratsChanged(); return true;
        }
        S.job.setup = S.job.setups.length - 1; S.ui.strat = null; S.ui.shown = null;
        stratsChanged(); return true;
      }
      if (b.hasAttribute('data-strat-addmenu')) { S.ui.adding = !S.ui.adding; renderForm(); return true; }
      if (b.hasAttribute('data-strat-add')) {
        var t = b.getAttribute('data-strat-add'), ns = core.newStrategy(t), at = list.length;
        // a second of a kind that can rest starts as rest; new ones go before Parting, Corners first
        if (core.REST_OK[t] && list.some(function (x) { return x.type === t; })) core.restTool(list, ns);
        if (t === 'thread') { threadNew(ns, list); if (S.ui.tab === 'prof') setTab('3d'); }
        if (t !== 'parting' && at && list[at - 1].type === 'parting') at--;
        if (t === 'corners') at = 0;
        list.splice(at, 0, ns);
        S.ui.adding = false; S.ui.strat = ns.id; S.ui.shown = ns.id;
        stratsChanged(); return true;
      }
      var id = b.getAttribute('data-strat-dup') || b.getAttribute('data-strat-del');
      if (b.hasAttribute('data-strat-dup')) {
        var src = stratById(id), cp = JSON.parse(JSON.stringify(src));
        cp.id = core.newStrategy(cp.type).id;
        delete cp.enabled;
        if (core.REST_OK[cp.type]) cp.mode = 'rest';
        list.splice(list.indexOf(src) + 1, 0, cp);
        S.ui.strat = cp.id; S.ui.shown = cp.id;
        stratsChanged(); return true;
      }
      if (b.hasAttribute('data-strat-del')) {
        var gone = stratById(id);
        list.splice(list.indexOf(gone), 1);
        if (S.ui.strat === id) S.ui.strat = null;
        if (S.ui.shown === id) S.ui.shown = null;
        stratsChanged(); return true;
      }
      if (b.hasAttribute('data-strat-mode')) {
        var cur = stratById(S.ui.strat);
        if (cur) { cur.mode = b.getAttribute('data-strat-mode') === 'rest' ? 'rest' : 'full'; stratsChanged(); }
        return true;
      }
      return false;
    }
    // dragging a strategy by its header (or the arrow keys on its grip)
    function dropMarks(card, after) {
      side.querySelectorAll('.rc-dropb,.rc-dropa').forEach(function (c) { if (c !== card) c.classList.remove('rc-dropb', 'rc-dropa'); });
      if (card) { card.classList.toggle('rc-dropb', !after); card.classList.toggle('rc-dropa', !!after); }
    }
    side.addEventListener('dragstart', function (e) {
      var hd = e.target.closest && e.target.closest('[data-strat-drag]');
      if (!hd || S.busy) return;
      S.drag = hd.getAttribute('data-strat-drag');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', S.drag); } catch (err) {}
      hd.closest('.rc-strat').classList.add('rc-dragging');
    });
    side.addEventListener('dragover', function (e) {
      var c = S.drag && e.target.closest && e.target.closest('.rc-strat');
      if (!c) return;
      e.preventDefault();
      var r = c.getBoundingClientRect();
      dropMarks(c.getAttribute('data-strat') === S.drag ? null : c, e.clientY > r.top + r.height / 2);
    });
    side.addEventListener('drop', function (e) {
      var c = S.drag && e.target.closest && e.target.closest('.rc-strat');
      if (!c) return;
      e.preventDefault();
      var list = stratList(), id = S.drag, r = c.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
      var from = -1, to = -1;
      list.forEach(function (x, i) { if (x.id === id) from = i; if (x.id === c.getAttribute('data-strat')) to = i; });
      S.drag = null; dropMarks(null);
      if (from < 0 || to < 0) { renderForm(); return; }
      var dest = to + (after ? 1 : 0);
      if (dest > from) dest--;
      if (moveStrat(id, dest)) stratsChanged(); else renderForm();
    });
    side.addEventListener('dragend', function () { if (S.drag) { S.drag = null; dropMarks(null); renderForm(); } });
    side.addEventListener('keydown', function (e) {
      var g = e.target.closest && e.target.closest('[data-strat-grip]');
      if (!g || S.busy || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      var id = g.getAttribute('data-strat-grip'), list = stratList(), i = list.indexOf(stratById(id));
      if (moveStrat(id, i + (e.key === 'ArrowUp' ? -1 : 1))) {
        stratsChanged();
        var ng = side.querySelector('[data-strat-grip="' + id + '"]');
        if (ng) ng.focus();
      }
    });
    side.addEventListener('click', function (e) {
      if (e.target.matches('summary input')) { e.stopPropagation(); return; }
      // opening a section shuts the one that was open (above it, that moves it up: keep it in sight)
      var sm = e.target.closest('summary'), sd = sm && sm.closest('details[data-sec]');
      if (sd) {
        e.preventDefault();
        if (sd.open) { sd.open = false; S.ui.open[sd.getAttribute('data-sec')] = false; }
        else { openOnly(sd); sd.scrollIntoView({ block: sd.offsetHeight > side.clientHeight - 90 ? 'start' : 'nearest' }); }
        saveUi(); return;
      }
      var td = e.target.closest('[data-th-do]');
      if (td) { threadAct(td.getAttribute('data-th-do'), td.getAttribute('data-th-id')); return; }
      if (stratClick(e)) return;
      if (shapeClick(e)) return;
      var b = e.target.closest('.rc-act');
      if (b && b.getAttribute('data-act') === 'fitscale') { scaleToFit(); return; }
      if (b && b.getAttribute('data-act') === 'fitstock') { stockToFit(); return; }
      if (b && b.getAttribute('data-act') === 'opentenons') { openTenons(); return; }
      var gb = e.target.closest('[data-grab]');
      if (gb) { grabHere(gb.getAttribute('data-grab'), gb); return; }
      if (b && b.getAttribute('data-act') === 'movezones') { moveZones().then(function () { renderForm(); refresh(); }); return; }
      if (b && b.getAttribute('data-act') === 'readmachine') { readMachine(true).then(function () { renderForm(); refresh(); }); return; }
      if (b && b.getAttribute('data-act') === 'probe-open') { probeOpen(); return; }
      if (b && /^zero-/.test(b.getAttribute('data-act') || '')) { zeroAct(b.getAttribute('data-act')); return; }
      if (b && /^adir-/.test(b.getAttribute('data-act') || '')) { adirAct(b.getAttribute('data-act'), b.getAttribute('data-v')); return; }
      var c = e.target.closest('[data-idx-pick],[data-idx-del],[data-idx-add]');
      if (!c || S.busy) return;
      var list = shownAngles();
      if (c.hasAttribute('data-idx-pick')) pickAngle(Number(c.getAttribute('data-idx-pick')));
      else if (c.hasAttribute('data-idx-del')) { list.splice(Number(c.getAttribute('data-idx-del')), 1); setAngleList(list); }
      else if (c.hasAttribute('data-idx-add')) {
        if (list.indexOf(S.ui.a) < 0) list.push(S.ui.a);
        S.ui.idxSel = list.indexOf(S.ui.a);
        setAngleList(list, true);
        if (S.ui.op !== 'index') setOp('index');
      }
    });
    // the other way round: the stock is sized for the part (thickness and length)
    function stockToFit() {
      if (!S.mesh || S.busy) return;
      var f = core.fitStockToPart(S.job, S.mesh, fitStep());
      renderForm(); persist(); invalidate(false);
      var across = f.shape === 'square' ? L(f.width) + ' square' : f.shape === 'rect' ? L(f.width).replace(/ \S+$/, '') + ' × ' + L(f.height) : 'Ø' + L(f.dia);
      flash('ok', 'Stock set to ' + across + ', ' + L(f.length) + ' long (the end in the jaws included): 1 mm to spare all round, and room past the part for the ' +
        (core.tenonLen(S.job, 'tailstock') > 0 ? 'tailstock end tenon' : 'tools') + ' and the keep-away from the tailstock. The part and the clamping distance stay.');
    }
    function fitStep() { return S.units === 'in' ? 2.54 : 1; }
    function scaleToFit() {
      if (!S.raw || S.busy) return;
      var f = core.fitScale(S.job, S.raw), drawn = shapeOn();
      if (drawn) { pfMark(); S.job.shape.pts.forEach(function (p) { pfScale(p, f.scale, f.scale); }); core.secScale(S.job.shape.secs, f.scale, f.scale); S.job.model.scale = 1; }
      else S.job.model.scale = f.scale;
      if (f.startMoved) S.job.model.part_start_x = Math.ceil(f.start * 100) / 100;
      if (drawn) { shapeCommit(); renderForm(); }
      else { renderForm(); persist(); invalidate(true); }
      var ends = 'from X' + L(S.mesh.min[0]) + (f.startMoved ? ' (Part starts at X moved out of the keep-away from the jaws)' : S.lead > 0 ? ' (after the chuck end tenon)' : ' (Part starts at X)') + ' to X' + L(f.end) + ' (' +
        (f.endBy === 'tenon' ? 'the tailstock end tenon\u2019s length' : 'room for the tools past the end; set a tenon length to leave more') + ', then the keep-away before the tailstock)';
      flash('ok', 'Scaled the part to ' + fmt(100 * f.scale, 1) + '%: ' + L(S.mesh.max[0] - S.mesh.min[0], 1) + ' long, \u00d8' + L(2 * S.mesh.rmax) + ' max. ' +
        (f.by === 'stock' ? 'The stock sets the size (1 mm to spare all round).' : 'The length sets the size: it fits ' + ends + '.'));
    }
    // the arrow keys go along the tabs
    side.addEventListener('keydown', function (e) {
      var b = e.target.closest('.rc-sidetab'), i = -1, to;
      if (!b) return;
      SIDES.forEach(function (t, q) { if (t[0] === b.getAttribute('data-side')) i = q; });
      to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: SIDES.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      to = SIDES[(to + SIDES.length) % SIDES.length][0];
      showSide(to); side.querySelector('[data-side=' + to + ']').focus({ preventScroll: true }); saveUi();
    });
    // editing a tool's settings shows that tool in 3D
    side.addEventListener('focusin', function (e) {
      var d = e.target.closest('details');
      var sec = d && d.getAttribute('data-sec');
      if (OPS.indexOf(sec) >= 0 && S.ui.op !== sec) setOp(sec);
      var sc = e.target.closest('[data-strat]');
      if (sc && S.ui.shown !== sc.getAttribute('data-strat') && sc.getAttribute('data-strat') === S.ui.strat) { S.ui.shown = S.ui.strat; project(); syncToolbar(); setOp(S.ui.op); }
      hlFocus = keyOf(e.target); showHl();
    });

    // ---------- the part of the 3D view a setting is about: highlighted, with a dimension
    // line showing what the number measures, while the setting is hovered or edited
    var hlFocus = null, hlHover = null, hlShown = null;
    function keyOf(el) {
      var gb = el && el.closest && el.closest('[data-grab]');
      if (gb) return 'grab:' + gb.getAttribute('data-grab');
      var row = el && el.closest && el.closest('.rc-row');
      if (row && row.getAttribute('data-hl')) return row.getAttribute('data-hl');
      var inp = row && row.querySelector('[data-k],[data-tool]');
      if (!inp) return null;
      return inp.getAttribute('data-k') || (inp.getAttribute('data-tool') + '.tool');
    }
    function hlText(k) {
      if (/^grab:/.test(k)) return 'jog the spindle to this side to define the edge of the keep-out zone';
      // the corner zero: all three offsets at once, as typed (they're signed)
      if (/^rig\.corner/.test(k)) {
        var c = S.job.rig.corner || {}, one = function (v) { return v === null || v === undefined || v === '' ? '' : fmt(toDisp(v, 'len', U()), qd('len', U())[2]) + (U() === 'in' ? '″' : ' mm'); };
        return { x: one(c.dx), y: one(c.dy), z: one(c.dz), key: k };
      }
      var tl = k.match(/^tenons\.(chuck|tailstock)\.len$/);
      if (tl && (S.job.tenons[tl[1]].len === null || S.job.tenons[tl[1]].len === '' || S.job.tenons[tl[1]].len === undefined)) {
        var side = sameTenons(S.job) ? null : tl[1], ts = S.mesh ? core.tenonList(S.job, S.mesh) : [];
        var t = ts.filter(function (q) { return !side || q.side === side; })[0];
        return t ? 'auto: ' + L(t.side === 'chuck' ? t.in0 - t.x0 : t.x1 - t.in1, 1) : 'auto';
      }
      if (k === 'below_axis') {
        var bs = belowShown(), lenTxt = function (v) { return L(v, 1); };
        if (bs.cap === null) return bs.used > 0 ? 'auto: ' + lenTxt(bs.used) + ' in the last program' : 'auto: only where nothing else reaches';
        return bs.cap > 0 ? 'at most ' + lenTxt(bs.cap) : 'stays above the axis';
      }
      var tc = k.match(/^rig\.tc\.(change|setter|zero)\.[xy]$/);
      if (tc) { var q = S.job.rig.tc[tc[1]]; return q ? 'X' + L(q.x, 1) + ' Y' + L(q.y, 1) + ' (machine)' : ''; }
      var f = ALL_FIELDS.filter(function (x) { return x.k === k; })[0], v = get(S.job, k);
      if (f && f.ph && (v === null || v === undefined || v === '' || (k === 'rig.tc.zso' && !(S.job.rig.tc.typed || {}).zso))) return f.ph(S.job, core, U()) + ' ' + unitLabel('len', U());
      if (!f || !f.q || v === null || v === undefined || v === '') return '';
      if (f.plus) v = Number(v) + (Number(get(S.job, f.plus)) || 0);
      return fmt(toDisp(v, f.q, U()), qd(f.q, U())[2]) + (unitLabel(f.q, U()) ? ' ' + unitLabel(f.q, U()) : '') + (f.pct && pctShown(k) !== '' ? ' (' + fmt(pctShown(k), 1) + '% of \u00d8)' : '');
    }
    // A place along the part in a check (X0.63″, X1.50″ and X1.66″): from the jaw face, the
    // same X as the 3D view's. Each one becomes a span that, hovered, shows it on the stock.
    var XAT = /X(-?\d+(?:\.\d+)?) ?(″|"|mm)(?:(\)?,? (?:and|to) )X(-?\d+(?:\.\d+)?) ?(″|"|mm))?/g;
    function markXs(box) {
      if (!box) return;
      var tw = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, null), list = [], t;
      while ((t = tw.nextNode())) if (t.parentNode && !t.parentNode.closest('button,a,.rc-xat') && /X-?\d/.test(t.nodeValue)) list.push(t);
      list.forEach(function (node) {
        var s = node.nodeValue, out = document.createDocumentFragment(), last = 0, m, any = false;
        XAT.lastIndex = 0;
        while ((m = XAT.exec(s))) {
          // X and Y together are a point on the machine (a keep-out zone), not a place along the part
          if (/^,? ?Y-?\d/.test(s.slice(m.index + m[0].length))) continue;
          var mm = function (v, u) { return Number(v) * (u === 'mm' ? 1 : 25.4); };
          var a = mm(m[1], m[2]), b = m[4] !== undefined ? mm(m[4], m[5]) : a;
          if (!isFinite(a) || !isFinite(b)) continue;
          out.appendChild(document.createTextNode(s.slice(last, m.index)));
          var sp = document.createElement('span');
          sp.className = 'rc-xat'; sp.textContent = m[0];
          sp.setAttribute('data-xat', a.toFixed(2) + ',' + b.toFixed(2));
          var U2 = function (u) { return u === 'mm' ? ' mm' : u; };
          sp.setAttribute('data-xlab', m[4] !== undefined ? 'X' + m[1] + U2(m[2]) + '|X' + m[4] + U2(m[5]) : 'X' + m[1] + U2(m[2]));
          sp.title = 'Where this is: hover to see it on the part (measured from the jaw face)';
          out.appendChild(sp);
          last = m.index + m[0].length; any = true;
        }
        if (!any) return;
        out.appendChild(document.createTextNode(s.slice(last)));
        node.parentNode.replaceChild(out, node);
      });
    }
    var xatEl = null, xatTimer = null;
    function xatOut() {
      clearTimeout(xatTimer);
      if (!xatEl) return;
      xatEl = null;
      if (PF.hl) { PF.hl = null; drawProfile(); }
      if (viewer && viewer.highlight) viewer.highlight(null);
      hlShown = null; showHl();
    }
    root.addEventListener('mouseover', function (e) {
      var el = e.target.closest && e.target.closest('[data-xat]');
      if (el === xatEl) return;
      if (!el) { xatOut(); return; }
      if ((S.ui.tab === 'prof' || splitShown()) && shapeOn() && S.mesh) {
        var xs = el.getAttribute('data-xat').split(',').map(Number);
        xatEl = el; PF.hl = [xs[0] - S.mesh.min[0], xs[1] - S.mesh.min[0]]; drawProfile();
        if (!splitShown()) return;
      }
      if (!viewer || !viewer.highlight || S.ui.tab === '2d') return;
      clearTimeout(xatTimer);
      xatEl = el;
      var key = 'at:' + el.getAttribute('data-xat'), lab = el.getAttribute('data-xlab');
      viewer.highlight(key, lab, false);
      // the view swings round to it if it's off screen, after a moment (not as the pointer passes)
      xatTimer = setTimeout(function () { if (xatEl === el && viewer) viewer.highlight(key, lab, true); }, 500);
    });
    var hlTimer = null;
    function showHl() {
      var k = hlHover || hlFocus;
      // the view swings round to it when it's off screen: at once for the setting being
      // edited, after a moment for one the pointer rests on
      var now = k && k === hlFocus;
      var any = !!(viewer && viewer.highlight && k && S.ui.tab !== '2d' && viewer.highlight(k, hlText(k), now, now));
      clearTimeout(hlTimer);
      if (any && !now) hlTimer = setTimeout(function () { if (hlHover === k && viewer) viewer.highlight(k, hlText(k), true); }, 600);
      if (viewer && viewer.highlight && !k && hlShown) viewer.highlight(null);
      hlShown = any ? k : null;
      side.querySelectorAll('.rc-row.rc-hl').forEach(function (r) { r.classList.remove('rc-hl'); });
      if (any) { var el = side.querySelector('[data-k="' + k.replace(/^grab:/, '') + '"],[data-tool="' + k.replace(/\.tool$/, '') + '"]'); var row = el && el.closest('.rc-row'); if (row) row.classList.add('rc-hl'); }
    }
    side.addEventListener('focusout', function () {
      setTimeout(function () {
        if (side.contains(document.activeElement)) return;
        hlFocus = null; showHl();
        if (S.formStale) { S.formStale = false; renderForm(); }     // changes from elsewhere came in while typing
      }, 0);
    });
    side.addEventListener('mouseover', function (e) {
      var k = keyOf(e.target);
      if (k !== hlHover) { hlHover = k; showHl(); }
    });
    side.addEventListener('mouseleave', function () { if (hlHover) { hlHover = null; showHl(); } });
    var liveTimer = null;
    function applyField(el, live) {
      var k = el.getAttribute('data-k'), op = el.getAttribute('data-tool'), pk = el.getAttribute('data-pct');
      if (op) { pickTool(op, el.value); return; }
      if (pk) {
        // the stepover as a % of the tool: the length follows, and keeps following it
        if (el.value === '' || !isFinite(Number(el.value)) || !(Number(el.value) > 0)) return;
        var po = pk.split('.')[0], pkey = pk.split('.')[1];
        S.job[po][pkey + '_pct'] = Number(el.value);
        syncPctInputs(); persist(); showHl();
        if (live) { clearTimeout(liveTimer); liveTimer = setTimeout(function () { invalidate(false); }, 120); } else invalidate(false);
        return;
      }
      if (!k) return;
      var f = ALL_FIELDS.filter(function (x) { return x.k === k; })[0];
      var v;
      if (el.type === 'checkbox') v = el.checked;
      else if (el.type === 'text' && !el.hasAttribute('data-unit')) v = el.value;
      else if (el.tagName === 'SELECT') v = (k === 'a_sign') ? Number(el.value) : el.value;
      else {
        var n = typedNum(el, f && f.q, U());
        if (String(el.value).trim() === '' && f && f.auto && !live) v = null;
        else if (f && f.q === 'pitch' && !(n > 0)) return;
        else if (!isFinite(n)) { if (!live && String(el.value).trim() !== '') markUnread(el, true); return; }
        else v = f && f.q ? shownToMm(n, f.q, U()) : n;
        markUnread(el, false);
        // 1/4" or 6mm*2 shows as the number it is, once it's in
        if (!live && v !== null && el.hasAttribute('data-unit') && String(n) !== String(el.value).trim()) el.value = n;
      }
      // stock length: what's left of it past the jaw face reaches to the tailstock centre
      if (f && f.plus && v !== null) v = v - (Number(get(S.job, f.plus)) || 0);
      // more or less in the jaws, same stock: the tailstock centre moves
      if (k === 'stock.clamp' && v !== null) S.job.tailstock_x = Number(S.job.tailstock_x) + (Number(S.job.stock.clamp) || 0) - v;
      if (f && f.num) v = Number(v);
      set(S.job, k, v);
      // a thread's own sizes: the ones worked out from this one follow, and it's a custom size now
      if (/^thread\.(d|p|starts|form|angle|depth|crest)$/.test(k)) {
        var tj = S.job.thread;
        core.threadChanged(tj, k.slice(7));
        if (tj.preset) { tj.from = tj.preset; tj.preset = ''; }
      }
      if (/^thread\./.test(k)) syncThread(el);
      // a stepover typed as a length: the length it is, whatever the tool
      if (f && f.pct) { var pp = k.split('.'); S.job[pp[0]][pp[1] + '_pct'] = null; syncPctInputs(); }
      if (/\.tool_dia$/.test(k)) syncPctInputs();
      if (k === 'stock.clamp') { var tx = side.querySelector('[data-k="tailstock_x"]'); if (tx && tx !== el) tx.value = toDisp(Number(S.job.tailstock_x) + v, 'len', U()); }
      // a machine position typed in stays until Read from ncSender is pressed
      var tk = k.match(/^rig\.tc\.(zero|change|setter|zsafe|ztop|zso)/);
      if (tk) { var tcx = S.job.rig.tc; tcx.typed = tcx.typed || {}; tcx.typed[tk[1]] = true; }
      // the spindle tool's stickout cleared: back to working it out from the tool that's in
      if (k === 'rig.tc.zso' && v === null) { delete S.job.rig.tc.typed.zso; S.job.rig.tc.zso = spindleStickout(S.job.rig.tc.ztool); }
      // the top of Z typed in: it's for the tool in there now, as the settings describe it
      if (k === 'rig.tc.ztop' && v !== null) { S.job.rig.tc.zref = core.zRefLive(S.job); S.job.rig.tc.zread = { ztop: v, tool: S.job.rig.tc.ztool }; }
      // one size for both tenons: the chuck end's fields drive both
      if (/^tenons\.chuck\./.test(k) && sameTenons(S.job)) set(S.job, k.replace('.chuck.', '.tailstock.'), v);
      if (k === 'tenons.same' && v) { S.job.tenons.tailstock.dia = S.job.tenons.chuck.dia; S.job.tenons.tailstock.depth = S.job.tenons.chuck.depth; S.job.tenons.tailstock.len = S.job.tenons.chuck.len; }
      // the corner offsets are about setting up the machine, not the toolpaths
      if (/^rig\.corner\./.test(k)) { S.zeroAsk = null; persist(); syncViewer(false); if (!live) renderZeroRows(); showHl(); return; }
      // the keep-out zones in ncSender aren't part of the toolpaths
      if (/^keepout\./.test(k)) { if (k === 'keepout.on') delete S.job.keepout.deleted; persist(); if (!live) renderForm(); refresh(); return; }
      core.prepareJob(S.job);
      var ownK = k.match(/^(corners|rough|finish|finish2|index|thread|parting)\.(stickout|tool_length)$/);
      if (ownK) {
        // a Tool Library tool's stickout and flute length live in the library: saved there,
        // and every operation with that tool takes them from it. A tool typed in here keeps
        // its own.
        var oj = S.job[ownK[1]], lt = libTool(oj.library_id);
        var mark = function (x) { if (lt && String(x.library_id) === String(lt.id)) return; x.own = Object.assign({}, x.own); x.own[ownK[2]] = true; };
        if (lt) { if (!live) libWrite(lt.id, ownK[2] === 'stickout' ? 'stickout' : 'flute_length', v); if (v === null) applyLibraryTool(ownK[1], lt, true); }
        else mark(oj);
        // one tool number is one tool: the other operations with it follow
        if (v !== null) allStrats().forEach(function (x) {
          if (x === oj || Number(x.tool_number) !== Number(oj.tool_number) || Math.abs(Number(x.tool_dia) - Number(oj.tool_dia)) > 0.005) return;
          x[ownK[2]] = v; mark(x);
        });
        if (v !== null) core.sameTool(S.job, ownK[1], true).forEach(function (o) {
          S.job[o][ownK[2]] = v; mark(S.job[o]);
          var oel = side.querySelector('[data-k="' + o + '.' + ownK[2] + '"]');
          if (oel && oel !== el) oel.value = toDisp(v, 'len', U());
        });
      }
      if (/\.(tool_(dia|number)|taper_deg|shank_dia)$/.test(k)) {
        var o = k.split('.')[0];
        S.job[o].library_id = null;
        S.job[o].tool_desc = toolText(o, S.job[o]);
        var sel = side.querySelector('[data-tool=' + o + ']');
        if (sel) sel.value = '';
      }
      // (a library bit's angle isn't in the library: typed here, it's still that tool)
      if (/^thread\.tip_/.test(k) && S.job.thread.library_id == null) S.job.thread.tool_desc = toolText('thread', S.job.thread);
      if (k === 'index.auto') S.job.index.auto_chosen = !!v;
      if (k === 'a_sign') S.job.a_checked = true;
      persist(); syncToolbar();
      var tg = S.ui.strat && side.querySelector('[data-strat="' + S.ui.strat + '"] .rc-sdesc');
      if (tg) { var os = stratById(S.ui.strat); if (os) tg.textContent = stratTag(os); }
      if ((k === 'finish.shape' || k === 'finish2.shape' || k === 'index.shape') && v === 'taper') {
        var oj = S.job[k.split('.')[0]];
        if (!(oj.tool_dia < oj.shank_dia)) oj.tool_dia = Math.min(1.0, oj.shank_dia / 2);
      }
      if ((k === 'finish.shape' || k === 'finish2.shape' || k === 'index.shape') && /\.shape$/.test(k)) {
        var o2 = k.split('.')[0];
        S.job[o2].tool_desc = fmt(S.job[o2].tool_dia, 3) + 'mm ' + core.toolKind(S.job, o2) + ' end mill';
        S.job[o2].library_id = null;
      }
      if (!live && /^thread\.(d|p|starts|hand|form|angle|depth|crest|tip_angle)$/.test(k)) { renderForm(); invalidate(false); return; }
      if (k === 'finish.shape' || k === 'finish.pattern' || k === 'finish2.shape' || k === 'finish2.enabled' || k === 'index.shape' || k === 'stock.shape' || k === 'parting.enabled' || k === 'index.enabled' || k === 'index.auto' || k === 'tenons.ends' || k === 'tenons.same' || k === 'rig.tc.route') { renderForm(); invalidate(false); return; }
      if (k === 'rig.chuck.jaws') { syncViewer(false); showHl(); return; }
      if (k === 'thread.nut_gap') { refresh(); return; }
      if (live) {
        clearTimeout(liveTimer);
        liveTimer = setTimeout(function () { invalidate(f && f.remesh); }, 120);
      } else invalidate(f && f.remesh);
    }
    side.addEventListener('change', function (e) {
      if (e.target.hasAttribute('data-setup-name')) {
        setupNow().name = e.target.value.trim() || 'Setup ' + (S.job.setup + 1);
        persist(); renderForm(); syncToolbar(); refresh();
        return;
      }
      if (e.target.hasAttribute('data-th')) { threadField(e.target); return; }
      if (e.target.hasAttribute('data-shape')) { shapeField(e.target, false); return; }
      if (e.target.hasAttribute('data-sec')) { secField(e.target, false); return; }
      applyField(e.target, false);
    });
    side.addEventListener('input', function (e) {
      if (e.target.hasAttribute('data-shape')) { shapeField(e.target, true); return; }
      if (e.target.hasAttribute('data-sec')) { secField(e.target, true); return; }
      if (e.target.type === 'number' || e.target.hasAttribute('data-unit')) applyField(e.target, true);
    });
    // Up and Down step a unit field (Shift 10, Alt 0.1, Ctrl 0.001); Enter and leaving it turn 1/4" into its number
    if (window.NcUnitInput) window.NcUnitInput.wireUnitFields(side, { imperial: function () { return U() === 'in'; } });
    // keep: re-syncing a linked tool when Rotary CAM opens: what you set here yourself (its
    // stickout, its flute length) stays yours; picking the tool again takes the library's
    function applyLibraryTool(op, t, keep, obj) {
      var j = obj || S.job[op], own = keep && j.own || {};
      if (!keep) delete j.own;
      if (j.tip_angle !== undefined) {
        // a thread's bit: the library has no angle for it, so it's read from the name when the
        // tool is picked. What's typed here after that stays (the library is read every 4 s)
        var bit = keep ? null : threadBitOf(t);
        j.tool_dia = t.diameter;
        if (bit) { j.tip_angle = bit.tip_angle; j.tip_dia = bit.tip_dia; }
        else if (!keep && !(Number(j.tip_angle) > 0)) j.tip_angle = 60;
      } else if (t.kind === 'v bit' && j.taper_deg !== undefined) {
        // ncSender keeps tapered balls as V-bits: its diameter is the shank; the tip and taper
        // come from the library when it has them, otherwise they stay as set here
        j.shape = 'taper'; j.shank_dia = t.diameter;
        if (t.taperAngle) j.taper_deg = t.taperAngle;
        if (t.tipRadius) j.tool_dia = 2 * t.tipRadius;
        else if (!(j.tool_dia < t.diameter)) j.tool_dia = Math.min(1.0, t.diameter / 2);
      } else {
        if (j.shape !== undefined) j.shape = t.kind === 'flat' ? 'flat' : 'ball';
        j.tool_dia = t.diameter;
      }
      if (t.fluteLength && !own.tool_length) j.tool_length = t.fluteLength;
      // how far it sticks out: the library's when it has one; at least its flutes plus a little
      if (own.stickout) { /* yours */ }
      else if (t.stickout) j.stickout = t.stickout;
      else if (j.tool_length && !(Number(j.stickout) >= j.tool_length + 2)) j.stickout = Math.round((j.tool_length + 6) * 100) / 100;
      j.tool_number = t.number;
      j.tool_desc = t.name;
    }
    function pickTool(op, id) {
      var t = S.tools.filter(function (x) { return String(x.id) === String(id); })[0];
      S.job[op].library_id = t ? t.id : null;
      if (t) {
        applyLibraryTool(op, t);
        var sib = core.sameTool(S.job, op, true)[0];
        if (sib) ['stickout', 'tool_length'].forEach(function (q) {
          if (!(Number(S.job[sib][q]) > 0) || (q === 'stickout' ? t.stickout : t.fluteLength)) return;
          S.job[op][q] = S.job[sib][q];
          if (S.job[sib].own && S.job[sib].own[q]) { S.job[op].own = Object.assign({}, S.job[op].own); S.job[op].own[q] = true; }
        });
      }
      setOp(op);
      renderForm(); persist(); invalidate(false);
    }

    // ---------- the Tool Library: what Rotary CAM uses of each tool
    function mapTools(r) {
      var list = Array.isArray(r) ? r : (r && r.tools) || [];
      return list.filter(function (t) { return t && Number(t.diameter) > 0; }).map(function (t) {
        var num = S.numbering === 'toolId' ? (t.toolId != null ? t.toolId : t.id) : (t.toolNumber != null ? t.toolNumber : (t.toolId != null ? t.toolId : t.id));
        var dm = t.dimensions || {};
        return { id: t.id, number: num, name: t.name || (t.diameter + ' mm'), kind: toolKind(t), diameter: Number(t.diameter), fluteLength: Number(dm.flute_length) || null, stickout: Number(dm.stickout) > 0 ? Number(dm.stickout) : null,
          taperAngle: Number(dm.taper_angle) > 0 ? Number(dm.taper_angle) : null, tipRadius: Number(dm.radius) > 0 ? Number(dm.radius) : null };
      });
    }
    function libTool(id) { return id == null ? null : S.tools.filter(function (x) { return String(x.id) === String(id); })[0] || null; }
    // every operation linked to a library tool takes it as the library has it now
    function relinkTools() {
      allStrats().forEach(function (j) {
        if (j.library_id == null) return;
        var t = libTool(j.library_id);
        if (t) applyLibraryTool(core.slotOf(j), t, true, j);
        else j.library_id = null;
      });
      core.prepareJob(S.job);
    }
    // Before 0.14.0 a stickout or flute length typed here for a library tool stayed here
    // ("own"): it goes to the library now, once, and the library has the say from then on
    function libraryOwn() {
      var done = {};
      allStrats().forEach(function (j) {
        var t = libTool(j.library_id);
        if (!t || !j.own) return;
        ['stickout', 'tool_length'].forEach(function (q) {
          if (!j.own[q]) return;
          delete j.own[q];
          var key = q === 'stickout' ? 'stickout' : 'flute_length', v = Number(j[q]), cur = q === 'stickout' ? t.stickout : t.fluteLength;
          if (v > 0 && !done[t.id + key] && !(cur && Math.abs(cur - v) < 0.005)) { done[t.id + key] = true; libWrite(t.id, key, v); }
        });
        if (!Object.keys(j.own).length) delete j.own;
      });
    }
    // Save a library tool's stickout or flute length (mm; null clears it) in the Tool Library.
    // ncSender replaces the whole tool, so it's read fresh and only these change. Until
    // ncSender has it, what was typed here stands (`pending`), whatever a read says.
    var LIB = RC.lib = RC.lib || { pending: {}, chain: null };
    function libWrite(id, key, v) {
      var p = LIB.pending[id] = LIB.pending[id] || {};
      p[key] = v > 0 ? Math.round(v * 1000) / 1000 : null;
      var t = libTool(id);
      if (t) { if (key === 'stickout') t.stickout = p[key]; else t.fluteLength = p[key]; }
      S.libFailed = null;
      LIB.chain = (LIB.chain || Promise.resolve()).then(function () {
        var now = Object.assign({}, LIB.pending[id] || {});
        if (!Object.keys(now).length) return null;
        return api.get('/api/tools').then(function (r) {
          var tool = (Array.isArray(r) ? r : (r && r.tools) || []).filter(function (x) { return x && String(x.id) === String(id); })[0];
          if (!tool) throw new Error('it’s no longer in the Tool Library');
          tool.dimensions = Object.assign({}, tool.dimensions);
          Object.keys(now).forEach(function (k) { tool.dimensions[k] = now[k]; });
          return fetch(host.base + '/api/tools/' + encodeURIComponent(id), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tool) }).then(function (res) {
            if (!res.ok) return res.json().catch(function () { return {}; }).then(function (e) { throw new Error(e.error || ('ncSender said ' + res.status)); });
          });
        }).then(function () {
          var q = LIB.pending[id] || {};
          Object.keys(now).forEach(function (k) { if (q[k] === now[k]) delete q[k]; });
        }).catch(function (err) {
          delete LIB.pending[id];
          S.libFailed = 'Couldn’t save ' + (t ? 'T' + t.number + '’s ' : 'the ') + (key === 'stickout' ? 'stickout' : 'flute length') + ' to the Tool Library (' + err.message + '). It’s used here for now; set it again to retry.';
          if (document.body.contains(root)) refresh();
        });
      });
      return LIB.chain;
    }
    // the library as ncSender has it now (read every few seconds): a change made there, in
    // another plugin or on another computer, comes in here
    function takeLibrary(r) {
      if (r === null) return;
      var tools = mapTools(r);
      tools.forEach(function (t) {
        var p = LIB.pending[t.id];
        if (p && 'stickout' in p) t.stickout = p.stickout;
        if (p && 'flute_length' in p) t.fluteLength = p.flute_length;
      });
      var sig = function (l) { return JSON.stringify(l); };
      if (sig(tools) === sig(S.tools)) return;
      var before = jobKey(), mine = JSON.parse(JSON.stringify(S.job)), had = !!S.program;
      S.tools = tools;
      relinkTools();
      project();
      if (jobKey() === before) { if (!formBusy()) renderForm(); else S.formStale = true; return; }
      persist();
      var what = changedLabels(mine, S.job), list = what.labels.length ? what.labels.slice(0, 4).join(', ') + (what.labels.length > 4 ? ' and ' + (what.labels.length - 4) + ' more' : '') : 'a tool';
      if (S.program && S.resultKey !== jobKey()) { invalidate(false); showPaths(); }
      if (had && !S.program) S.toast = S.dropNote = { kind: 'warn', text: 'The Tool Library changed (' + list + '), so the toolpaths no longer matched it and were dropped: generate again.' };
      else S.toast = { kind: 'ok', text: 'Took the Tool Library’s changes: ' + list + '.' };
      if (!formBusy()) renderForm(); else S.formStale = true;
      syncViewer(false);
      refresh();
    }
    function formBusy() { return side.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName); }

    // ---------- ncSender Pro's keep-out zones: Rotary CAM keeps two of its own, from the setup
    // (core.zoneBoxes), placed from the rotary's work zero. A work zero that has moved away
    // from where they were placed (a job on the table, say) doesn't drag them along: that
    // asks first. A zone of ours switched off in Settings stays off; deleting both there
    // turns this off. Every other zone is read for the route round the rotary and the check.
    var ZONES = RC.zones = RC.zones || { all: null, busy: null, last: null };
    function zoneMine(z) { return z && (z.id === core.ZONE_IDS.head || z.id === core.ZONE_IDS.tail); }
    function takeZones(app) {
      if (!S.pro || !app) return;
      var k = app.keepout, list = k && Array.isArray(k.zones) ? k.zones : [];
      ZONES.all = list;
      var others = list.filter(function (z) { return z && !zoneMine(z) && z.enabled !== false; }).map(function (z) {
        return { id: z.id, name: z.name || '', enabled: true, minX: z.min ? z.min.x : z.minX, minY: z.min ? z.min.y : z.minY, maxX: z.max ? z.max.x : z.maxX, maxY: z.max ? z.max.y : z.maxY };
      });
      var tc = S.job.rig.tc;
      if (JSON.stringify(tc.zones || []) !== JSON.stringify(others)) {
        var before = jobKey();
        tc.zones = others;
        if (jobKey() !== before) { persist(); if (S.program && S.resultKey !== jobKey()) { invalidate(false); showPaths(); S.toast = S.dropNote = { kind: 'warn', text: 'ncSender’s keep-out zones changed, so the tool change routes were made again: generate again.' }; } }
      }
    }
    // the work zero the zones go by: what ncSender says the work offset is (or one typed in)
    function zoneZero() {
      var z = S.job.rig.tc.zero;
      return z && isFinite(z.x) && isFinite(z.y) ? { x: Number(z.x), y: Number(z.y) } : null;
    }
    // What Rotary CAM's zones in ncSender should be now: { want, why, moved }
    function zonePlan() {
      var ko = S.job.keepout, z = zoneZero();
      if (!S.pro) return { why: 'pro' };
      if (!ko.on) return { want: [] };
      if (!z) return { why: 'zero' };
      if (core.zNotOnAxis(S.job)) return { why: 'axis' };
      var at = ko.at && isFinite(ko.at.x) && isFinite(ko.at.y) ? ko.at : null;
      var moved = at && Math.hypot(z.x - at.x, z.y - at.y) > 1 ? { dx: z.x - at.x, dy: z.y - at.y } : null;
      // within 1 mm (zeroed again, probed again): they follow, or X0 could end up inside the
      // headstock zone, which stops 0.1 mm short of it
      return { want: core.zonesFor(S.job, moved ? at : z, PLUGIN_ID), moved: moved, at: moved ? at : z };
    }
    // put them in ncSender's settings when they differ (the other zones kept as they are)
    function syncZones() {
      if (!S.pro || ZONES.busy || ZONES.all === null) return ZONES.busy || Promise.resolve();
      var pl = zonePlan(), wasMoved = JSON.stringify(S.zoneMoved || null);
      S.zoneMoved = pl.moved || null;
      var shown = function () { if (JSON.stringify(S.zoneMoved) !== wasMoved && document.body.contains(root)) refresh(); };
      if (!pl.want) { shown(); return Promise.resolve(); }
      var ko = S.job.keepout;
      var key = function (l) { return JSON.stringify(l.map(function (z) { return [z.id, z.name, z.enabled !== false, +z.minX, +z.minY, +z.maxX, +z.maxY]; }).sort()); };
      // what to put there, given what ncSender has: null when it's already right, or when
      // both of ours have gone from ncSender after we put them there (deleted in Settings)
      var wanted = function (all) {
        var mine = all.filter(zoneMine);
        if (ko.on && ko.placed && !mine.length) {
          ko.on = false; ko.placed = false; ko.deleted = true; persist();
          S.toast = { kind: 'warn', text: 'Rotary CAM’s keep-out zones were deleted in ncSender’s settings, so it no longer keeps them. Turn them on again under Settings › Spindle & keep-out zones.' };
          if (!formBusy()) renderForm();
          if (document.body.contains(root)) refresh();
          return null;
        }
        var want = pl.want.map(function (w) {
          var had = mine.filter(function (z) { return z.id === w.id; })[0];
          if (had && had.enabled === false) w.enabled = false;        // switched off in Settings: stays off
          return w;
        });
        if (key(want) === key(mine)) { if (ko.on && !ko.placed) { ko.placed = true; ko.at = pl.at; persist(); } return null; }
        return want;
      };
      if (!wanted(ZONES.all)) { shown(); return Promise.resolve(); }
      // read them fresh, and write only what's still needed (the other zones as they are)
      ZONES.busy = api.get('/api/settings').then(function (app) {
        var k = app && app.keepout || {}, all = Array.isArray(k.zones) ? k.zones : [];
        ZONES.all = all;
        var want = wanted(all);
        if (!want) return;
        var zones = all.filter(function (z) { return !zoneMine(z); }).concat(want);
        return fetch(host.base + '/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepout: { zones: zones } }) }).then(function (r) {
          if (!r.ok) throw new Error('ncSender said ' + r.status);
          ZONES.all = zones;
          ko.placed = want.length > 0;
          if (want.length) ko.at = pl.at;
          S.zoneFailed = null;
          persist();
        });
      }).catch(function (err) { S.zoneFailed = 'Couldn’t update Rotary CAM’s keep-out zones in ncSender (' + err.message + ').'; }).then(function () {
        ZONES.busy = null;
        if (document.body.contains(root)) refresh();
      });
      return ZONES.busy;
    }
    // the work zero has moved since the zones were placed: put them at the rotary as it is now
    // (after any write under way: that one would put the old place back when it finishes)
    function moveZones() {
      return Promise.resolve(ZONES.busy).then(function () {
        var ko = S.job.keepout;
        ko.at = zoneZero(); ko.left = null; S.zoneMoved = null; persist();
        return syncZones();
      });
    }
    // told to leave the zones where they are, with the work zero where it is now
    function zonesLeft() {
      var l = S.job.keepout.left, z = zoneZero();
      return !!(l && z && Math.hypot(z.x - l.x, z.y - l.y) <= 1);
    }
    // The lines under Spindle & keep-out zones: what's in ncSender and why
    function zoneInfoLines() {
      var pl = zonePlan(), ko = S.job.keepout, out = [];
      if (pl.why === 'zero') out.push('Waiting for the rotary’s work zero: connect ncSender to the controller, or type it in under Tool changes.');
      else if (pl.why === 'axis') out.push('Z zero isn’t on the rotary axis yet, so the work offset can’t be the rotary’s: the zones go in once it is.');
      else if (!ko.on) out.push(ko.deleted ? 'Off: its zones were deleted in ncSender\u2019s settings. Turn this on to put them back.' : 'Off: Rotary CAM keeps no zones in ncSender.');
      else (pl.want || []).forEach(function (w) {
        out.push(esc(w.name) + (w.enabled === false ? ' (switched off in ncSender)' : '') + ': X ' + esc(L(w.minX)) + ' to ' + esc(L(w.maxX)) + ', Y ' + esc(L(w.minY)) + ' to ' + esc(L(w.maxY)) + ' (machine).');
      });
      if (pl.moved) out.push('<span style="color:#d97706"><b>The work zero (G54) has moved ' + esc(L(Math.hypot(pl.moved.dx, pl.moved.dy), 1)) + ' since these zones were placed</b>, so they’ve stayed where they were, round the rotary as it was. That’s right if G54 is set for something else for now (a job on the table): leave them. If the rotary itself was moved, or zeroed again your own way, press the button below to put the zones round it where G54 says it is now. (Probe the chuck does this for you.)</span>');
      if (S.zoneFailed) out.push('<span style="color:#d64545">' + esc(S.zoneFailed) + '</span>');
      var others = (S.job.rig.tc.zones || []).map(function (z) { return z.name || 'unnamed'; });
      if (others.length) out.push('Other zones in ncSender: ' + esc(others.join(', ')) + '. Tool change routes go round them, and the program is checked against them all.');
      return out.join('<br>');
    }
    function zoneInfoHtml() {
      return '<div class="rc-row rc-wide"><div class="rc-hint rc-zoneinfo" style="margin:0">' + zoneInfoLines() + '</div></div>' +
        '<div class="rc-row rc-wide rc-zonemove"' + (S.zoneMoved ? '' : ' hidden') + '><button class="rc-btn rc-act" type="button" data-act="movezones" title="Puts Rotary CAM’s keep-out zones in ncSender round the rotary where the work zero (G54) says it is now. Only press it if G54 is on the rotary: if G54 is set for a job on the table, the zones would land over that job instead.">Move the zones to the rotary</button></div>';
    }
    // where the program travels through any zone, as ncSender checks it before it starts
    var zoneHitMemo = { k: null, v: [] };
    function zoneHits() {
      if (!S.pro || !S.program || !S.program.gcode || ZONES.all === null) return [];
      var z = zoneZero();
      if (!z) return [];
      var off = ZONES.off || [];
      var zones = ZONES.all.filter(function (q) { return q && q.enabled !== false && off.indexOf(q.id) < 0; });
      // ours as they'll be, not as they were when last read
      var pl = zonePlan();
      if (pl.want) zones = zones.filter(function (q) { return !zoneMine(q); }).concat(pl.want.filter(function (q) { return q.enabled !== false && off.indexOf(q.id) < 0; }));
      var k = S.resultKey + '|' + JSON.stringify(zones) + '|' + z.x + ',' + z.y;
      if (zoneHitMemo.k !== k) zoneHitMemo = { k: k, v: core.programZoneHits(S.program.gcode, zones, z) };
      return zoneHitMemo.v;
    }

    // ---------- ncSender's own model of the rotary (its Settings › 4th axis fixture), drawn in
    // place of the simple shapes (Chuck & headstock › 3D view of the rotary). It's one of the
    // files of ncSender's own page: found by name in the page's script (with the build's hash),
    // read once per page. Anything missing (an older ncSender, none set): the simple shapes.
    var FIXTURES = { vortex: { mesh: 'vortex', name: 'Sienci Vortex' }, vortex48: { mesh: 'vortex', name: 'Sienci Vortex 48\u2033', extend: 457.2 }, k12: { mesh: 'k12', name: 'K12-100 4-jaw rotary' } };
    RC.fx = RC.fx || { id: null, info: null, buf: null, loading: null };
    function takeFixture(app) {
      if (!app) return;
      var id = typeof app.rotaryFixture === 'string' && FIXTURES[app.rotaryFixture] ? app.rotaryFixture : null;
      if (id === RC.fx.id) return;
      RC.fx.id = id; RC.fx.buf = null; RC.fx.info = null;
      if (!id) { if (viewer && viewer.setFixture) viewer.setFixture(null); if (!formBusy()) renderForm(); return; }
      var fx = FIXTURES[id];
      RC.fx.loading = ncAsset(fx.mesh + '-', '.ncfx').then(function (url) {
        return url ? fetch(url).then(function (r) { return r.ok ? r.arrayBuffer() : null; }) : null;
      }).then(function (buf) {
        RC.fx.loading = null;
        if (RC.fx.id !== id || !buf) return;
        RC.fx.buf = buf; RC.fx.info = { id: id, name: fx.name, extend: fx.extend || 0 };
        if (viewer && viewer.setFixture && !viewer.setFixture(buf, RC.fx.info)) { RC.fx.buf = null; RC.fx.info = null; }
        if (!formBusy()) renderForm(); else S.formStale = true;
      }, function () { RC.fx.loading = null; });
    }
    // a file of ncSender's own page by how its name starts and ends ('k12-', '.ncfx'): one the
    // page has fetched already, else named in one of its scripts, next to that script
    function ncAsset(stem, ext) {
      var q = function (t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
      var name = q(stem) + '[\\w-]{4,24}' + q(ext);
      try {
        var seen = performance.getEntriesByType('resource').map(function (e) { return e.name; }).filter(function (n) { return new RegExp('/' + name + '$').test(n.replace(/[?#].*$/, '')); })[0];
        if (seen) return Promise.resolve(seen);
      } catch (e) {}
      var srcs = Array.prototype.map.call(document.querySelectorAll('script[src]'), function (el) { return el.src; }).filter(function (u) { return /\.js(\?|#|$)/.test(u); });
      var at = function (i) {
        if (i >= srcs.length) return null;
        return fetch(srcs[i]).then(function (r) { return r.ok ? r.text() : ''; }).then(function (txt) {
          var m = new RegExp('["\'`/](' + name + ')["\'`]').exec(txt);
          return m ? new URL(m[1], srcs[i]).href : at(i + 1);
        }, function () { return at(i + 1); });
      };
      return Promise.resolve(at(0));
    }
    // ncSender's keep-out zones (Pro) as the 3D view draws them: X from the jaw face, Y from the
    // axis, from where the work zero is now. Rotary CAM's own as they'll be (as zoneHits has them)
    function zonesShown() {
      if (!S.pro || typeof ZONES === 'undefined' || !ZONES || !ZONES.all) return [];
      var z = zoneZero(), off = ZONES.off || [], pl = zonePlan();
      var list = ZONES.all.filter(function (q) { return q && q.enabled !== false && off.indexOf(q.id) < 0; });
      if (pl.want) list = list.filter(function (q) { return !zoneMine(q); }).concat(pl.want.filter(function (q) { return q.enabled !== false && off.indexOf(q.id) < 0; }));
      if (!z) return S.job.keepout.on ? core.zoneBoxes(S.job).map(function (b) { return { name: b.name, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1 }; }) : [];
      var dx = core.x0Ahead(S.job) + (Number(S.job.chuck_face_x) || 0) - z.x;
      return list.map(core.zoneRect).filter(Boolean).map(function (r) { return { name: r.name, x0: r.x0 + dx, x1: r.x1 + dx, y0: r.y0 - z.y, y1: r.y1 - z.y }; });
    }

    // ---------- where the rotary and the tool change are on the machine (from ncSender)
    // The rotary's zero is the active work offset (X0 at the jaw face, Y0 Z0 on the axis);
    // the tool change position and the tool setter come from the Manual Tool Changer, and
    // the travel height from ncSender's Safe Z. A position typed in stays until `force`.
    var MTC = 'com.ncsender.manualtoolchange';
    function readMachine(force) {
      var tc = S.job.rig.tc, typed = force ? {} : (tc.typed || {}), got = { at: Date.now() };
      var nums = function (str) { return String(str || '').split(',').map(function (v) { return parseFloat(v); }); };
      var inch = S.fw && S.fw['13'] && String(S.fw['13'].value !== undefined ? S.fw['13'].value : S.fw['13'].Value) === '1' ? 25.4 : 1;
      var quiet = function (pr) { return pr.catch(function () { return null; }); };
      return Promise.all([quiet(api.get('/api/server-state')), quiet(api.get('/api/plugins')), quiet(api.get('/api/settings'))]).then(function (r) {
        var ms = r[0] && (r[0].machineState || r[0].MachineState) || null;
        if (!ms || ms.connected === false) S.wo = null;
        if (ms && ms.connected !== false) {
          var ws = String(ms.workspace || 'G54').toLowerCase(), off = nums(ms[ws] || ms.g54);
          S.wo = off.length >= 3 && isFinite(off[0]) && isFinite(off[1]) && isFinite(off[2]) ? { ws: ws.toUpperCase(), x: off[0] * inch, y: off[1] * inch, z: off[2] * inch, status: String(ms.status || '') } : null;
          if (off.length >= 2 && isFinite(off[0]) && isFinite(off[1]) && !typed.zero) { tc.zero = { x: off[0] * inch, y: off[1] * inch, z: isFinite(off[2]) ? off[2] * inch : null }; got.zero = ws.toUpperCase(); }
          var mp = nums(ms.MPos || ms.mPos), tx = Number(ms.maxTravelX), ty = Number(ms.maxTravelY);
          // Z: ncSender checks a program against machine Z0 (the top) and the bottom of the
          // travel using the work offset as it is now, the tool in the spindle's length included
          var wco = nums(ms.WCO || ms.wco), tz = Number(ms.maxTravelZ), wz = isFinite(wco[2]) ? wco[2] : off[2];
          // an unhomed machine's coordinates start wherever it was switched on: no Z travel then
          if (ms.homed === false && !typed.ztop) { tc.ztop = tc.zbot = null; got.zNotHomed = true; }
          else if (isFinite(wz) && !typed.ztop) {
            var topM = mp[2] > 0.5 && tz > 0 ? tz : 0;
            tc.ztop = topM - wz * inch;
            tc.zbot = tz > 0 ? topM - tz - wz * inch : null;
            var tn = Number(ms.tool);
            tc.ztool = tn > 0 ? tn : null;
            if (!typed.zso) tc.zso = spindleStickout(tc.ztool);
            // what's in the spindle, worked out once per reading of the machine: kept while
            // the stickouts are edited here, taken again when Z or the tool changes
            var zr0 = tc.zread || {};
            if (!(tc.zref && Number(tc.zref.so) > 0) || !(Math.abs(Number(zr0.ztop) - tc.ztop) < 0.01) || String(zr0.tool || '') !== String(tc.ztool || '')) {
              tc.zref = core.zRefLive(S.job); tc.zread = { ztop: tc.ztop, tool: tc.ztool };
            }
            got.ztop = true;
          }
          if (tx > 0 && ty > 0) {
            var neg = !(mp[0] > 0.5) && !(mp[1] > 0.5);
            tc.limits = { x: neg ? [-tx, 0] : [0, tx], y: neg ? [-ty, 0] : [0, ty] };
          }
        }
        var app = r[2] || {};
        takeZones(r[2]); takeFixture(r[2]);
        if (isFinite(Number(app.safeZHeight)) && app.safeZHeight !== null && !typed.zsafe) { tc.zsafe = Number(app.safeZHeight); got.zsafe = true; }
        var plugins = Array.isArray(r[1]) ? r[1] : (r[1] && r[1].plugins) || [];
        var mtc = plugins.filter(function (p) { return p && (p.id === MTC || p.Id === MTC); })[0];
        if (!mtc || mtc.enabled === false) { got.mtc = mtc ? 'off' : 'none'; return got; }
        return quiet(api.get('/api/plugins/' + MTC + '/settings')).then(function (st) {
          var ok = function (q) { return q && isFinite(Number(q.x)) && isFinite(Number(q.y)); };
          if (st && ok(st.parking) && !typed.change) { tc.change = { x: Number(st.parking.x), y: Number(st.parking.y) }; got.change = true; }
          if (st && ok(st.toolSetter) && !typed.setter) { tc.setter = { x: Number(st.toolSetter.x), y: Number(st.toolSetter.y) }; got.setter = true; }
          got.mtc = 'on';
          return got;
        });
      }).then(function (g) {
        if (force) tc.typed = {};
        S.tcRead = g;           // (not in the job: it would change the toolpaths' key every time)
        persist();
        syncZones();
        return g;
      });
    }
    // the stickout of tool tn: from this job's operations, or from the Tool Library
    function spindleStickout(tn) {
      var so = null;
      if (!(Number(tn) > 0)) return null;
      core.opsInOrder(S.job).forEach(function (op) { if (so === null && String(S.job[op].tool_number) === String(tn) && Number(S.job[op].stickout) > 0) so = Number(S.job[op].stickout); });
      if (so === null) S.tools.forEach(function (t) { if (so === null && String(t.number) === String(tn) && Number(t.stickout) > 0) so = Number(t.stickout); });
      return so;
    }
    function tcInfoHtml() {
      return '<div class="rc-row rc-wide"><div class="rc-hint rc-tcinfo" style="margin:0">' + tcInfoLines() + '</div></div>' +
        '<div class="rc-row rc-wide"><button class="rc-btn rc-act" type="button" data-act="readmachine" title="Read the rotary zero (G54), the tool change position and tool setter (Manual Tool Changer) and Safe Z from ncSender again">Read from ncSender</button></div>';
    }
    function tcInfoLines() {
      var tc = S.job.rig.tc || {}, g = S.tcRead || null, info = core.tcInfo(S.job), P = function (q) { return q ? 'X' + L(q.x, 1) + ' Y' + L(q.y, 1) : '\u2014'; };
      var lines = [];
      if (!tc.route) lines.push('Off: tool changes go wherever ncSender takes them.');
      else if (info) lines.push('On: round the rotary to the tool change position at ' + P(tc.change) + ', rotary zero at ' + P(tc.zero) + ' (machine).');
      else lines.push('Waiting for ' + (!tc.zero ? 'the rotary zero (G54)' : 'the tool change position') + ': tool changes go straight until it\u2019s known.');
      if (g) {
        var src = [];
        if (g.zero) src.push('the rotary zero from the controller\u2019s ' + g.zero);
        if (g.change) src.push('the tool change position' + (g.setter ? ' and tool setter' : '') + ' from the Manual Tool Changer');
        if (g.zsafe) src.push('Safe Z from Settings');
        if (g.ztop) src.push('the Z travel from the work offset' + (tc.ztool ? ' (T' + tc.ztool + ' in the spindle' + (tc.zso ? ', ' + L(tc.zso, 1) + ' stickout' : '') + ')' : ''));
        if (g.zNotHomed) lines.push('The machine isn\u2019t homed, so its Z travel isn\u2019t known: home it and press Read from ncSender.');
        else if (core.zNotOnAxis(S.job)) lines.push('Z isn\u2019t zeroed on the rotary axis yet (ncSender has Z0 at the top of the Z travel), so the Z travel can\u2019t be checked. Zero Z on the rotary centreline, then press Read from ncSender.');
        var zf = core.zFit(S.job);
        if (zf) lines.push('With Z at the top, the tip of ' + (zf.ref.how === 'first' ? 'T' + zf.ref.tool + ' (taken to be the tool in the spindle)' : zf.ref.how === 'tool' ? 'T' + zf.ref.tool : 'the tool in the spindle') + ', ' + L(zf.ref.so) + ' stickout, is ' + L(zf.ztop) + ' above the axis: with this stock, tools can stick out up to ' + L(zf.soMax) + '.');
        lines.push(src.length ? 'Read ' + new Date(g.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + ': ' + src.join(', ') + '.' : 'ncSender didn\u2019t say where things are (not connected?). Type them in below.');
        if (g.mtc === 'none' || g.mtc === 'off') lines.push('The Manual Tool Changer isn\u2019t ' + (g.mtc === 'off' ? 'on' : 'installed') + ': type the tool change position in.');
      }
      var typed = Object.keys(tc.typed || {});
      if (typed.length) lines.push('Typed in: ' + typed.map(function (k) { return { zero: 'rotary zero', change: 'tool change', setter: 'tool setter', zsafe: 'safe Z', ztop: 'top of Z', zso: 'stickout of the tool in the spindle' }[k]; }).join(', ') + ' (kept until you read from ncSender again).');
      return lines.map(esc).join('<br>');
    }

    // ---------- work zero from a corner of the rotary
    // Zero X, Y and Z on a corner of the rotary (touch block, 3D probe), then move the work
    // offset by the measured corner-to-axis offsets so X0 is the jaw face and Y0 Z0 the axis.
    // Sent like ncSender's own probe routines: in mm (G21) for the one line, then back to
    // whichever units the controller was in.
    var WS_P = { G54: 1, G55: 2, G56: 3, G57: 4, G58: 5, G59: 6 };
    function P3(q) { return 'X' + L(q.x, U() === 'in' ? 4 : 3).replace(/ \S+$/, '') + ' Y' + L(q.y, U() === 'in' ? 4 : 3).replace(/ \S+$/, '') + ' Z' + L(q.z, U() === 'in' ? 4 : 3); }
    function near(a, b, tol) { return a && b && Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol && Math.abs(a.z - b.z) <= tol; }
    function zeroInfoHtml() {
      var cz = core.cornerZero(S.job, null), a = S.zeroAsk, wo = S.wo, rows = [];
      var hint = function (h) { rows.push('<div class="rc-row rc-wide" data-hl="rig.corner"><div class="rc-hint" style="margin:0">' + h + '</div></div>'); };
      hint(esc('Once the rotary is on the table: zero X, Y and Z on the corner shown in 3D (touch block or 3D probe), then press Move zero to the rotary axis. It adds the offsets below to the work offset, so X0 is the jaw face and Y0 Z0 the rotary axis.'));
      if (!cz) hint(esc('Set the three offsets below first, or work them out with Remember axis and Remember corner.'));
      else if (wo) hint(esc('Work offset now (' + wo.ws + '): ' + P3(wo) + ', machine.'));
      else hint(esc('ncSender isn’t connected to the controller: the button needs it.'));
      if (S.zeroMsg) hint('<b>' + esc(S.zeroMsg) + '</b>');
      if (a) {
        hint('<b>' + esc('Move ' + a.ws + ' from ' + P3(a.from) + ' to ' + P3(a.to) + ' (machine)?') + '</b> ' + esc('Only right after zeroing on the corner: it adds the offsets to wherever the zero is now.'));
        rows.push('<div class="rc-row rc-wide rc-zero-btns" data-hl="rig.corner"><button class="rc-btn rc-primary rc-act" type="button" data-act="zero-go">Move it</button><button class="rc-btn rc-act" type="button" data-act="zero-cancel">Cancel</button></div>');
      } else {
        rows.push('<div class="rc-row rc-wide" data-hl="rig.corner"><button class="rc-btn rc-primary rc-act" type="button" data-act="zero-move"' + (cz && !S.zeroBusy ? '' : ' disabled') + ' title="Add the corner-to-zero offsets to the active work offset (G10 L2), after you’ve zeroed on the corner">' + (S.zeroBusy ? 'Moving the zero…' : 'Move zero to the rotary axis') + '</button></div>');
      }
      return '<div data-zero="info">' + rows.join('') + '</div>';
    }
    function probeBtnHtml() {
      return '<div class="rc-row rc-wide"><div class="rc-hint" style="margin:0">' + esc('Touch the chuck with a pin (and a clip), a 3D probe or the bit to set X0 at the jaw face and Y0 Z0 on the axis: both sides, the top, then the front of a jaw. You give it the chuck’s diameter.') + '</div></div>' +
        '<div class="rc-row rc-wide"><button class="rc-btn rc-primary rc-act" type="button" data-act="probe-open" title="Opens the probe dialog: jog to the start, test the probe, then Start Probe">Probe the chuck…</button></div>';
    }
    function zeroMeasureHtml() {
      var c = S.job.rig.corner || {}, rows = [];
      rows.push('<div class="rc-row rc-wide" data-hl="rig.corner"><div class="rc-hint" style="margin:0">' + esc('To measure the offsets: zero on the axis at the jaw face the usual way and press Remember axis; then zero on the corner and press Remember corner. The offsets fill in from the two.') +
        (c.axisAt || c.cornerAt ? '<br>' + esc((c.axisAt ? 'Axis: ' + P3(c.axisAt) : 'Axis: not yet') + ' · ' + (c.cornerAt ? 'Corner: ' + P3(c.cornerAt) : 'Corner: not yet') + ' (machine)') : '') + '</div></div>');
      rows.push('<div class="rc-row rc-wide rc-zero-btns" data-hl="rig.corner"><button class="rc-btn rc-act" type="button" data-act="zero-axis" title="The work zero is on the axis at the jaw face now: remember where">Remember axis</button><button class="rc-btn rc-act" type="button" data-act="zero-corner" title="The work zero is on the corner now: remember where">Remember corner</button></div>');
      return '<div data-zero="measure">' + rows.join('') + '</div>';
    }
    function renderZeroRows() {
      var i = side.querySelector('[data-zero=info]'), m = side.querySelector('[data-zero=measure]');
      if (i) i.outerHTML = zeroInfoHtml();
      if (m) m.outerHTML = zeroMeasureHtml();
    }
    function zeroNote(msg) { S.zeroMsg = msg; renderZeroRows(); }
    // the active work offset now, fresh from ncSender (mm, machine)
    function readWo() {
      return readMachine(false).then(function () {
        if (!S.wo) throw new Error('ncSender isn’t connected to the controller');
        return S.wo;
      });
    }
    // ---------- which way A turns: turn it +90 and say where the top of the stock went
    // S.adir: { busy, asked (turned +90, waiting for the answer), out (net turn not undone), msg }
    function adirHtml() {
      var d = S.adir || {}, j = S.job, way = j.a_sign < 0 ? 'away from you (+Y)' : 'toward you (\u2212Y)';
      var hint = d.msg || (d.busy ? 'Turning A\u2026' : d.asked ? 'A turned +90\u00b0. Which way did the top of the stock go?'
        : j.a_checked ? 'Checked: A+90 turns the top of the stock ' + way + '.'
        : 'Not checked yet. Raise Z clear of the stock, press Turn A +90\u00b0 and watch which way the top of the stock goes. (Indexed cuts the wrong side if this is wrong.)');
      var B = function (act, label, v, title) { return '<button class="rc-btn rc-act" type="button" data-act="' + act + '"' + (v !== undefined ? ' data-v="' + v + '"' : '') + (d.busy ? ' disabled' : '') + (title ? ' title="' + esc(title) + '"' : '') + ' style="margin:0 6px 6px 0">' + esc(label) + '</button>'; };
      var btns = d.asked ? B('adir-set', 'Toward me (\u2212Y)', '1') + B('adir-set', 'Away from me (+Y)', '-1') : B('adir-turn', j.a_checked ? 'Turn A +90\u00b0 to check again' : 'Turn A +90\u00b0', undefined, 'Sends a jog of A +90\u00b0 (degrees, whatever the units)');
      if (d.out) btns += B('adir-back', 'Turn it back (A \u221290\u00b0)');
      return '<div class="rc-row rc-wide" data-adir="1"><div class="rc-hint' + (!j.a_checked && !d.asked ? ' rc-warn' : '') + '" style="margin:0">' + esc(hint) + '</div></div><div class="rc-row rc-wide" data-adir="2" style="display:block">' + btns + '</div>';
    }
    function renderAdir() {
      var a = side.querySelector('[data-adir="1"]'), b = side.querySelector('[data-adir="2"]');
      if (a && b) { b.remove(); a.outerHTML = adirHtml(); }
    }
    function adirAct(act, v) {
      var d = S.adir = S.adir || {};
      if (act === 'adir-set') {
        var sg = Number(v), turned = S.job.a_sign !== sg;
        S.job.a_sign = sg; S.job.a_checked = true; d.asked = false; d.msg = '';
        S.warnings = S.warnings.filter(function (w) { return !isDir(w); });
        persist();
        renderForm(); syncViewer(false);
        if (turned && S.program) { invalidate(false); flash('warn', 'A turns the other way to what the toolpaths were made for: generate them again.'); } else refresh();
        return;
      }
      // a jog: G21 for this line only, so A is in degrees even if A isn't set as rotary
      var deg = act === 'adir-back' ? -90 : 90, rate = Math.min(1800, Number(S.job.machine && S.job.machine.a_max_deg_min) || 1800);
      d.busy = true; d.msg = ''; renderAdir();
      readWo().then(function (wo) {
        if (wo.status && !/^idle$/i.test(wo.status)) throw new Error('the machine is ' + wo.status + ': wait until it\u2019s idle');
        return sendLine('$J=G91 G21 A' + deg + ' F' + Math.round(rate));
      }).then(function () {
        d.busy = false;
        if (deg > 0) { d.asked = true; d.out = true; } else { d.out = false; d.asked = false; d.msg = 'Turned back to where it was.'; }
        renderAdir();
      }).catch(function (e) { d.busy = false; d.msg = 'Didn\u2019t turn A: ' + e.message + '.'; renderAdir(); });
    }
    function sendLine(cmd) {
      return api.post('/api/send-command', { command: cmd, meta: { sourceId: 'rotary-cam' } }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          var st = j && (j.status || j.Status);
          if (!r.ok || st === 'error' || st === 'skipped') throw new Error(cmd + ': ' + ((j && (j.errorMessage || j.error || j.reason)) || ('ncSender said ' + r.status)));
          return j;
        });
      });
    }
    function f4(v) { return (Math.round(v * 1000) / 1000).toFixed(3); }
    function zeroAct(act) {
      var c = S.job.rig.corner;
      if (act === 'zero-cancel') { S.zeroAsk = null; zeroNote(''); return; }
      if (act === 'zero-axis' || act === 'zero-corner') {
        readWo().then(function (wo) {
          var q = { x: wo.x, y: wo.y, z: wo.z };
          if (act === 'zero-axis') c.axisAt = q; else c.cornerAt = q;
          var msg = 'Remembered the ' + (act === 'zero-axis' ? 'axis' : 'corner') + ' (' + wo.ws + ' ' + P3(q) + ').';
          if (c.axisAt && c.cornerAt) {
            c.dx = c.axisAt.x - c.cornerAt.x; c.dy = c.axisAt.y - c.cornerAt.y; c.dz = c.axisAt.z - c.cornerAt.z;
            msg += ' Offsets from the corner: X' + Ls(c.dx) + ' Y' + Ls(c.dy) + ' Z' + Ls(c.dz) + '.';
          } else msg += act === 'zero-axis' ? ' Now zero on the corner and press Remember corner.' : ' Now zero on the axis and press Remember axis.';
          // the zero is where it is now: the move guard no longer applies
          c.moved = null;
          persist(); S.zeroMsg = msg; renderForm(); syncViewer(false); showHl();
        }).catch(function (e) { zeroNote('Couldn’t read the work offset: ' + e.message + '.'); });
        return;
      }
      if (act === 'zero-move' || act === 'zero-go') {
        var go = act === 'zero-go';
        S.zeroBusy = go; renderZeroRows();
        readWo().then(function (wo) {
          var p = WS_P[wo.ws];
          if (!p) throw new Error('the active work offset is ' + wo.ws + '; use G54 to G59');
          if (wo.status && !/^idle$/i.test(wo.status)) throw new Error('the machine is ' + wo.status + ': wait until it’s idle');
          var cz = core.cornerZero(S.job, wo);
          if (!cz) throw new Error('set the three offsets first');
          // pressed twice, or the zero is already on the axis: adding again would move it off
          if (c.moved && c.moved.ws === wo.ws && near(wo, c.moved.to, 0.005)) throw new Error('the zero is already on the axis (moved there ' + new Date(c.moved.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + '). Zero on the corner again first, or it would move twice');
          if (c.axisAt && near(wo, c.axisAt, 0.02)) throw new Error('the zero is where you remembered the axis. Zero on the corner first');
          if (!go) { S.zeroAsk = { ws: wo.ws, p: p, from: { x: wo.x, y: wo.y, z: wo.z }, to: cz.to }; S.zeroMsg = ''; return null; }
          var ask = S.zeroAsk;
          if (!ask || ask.ws !== wo.ws || !near(wo, ask.from, 0.005)) { S.zeroAsk = { ws: wo.ws, p: p, from: { x: wo.x, y: wo.y, z: wo.z }, to: cz.to }; throw new Error('the work offset changed since you pressed the button: check the new numbers'); }
          var line = 'G21 G10 L2 P' + p + ' X' + f4(cz.to.x) + ' Y' + f4(cz.to.y) + ' Z' + f4(cz.to.z), fallback = false;
          return sendLine('#<_rcam_units> = [20 + #<_metric>]').then(function () {
            return sendLine(line).then(function () { return sendLine('G[#<_rcam_units>]'); });
          }, function () {
            // no expressions on this controller: set it in mm and go back to the units ncSender shows
            fallback = true;
            return sendLine(line).then(function () { return S.mach === 'in' ? sendLine('G20') : null; });
          }).then(function () { return confirmMoved(ask, fallback); });
        }).then(function () { S.zeroBusy = false; renderZeroRows(); })
          .catch(function (e) { S.zeroBusy = false; if (go) S.zeroAsk = S.zeroAsk && S.zeroAsk.from && e.message.indexOf('changed since') >= 0 ? S.zeroAsk : null; zeroNote('Didn’t move the zero: ' + e.message + '.'); });
      }
    }
    // ncSender re-reads the offsets after G10: check it landed, then update the rotary zero
    function confirmMoved(ask, fallback) {
      var c = S.job.rig.corner, tries = 0;
      return new Promise(function (res) {
        (function poll() {
          setTimeout(function () {
            readMachine(false).then(function () {
              var wo = S.wo, ok = wo && wo.ws === ask.ws && near(wo, ask.to, 0.01);
              if (!ok && ++tries < 8) return poll();
              S.zeroAsk = null;
              if (ok) {
                c.moved = { ws: ask.ws, from: ask.from, to: ask.to, at: Date.now() };
                // the rotary zero for tool changes is this work offset now, typed or not
                var tc = S.job.rig.tc; tc.zero = { x: wo.x, y: wo.y, z: wo.z }; if (tc.typed) delete tc.typed.zero;
                S.zeroMsg = 'Moved ' + ask.ws + ' to the rotary axis: ' + P3(ask.to) + ' (machine). X0 is the jaw face, Y0 Z0 the axis.' + (fallback ? ' (The controller is in ' + (S.mach === 'in' ? 'inches (G20)' : 'mm (G21)') + '.)' : '');
              } else S.zeroMsg = 'Sent the move, but ncSender still shows ' + ask.ws + ' at ' + (wo ? P3(wo) : 'nothing') + ': check the work offset before running anything.';
              persist(); renderForm(); refresh(); res();
            });
          }, tries ? 400 : 250);
        })();
      });
    }

    // ---------- probe the chuck (lib/chuck-probe.js does the moves; this is the dialog)
    // Laid out like ncSender's own probe dialog: what to do at the top, the settings on the
    // left, the connection test, a picture and a jog pad on the right, Close and Start Probe
    // at the bottom. Each touch goes through ncSender's probe runner (/api/probe/start).
    var PR = null;   // the open dialog: { el, poll, st (machine state), tested, busy, stop, log, msg, kind }
    var PROBE_WHAT = [['xyz', 'X, Y and Z'], ['yz', 'Y and Z (centre)'], ['x', 'X (jaw face)'], ['y', 'Y'], ['z', 'Z']];
    function probeSet() { return S.job.rig.probe; }
    // the settings with the bit's size and stickout filled in (the tool in the spindle, or roughing's)
    function probeAuto() {
      var p = probeSet(), tn = S.job.rig.tc && S.job.rig.tc.ztool, lib = null;
      if (Number(tn) > 0) S.tools.forEach(function (t) { if (!lib && String(t.number) === String(tn)) lib = t; });
      var dia = lib && Number(lib.diameter) > 0 ? Number(lib.diameter) : Number(S.job.rough.tool_dia);
      var so = spindleStickout(tn) || Number(S.job.rough.stickout) || null;
      return { bit_dia: dia, bit_reach: so };
    }
    function probeOpts() {
      var p = Object.assign({}, probeSet()), a = probeAuto();
      if (!(Number(p.bit_dia) > 0)) p.bit_dia = a.bit_dia;
      if (!(Number(p.bit_reach) > 0)) p.bit_reach = a.bit_reach;
      if (!(Number(p.flutes) > 0)) p.flutes = 2;
      if (!(Number(p.rapid) > 0)) p.rapid = S.probeRapid || null;     // empty: ncSender's own probe speed
      return RotaryCamProbe.resolve(core.prepareJob(JSON.parse(JSON.stringify(S.job))), p, function (v) { return L(v, U() === 'in' ? 3 : 1); });
    }
    function probeField(k, label, q, opt) {
      opt = opt || {};
      var hlk = opt.hl ? ' data-hl="' + opt.hl + '"' : '';
      var p = probeSet(), v = p[k], u = U(), auto = opt.auto;
      var val = v === null || v === undefined || v === '' ? '' : toDisp(v, q, u);
      var ph = auto !== undefined && auto !== null && auto !== '' ? ' placeholder="auto ' + esc(String(toDisp(auto, q, u))) + '"' : opt.ph ? ' placeholder="' + esc(opt.ph) + '"' : '';
      return '<div class="rc-pgroup"' + hlk + (opt.tip ? ' title="' + esc(opt.tip) + '"' : '') + '><label class="rc-plabel" for="rc-p-' + k + '">' + esc(label) + '</label>' +
        '<div class="rc-pin' + (opt.bad ? ' rc-pbad' : '') + (unitLabel(q, u).length > 3 ? ' rc-pwide' : '') + '"><input id="rc-p-' + k + '" ' + numAttrs(q, 'any') + ' data-pk="' + k + '" data-q="' + q + '" value="' + val + '"' + ph + (PR && PR.busy ? ' disabled' : '') + '>' + unitBtn(q) + '</div>' +
        (opt.sub ? '<div class="rc-psub">' + esc(opt.sub) + '</div>' : '') + '</div>';
    }
    function probeSelect(k, label, opts, tip, hl) {
      var p = probeSet();
      return '<div class="rc-pgroup"' + (hl ? ' data-hl="' + hl + '"' : '') + (tip ? ' title="' + esc(tip) + '"' : '') + '><label class="rc-plabel" for="rc-p-' + k + '">' + esc(label) + '</label><select id="rc-p-' + k + '" data-pk="' + k + '"' + (PR && PR.busy ? ' disabled' : '') + '>' +
        opts.map(function (o) { return '<option value="' + o[0] + '"' + (String(p[k]) === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select></div>';
    }
    function probeSwitch(k, label, tip, hl) {
      var p = probeSet();
      return '<label class="rc-pswitch"' + (hl ? ' data-hl="' + hl + '"' : '') + (tip ? ' title="' + esc(tip) + '"' : '') + '><span class="rc-plabel">' + esc(label) + '</span><input type="checkbox" data-pk="' + k + '"' + (p[k] ? ' checked' : '') + (PR && PR.busy ? ' disabled' : '') + '><span class="rc-pslider"></span></label>';
    }
    // The picture: an end view and a side view of the chuck at ONE scale, the rotary axis at
    // the same height in both, drawn from Settings (chuck, jaws, collet nut), the
    // stock and the settings here. End view: where you start, and the tip touching the front
    // and the back of the chuck at the depth set. Side view: where you start, the way to the
    // jaw face (up, X+, down) and the touch on the jaw. The tool is drawn once for each part
    // of the run, each in its own colour (the steps list is the key): where you start, the
    // touches on the chuck body, the touch on the jaw face. Dimensions are drawn the drafting
    // way, clear of the parts: arrowheads end exactly on what they measure, with thin witness
    // lines out to the dimension line. The setting being edited (PR.hl) lights its dimension,
    // and a click on a dimension or a part goes to its setting (data-h).
    function probePic(o) {
      var j = S.job, rig = j.rig, st = j.stock || {}, hl = PR && PR.hl, u = U(), P = RotaryCamProbe;
      var ph = hl && hl.indexOf('ph-') === 0 ? hl.slice(3) : null;       // a part of the run, lit from the steps
      var F = function (v) { return L(v, u === 'in' ? 3 : 1); };
      var n = function (v) { return String(Math.round(v * 10) / 10); };
      // sizes in mm, with stand-ins where a setting is still empty
      var Rj = Number(rig.chuck && rig.chuck.dia) > 0 ? Number(rig.chuck.dia) / 2 : 50;
      var R = o.body > 0 ? o.body / 2 : Rj * 0.8;
      if (Rj < R) Rj = R;
      var rs = st.shape === 'square' ? Number(st.width) / 2 : st.shape === 'rect' ? Number(st.height) / 2 : Number(st.dia) / 2;
      if (!(rs > 0)) rs = Rj * 0.35;
      rs = Math.min(rs, Rj * 0.85);
      var sw = st.shape === 'square' || st.shape === 'rect' ? Math.min(Number(st.width) / 2 || rs, Rj * 0.85) : rs;
      var stockIn = probeSet().stock_in !== false, stockBad = o.err.some(function (er) { return er.k === 'stock_in' || (er.k === 'x_below' && /stock/.test(er.t)); });
      var tr = o.tr > 0 ? o.tr : 3, reach = o.reach > 0 ? o.reach : 25, rh = Math.max(tr, (o.holder > 0 ? o.holder : 35) / 2), hlen = o.holderLen > 0 ? o.holderLen : 20;
      var clen = Number(rig.chuck && rig.chuck.len) > 0 ? Number(rig.chuck.len) : 45, jp = Math.min(20, clen * 0.35), jw = Math.max(6, Math.min(22, Rj * 0.3));
      var sides = o.sides, fx = o.needX, topTouch = o.what !== 'x' && o.what !== 'y';
      var d = Math.min(Math.max(o.d > 0 ? o.d : R / 2, 0.01), R), tipZ = R - d, ty = P.chord({ ball: o.ball, tr: tr }, R, d) + tr;
      var ahead = o.ahead > 0 ? o.ahead : 20, past = o.past > 0 ? o.past : 10, xz = o.xz > 0 ? o.xz : rs + 3;
      var xs = -ahead, xe = tr + past, xUp = Rj + 5, startZ = R + 3;
      // what has to fit, then one scale for both views. Around the parts: room for the
      // dimensions, which stand clear of them (left and right of the end view, right of and
      // above the side view)
      var eh = Math.max(Rj, sides ? ty + rh : rh), xl = Math.max(clen, ahead + rh), xr = (fx ? xe + rh : Math.max(12, rh - ahead)) + 4;
      var up = Math.max(startZ + reach + hlen, xUp + 6, fx ? xz + reach + hlen : 0), down = Rj;
      var W = 900, HMAX = 580, padT = fx ? 68 : 46, padB = 48, padL = sides ? 72 : 26, padM = padL + 30, padR = fx ? 78 : 40;
      var k = Math.min((W - padL - padM - padR) / (2 * eh + xl + xr), (HMAX - padT - padB) / (up + down), 4.5);
      var off = (W - (padL + padM + padR + (2 * eh + xl + xr) * k)) / 2;
      var ay = padT + up * k, H = ay + down * k + padB;
      var ex0 = off + padL + eh * k, sx0 = ex0 + eh * k + padM + xl * k;
      var EX = function (y) { return ex0 + y * k; }, SX = function (x) { return sx0 + x * k; }, Y = function (z) { return ay - z * k; };

      function ln(x1, y1, x2, y2, c) { return '<line x1="' + n(x1) + '" y1="' + n(y1) + '" x2="' + n(x2) + '" y2="' + n(y2) + '"' + (c ? ' class="' + c + '"' : '') + '/>'; }
      function rect(x, y, w, h, c, r, more) { return '<rect x="' + n(x) + '" y="' + n(y) + '" width="' + n(Math.max(w, 0)) + '" height="' + n(Math.max(h, 0)) + '"' + (r ? ' rx="' + r + '"' : '') + ' class="' + c + '"' + (more || '') + '/>'; }
      function txt(x, y, t, anchor, c, more) { return '<text x="' + n(x) + '" y="' + n(y) + '" text-anchor="' + (anchor || 'middle') + '"' + (c ? ' class="' + c + '"' : '') + (more || '') + '>' + esc(t) + '</text>'; }
      // an arrowhead: its tip exactly at (x, y), pointing along (dx, dy)
      function tri(x, y, dx, dy) {
        var bx = x - dx * 7, by = y - dy * 7, px = -dy * 2.6, py = dx * 2.6;
        return '<polygon points="' + n(x) + ',' + n(y) + ' ' + n(bx + px) + ',' + n(by + py) + ' ' + n(bx - px) + ',' + n(by - py) + '"/>';
      }
      // A dimension from (x1, y1) to (x2, y2), level or upright. w1 / w2: the point on the part
      // each end belongs to; a witness line runs from just off it to just past the dimension
      // line. Too short for its arrows, they point in from outside. The last line is a wide,
      // unseen one to point at and click.
      function dim(key, x1, y1, x2, y2, label, q) {
        q = q || {};
        var level = Math.abs(y2 - y1) < 0.01, len = level ? Math.abs(x2 - x1) : Math.abs(y2 - y1);
        var ux = level ? (x2 > x1 ? 1 : -1) : 0, uy = level ? 0 : (y2 > y1 ? 1 : -1);
        var lit = q.lit !== undefined ? q.lit : hl === key;
        var s = '<g class="rc-pd' + (lit ? ' on' : '') + (q.bad ? ' bad' : '') + '" data-h="' + key + '">';
        [[q.w1, x1, y1], [q.w2, x2, y2]].forEach(function (w) {
          if (!w[0]) return;
          if (level) { var sg = w[2] > w[0][1] ? 1 : -1; s += ln(w[1], w[0][1] + 2 * sg, w[1], w[2] + 3 * sg, 'w'); }
          else { var sh = w[1] > w[0][0] ? 1 : -1; s += ln(w[0][0] + 2 * sh, w[2], w[1] + 3 * sh, w[2], 'w'); }
        });
        if (len >= 20) s += ln(x1, y1, x2, y2) + tri(x1, y1, -ux, -uy) + tri(x2, y2, ux, uy);
        else s += ln(x1 - ux * 13, y1 - uy * 13, x2 + ux * 13, y2 + uy * 13) + tri(x1, y1, ux, uy) + tri(x2, y2, -ux, -uy);
        if (label) {
          // a level one too short for its label carries it past its right end
          if (level && q.out) s += txt(Math.max(x1, x2) + (len >= 20 ? 6 : 18), y1 + 3.5, label, 'start');
          else if (level) s += txt((x1 + x2) / 2, q.below ? y1 + 13 : y1 - 5, label);
          else if (q.cap) s += txt(x1 + 9, q.capY - 12, q.cap, 'start', 'rc-pcap') + txt(x1 + 9, q.capY, label, 'start');
          else s += txt(q.side === 'left' ? x1 - 6 : x1 + 6, (y1 + y2) / 2 + 3.5, label, q.side === 'left' ? 'end' : 'start');
        }
        return s + ln(x1 - ux * 4, y1 - uy * 4, x2 + ux * 4, y2 + uy * 4, 'hit') + '</g>';
      }
      // what's lit or stood back while a part of the run is pointed at in the steps
      var phc = function (name) { return ' ph-' + name + (ph ? (ph === name ? ' lit' : ' back') : ''); };
      // the tip and what holds it (the collet nut, or the probe's body), the tip's end at
      // (cx, tipY); `phase` is the part of the run it belongs to, `label` what's written over it
      function tool(cx, tipY, name, phase, label) {
        var pc = 'pin' + (hl === 'tip' ? ' on' : ''), hc = 'hold' + (hl === 'holder' ? ' on' : ''), topY = tipY - reach * k;
        var s = '<g class="rc-ptl' + phc(phase) + '" data-t="' + name + '">', tipH = ' data-h="tip"';
        if (o.ball) {
          var sr = Math.max(o.tool === '3d' ? Math.min(tr, 1.5) : tr, 1 / k);
          s += rect(cx - sr * k, topY, 2 * sr * k, (reach - tr) * k, pc, 0, tipH) + '<circle cx="' + n(cx) + '" cy="' + n(tipY - tr * k) + '" r="' + n(tr * k) + '" class="' + pc + '"' + tipH + '/>';
        } else s += rect(cx - Math.max(tr * k, 1), topY, Math.max(2 * tr * k, 2), reach * k, pc, 0, tipH);
        s += rect(cx - rh * k, topY - hlen * k, 2 * rh * k, hlen * k, hc, 2, ' data-h="holder"');
        if (label) s += txt(cx, topY - hlen * k - 6, label, 'middle', 'rc-plab', ' data-h="ph-' + phase + '"');
        return s + '</g>';
      }
      var yb = Y(-Rj) + 28;      // the dimensions under the chuck, both views
      var stockCls = 'rc-pstock' + (hl === 'stock' ? ' on' : '') + (stockBad ? ' bad' : ''), stockH = ' data-h="stock"';

      // ---- end view: looking along the axis from the tailstock; the front of the machine (-Y) on the left
      var e = '';
      e += '<circle class="rc-pchuck' + (hl === 'body' ? ' on' : '') + '" data-h="body" cx="' + n(EX(0)) + '" cy="' + n(ay) + '" r="' + n(R * k) + '"/>';
      var nj = String(rig.chuck && rig.chuck.jaws) === '3' ? 3 : 4;
      for (var q0 = 0; q0 < nj; q0++) e += '<rect class="rc-pjaw far" x="' + n(-jw / 2 * k) + '" y="' + n(-Rj * k) + '" width="' + n(jw * k) + '" height="' + n((Rj - rs) * k) + '" transform="translate(' + n(EX(0)) + ' ' + n(ay) + ') rotate(' + (q0 * 360 / nj) + ')"/>';
      if (stockIn) e += st.shape === 'square' || st.shape === 'rect' ? rect(EX(-sw), Y(rs), 2 * sw * k, 2 * rs * k, stockCls, 0, stockH) : '<circle class="' + stockCls + '"' + stockH + ' cx="' + n(EX(0)) + '" cy="' + n(ay) + '" r="' + n(rs * k) + '"/>';
      e += ln(EX(-eh) - 14, ay, EX(eh) + 14, ay, 'rc-pcl') + ln(EX(0), Y(R) - 2, EX(0), yb + 3, 'rc-pcl');
      e += txt(EX(0) + 5, Y(-Rj) + 15, 'Y0', 'start', 'rc-pax');
      if (sides) e += ln(EX(-ty - rh) - 16, Y(R), EX(0), Y(R), 'rc-pref');   // the top of the chuck
      // where you start: over the middle of the chuck, a little above it
      e += tool(EX(0), Y(startZ), 'start-end', 'start', 'start');
      if (sides) {
        var xd = EX(-ty - rh) - 12, xk = EX(ty + rh) + 12, lev = o.ball ? tr * k : 2.5;
        e += tool(EX(ty), Y(tipZ), 'back', 'yz', 'back (+Y)') + tool(EX(-ty), Y(tipZ), 'front', 'yz', hl === 'holder' ? '' : 'front (−Y)');
        e += '<g class="rc-ptouch' + phc('yz') + '">' + tri(EX(-ty + tr), Y(tipZ) - lev, 1, 0) + tri(EX(ty - tr), Y(tipZ) - lev, -1, 0) + (topTouch ? tri(EX(0), Y(R), 0, 1) : '') + '</g>';
        // how far below the top (left of the front tool), the stickout (right of the back one)
        e += dim('depth', xd, Y(R), xd, Y(tipZ), F(o.d > 0 ? o.d : d), { side: 'left', w2: [EX(-ty - tr), Y(tipZ)] });
        e += dim('reach', xk, Y(tipZ), xk, Y(tipZ + reach), F(reach), { side: 'right', w1: [EX(ty + tr), Y(tipZ)], w2: [EX(ty + rh), Y(tipZ + reach)] });
        // the room between the holder and the chuck, at the holder's inner edge
        var yin = -ty + rh, hn = o.tool === '3d' ? 'body' : 'nut';
        if (yin > -R) {
          var surf = yin >= 0 ? R : Math.sqrt(R * R - yin * yin), room = tipZ + reach - surf, xg = EX(Math.min(yin, 0)) - 5, near = hl === 'depth' || hl === 'reach' || hl === 'holder';
          if (room > 0.05) e += dim('room', xg, Y(tipZ + reach), xg, Y(surf), F(room), { cap: hn + ' clears', capY: Y(R) - 6, lit: near, bad: room < P.KEEP - 1e-6 });
          else e += '<g class="rc-pd bad" data-h="room">' + txt(xg + 6, Y(R) - 6, 'the ' + hn + ' hits the chuck', 'start') + '</g>';
        }
        if (hl === 'tip') e += dim('tip', EX(ty - tr), Y(tipZ) + 14, EX(ty + tr), Y(tipZ) + 14, 'Ø' + F(2 * tr), { below: true, w1: [EX(ty - tr), Y(tipZ)], w2: [EX(ty + tr), Y(tipZ)] });
        if (hl === 'holder') { var yt = Y(tipZ + reach + hlen); e += dim('holder', EX(-ty - rh), yt - 10, EX(-ty + rh), yt - 10, 'Ø' + F(2 * rh), { w1: [EX(-ty - rh), yt], w2: [EX(-ty + rh), yt] }); }
      } else if (topTouch) {
        e += '<g class="rc-ptouch' + phc('yz') + '">' + tri(EX(0), Y(R), 0, 1) + '</g>';
      }
      if (o.what !== 'x') e += dim('body', EX(-R), yb, EX(R), yb, 'Ø' + (o.body > 0 ? F(2 * R) : ' ?'), { below: true, w1: [EX(-R), ay + (nj === 4 ? jw / 2 * k : 0)], w2: [EX(R), ay + (nj === 4 ? jw / 2 * k : 0)] });

      // ---- side view: from the front of the machine; X0 at the jaw face, the chuck on the left
      var f = '', xEnd = SX(xr) + padR - 6;
      f += rect(SX(-clen), Y(R), (clen - jp) * k, 2 * R * k, 'rc-pchuck' + (hl === 'body' ? ' on' : ''), 0, ' data-h="body"');
      f += rect(SX(-jp), Y(Rj), jp * k, (Rj - rs) * k, 'rc-pjaw') + rect(SX(-jp), Y(-rs), jp * k, (Rj - rs) * k, 'rc-pjaw');
      if (stockIn) f += rect(SX(-jp), Y(rs), (jp + xr) * k, 2 * rs * k, stockCls, 0, stockH);
      f += ln(SX(-xl) - 6, ay, xEnd, ay, 'rc-pcl') + ln(SX(0), Y(Rj) - 12, SX(0), yb + 3, 'rc-pcl');
      f += txt(SX(0) - 5, Y(-Rj) + 15, 'X0', 'end', 'rc-pax') + txt(xEnd, ay + 13, 'Z0', 'end', 'rc-pax');
      var xv = SX(xr) + 16;
      if (fx && o.body > 0) f += ln(SX(0) + 2, Y(R), xv + 3, Y(R), 'rc-pref');     // the top of the chuck, out to that dimension
      f += tool(SX(xs), Y(startZ), 'start', 'start', 'start');
      if (fx) {
        var topS = Y(startZ + reach + hlen), topT = Y(xz + reach + hlen), yd = Math.min(topS, topT) - 26;
        // the way the tip goes: up clear of the jaws, along X, down in front of the jaw
        f += '<g class="rc-ppath' + phc('x') + (hl === 'xmove' ? ' on' : '') + '" data-h="xmove"><polyline points="' + [[xs, startZ], [xs, xUp], [xe, xUp], [xe, xz]].map(function (pt) { return n(SX(pt[0])) + ',' + n(Y(pt[1])); }).join(' ') + '"/>' +
          tri(SX((xs + xe) / 2) + 4, Y(xUp), 1, 0) + '</g>';
        f += tool(SX(xe), Y(xz), 'touch', 'x', 'jaw face');
        f += '<g class="rc-ptouch' + phc('x') + '">' + tri(SX(0), Y(xz) - 3, -1, 0) + '</g>';
        // how far it moves along X: from the tool where it starts to the tool where it comes down
        f += dim('xmove', SX(xs), yd, SX(xe), yd, 'X+ ' + F(ahead + tr + past), { w1: [SX(xs), topS - 17], w2: [SX(xe), topT - 17] });
        // how high the jaw is touched: clear of the end of the stock
        // (down from the top of the chuck body, like the sides; from the axis while that's not set)
        var zr = o.body > 0 ? R : 0;
        f += dim('xz', xv, Y(zr), xv, Y(xz), F(Math.abs(zr - xz)), { side: 'right', w2: [SX(xe + tr), Y(xz)], bad: stockBad });
        // from where you start to the jaw face
        f += '<g class="rc-pd' + (hl === 'ahead' ? ' on' : '') + '">' + ln(SX(xs), Y(startZ) + 3, SX(xs), yb + 3, 'w c') + '</g>';
        f += dim('ahead', SX(xs), yb, SX(0), yb, F(ahead), { below: true });
        // and, in a row with it, the gap left to the jaw face when it comes down
        f += dim('past', SX(0), yb, SX(xe - tr), yb, F(past), { out: true, w2: [SX(xe - tr), Y(xz)] });
      }
      // the top is touched where you start
      if (topTouch) f += '<g class="rc-ptouch' + phc('yz') + '">' + tri(SX(xs), Y(R), 0, 1) + '</g>';

      return '<svg viewBox="0 0 ' + W + ' ' + n(H) + '" class="rc-ppic' + (ph ? ' ph-on' : '') + '" data-k="' + k + '" data-ay="' + ay + '" data-ex0="' + ex0 + '" data-sx0="' + sx0 + '" role="img" aria-label="End view and side view of the chuck, to scale, with the tool and where it touches">' +
        txt(EX(0), 16, 'End view', 'middle', 'rc-ptitle') + txt((SX(-xl) + SX(xr)) / 2, 16, 'Side view', 'middle', 'rc-ptitle') + e + f + '</svg>';
    }
    function probeHtml() {
      var p = probeSet(), o = probeOpts(), u = U(), busy = PR && PR.busy, st = PR && PR.st || {};
      var bad = {}; o.err.forEach(function (er) { bad[er.k] = true; });
      var T = o.tool, sides = o.what !== 'x', fx = o.needX, touchSides = o.sides, hold = touchSides || fx;
      var Lp = function (v) { return L(v, u === 'in' ? 3 : 1); }, Lr = function (v) { return L(v, u === 'in' ? 1 : 0); };
      var where = o.what === 'x'
        ? 'Y0 and Z0 must be on the axis already. Jog the tool over the chuck body, behind the jaws, and set how far in front of it the jaw face is: the side view shows the way it goes.'
        : (o.what === 'z' ? 'Y0 must be on the axis already. Jog the tip over the chuck body, behind the jaws, no more than ' + Lr(20) + ' above it.'
          : 'Jog the tip over the middle of the chuck body (within about ' + Lr(10) + '), no more than ' + Lr(20) + ' above it.') +
          ' Pick a smooth spot along the body, clear of the key holes: the top and the sides are touched there.';
      var aNote = fx ? ' Before starting, turn A so a jaw points straight up and press Zero A.' : '';
      var a = probeAuto();
      var intro = (T === 'pin' ? 'Put a round pin (a dowel pin or a drill blank) in the collet and clip the probe lead to it; the chuck must be wired to the probe input. '
          : T === 'bit' ? 'Clip the probe lead to the bit; the chuck must be wired to the probe input. A bit standing still isn’t round, so it stops for you to turn it by hand before the touches. '
          : 'Put the 3D probe in the spindle. ') +
        'Turn the connection test on and touch the ' + (T === '3d' ? 'probe’s stylus' : 'clip to the chuck') + ': the light goes green and Start Probe wakes up. The middle of the chuck becomes Y0, half its diameter below the top Z0, and the front of the jaws X0.' +
        (T === 'bit' ? ' If you change tools with a tool setter, measure this bit on it before you start: if the machine never measured it, Z0 is off once the next tool is measured.'
          : ' If you use a tool setter, measure the ' + (T === 'pin' ? 'pin' : 'probe') + ' on it before you start, and the cutter when it goes in: if the machine never measured the ' + (T === 'pin' ? 'pin' : 'probe') + ', Z0 is off by the difference in length once the cutter is measured. No tool setter: zero Z again with the cutter in.');
      var hn = T === '3d' ? 'probe’s body' : 'collet nut';
      var h = '<div class="rc-pcard" role="dialog" aria-modal="true" aria-labelledby="rc-p-title">' +
        '<div class="rc-phead" data-part="head"><h2 id="rc-p-title">Probe the chuck</h2><p>' + esc(intro) + '</p></div>' +
        '<div class="rc-pcols"><div class="rc-pcol rc-pleft"><div data-part="form">' +
        '<div class="rc-prow">' + probeSelect('tool', 'Probe type', [['pin', 'Pin (with a clip)'], ['3d', '3D probe'], ['bit', 'Fluted bit (with a clip)']], 'A round pin is the simplest: it touches the same whichever way it’s turned.') + probeSelect('what', 'Probing', PROBE_WHAT, 'What to set: all three, or any one') + '</div>';
      // the fields that apply, two to a row
      var fs = [], nutTxt = 'Ø' + Lp(Number(S.job.rig.nut.dia)) + ' × ' + Lp(Number(S.job.rig.nut.len));
      var soTip = ' The ' + hn + ' has to clear the chuck while the tip touches its side, and the jaw while it touches the jaw face: the further the tip sticks out, the lower it can touch.';
      if (T === 'pin') {
        fs.push(probeField('pin_dia', 'Pin diameter', 'len', { hl: 'tip', bad: bad.pin_dia, tip: 'Measure it with calipers: X0 is half of it from where it touches the jaw.' }));
        if (hold) fs.push(probeField('pin_reach', 'Stickout', 'len', { hl: 'reach', bad: bad.pin_reach, tip: 'How far the pin sticks out of the collet nut.' + soTip }));
      } else if (T === 'bit') {
        fs.push(probeField('bit_dia', 'Bit diameter', 'len', { hl: 'tip', auto: a.bit_dia, bad: bad.bit_dia, tip: 'Across the cutting edges. Empty: the tool in the spindle (or roughing’s tool).' }));
        fs.push(probeSelect('flutes', 'Flutes', [['2', '2 flutes'], ['4', '4 flutes'], ['3', '3 flutes'], ['1', '1 flute (O-flute)']], 'With 2 or 4 flutes the two sides are the same, so the middle comes out right. With 1 or 3 they aren’t: use a pin for Y.', 'tip'));
        fs.push(probeSelect('bit_shape', 'Bit shape', [['flat', 'Flat end'], ['ball', 'Ball end']], null, 'tip'));
        if (hold) fs.push(probeField('bit_reach', 'Stickout', 'len', { hl: 'reach', auto: a.bit_reach, bad: bad.bit_reach, tip: 'How far the bit sticks out of the collet nut.' + soTip }));
      } else {
        fs.push(probeField('ball', 'Ball diameter', 'len', { hl: 'tip', bad: bad.ball, tip: 'The ball on the end of the stylus.' }));
        if (hold) {
          fs.push(probeField('probe_dia', 'Probe body diameter', 'len', { hl: 'holder', bad: bad.probe_dia, tip: 'The widest part of the probe above the stylus (33 mm on the common V6 anti-roll probe).' + soTip }));
          fs.push(probeField('probe_reach', 'Ball below the body', 'len', { hl: 'reach', bad: bad.probe_reach, tip: 'From the bottom of the probe’s body to the bottom of the ball (26 mm on the common V6 anti-roll probe).' }));
        }
      }
      fs.push(probeField('body', 'Chuck body diameter', 'len', { hl: 'body', bad: bad.body, ph: 'measure it', tip: 'Across the round body of the chuck behind the jaws (not the jaws): measure it with calipers. Z0 is half of it below the top, so it matters.' }));
      if (touchSides) fs.push(probeField('depth', 'Touch the sides', 'len', { hl: 'depth', auto: o.dAuto, bad: bad.depth, sub: 'below the top' + (o.dmax > 0 ? ' · most ' + Lp(o.dmax) : ''), tip: 'How far below the top of the chuck the sides are touched. Lower is steadier; move it to miss a key hole. The most is where the ' + hn + ' would come within 2 mm of the chuck (or the axis). Empty: half way down to the axis, or as far as it can.' }));
      if (fx) {
        fs.push(probeField('ahead', 'Jaw face in front by', 'len', { hl: 'ahead', bad: bad.ahead, sub: 'from where you start', tip: 'How far the front of the jaws is in front of (+X from) the tool where you start it: measure from the tool to the jaw face with a rule. It stops and says so if it comes down on the jaw.' }));
        fs.push(probeField('past', 'Clear of the jaw face by', 'len', { hl: 'past', auto: o.past, bad: bad.past, sub: 'before it comes down', tip: 'The gap left between the tip and where the jaw face should be when it comes down in front of the jaw. Make it bigger if the distance to the jaw face is a rough guess. It then feels back toward the jaw, up to this plus 20 mm.' }));
        fs.push(probeField('x_below', 'Touch the jaw at', 'len', { hl: 'xz', auto: o.body > 0 ? Math.round(o.xBelowAuto * 1000) / 1000 : null, ph: 'auto', bad: bad.x_below, sub: 'below the top of the chuck' + (o.stockIn && o.stockGap > 0 ? ' · ' + Lp(o.stockGap) + ' above the stock' : '') + (o.body > 0 && o.xzMin > o.stockTop + 3 ? ' · at most ' + Lp(o.body / 2 - o.xzMin) : ''), tip: 'How far below the top of the chuck body the tip touches the front of the jaw: measured the same way as Touch the sides. It comes down in front of the jaw, over the stock, so it has to stop above the stock (by 2 mm or more). Empty: 3 mm above the top of the stock, or higher if the ' + hn + ' would otherwise come down on the jaw.' }));
      }
      if (o.what !== 'z' || p.half) fs.push(probeField('rapid', 'Speed between touches', 'feed', { auto: S.probeRapid || 2000, bad: bad.rapid, tip: 'How fast it moves between touches: out to the sides, down beside the chuck, out to the jaw face and down in front of it. These moves stop the moment the tool touches anything, but they still take a little distance to stop: slower is gentler on a pin or probe if it does hit something. Empty: ncSender\u2019s own probe speed (Rapid movement in its probe settings). The touches themselves stay slow, and short lifts go at full speed.' }));
      for (var i = 0; i < fs.length; i += 2) h += '<div class="rc-prow">' + fs[i] + (fs[i + 1] || '<div></div>') + '</div>';
      var sw = [];
      if (sides) sw.push(probeSwitch('half', 'Half turn', 'Touch it again with A turned 180° and take the average: finds the true axis even if the chuck doesn’t run true, and says by how much it’s out. About 20 seconds more.'));
      if (fx) sw.push(probeSwitch('stock_in', 'Stock in the chuck', 'The tip comes down in front of the jaw, where the stock is. On: it stops at least 2 mm above the stock (its size is from Stock), and a touch height that’s too low is refused. Turn it off only when the stock isn’t in the chuck yet.', 'stock'));
      if (sw.length) h += '<div class="rc-prow rc-pswrow">' + sw.map(function (x) { return '<div>' + x + '</div>'; }).join('') + '</div>';
      h += '</div><div class="rc-pzones" data-part="zones">' + probeZonesHtml(busy) + '</div><div data-part="derived">';
      if (T !== '3d' && hold) h += '<div class="rc-psub rc-pnut" data-hl="holder">The collet nut (' + esc(nutTxt) + ') is from Settings › Spindle.</div>';
      if (fx) h += '<div class="rc-pxmove" data-hl="xmove">' + esc('For X it lifts to ' + Lp(o.xUp - o.jaws / 2) + ' above the jaws, turns A to 0 and moves X+ ' + Lp(o.xMove) + ' from where you start: the distance to the jaw face, half the tip, and the ' + Lp(o.past) + ' gap. It goes down to ' + o.xzText + ', then feels back for the jaw (up to ' + Lp(o.xSearch) + ').') + '</div>';
      if (o.err.length) h += '<div class="rc-perr">' + o.err.map(function (er) { return esc(er.t); }).join('<br>') + '</div>';
      h += '<div class="rc-pnote">' + esc(where + aNote) + '</div>';
      var dot = function (c) { return '<i class="rc-pdot ph-' + c + '"></i>'; };
      h += '<ol class="rc-psteps"><li class="rc-pkey" data-hl="ph-start">' + dot('start') + '<b></b><span>Start: where you jog the tool to</span></li>' +
        RotaryCamProbe.steps(o).map(function (t, i) { return '<li data-hl="ph-' + t.ph + '">' + dot(t.ph) + '<b>' + (i + 1) + '.</b><span>' + esc(t.t) + '</span></li>'; }).join('') + '</ol>';
      h += '</div></div><div class="rc-pcol rc-pright">';
      var touching = /P/.test(String(st.Pn || '')), tested = PR && PR.tested;
      var connHtml = '<div class="rc-pconn" data-part="conn">' + probeSwitch('test', 'Connection test', 'Start Probe waits until the probe has been seen to trigger once') +
        '<span class="rc-plight' + (touching ? ' on' : '') + '" title="The probe input">' + '</span><span class="rc-pconnmsg">' + esc(touching ? 'Touching' : tested ? 'Tested: it works' : p.test ? 'Touch the probe to test it' : 'Not touching') + '</span></div>';
      h += '<div class="rc-ppicbox" data-part="pic">' + probePic(o) + '</div>';
      // the jog controls, one centred stack: the step, the pad (ncSender's stop in the middle), Zero A
      var step = PR && PR.jog || 1, steps = u === 'in' ? [[0.254, '0.01'], [2.54, '0.1'], [25.4, '1']] : [[0.1, '0.1'], [1, '1'], [10, '10']];
      var J = function (ax, dir, lab) { return '<button type="button" class="rc-pjog" data-pjog="' + ax + (dir > 0 ? '+' : '-') + '"' + (busy ? ' disabled' : '') + '>' + lab + '</button>'; };
      var a0t = 'Turn A until a jaw points straight up, then press Zero A. The X touch turns A back to 0 to reach that jaw.';
      h += '<div class="rc-pjogwrap" data-part="jog"><div class="rc-pjogcol">' +
        '<div class="rc-pjogsteps"><span class="rc-plabel">Jog step</span>' + steps.map(function (sv) { return '<button type="button" class="rc-pstep' + (Math.abs(step - sv[0]) < 1e-9 ? ' on' : '') + '" data-pjogstep="' + sv[0] + '">' + sv[1] + '</button>'; }).join('') + '<span class="rc-unit">' + (u === 'in' ? 'in' : 'mm') + '</span>' +
        '<span class="rc-plabel rc-pastep">A</span>' + [1, 15, 45, 90].map(function (sv) { return '<button type="button" class="rc-pstep' + (sv === (PR && PR.ajog || 15) ? ' on' : '') + '" data-pajogstep="' + sv + '">' + sv + '</button>'; }).join('') + '<span class="rc-unit">°</span></div>' +
        '<div class="rc-pjogpad"><div class="rc-pjogxy">' + '<span></span>' + J('Y', 1, 'Y+') + '<span></span>' + J('X', -1, 'X−') + '<button type="button" class="rc-pjogc" data-pact="halt" title="Stop / Soft Reset: stops the machine at once, the same as ncSender’s jog pad" aria-label="Stop (soft reset)"><svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1"/></svg></button>' + J('X', 1, 'X+') + '<span></span>' + J('Y', -1, 'Y−') + '<span></span></div>' +
        '<div class="rc-pjogz">' + J('Z', 1, 'Z+') + J('Z', -1, 'Z−') + '</div><div class="rc-pjogz">' + J('A', 1, 'A+') + J('A', -1, 'A−') + '</div></div></div>' +
        '<div class="rc-pa0"><div class="rc-papos" data-part="apos">' + probeApos() + '</div><button type="button" class="rc-btn" data-pact="a0"' + (busy ? ' disabled' : '') + ' title="' + esc(a0t + ' (Sets A0 where A is now: G10 L20 P0 A0.)') + '">Zero A</button><span class="rc-psub">' + esc(a0t) + '</span></div></div>';
      h += '</div></div>';
      var alarm = /alarm/i.test(String(st.status || ''));
      h += '<div data-part="msg">' + (PR && PR.msg ? '<div class="rc-pmsg' + (PR.kind ? ' rc-p' + PR.kind : '') + '">' + PR.msg + '</div>' : '') + '</div>';
      var canStart = !busy && !o.err.length && st.connected !== false && (!p.test || tested) && /^idle$/i.test(String(st.status || ''));
      h += '<div class="rc-pfoot">' + connHtml + '<div class="rc-pfbtns" data-part="foot"><button type="button" class="rc-btn" data-pact="close"' + (busy ? ' disabled' : '') + '>Close</button>' +
        (busy ? '<button type="button" class="rc-btn rc-pstop" data-pact="stop">Stop</button>' + (PR.ask ? '<button type="button" class="rc-btn rc-primary" data-pact="continue">Continue</button>' : '')
          : alarm ? '<button type="button" class="rc-btn rc-primary" data-pact="unlock">Unlock</button>'
          : '<button type="button" class="rc-btn rc-primary" data-pact="start"' + (canStart ? '' : ' disabled') + ' title="' + esc(st.connected === false ? 'ncSender isn’t connected to the controller' : o.err.length ? 'Fix the settings above first' : p.test && !tested ? 'Touch the probe once to test the connection first' : !/^idle$/i.test(String(st.status || '')) ? 'Wait until the machine is idle' : 'Run it') + '">Start Probe</button>') + '</div></div>';
      return h + '</div>';
    }
    // Draw the dialog. While the same fields are showing, only what changed is replaced (the
    // picture, the notes, the buttons) and the fields are updated in place: a field being
    // typed in, or a button being clicked, is never swapped out from under the mouse.
    function probeRender() {
      if (!PR) return;
      if (PR.drawing) { PR.again = true; return; }
      PR.drawing = true;
      try { probeDraw(); } finally { PR.drawing = false; }
      if (PR && PR.again) { PR.again = false; probeRender(); }
    }
    // a part's html without the parts inside it (those are compared, and swapped, on their own)
    function partShell(el) {
      if (!el.querySelector('[data-part]')) return el.innerHTML;
      var c = el.cloneNode(true);
      c.querySelectorAll('[data-part]').forEach(function (q) { q.innerHTML = ''; });
      return c.innerHTML;
    }
    function probeDraw() {
      var html = probeHtml(), tmp = document.createElement('div');
      tmp.innerHTML = html;
      var sig = function (el) { return Array.prototype.map.call(el.querySelectorAll('[data-part=form] [data-pk]'), function (x) { return x.getAttribute('data-pk') + (x.disabled ? '!' : ''); }).join(','); };
      if (!PR.el.querySelector('.rc-pcard') || sig(PR.el) !== sig(tmp)) {
        var f = document.activeElement, fk = f && PR.el.contains(f) && f.getAttribute('data-pk');
        PR.el.innerHTML = html; PR.parts = {};
        tmp.querySelectorAll('[data-part]').forEach(function (nw) { PR.parts[nw.getAttribute('data-part')] = partShell(nw); });
        if (fk) { var g = PR.el.querySelector('[data-pk="' + fk + '"]'); if (g && g.focus) g.focus(); }
      } else {
        tmp.querySelectorAll('[data-part]').forEach(function (nw) {
          var name = nw.getAttribute('data-part'), cur = PR.el.querySelector('[data-part="' + name + '"]');
          if (name === 'form') {
            nw.querySelectorAll('[data-pk]').forEach(function (x) {
              var lv = cur.querySelector('[data-pk="' + x.getAttribute('data-pk') + '"]');
              if (x.type === 'checkbox') { lv.checked = x.checked; return; }
              if (lv !== document.activeElement) lv.value = x.value;
              if (x.tagName !== 'INPUT') return;
              lv.placeholder = x.placeholder; lv.parentNode.className = x.parentNode.className;
              var gl = lv.closest('.rc-pgroup'), s1 = gl.querySelector('.rc-psub'), s2 = x.closest('.rc-pgroup').querySelector('.rc-psub');
              if (s1 && s2) s1.textContent = s2.textContent; else if (s2) gl.appendChild(s2.cloneNode(true)); else if (s1) s1.remove();
            });
          } else if (PR.parts[name] !== partShell(nw)) {
            cur.innerHTML = nw.innerHTML; PR.parts[name] = partShell(nw);
            nw.querySelectorAll('[data-part]').forEach(function (q) { PR.parts[q.getAttribute('data-part')] = partShell(q); });
          }
        });
      }
      PR.el.querySelectorAll('[data-hl]').forEach(function (g2) { g2.classList.toggle('rc-plit', !!PR.hl && g2.getAttribute('data-hl') === PR.hl); });
    }
    function probeLive() { probeRender(); }
    // where A is now (work, as ncSender shows it), and where that is within one turn
    function probeA() {
      var ms = PR && PR.st || {}, sp = function (v) { return String(v || '').split(',').map(parseFloat); };
      var mp = sp(ms.MPos || ms.mPos), w = sp(ms.WCO || ms.wco);
      if (!isFinite(mp[3])) return null;
      return mp[3] - (isFinite(w[3]) ? w[3] : 0);
    }
    function probeApos() {
      var a = probeA();
      if (a === null) return '';
      var t = ((a % 360) + 360) % 360;
      if (t > 359.95) t = 0;
      return 'A <b>' + t.toFixed(1) + '\u00b0</b>' + (Math.abs(a - t) > 0.05 ? ' (' + a.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '\u00b0 in all)' : '');
    }
    // Pro: ncSender's keep-out zones, each with a switch: off to jog over the chuck. The ones
    // switched off here go back on when the dialog closes (S.ui.zonesOff).
    function probeZonesHtml(busy) {
      if (!S.pro || !ZONES.all || !ZONES.all.length) return '';
      var zs = ZONES.all.filter(function (z) { return z && z.id; });
      if (!zs.length) return '';
      return '<span class="rc-plabel">Keep-out zones</span><div class="rc-pzrow">' + zs.map(function (z) {
        return '<label class="rc-pswitch" title="' + esc('On: ncSender stops a jog at this zone. Off: you can jog into it (over the chuck, say). Switched off here, it goes back on when you close this dialog.') + '"><span class="rc-plabel">' + esc(z.name || 'Zone') + '</span><input type="checkbox" data-pzone="' + esc(String(z.id)) + '"' + (z.enabled !== false ? ' checked' : '') + (busy || (PR && PR.zoneBusy) ? ' disabled' : '') + '><span class="rc-pslider"></span></label>';
      }).join('') + '</div><div class="rc-psub">ncSender won\u2019t jog into a zone that\u2019s on. Switch one off to jog over the chuck; those switched off here go back on when you close this dialog.</div>';
    }
    // switch zones on or off in ncSender's settings: read fresh, change only those, write the whole list
    function zonesWrite(ids, on) {
      var go = Promise.resolve(ZONES.busy).catch(function () {}).then(function () {
        return api.get('/api/settings');
      }).then(function (app) {
        var all = app && app.keepout && Array.isArray(app.keepout.zones) ? app.keepout.zones : [];
        var zones = all.map(function (z) { return z && ids.indexOf(z.id) >= 0 ? Object.assign({}, z, { enabled: on }) : z; });
        return fetch(host.base + '/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepout: { zones: zones } }) }).then(function (r) {
          if (!r.ok) throw new Error('ncSender said ' + r.status);
          ZONES.all = zones;
        });
      });
      ZONES.busy = go.then(function () { ZONES.busy = null; }, function () { ZONES.busy = null; });
      return go;
    }
    function zoneToggle(id, on) {
      var z = (ZONES.all || []).filter(function (q) { return q && String(q.id) === id; })[0], name = z && z.name || 'The zone';
      PR.zoneBusy = true; probeRender();
      zonesWrite([z ? z.id : id], on).then(function () {
        var off = (S.ui.zonesOff || []).filter(function (x) { return String(x) !== id; });
        if (!on) off.push(z ? z.id : id);
        S.ui.zonesOff = off;
        probeSay(on ? esc(name) + ' is on again.' : '<b>' + esc(name) + ' is off</b>: ncSender lets you jog into it now. It goes back on when you close this dialog.', on ? 'ok' : 'warn');
      }).catch(function (er) { probeSay('Couldn\u2019t switch ' + esc(name) + ' ' + (on ? 'on' : 'off') + ': ' + esc(er.message) + '.', 'warn'); }).then(function () {
        if (PR) { PR.zoneBusy = false; probeRender(); }
      });
    }
    // the zones switched off for probing, back on (the dialog closed, or it was left open when the page went)
    function zonesBack() {
      var ids = S.ui.zonesOff || [];
      if (!ids.length || !S.pro) return;
      S.ui.zonesOff = [];
      zonesWrite(ids, true).then(function () { flash('ok', 'The keep-out zones switched off for probing are on again.'); }, function (er) {
        S.ui.zonesOff = ids;
        flash('warn', 'Couldn\u2019t switch the keep-out zones back on (' + er.message + '): switch them on in ncSender\u2019s settings before running a program.');
      });
    }
    function machineNow() {
      return api.get('/api/server-state').then(function (r) {
        var ms = r && (r.machineState || r.MachineState) || {};
        return ms;
      });
    }
    // A headstock or tailstock edge from where the spindle is now (its centre),
    // jogged there from anywhere: a pendant, a phone, another computer. Work coordinates, so
    // the work zero has to be on the rotary first: the chuck probed for this X0.
    function grabHere(k, btn) {
      var g = S.job.rig, xa = core.x0Ahead(S.job), label = (ALL_FIELDS.filter(function (f) { return f.k === k; })[0] || {}).label || k;
      if (Math.abs(xa - (Number(g.x0_set) || 0)) > 0.001) { flash('warn', 'Probe the chuck first: ' + label + ' is measured from the work zero, so X0, Y0 and Z0 have to be set on the rotary.'); return; }
      btn.disabled = true;
      machineNow().then(function (ms) {
        var n = function (str) { return String(str || '').split(',').map(parseFloat); };
        var inch = inchReport(), mp = n(ms.MPos || ms.mPos), wco = n(ms.WCO || ms.wco);
        if (ms.connected === false || !isFinite(mp[0]) || !isFinite(mp[1])) throw new Error('ncSender isn\u2019t connected to the controller');
        if (!isFinite(wco[0])) wco = n(ms[String(ms.workspace || 'G54').toLowerCase()] || ms.g54);
        if (!isFinite(wco[0]) || !isFinite(wco[1])) throw new Error('ncSender didn\u2019t say where the work zero is');
        var wx = (mp[0] - wco[0]) * inch, wy = (mp[1] - wco[1]) * inch, xj = wx + xa, cf = Number(S.job.chuck_face_x) || 0;
        var ctot = Math.max(Number(g.centre && g.centre.len) || 0, Number(g.centre && g.centre.total) || 0);
        var v, why;
        if (k === 'rig.head.len') { v = cf - (Number(g.chuck.len) || 0) - xj; why = 'behind the back of the chuck'; }
        else if (k === 'rig.tail.len') { v = xj - (Number(S.job.tailstock_x) + ctot); why = 'past the live centre, on the tailstock body'; }
        else if (/\.front$/.test(k)) { v = -wy; why = 'in front of the axis (\u2212Y)'; }
        else { v = wy; why = 'behind the axis (+Y)'; }
        if (!(v > 0)) throw new Error('the spindle (X' + L(wx, 2) + ' Y' + L(wy, 2) + ') has to be ' + why);
        v = Math.round(v * 1000) / 1000;
        var el = side.querySelector('[data-k="' + k + '"]');
        if (el) { el.value = toDisp(v, 'len', U()); applyField(el, false); }
        else { set(S.job, k, v); persist(); }
        flash('ok', label + ' set to ' + L(v) + ', from where the spindle is now (X' + L(wx, 2) + ' Y' + L(wy, 2) + ').');
      }).catch(function (e) { flash('warn', 'Couldn\u2019t take ' + label + ' from the spindle: ' + e.message + '.'); })
        .then(function () { btn.disabled = false; });
    }
    function inchReport() { return S.fw && S.fw['13'] && String(S.fw['13'].value !== undefined ? S.fw['13'].value : S.fw['13'].Value) === '1' ? 25.4 : 1; }
    function probeOpen() {
      if (PR) return;
      var d = document.createElement('div');
      d.className = 'rc-pover';
      root.appendChild(d);
      PR = { el: d, st: null, tested: false, busy: false, jog: U() === 'in' ? 2.54 : 1, msg: '', kind: '', parts: {} };
      api.get('/api/settings').then(function (s) {
        // ncSender's own probe speed (Probe › Rapid movement, kept per probe type)
        var pr = s && s.probe || {}, r = [pr['3d-probe'], pr['standard-block'], pr['autozero-touch'], pr].map(function (x) { return x ? Number(x.rapidMovement) : 0; }).filter(function (v) { return v > 0; })[0];
        if (r) S.probeRapid = r;
        // how often ncSender asks the controller where it is (ms): a probe job's end is read after that
        if (Number(s && s.pollingInterval) >= 10) S.ncPoll = Number(s.pollingInterval);
        if (PR) probeRender();
      }).catch(function () {});
      var last = '';
      (function tick() {
        if (!PR) return;
        machineNow().then(function (ms) {
          if (!PR) return;
          PR.st = ms;
          if (/P/.test(String(ms.Pn || '')) && !PR.tested) PR.tested = true;
          var aw = probeA(), key = [ms.Pn, ms.status, ms.connected, PR.tested, aw === null ? '' : aw.toFixed(1), (ZONES.all || []).map(function (z) { return z && z.enabled !== false ? 1 : 0; }).join('')].join('|');
          if (key !== last) { last = key; probeLive(); }
        }).catch(function () {}).then(function () { if (PR) PR.poll = setTimeout(tick, 250); });
      })();
      probeRender();
      d.addEventListener('click', probeClick);
      d.addEventListener('change', probeChange);
      if (window.NcUnitInput) window.NcUnitInput.wireUnitFields(d, { imperial: function () { return U() === 'in'; } });
      // the picture follows a number as it's typed
      d.addEventListener('input', function (e) {
        var t = e.target, k = t.getAttribute && t.getAttribute('data-pk');
        if (!k || (t.type !== 'number' && !t.hasAttribute('data-unit'))) return;
        var q = t.getAttribute('data-q') || 'len', n = typedNum(t, q, U());
        if (String(t.value).trim() !== '' && !isFinite(n)) return;
        probeSet()[k] = isFinite(n) ? shownToMm(n, q, U()) : null;
        probeRender();
      });
      // the setting under the mouse, or being edited, lights up in the picture
      var hlOf = function (el) { var g = el && el.closest && el.closest('[data-hl],[data-h]'); return g ? g.getAttribute('data-hl') || g.getAttribute('data-h') : null; };
      // a click on a dimension or a part of the picture goes to its setting (on the press: the
      // picture is redrawn as the highlight moves, so a click wouldn't always come through)
      d.addEventListener('mousedown', function (e) {
        var g = e.target.closest && e.target.closest('.rc-ppic [data-h]');
        if (!g || !PR || PR.busy) return;
        e.preventDefault();
        probeJump(g.getAttribute('data-h'));
      });
      d.addEventListener('mouseover', function (e) { probeHl(hlOf(e.target), 'hover'); });
      d.addEventListener('mouseleave', function () { probeHl(null, 'hover'); });
      d.addEventListener('focusin', function (e) { probeHl(hlOf(e.target), 'focus'); });
      d.addEventListener('focusout', function (e) { if (!d.contains(e.relatedTarget) || !hlOf(e.relatedTarget)) probeHl(null, 'focus'); });
      // Escape is this dialog's while it's open (focus can be anywhere after it redraws)
      PR.key = function (e) { if (e.key !== 'Escape' || !PR) return; e.stopPropagation(); e.preventDefault(); if (!PR.busy) probeClose(); };
      document.addEventListener('keydown', PR.key, true);
      var first = d.querySelector('select'); if (first) first.focus();
    }
    function probeHl(k, why) {
      if (!PR) return;
      PR[why === 'hover' ? 'hlHover' : 'hlFocus'] = k;
      // the field being edited wins over whatever the mouse happens to rest on
      var now = PR.hlFocus || PR.hlHover || null;
      if (now === PR.hl) return;
      PR.hl = now;
      probeRender();
    }
    // from the picture to the setting: the dimension's own field; the room under the nut is
    // set by how low the sides are touched, the X move by how far in front the jaw face is
    function probeJump(key) {
      if (!PR) return;
      var k = { room: 'depth', xmove: 'ahead' }[key] || key;
      var g = PR.el.querySelector('[data-part=form] [data-hl="' + k + '"]'), f = g && g.querySelector('input,select');
      if (f && !f.disabled) {
        f.focus();
        if ((f.type === 'number' || f.type === 'text') && f.select) f.select();
        if (g.scrollIntoView) g.scrollIntoView({ block: 'nearest' });
        return;
      }
      // not a setting of this dialog (the collet nut, a part of the run): show where it's said
      var note = PR.el.querySelector('[data-part=derived] [data-hl="' + key + '"]');
      if (note && note.scrollIntoView) note.scrollIntoView({ block: 'nearest' });
      probeHl(key, 'hover');
    }
    function probeClose() {
      if (!PR || PR.busy) return;
      clearTimeout(PR.poll);
      document.removeEventListener('keydown', PR.key, true);
      PR.el.remove(); PR = null;
      renderZeroRows();
      zonesBack();
    }
    function probeChange(e) {
      var t = e.target, zid = t.getAttribute('data-pzone');
      if (zid) { zoneToggle(zid, t.checked); return; }
      var k = t.getAttribute('data-pk');
      if (!k) return;
      var p = probeSet();
      if (t.type === 'checkbox') p[k] = t.checked;
      else if (t.tagName === 'SELECT') p[k] = t.value;
      else {
        var q = t.getAttribute('data-q') || 'len', n = typedNum(t, q, U());
        if (String(t.value).trim() !== '' && !isFinite(n)) { markUnread(t, true); return; }
        markUnread(t, false);
        p[k] = isFinite(n) ? shownToMm(n, q, U()) : null;
      }
      if (k === 'test') PR.tested = false;
      persist();
      probeRender();
    }
    function probeClick(e) {
      var b = e.target.closest('button');
      if (!b || b.disabled || b.classList.contains('nc-unit-switch')) return;   // (a unit's button: the switch's own listener)
      e.stopPropagation();
      var js = b.getAttribute('data-pjogstep');
      if (js) { PR.jog = Number(js); probeRender(); return; }
      var ajs = b.getAttribute('data-pajogstep');
      if (ajs) { PR.ajog = Number(ajs); probeRender(); return; }
      var jg = b.getAttribute('data-pjog');
      if (jg) {
        var ax = jg[0], dir = jg[1] === '+' ? 1 : -1, isA = ax === 'A';
        var amt = isA ? (PR.ajog || 15) : PR.jog;
        var feed = isA ? Math.min(3600, Number(S.job.machine && S.job.machine.a_max_deg_min) || 1800) : PR.jog <= 0.3 ? 200 : PR.jog <= 3 ? 1000 : 2500;
        var a0 = isA ? probeA() : null;
        sendLine('$J=G91 G21 ' + ax + f4(dir * amt) + ' F' + Math.round(feed)).then(function () {
          if (!isA || a0 === null) return;
          // the controller took it: check A really turned (it says nothing when A isn't set up to move)
          setTimeout(function () {
            if (!PR) return;
            var a1 = probeA();
            if (a1 !== null && Math.abs(a1 - a0) < 0.05 && /^idle$/i.test(String(PR.st && PR.st.status || ''))) probeSay('A didn\u2019t turn, though the controller took the jog. Check A turns from ncSender\u2019s own jog pad; if it doesn\u2019t there either, check the A motor is enabled and wired.', 'warn');
          }, amt / feed * 60000 + 900);
        }, function (er) {
          var why = esc(er.message), lim = /error:?\s*15|travel|limit/i.test(er.message);
          probeSay((isA ? 'A didn\u2019t turn: ' : 'Didn\u2019t jog: ') + why + '.' + (lim ? (isA ? ' That would take A past its travel limit (soft limits on, $133): zero A or home it, or jog the other way.' : ' That would go past the machine\u2019s travel limits.') : ''), 'warn');
        });
        return;
      }
      var a = b.getAttribute('data-pact');
      if (a === 'close') probeClose();
      else if (a === 'a0') sendLine('G10 L20 P0 A0').then(function () { probeSay('A is zeroed where it is now: that\u2019s the jaw the X touch goes to.', 'ok'); }, function (er) { probeSay('Didn’t set A0: ' + esc(er.message) + '.', 'warn'); });
      else if (a === 'unlock') sendLine('$X').then(function () { probeSay('Unlocked. Raise Z clear of the chuck before going again.', ''); }, function (er) { probeSay('Didn’t unlock: ' + esc(er.message) + '.', 'warn'); });
      else if (a === 'halt') {
        // like ncSender's jog pad: a soft reset; while probing, that stops the probe run too
        if (PR.busy) { if (PR.ask) { var g3 = PR.ask; PR.ask = null; g3(); } PR.stop = true; probeSay('Stopping…', 'warn'); }
        api.post('/api/probe/stop', {}).catch(function () {});
      }
      else if (a === 'continue') { var go = PR.ask; PR.ask = null; if (go) go(); }
      else if (a === 'stop') { if (PR.ask) { var g2 = PR.ask; PR.ask = null; g2(); } PR.stop = true; api.post('/api/probe/stop', {}).catch(function () {}); probeSay('Stopping…', 'warn'); }
      else if (a === 'start') probeStart();
    }
    function probeSay(html, kind) { if (!PR) return; PR.msg = html; PR.kind = kind || ''; probeRender(); }
    // wait for the controller to finish what it was sent: idle, and the position settled
    function settled() {
      var prev = null, same = 0, tries = 0;
      return new Promise(function (res, rej) {
        (function again() {
          machineNow().then(function (ms) {
            var stt = String(ms.status || '');
            if (/alarm/i.test(stt)) return rej(new Error('alarm'));
            var mp = String(ms.MPos || ms.mPos || ''), idle = /^idle$/i.test(stt) && !ms.isProbing;
            same = idle && mp && mp === prev ? same + 1 : 0;
            if (same >= 2) {
              var n = mp.split(',').map(Number), f = inchReport();
              return res({ x: n[0] * f, y: n[1] * f, z: n[2] * f });
            }
            prev = idle ? mp : null;
            if (++tries > 600) return rej(new Error('the machine didn’t settle'));
            setTimeout(again, 120);
          }, function (e) { if (++tries > 40) rej(e); else setTimeout(again, 200); });
        })();
      });
    }
    // after a probe job: ncSender answers once the controller has done every line (the G4 P0
    // at the end waits for the moves to stop), so the first status report after that is where
    // it stopped. Wait one of ncSender's status polls, then take it as soon as it's idle.
    function afterJob() {
      var tries = 0;
      return new Promise(function (res, rej) {
        var again = function () {
          machineNow().then(function (ms) {
            var stt = String(ms.status || '');
            if (/alarm/i.test(stt)) return rej(new Error('alarm'));
            var n = String(ms.MPos || ms.mPos || '').split(',').map(Number);
            if (/^idle$/i.test(stt) && !ms.isProbing && n.length >= 3 && isFinite(n[0]) && isFinite(n[1]) && isFinite(n[2])) {
              var f = inchReport();
              return res({ x: n[0] * f, y: n[1] * f, z: n[2] * f });
            }
            if (++tries > 500) return rej(new Error('the machine didn\u2019t settle'));
            setTimeout(again, 60);
          }, function (e) { if (++tries > 40) rej(e); else setTimeout(again, 150); });
        };
        setTimeout(again, (S.ncPoll || 100) + 40);
      });
    }
    function probeStart() {
      var o = probeOpts();
      if (o.err.length) return;
      PR.busy = true; PR.stop = false; PR.log = [];
      var fallback = false, done = [];
      var io = {
        job: function (lines) {
          return api.post('/api/probe/start', { commands: lines.concat(['G4 P0']) }).then(function (r) {
            if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { throw new Error((j && (j.error || j.message)) || ('ncSender said ' + r.status)); });
          }).then(function () { return afterJob(); });
        },
        pos: function () { return settled(); },
        step: function (t) { done.push(t); probeSay(esc(t) + '…', ''); },
        stopped: function () { return PR && PR.stop; },
        // a fluted bit: wait for it to be turned by hand
        ask: function (t) { return new Promise(function (res) { PR.ask = res; probeSay('<b>' + esc(t) + '</b>', 'warn'); }); }
      };
      probeSay('Starting…', '');
      // remember the units the controller is in, to put them back after (it runs in mm)
      sendLine('#<_rcam_units> = [20 + #<_metric>]').catch(function () { fallback = true; }).then(function () {
        return RotaryCamProbe.run(o, io);
      }).then(function (res) {
        return unitsBack().then(function () { return probeDone(o, res); });
      }).catch(function (er) {
        var stopped = PR && PR.stop;
        return machineNow().catch(function () { return {}; }).then(function (ms) {
          var alarm = /alarm/i.test(String(ms.status || ''));
          var why = stopped ? 'Stopped.' : alarm || /alarm/i.test(er.message)
            ? 'The controller stopped with an alarm. Usually the probe didn’t touch anything within reach (start closer, and check the chuck diameter), or it was already touching when a move started. Press Unlock, raise Z, and go again.'
            : 'Stopped: ' + er.message;
          var after = alarm ? Promise.resolve() : unitsBack().catch(function () {});
          return after.then(function () { if (PR) { PR.busy = false; probeSay(esc(why) + (stopped || alarm ? '' : ' Nothing after that step was set.'), 'warn'); } });
        });
      });
      function unitsBack() {
        return sendLine('G90').then(function () { return fallback ? (S.mach === 'in' ? sendLine('G20') : null) : sendLine('G[#<_rcam_units>]'); });
      }
    }
    // what was set, what was measured; the rotary zero for tool changes follows the work offset
    function probeDone(o, res) {
      return readMachine(false).then(function () {
        var wo = S.wo, set = ['x', 'y', 'z'].filter(function (k) { return res.set[k]; }).map(function (k) { return k.toUpperCase() + '0'; });
        var lines = [];
        lines.push('Done: ' + set.join(', ').replace(/, (\S+)$/, ' and $1') + ' set' + (wo ? ' in ' + wo.ws + ' (' + P3(wo) + ', machine)' : '') + '.');
        if (res.dia) lines.push('The chuck measured ' + L(res.dia, U() === 'in' ? 3 : 1) + ' across where it was touched (you set ' + L(o.body, U() === 'in' ? 3 : 1) + ').');
        if (res.runout) {
          var ro = Math.hypot(res.runout.y || 0, res.runout.z || 0);
          lines.push(ro < 0.01 ? 'It runs true (the half turn found less than ' + L(0.01, U() === 'in' ? 4 : 2) + ' between the two).' : 'It runs ' + L(ro, U() === 'in' ? 4 : 3) + ' off true: the half turn allowed for it, so the zero is on the true axis.');
        }
        var c = S.job.rig.corner;
        if (res.set.x) S.job.rig.x0_set = core.x0Ahead(S.job);
        if (wo) { var tc = S.job.rig.tc; tc.zero = { x: wo.x, y: wo.y, z: wo.z }; if (tc.typed) delete tc.typed.zero; }
        // the rotary is where the probe found it: the keep-out zones go there
        if (wo && (res.set.x || res.set.y) && S.pro) moveZones();
        if (c) c.moved = null;
        S.zeroMsg = 'Probed the chuck: ' + set.join(', ') + ' set' + (wo ? ' (' + wo.ws + ' ' + P3(wo) + ', machine)' : '') + '.';
        persist(); renderForm(); refresh();
        if (PR) { PR.busy = false; probeSay(lines.map(esc).join(' ') + (res.notes.length ? '<br><b>' + res.notes.map(esc).join('<br>') + '</b>' : ''), res.notes.length ? 'warn' : 'ok'); }
      });
    }

    // ---------- model
    function placeModel() {
      if (!S.raw) return;
      S.lead = core.chuckLead(core.prepareJob(S.job));
      S.mesh = core.placeMesh(S.raw, S.job.model, S.lead);
      S.sil = core.silhouette(S.mesh, 0.5);
    }
    function invalidate(remesh) {
      // a longer chuck end tenon (or neck) moves the part along: Part starts at X includes it
      if (!remesh && S.raw && Math.abs(core.chuckLead(core.prepareJob(S.job)) - (S.lead || 0)) > 1e-9) remesh = true;
      if (remesh) { placeModel(); S.partDirty = true; }
      if (S.program) { S.program = null; S.plan = null; S.maps = null; S.resultKey = null; store.drop('result'); showPaths(); }     // its lines go too: they were cut for the job before
      if (RC.sim) dropSim();
      if (S.ui.tab === 'sim') setTab('3d');
      S.warnings = [];
      refresh();
    }
    function openFile(file) {
      if (!file || S.busy) return;
      settleFocus();
      var isStep = /\.ste?p$/i.test(file.name), isStl = /\.stl$/i.test(file.name), isProj = /\.rcam$/i.test(file.name);
      if (isProj) { openProject(file); return; }
      if (!isStep && !isStl) { S.problems = ['Open a .stl, .step or .stp part, or a .rcam project.']; refresh(true); return; }
      S.fileName = file.name; S.raw = null; S.mesh = null; S.source = null; S.indexLeft = null; S.ui.idxSel = -1; S.busy = 'Reading ' + file.name + '…';
      invalidate(false);
      file.arrayBuffer().then(function (buf) {
        if (window.RotaryCamProject && window.RotaryCamProject.looksLikeProject(new Uint8Array(buf, 0, Math.min(64, buf.byteLength)))) return { project: buf };
        if (isStl) return { tris: core.parseSTL(buf) };
        S.source = { name: file.name, bytes: new Uint8Array(buf.slice(0)) };   // the worker takes the buffer
        S.busy = 'Reading STEP (Open CASCADE)…'; refresh();
        return readStep(host, buf);
      }).then(function (r) {
        if (r.project) { S.busy = ''; openProject(new Blob([r.project]), file.name); return; }
        S.raw = r.tris; S.busy = ''; S.solids = r.solids || 1; S.skipped = r.skipped || 0;
        var ax = core.longestAxis(S.raw), drawn = shapeOn();
        if (drawn) { S.job.shape.on = false; S.job.model.centre = core.DEFAULTS.model.centre; PF.undo = []; }
        S.job.model.axis = ax; S.job.model.roll = 0; S.job.model.flip = false; S.job.model.scale = 1;
        S.toast = { kind: 'ok', text: 'Turning axis set to the model’s ' + ax.toUpperCase() + ', its longest side. Use the buttons on the view if that’s wrong, and Flip ends to change which end goes in the chuck.' + (drawn ? ' The shape you drew is kept: New shape brings it back.' : '') };
        store.save('last', { name: S.fileName, tris: S.raw, solids: S.solids, skipped: S.skipped, source: S.source }); touchSession();
        renderForm(); persist();
        invalidate(true);
        S.ui.camUser = false; S.ui.cam = null;
        if (viewer) viewer.view('iso');
      }).catch(function (e) {
        S.busy = ''; S.fileName = ''; S.problems = ['Could not read ' + file.name + ': ' + (e.message || e)];
        if (shapeOn()) { shapeMesh(); placeModel(); S.partDirty = true; }      // the drawn shape is still the part
        refresh(true);
      });
    }
    // ---------- projects (.rcam): part, settings, tools, G-code and toolpaths in one file
    var PJ = window.RotaryCamProject;
    // the part's name without its file ending (a drawn shape's name has none to take off)
    function partStem() { return (shapeOn() ? S.fileName : (S.fileName || 'part').replace(/\.[^.]+$/, '')).replace(/[^\w.\- ]+/g, '_') || 'part'; }
    function projectName() { return partStem() + '.rcam'; }
    function usedTools() {
      var out = [];
      allStrats().forEach(function (j) {
        var t = S.tools.filter(function (x) { return String(x.id) === String(j.library_id); })[0];
        if (out.some(function (o) { return String(o.number) === String(j.tool_number) && o.dia === j.tool_dia; })) return;
        out.push({ op: core.slotOf(j), number: j.tool_number, desc: j.tool_desc, dia: j.tool_dia, library: t ? { id: t.id, number: t.number, name: t.name, kind: t.kind, diameter: t.diameter } : null });
      });
      return out;
    }
    // Save project: the computer's own Save As box where the browser lets a page show one (ncSender
    // on this computer, an https address; Chrome and Edge). It has to open right at the click: after
    // the settings and the zip, the browser no longer counts it as the click and refuses it. Where
    // it can't, the browser's download (its settings decide whether that asks where).
    function savePicker() {
      if (RC.noPicker) return null;
      if (RC.picker) return RC.picker;   // tests
      return !host.test && typeof window.showSaveFilePicker === 'function' ? function (o) { return window.showSaveFilePicker(o); } : null;
    }
    function askWhere(name, type) {
      var pick = savePicker();
      if (!pick) return Promise.resolve(null);
      var asked;
      try { asked = pick({ id: type ? 'rotary-cam-step' : 'rotary-cam-project', suggestedName: name, types: [type || { description: 'Rotary CAM project', accept: { 'application/zip': ['.rcam'] } }] }); }
      catch (e) { asked = Promise.reject(e); }
      // closed without saving: nothing more; refused (no click left, a frame that may not): a download
      return Promise.resolve(asked).then(function (h) { return h || null; }, function (e) { return e && e.name === 'AbortError' ? 'cancel' : null; });
    }
    function saveProject(h, name) {
      if (!S.raw || S.busy || !PJ) return Promise.resolve();
      S.busy = 'Saving the project…'; refresh();
      return PJ.save({
        name: S.fileName, tris: S.raw, solids: S.solids, skipped: S.skipped,
        source: S.source && /\.ste?p$/i.test(S.source.name) ? S.source : null,
        job: S.job, tools: usedTools(), units: S.mach, app: 'Rotary CAM ' + core.VERSION, programName: programName(),
        result: S.program ? { plan: S.plan, maps: S.maps, program: S.program, seconds: S.seconds, warnings: S.warnings, left: S.indexLeft } : null
      }).then(function (bytes) {
        var blob = new Blob([bytes], { type: 'application/zip' }), size = fmt(bytes.length / 1e6, 1) + ' MB';
        RC.lastProject = { name: name, size: bytes.length, picked: !!h };
        if (!h) { S.busy = ''; download(blob, name, size); return; }
        return h.createWritable().then(function (w) { return w.write(blob).then(function () { return w.close(); }); }).then(function () {
          RC.lastProject.name = h.name;
          S.busy = ''; flash('ok', 'Saved ' + h.name + ' (' + size + '). Open it again with Open…');
        });
      }).catch(function (e) { S.busy = ''; flash('err', 'Couldn’t save the project: ' + (e.message || e)); });
    }
    function download(blob, nm, size, more) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = nm;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
      var text = 'Your browser saved ' + nm + ' (' + size + ') as a download. ' + (more || 'Open it again with Open…');
      // the first time on this computer: how to get a Save As box
      var told = false;
      try { told = localStorage.getItem('rcam.saveTip') === '1'; localStorage.setItem('rcam.saveTip', '1'); } catch (e) {}
      if (!told || RC.saveTip) {
        text += window.isSecureContext === false || RC.saveTip === 'http'
          ? ' Browsers show a Save As box only for ncSender on this computer or an https address. To choose the folder and name anyway, turn on “Ask where to save each file” in your browser’s download settings.'
          : ' To choose the folder and name each time, turn on “Ask where to save each file” in your browser’s download settings.';
      }
      flash('ok', text);
    }
    // a field still being edited applies its change now, to the job it belongs to
    function settleFocus() { var a = document.activeElement; if (a && root.contains(a) && a.blur) a.blur(); }
    function openProject(file, shownName) {
      settleFocus();
      if (!PJ) { S.problems = ['This copy of Rotary CAM can\u2019t open projects.']; refresh(true); return; }
      var label = shownName || file.name;
      S.busy = 'Opening ' + label + '…'; refresh();
      file.arrayBuffer().then(function (buf) { return PJ.load(new Uint8Array(buf)); }).then(function (pr) {
        var notes = [];
        S.fileName = pr.name; S.raw = pr.tris; S.solids = pr.solids; S.skipped = pr.skipped; S.source = pr.source;
        var job = core.prepareJob(migrate(core.deepMerge(core.DEFAULTS, pr.job || {}), pr.job, true));
        var before = jobJson(job);
        // the rotary, spindle and tool change belong to this machine, not the project
        job.rig = JSON.parse(JSON.stringify(S.job.rig));
        job.my_threads = threadMine();     // and the sizes saved under My threads
        job.fineprint = S.job.fineprint;   // and so does reading the fine print
        // this ncSender's units and machine rates
        job.units = S.mach;
        FIELDS.machine.forEach(function (f) {
          if (!f.fw) return;
          var e = S.fw[f.fw], v = e && parseFloat(e.value !== undefined ? e.value : e.Value);
          if (isFinite(v) && v > 0) set(job, f.k, v);
        });
        core.prepareJob(job);
        var same = jobJson(job) === before;   // the saved G-code still fits this machine
        // tools: keep the project's own; only stay linked to a library tool that still matches
        (job.setups || []).forEach(function (u) {
          u.list.forEach(function (j) {
            if (j.library_id == null) return;
            var t = S.tools.filter(function (x) { return String(x.id) === String(j.library_id); })[0];
            if (t && Math.abs(t.diameter - (j.shape === 'taper' ? j.shank_dia : j.tool_dia)) < 1e-3 && String(t.number) === String(j.tool_number)) return;
            j.library_id = null;
            var line = OP_NAMES[j.type] + ' T' + j.tool_number + ' (' + j.tool_desc + ')';
            if (notes.indexOf(line) < 0) notes.push(line);
          });
        });
        S.job = job;
        project();
        PF.undo = []; PF.reach = null; PF.v = null; PF.cam = null;
        if (shapeOn()) shapeMesh();                      // a drawn shape: the part is made from its points
        if (S.program || RC.sim) { S.program = null; S.plan = null; S.maps = null; S.resultKey = null; if (RC.sim) dropSim(); }
        S.warnings = [];
        var r = pr.result, msg = 'Opened the project ' + label + '.';
        if (r && r.program && same) {
          S.plan = r.plan; S.maps = r.maps; S.program = r.program; S.seconds = r.seconds; S.warnings = r.warnings || []; S.indexLeft = r.left || null;
          S.resultKey = jobKey();
          store.save('result', { key: S.resultKey, plan: S.plan, maps: S.maps, program: S.program, seconds: S.seconds, warnings: S.warnings, left: S.indexLeft });
          msg += ' Its G-code and toolpaths are ready to simulate or load.';
        } else {
          store.drop('result'); S.indexLeft = r && r.left || null;
          if (r && r.program) msg += ' Its G-code was made for ' + (pr.meta.units !== S.mach ? (pr.meta.units === 'in' ? 'inches' : 'millimetres') : 'another setup (axis rates, rotary, spindle or tool change position)') + ', so generate the toolpaths again.';
        }
        if (notes.length) msg += ' Not in your Tool Library as saved, so the project\u2019s own settings are used: ' + notes.join(', ') + '.';
        store.save('last', { name: S.fileName, tris: S.raw, solids: S.solids, skipped: S.skipped, source: S.source }); touchSession();
        S.busy = ''; S.partDirty = true;
        placeModel();
        renderForm(); persist();
        S.ui.camUser = false; S.ui.cam = null;
        if (S.ui.tab === 'sim') setTab('3d');
        S.toast = { kind: 'ok', text: msg };
        refresh(); showPaths();
        if (viewer) viewer.view('iso');
      }).catch(function (e) {
        S.busy = ''; S.problems = ['Couldn\u2019t open ' + label + ': ' + (e.message || e)];
        refresh(true);
      });
    }
    $('.rc-saveproj').addEventListener('click', function (e) {
      var btn = e.currentTarget;
      if (!S.raw || S.busy || !PJ || btn._asking) return;
      saveMenu(false);
      var name = projectName();
      btn.disabled = true; btn._asking = true;
      var done = function () { btn._asking = false; btn.disabled = !S.raw || !!S.busy; };
      askWhere(name).then(function (h) {
        btn._asking = false;
        if (h === 'cancel') return;
        return syncSettings().then(function () { return saveProject(h, name); });
      }).then(done, done);
    });
    // Save as STEP: the part alone, for a CAD program. A drawn shape gets real curved surfaces; a part
    // opened from a STEP is that file again; one from an STL is a solid of flat faces
    var ST = window.RotaryCamStep;
    // the part with its threads, as the 3D view shows them: on a drawn shape, or a part that's a plain rod.
    // { pts, secs, threads }, or null with none
    function threadedPart() {
      if (!S.raw || !S.mesh) return null;
      try {
        var len = S.mesh.max[0] - S.mesh.min[0], list = core.threadsOf(S.job, { min: [0, 0, 0], max: [len, 0, 0] });
        if (!list.length) return null;
        if (shapeOn()) return { pts: S.job.shape.pts, secs: S.job.shape.secs, threads: list };
        var r = core.bandRadii(S.mesh.tris, S.mesh.min[0] + 0.01, S.mesh.max[0] - 0.01);
        return { pts: r && r.hi - r.lo < 0.1 ? [{ x: 0, r: r.hi, s: false }, { x: len, r: r.hi, s: false }] : null, secs: [], threads: list };
      } catch (e) { return null; }
    }
    function threadedStep(name) {
      var q = threadedPart(), rod = function () { return new Error('threads can be in a STEP file only where the part is a plain round rod, and here it isn’t. You can still save it without the threads.'); };
      if (!q) throw new Error('there are no threads in this setup.');
      if (!q.pts) throw rod();
      try { var out = ST.shape(core, q.pts, q.secs, name, q.threads); } catch (e) { throw e.rod ? rod() : e; }
      return { data: out.text, more: 'It’s a solid with smooth surfaces, with the thread' + (q.threads.length > 1 ? 's' : '') + ' cut in it.' };
    }
    // the thread a nut is wanted for: the one that's open, or the first
    function nutThread() { var q = threadedPart(), l = q ? q.threads : [], o = l.filter(function (o) { return o.t === S.job.thread; })[0] || l.filter(function (o) { return o.t.id && o.t.id === S.ui.strat; })[0] || l[0]; return o ? o.t : null; }
    function nutGap(t) { return t.nut_gap === undefined || t.nut_gap === null || t.nut_gap === '' ? 0.2 : Math.max(0, Number(t.nut_gap) || 0); }
    // the body to take away from a block for its nut: the same thread, grown by the gap, right along it
    function nutStep(name) {
      var t = nutThread(), gap = t ? nutGap(t) : 0;
      if (!t) throw new Error('there are no threads in this setup.');
      var o = core.threadCutter(t, gap, S.mesh.max[0] - S.mesh.min[0]);
      if (!o) throw new Error('a gap of ' + L(gap) + ' is too big for this thread. Make Gap round it in the nut smaller.');
      var out = ST.cutter(core, o, name);
      return { data: out.text, more: 'Subtract it from your block in CAD and the hole is the nut, ' + L(gap) + ' clear of the screw all round.' };
    }
    function stepOf(name) {
      var scaled = Number(S.job.model.scale) || 1, out, more = '';
      if (S.source && S.source.bytes && !shapeOn()) return { data: S.source.bytes, more: 'It’s the STEP file you opened, as it was' + (scaled !== 1 ? ', without the scale set here' : '') + '.' };
      if (shapeOn()) {
        try { out = ST.shape(core, S.job.shape.pts, S.job.shape.secs, name); more = 'It’s a solid with smooth surfaces'; }
        catch (e) { out = ST.mesh(S.raw, name); more = 'This shape could only be saved as ' + out.faces + ' small flat faces'; }
        try { if (core.threadsOf(S.job, S.mesh).length) more += ', without the threads (just the plain rod)'; } catch (e) {}
      } else {
        out = ST.mesh(scaled === 1 ? S.raw : S.raw.map(function (v) { return v * scaled; }), name);
        more = (out.closed ? 'It’s a solid of ' : 'The STL has gaps, so it’s surfaces and not a solid: ') + out.faces + ' flat faces, as in the STL';
      }
      return { data: out.text, more: more + '.' };
    }
    function saveStep(kind) {
      if (!S.raw || S.busy || !ST) return;
      settleFocus();
      var name = partStem() + (kind ? ' ' + kind : ''), nm = name + '.step';
      askWhere(nm, { description: 'STEP file', accept: { 'application/step': ['.step', '.stp'] } }).then(function (h) {
        if (h === 'cancel') return;
        S.busy = 'Making the STEP file…'; refresh();
        return new Promise(function (r) { setTimeout(r, 30); }).then(function () {
          var r = kind === 'nut cutter' ? nutStep(name) : kind ? threadedStep(name) : stepOf(name), blob = new Blob([r.data], { type: 'application/step' }), size = blob.size < 1e6 ? fmt(Math.max(1, blob.size / 1e3), 0) + ' KB' : fmt(blob.size / 1e6, 1) + ' MB';
          RC.lastStep = { name: nm, size: blob.size, picked: !!h };
          if (!h) { S.busy = ''; download(blob, nm, size, r.more); return; }
          return h.createWritable().then(function (w) { return w.write(blob).then(function () { return w.close(); }); }).then(function () { S.busy = ''; flash('ok', 'Saved ' + h.name + ' (' + size + '). ' + r.more); });
        });
      }).catch(function (e) {
        S.busy = '';
        flash('err', e.faces ? 'This part has ' + e.faces + ' faces, too many for a STEP file to work well. Open the STL itself in your CAD program instead.' : 'Couldn’t save the STEP file: ' + (e.message || e));
      });
    }
    // The Save menu: everything that can be saved, behind one button (as QuickLaser's Export). It stays
    // open while a G-code line asks again about a Danger (withLatest)
    function saveMenu(open) { $('.rc-savepop').hidden = !open; $('.rc-savemenu').setAttribute('aria-expanded', open ? 'true' : 'false'); }
    (function () {
      var b = $('.rc-savemenu'), pop = $('.rc-savepop');
      b.addEventListener('click', function () {
        // with threads there are two STEP files: the part as it's cut, and the rod it's cut on
        var thr = !!threadedPart(), s = $('.rc-savestep');
        $('.rc-savethr').hidden = $('.rc-savenut').hidden = !thr;
        if (thr) $('.rc-savenut').querySelector('span').textContent = 'Subtract it from a block in CAD. Leaves ' + L(nutGap(nutThread())) + ' round the screw (Threads › Gap round it in the nut)';
        s.querySelector('b').textContent = thr ? 'STEP file without the threads (.step)…' : 'STEP file for CAD (.step)…';
        s.querySelector('span').textContent = thr ? 'The part before they’re cut' : 'The part alone, to work on in a CAD program';
        saveMenu(pop.hidden);
      });
      $('.rc-savestep').addEventListener('click', function () { saveMenu(false); saveStep(); });
      $('.rc-savethr').addEventListener('click', function () { saveMenu(false); saveStep('threaded'); });
      $('.rc-savenut').addEventListener('click', function () { saveMenu(false); saveStep('nut cutter'); });
      root.addEventListener('click', function (e) { if (!pop.hidden && !e.target.closest('.rc-savewrap')) saveMenu(false); });
      root.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !pop.hidden) { e.stopPropagation(); saveMenu(false); b.focus(); } });
    })();
    $('.rc-open').addEventListener('click', function () { fileInput.click(); });
    modelInput.addEventListener('change', function () { shapeFromFile(modelInput.files[0]); modelInput.value = ''; });
    fileInput.addEventListener('change', function () { openFile(fileInput.files[0]); fileInput.value = ''; });
    var drop = $('.rc-filebox');
    ['dragenter', 'dragover'].forEach(function (t) { root.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('rc-drag'); }); });
    ['dragleave', 'drop'].forEach(function (t) { root.addEventListener(t, function () { drop.classList.remove('rc-drag'); }); });
    root.addEventListener('drop', function (e) { e.preventDefault(); if (e.dataTransfer && e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]); });

    // ---------- generate
    var A_DIR = 'Indexed depends on which way A turns.', T_DIR = 'Threads depends on which way A turns.';
    function isDir(p) { return p.indexOf(A_DIR) === 0 || p.indexOf(T_DIR) === 0; }
    function poolSize() {
      // all the cores but one, up to 8 (4 on a machine with little memory)
      var n = (navigator.hardwareConcurrency || 2) - 1, mem = Number(navigator.deviceMemory) || 8;
      return Math.max(1, Math.min(mem <= 4 ? 4 : 8, n));
    }
    function generate() {
      if (!S.mesh || S.busy) return;
      // where the rotary and the tool change are right now (a moment, then on regardless)
      if (!S.tcFresh) {
        S.busy = 'Reading where the rotary and the tool change are\u2026'; refresh();
        var go = function () { S.busy = ''; S.tcFresh = true; generate(); S.tcFresh = false; };
        // and the latest settings, in case another computer changed them
        Promise.race([Promise.all([syncSettings(), readMachine(false)]), new Promise(function (r) { setTimeout(r, 4000); })]).then(go, go);
        return;
      }
      core.prepareJob(S.job);
      S.job.units = S.mach;
      // an inch program only where the controller has A as a rotary axis: grblHAL scales A by
      // 25.4 in G20 otherwise (2286 degrees for 90), which carves the features at the wrong angles
      S.job.program_mm = S.mach === 'in' && aRotary() !== true;
      project();
      S.problems = core.checkSetup(S.job, S.mesh, L);
      if (S.problems.length) { refresh(true); return; }
      var wm = core.workMesh(S.job, S.mesh), steps0 = core.setupSteps(S.job);
      S.cancel = false; S.busy = 'Starting the CAM engine…'; S.program = null;
      // the steps of the bar: one per strategy, sized by a guess at how long each takes
      var W = { corners: 0.05, rough: 1, finish: 1.3, finish2: 0.7, index: 1.4, thread: 0.05, parting: 0.05 };
      var G = S.gen = { t0: performance.now(), stages: steps0.map(function (st) { return { key: 's' + st.k, label: st.title, w: W[st.slot] || 0.5 }; }).concat([{ key: 'write', label: 'Writing the program', w: 0.08 }]) };
      G.stages.forEach(function (s) { s.f = 0; s.t0 = null; });
      refresh();
      var t0 = performance.now(), key = jobKey();
      var ui = function () { return RC.session.hooks; };
      var mark = function (k, f, text) { if (ui().progress) ui().progress(G, k, f, text); else ui().setBusy(text); };
      var cancelled = function () { return S.cancel; };
      var Sm = window.RotaryCamSim || null;
      RC.pool = RC.pool || new WorkerPool(host, poolSize());
      RC.pool.start().then(function (pool) {
        // the workers keep the last job they were given: load another only when it differs
        var loaded = null;
        var load = function (ctx, p) {
          var k = JSON.stringify([ctx.rough, ctx.finish, ctx.finish2, ctx.index, p.nAng, p.finLo, p.finHi, p.finNrev, p.finDx, p.roughX ? [p.roughX[0], p.roughX.length] : 0, p.halfW, p.wallTri]);
          if (loaded === k) return Promise.resolve();
          loaded = k;
          return pool.load(wm.tris, ctx, p);
        };
        var got = function (z) { if (!z) throw { cancelled: true }; return z; };
        return core.runSetup(S.job, S.mesh, wm, S.fileName, {
          maps: function (ctx, p, onFrac) { loaded = null; return pool.run(wm.tris, ctx, p, function (d, n) { onFrac(d / n); }, cancelled); },
          probe: function (ctx, p, groups, op, onFrac) { return load(ctx, p).then(function () { return pool.probe(groups, cancelled, onFrac, op); }).then(got); },
          drop: function (ctx, p, groups, onFrac) { return load(ctx, p).then(function () { return pool.drop(groups, cancelled, onFrac); }).then(got); },
          Sim: Sm,
          play: function (sim, onFrac) {
            return new Promise(function (resolve, reject) {
              (function step() {
                if (cancelled()) { reject({ cancelled: true }); return; }
                var done = sim.runToBudget(sim.prog.count, 80);
                onFrac(sim.k / Math.max(1, sim.prog.count));
                if (done) resolve(); else setTimeout(step, 0);
              })();
            });
          },
          mark: function (k, f, text) { mark('s' + k, f, text); },
          cancelled: cancelled
        });
      }).then(function (res) {
        // writing the program: say so, and let the page show it before the work starts
        if (G.dead || !res) throw { cancelled: true };
        mark('write', 0.1, 'Writing the program');
        return new Promise(function (r) { setTimeout(function () { r(res); }, 30); });
      }).then(function (res) {
        if (G.dead) throw { cancelled: true };
        var warns = [];
        var prog = core.buildSteps(S.job, res.steps, S.fileName, null, function (w) { if (warns.indexOf(w) < 0) warns.push(w); }, { paths: true });
        // what the views read (the side profile, the unrolled surface, how far past the axis):
        // the first full finishing's plan and maps, else the first roughing's
        var rep = res.steps.filter(function (st) { return st.slot === 'finish'; })[0] || res.steps.filter(function (st) { return st.slot === 'rough'; })[0] || res.steps[0];
        var maps = Object.assign({}, rep.maps || {});
        delete maps.finPts; delete maps.left;
        var ix = res.steps.filter(function (st) { return st.left; });
        S.indexLeft = ix.length ? ix[ix.length - 1].left : null;
        S.plan = rep.p; S.maps = maps; S.program = prog; S.resultKey = key;
        if (RC.sim) { RC.sim = null; S.simReport = null; }
        S.seconds = (performance.now() - t0) / 1000;
        S.warnings = warns.concat(machineWarnings(prog));
        S.busy = ''; S.gen = null;
        store.save('result', { key: key, plan: S.plan, maps: S.maps, program: prog, seconds: S.seconds, warnings: S.warnings, left: S.indexLeft });
        touchSession();
        ui().showPaths();
        if (ui().generated) ui().generated();
        ui().renderForm();
        ui().refresh();
      }).catch(function (e) {
        if (G.dead) return;          // cancelled: already put back as it was
        S.gen = null;
        if (e && e.cancelled) { S.busy = ''; ui().refresh(); return; }
        S.busy = ''; S.problems = ['Toolpath calculation failed: ' + (e.message || e)];
        if (RC.pool) { RC.pool.stop(); RC.pool = null; }
        ui().refresh(true);
      });
    }
    function clock(ms) { var s = Math.round(ms / 1000); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); }
    function progress(G, k, f, text) {
      var now = performance.now(), idx = -1;
      G.stages.forEach(function (s, i) { if (s.key === k) idx = i; });
      if (idx < 0) { setBusy(text); return; }
      G.stages.forEach(function (s, i) { if (i < idx) s.f = 1; });
      var s = G.stages[idx];
      if (!s.t0) s.t0 = now;
      s.f = Math.max(0, Math.min(1, f));
      G.at = { k: k, f: s.f, text: text, t: now };
      // the clock keeps going between reports (if it stops, the page itself is stuck)
      if (!G.timer) G.timer = setInterval(function () {
        if (S.gen !== G || G.dead) { clearInterval(G.timer); return; }
        if (G.at) showStatus(G);
      }, 1000);
      showStatus(G);
    }
    function showStatus(G) {
      var now = performance.now(), idx = -1, k = G.at.k, text = G.at.text;
      G.stages.forEach(function (s, i) { if (s.key === k) idx = i; });
      var s = G.stages[idx];
      // how long this step has left, from how fast it's gone so far (once there's enough to go on)
      var el = now - s.t0, left = s.f >= 0.04 && el > 3000 && s.f < 0.995 ? el * (1 - s.f) / s.f : null;
      var tail = [Math.round(100 * s.f) + '%'];
      if (left !== null) tail.push(left < 60000 ? 'about ' + Math.max(5, Math.round(left / 5000) * 5) + ' s left' : 'about ' + Math.round(left / 60000) + ' min left');
      tail.push(clock(now - G.t0) + ' so far');
      if (G.stages.length > 1) tail.push('step ' + (idx + 1) + ' of ' + G.stages.length);
      setBusy(text.replace(/\u2026$/, '') + '\u2026 ' + tail.join(' \u00b7 '));
      if (!document.body.contains(root)) return;
      var bar = $('.rc-prog');
      if (bar.getAttribute('data-for') !== String(G.t0)) {
        bar.setAttribute('data-for', String(G.t0));
        bar.innerHTML = G.stages.map(function (q) { return '<i style="flex:' + q.w + '" title="' + esc(q.label) + '"><b></b></i>'; }).join('');
      }
      bar.style.display = 'flex';
      var segs = bar.querySelectorAll('i');
      G.stages.forEach(function (q, i) { var b = segs[i] && segs[i].querySelector('b'); if (b) b.style.width = (100 * q.f).toFixed(1) + '%'; if (segs[i]) segs[i].classList.toggle('rc-now', i === idx); });
    }
    function setBusy(text, frac) {
      S.busy = text;
      if (!document.body.contains(root)) return;
      $('.rc-status').textContent = text;
      if (frac !== undefined) { var bar = $('.rc-prog'); bar.removeAttribute('data-for'); bar.innerHTML = '<i><b style="width:' + (100 * frac).toFixed(1) + '%"></b></i>'; bar.style.display = 'flex'; }
    }
    // $376 (grblHAL's rotary axes; bit 0 is A): true, false, or null if the controller didn't say
    function aRotary() {
      var e = S.fw && S.fw['376'], v = e && parseInt(e.value !== undefined ? e.value : e.Value, 10);
      return isFinite(v) ? (v & 1) === 1 : null;
    }
    function machineWarnings(prog) {
      var w = [], fw = S.fw;
      var dm = { m8: 'M8', m7: 'M7', m7m8: 'M7 and M8' }[S.job.dust];
      if (dm) w.push('Dust collection is on (' + dm + ' while cutting, M9 before each tool change and at the end). A dust boot that goes down with it isn\u2019t in the collision checks: make sure it clears the chuck, jaws, tailstock and stock, or turn it off under Machine.');
      // Indexed cuts from the side: A turning the other way puts it on the opposite side
      if (prog.info && prog.info.index && prog.info.index.angles && prog.info.index.angles.length && !S.job.a_checked) w.push(A_DIR + ' This program has A+90 turning the top of the stock ' + (S.job.a_sign < 0 ? 'away from you (+Y)' : 'toward you (\u2212Y)') + '. If yours turns the other way, the rest of the part only comes out mirrored, but Indexed cuts the wrong side: 180\u00b0 off at A90 and A270. Mark the top of the stock, jog A+90 (or use Turn A +90\u00b0 under Machine) and say which way the mark went:');
      else if (prog.info && prog.info.thread && !S.job.a_checked) w.push(T_DIR + ' This program has A+90 turning the top of the stock ' + (S.job.a_sign < 0 ? 'away from you (+Y)' : 'toward you (\u2212Y)') + '. If yours turns the other way, a right-hand thread comes out left-hand, and won\u2019t go in its nut. Which way does yours turn? To check, use Turn A +90\u00b0 under Settings \u203a Machine.');
      if (S.job.program_mm) w.push(aRotary() === false
        ? 'This program is in millimetres (G21), though ncSender is set to inches. The controller doesn\u2019t have A set as a rotary axis ($376=0), and in an inch program (G20) grblHAL would turn A 25.4 times too far, carving the features at the wrong angles. It runs the same in mm. To get inch programs, set $376=1 and reopen Rotary CAM.'
        : 'This program is in millimetres (G21), though ncSender is set to inches: the controller didn\u2019t say whether A is set as a rotary axis ($376), and if it isn\u2019t, grblHAL turns A 25.4 times too far in an inch program. It runs the same in mm.');
      var num = function (k) { var v = fw[k] && parseFloat(fw[k].value !== undefined ? fw[k].value : fw[k].Value); return isFinite(v) ? v : null; };
      var soft = num('20'), aTravel = num('133');
      if (soft === 1 && aTravel && prog.maxA > aTravel) w.push('Soft limits are on ($20=1) and A travel ($133) is ' + fmt(aTravel) + '°, but this program turns A to ' + fmt(prog.maxA, 0) + '°. grblHAL will alarm. Turn soft limits off for this job or raise $133.');
      else if (!aTravel) w.push('This program turns A continuously to ' + fmt(prog.maxA, 0) + '° (' + fmt(prog.maxA / 360, 0) + ' turns). If A has soft limits, check $133 first.');
      // turning that far, a small error in A's steps per degree adds up to a big one
      if (prog.maxA >= 1800) w.push('Over ' + fmt(prog.maxA / 360, 0) + ' turns A has to be calibrated closely: steps per degree ($103) off by 0.1% puts the last passes ' + fmt(prog.maxA * 0.001, 0) + '\u00b0 from where they should be, out of line with the earlier ones. To check: zero A at a mark, G0 A3600 (10 turns), jog until the mark lines up and read A; $103 \u00d7 that reading \u00f7 3600 is the right value.');
      if (S.maps && S.maps.finZ && S.maps.finZ.length) {
        var thin = Infinity, thinX = 0;
        S.maps.finZ.forEach(function (row) { for (var c = 1; c < row.length - 1; c++) if (isFinite(row[c]) && row[c] < thin) { thin = row[c]; thinX = core.finColX(S.job, S.plan, 0, c); } });
        if (thin <= 0.05) w.push('About ' + L(thinX, 1) + ' from the jaw face (X' + fmt(thinX / qd('len', U())[1], 1) + '), finishing cuts right down to the centre of the rotary axis, so the part doesn’t go all the way round it there (it’s open in the middle). Only the part itself will join the two ends of the stock at that spot while it’s carved. Fine if it’s meant to be open there (a coil, a slot, a hole through it); if not, check On the rotary axis and Turn about the axis (Part placement).');
        else if (thin < Math.max(3, S.job.finish.tool_dia)) w.push('About ' + L(thinX, 1) + ' from the jaw face (X' + fmt(thinX / qd('len', U())[1], 1) + '), the part comes within ' + L(thin) + ' of the centre of the rotary axis, so the stock will be very thin there. If that’s not meant to happen, check the part’s centring; if it’s near an end, move a tenon there to keep it solid.');
      }
      var maxRpm = num('30');
      var tl = core.stratTitles(stratList());
      stratList().forEach(function (x, i) {
        if (maxRpm && x.rpm > maxRpm) w.push(tl[i] + ' spindle speed ' + fmt(x.rpm, 0) + ' rpm is above the controller maximum ($30=' + fmt(maxRpm, 0) + ').');
      });
      return w;
    }
    $('.rc-gen').addEventListener('click', generate);
    $('.rc-cancel').addEventListener('click', function () {
      S.cancel = true;
      // stop it here and now, whatever it's doing or waiting for: the workers go (new ones
      // start next time), and anything that comes back from this calculation is ignored
      if (S.gen) {
        S.gen.dead = true; if (S.gen.timer) clearInterval(S.gen.timer);
        S.gen = null;
        if (RC.pool) { RC.pool.stop(); RC.pool = null; }
        S.busy = '';
        flash('warn', 'Cancelled.');
      }
    });
    $('.rc-noteshead').addEventListener('click', function () {
      S.ui.notes = S.ui.notes === 'shut' ? 'open' : 'shut';
      try { localStorage.setItem('rcam.notes', S.ui.notes); } catch (e) {}
      refresh(true);
    });
    if (LAND) {
      var onLand = function () { if (document.body.contains(root)) refresh(true); };
      if (LAND.addEventListener) LAND.addEventListener('change', onLand); else if (LAND.addListener) LAND.addListener(onLand);
    }
    $('.rc-msgs').addEventListener('click', function (e) {
      var go = e.target.closest('.rc-goto');
      if (go) { goTo(JSON.parse(go.getAttribute('data-go'))); return; }
      if (e.target.closest('.rc-fitpart')) { scaleToFit(); return; }
      // which way A+90 turned the mark: confirmed, or the other way (then the toolpaths go)
      var ad = e.target.closest('.rc-adir');
      if (ad) {
        var sg = Number(ad.getAttribute('data-asign')), turned = S.job.a_sign !== sg;
        S.job.a_sign = sg; S.job.a_checked = true;
        S.warnings = S.warnings.filter(function (w) { return !isDir(w); });
        persist();
        if (turned) { renderForm(); invalidate(false); flash('warn', 'A turns the other way: generate the toolpaths again.'); } else refresh();
        return;
      }
      // one stickout (or flute length) for every operation with that tool
      if (e.target.closest('.rc-x0probe')) { if (!S.busy) probeOpen(); return; }
      if (e.target.closest('.rc-zleave')) { S.job.keepout.left = zoneZero(); persist(); refresh(); return; }
      if (e.target.closest('.rc-zmove')) { moveZones().then(function () { if (!formBusy()) renderForm(); refresh(); }); return; }
      if (e.target.closest('.rc-x0done')) { S.job.rig.x0_set = core.x0Ahead(S.job); persist(); refresh(); if (S.pro) moveZones(); return; }
      var st = e.target.closest('.rc-sametool');
      if (st) {
        var n = st.getAttribute('data-num'), key = st.getAttribute('data-key'), v = Number(st.getAttribute('data-v'));
        var wrote = {};
        allStrats().forEach(function (t) {
          if (String(t.tool_number) !== n) return;
          t[key] = v;
          // a Tool Library tool: into the library, once
          var lt = libTool(t.library_id);
          if (lt) { if (!wrote[lt.id]) { wrote[lt.id] = true; libWrite(lt.id, key === 'stickout' ? 'stickout' : 'flute_length', v); } }
          else { t.own = Object.assign({}, t.own); t.own[key] = true; }
        });
        renderForm(); persist(); invalidate(false);
        return;
      }
      if (e.target.closest('.rc-zspindle')) {
        var d = side.querySelector('details[data-sec=toolchange]');
        if (d) reveal(d);
        var zi = side.querySelector('#rc-rig-tc-zso');
        if (zi) { zi.scrollIntoView({ block: 'center' }); zi.focus(); }
        return;
      }
      if (e.target.closest('.rc-tenonson')) {
        S.job.tenons.enabled = true;
        if (!(Number(S.job.tenons.chuck.dia) > 0)) S.job.tenons.chuck.dia = core.DEFAULTS.tenons.chuck.dia;
        if (!(Number(S.job.tenons.tailstock.dia) > 0)) S.job.tenons.tailstock.dia = core.DEFAULTS.tenons.tailstock.dia;
        renderForm(); persist(); invalidate(false); openTenons();
        return;
      }
      if (e.target.closest('.rc-fitstart')) {
        S.job.model.part_start_x = S.job.chuck_face_x + core.chuckKeep(S.job);
        renderForm(); persist(); invalidate(true);
        return;
      }
      if (e.target.closest('.rc-fitlength') && S.mesh) {
        core.fitStockLength(S.job, S.mesh, fitStep());
        renderForm(); persist(); invalidate(false);
        return;
      }
      var tdo = e.target.closest('[data-th-do]');
      if (tdo) { threadAct(tdo.getAttribute('data-th-do'), tdo.getAttribute('data-th-id')); return; }
      var b = e.target.closest('.rc-fitstock');
      if (!b || !S.mesh) return;
      core.fitStock(S.job, S.mesh, fitStep());
      renderForm(); persist(); invalidate(false);
    });

    // ---------- output
    function programName() {
      return partStem() + '_rotary.nc';
    }
    function flash(kind, text) { S.toast = { kind: kind, text: text }; refresh(); }
    // a command that uses the program: the latest settings first; if another computer changed
    // them since it was made, it's dropped (and said so) instead of used
    function withLatest(btn, act) {
      var face = btn && (btn.querySelector('b') || btn);   // where its name is: a menu line has a second line under it
      if (btn) btn.disabled = true;
      syncSettings().then(function () {
        if (btn) btn.disabled = false;
        if (!S.program) { saveMenu(false); var why = S.dropNote; S.dropNote = null; flash('warn', why ? why.text : 'The settings have changed since this program was made: generate again.'); return; }
        S.dropNote = null;
        // a program with a Danger in its checks (it won't come out as drawn, or could hit
        // something): the first press says so and the button asks again; the second goes ahead
        var dangers = S.warnings.filter(function (w) { return /^!!/.test(w); }).length + zoneHits().length;
        if (dangers && btn && !(btn._armed > Date.now())) {
          if (!btn._label) btn._label = face.textContent;
          btn._armed = Date.now() + 8000;
          face.textContent = btn._label + ' anyway';
          btn.classList.add('rc-armed');
          clearTimeout(btn._armT);
          btn._armT = setTimeout(function () { btn._armed = 0; face.textContent = btn._label; btn.classList.remove('rc-armed'); }, 8000);
          flash('err', 'This program has ' + (dangers > 1 ? dangers + ' Danger checks' : 'a Danger check') + ' (red, under Checks): read ' + (dangers > 1 ? 'them' : 'it') + ' first. It runs, but it won\u2019t do what you\u2019d expect there. Press ' + btn._label + ' anyway to go ahead.');
          return;
        }
        if (btn && btn._label) { clearTimeout(btn._armT); btn._armed = 0; face.textContent = btn._label; btn.classList.remove('rc-armed'); }
        act();
      });
    }
    $('.rc-load').addEventListener('click', function (e) {
      var btn = e.currentTarget;
      withLatest(btn, function () { loadProgram(btn); });
    });
    function loadProgram(btn) {
      btn.disabled = true;
      api.post('/api/gcode-files/load-temp', { filename: programName(), content: S.program.gcode }).then(function (r) {
        if (!r.ok) throw new Error('ncSender said ' + r.status);
        closeDialog();
      }).catch(function (err) { btn.disabled = false; flash('err', 'Couldn’t load the program: ' + err.message); });
    }
    $('.rc-save').addEventListener('click', function (e) {
      var btn = e.currentTarget;
      withLatest(btn, function () { saveMenu(false); saveToFm(btn); });
    });
    function saveToFm(btn) {
      btn.disabled = true;
      freePath(programName()).then(function (path) {
        return api.post('/api/gcode-files/file/save', { path: path, content: S.program.gcode }).then(function (r) {
          if (!r.ok) throw new Error('save failed (' + r.status + ')');
          flash('ok', 'Saved to File Manager: ' + path);
        });
      }).catch(function (err) { flash('err', 'Couldn’t save: ' + err.message); }).then(function () { btn.disabled = false; });
    }
    function freePath(name) {
      var stem = name.replace(/\.nc$/, '');
      var tryN = function (n) {
        var path = 'Rotary CAM/' + (n < 2 ? name : stem + ' (' + n + ').nc');
        return fetch(host.base + '/api/gcode-files/file?path=' + encodeURIComponent(path)).then(function (r) {
          if (r.status === 404) return path;
          if (!r.ok) throw new Error('could not check File Manager (' + r.status + ')');
          if (n > 500) throw new Error('too many saved copies');
          return tryN(n + 1);
        });
      };
      return tryN(1);
    }
    $('.rc-dl').addEventListener('click', function (e) { withLatest(e.currentTarget, function () { saveMenu(false); downloadProgram(); }); });
    function downloadProgram() {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([S.program.gcode], { type: 'text/plain' }));
      a.download = programName();
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    }

    // ---------- the stock at a glance: what's set, the least the part needs, and the room Z has
    function stockOverview() {
      var j = S.job, st = j.stock || {}, sb1 = $('.rc-sb1'), sb2 = $('.rc-sb2');
      if (!sb1) return;
      var short = function (txt, bad) { return bad ? '<span class="rc-short" style="display:inline">' + esc(txt) + '</span>' : esc(txt); };
      var size = function (q) { return q.shape === 'square' ? L(q.width) + ' square' : q.shape === 'rect' ? L(q.width).replace(/ \S+$/, '') + ' \u00d7 ' + L(q.height) : '\u00d8' + L(q.dia); };
      var ms = S.mesh ? core.minStock(j, S.mesh) : null;
      // short only when it reads smaller than the need as shown: a 32 mm stock against a need of 32.003 mm (shown "32 mm") is fine
      var under = function (have, need) { have = Number(have); return have < need - 1e-6 && L(have) !== L(need); };
      var thin = ms && (ms.shape === 'square' ? under(st.width, ms.width) : ms.shape === 'rect' ? under(st.width, ms.width) || under(st.height, ms.height) : under(2 * j.stock_radius, ms.dia));
      var clamp = Number(st.clamp) || 0, shortL = ms && under(Number(j.tailstock_x) - Number(j.chuck_face_x) + clamp, ms.length + clamp);
      sb1.innerHTML = 'Stock ' + short(size({ shape: st.shape || 'round', width: st.width, height: st.height, dia: 2 * j.stock_radius }), thin) + ' \u00d7 ' + short(L(Number(j.tailstock_x) - Number(j.chuck_face_x) + clamp), shortL) + ' long, ' + L(clamp) + ' in the jaws';
      var bits = [];
      if (ms) bits.push('Part needs at least ' + short(size(ms), thin) + ' \u00d7 ' + short(L(ms.length + clamp), shortL));
      // Z: the least room any operation's tool has above the axis, against what the stock needs
      var zf = core.zFit(j), zbad = zf && core.opsInOrder(j).some(function (op) { var zr = core.zRoom(j, op); return zr && zr.top < zf.need; });
      if (zf) bits.push('<span style="display:inline" title="With Z at the top of its travel and this stock, from the tool in the spindle (T' + esc(String(zf.ref.tool || '?')) + ', ' + esc(L(zf.ref.so)) + ' stickout) and its tip ' + esc(L(zf.ztop)) + ' above the axis">' + short('Z allows ' + L(zf.soMax) + ' stickout', zbad) + '</span>');
      else if (core.zNotOnAxis(j)) bits.push('<span style="display:inline;color:#b45309;font-weight:600">Z room: zero Z on the rotary axis first</span>');
      else if (S.tcRead && S.tcRead.zNotHomed) bits.push('<span style="display:inline;color:#b45309;font-weight:600">Z room: home the machine first</span>');
      else bits.push('Z room: not known yet (ncSender not connected?)');
      sb2.innerHTML = bits.join(' \u00b7 ');
      $('.rc-stockbox').classList.toggle('rc-bad', !!(thin || shortL));
    }
    function openTenons() {
      var d = side.querySelector('details[data-sec=tenons]');
      if (d) { reveal(d); d.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
    }
    $('.rc-stockbox').addEventListener('click', function () {
      var d = side.querySelector('details[data-sec=stock]');
      if (d) { reveal(d); d.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
    });

    // ---------- version and updates (ncSender looks for a newer release of the plugin)
    var upd = { info: null };
    function checkUpdate() {
      var c = RC.updateCheck;
      if (c && Date.now() - c.at < 6 * 3600e3) { showUpdate(c.info); return; }
      api.get('/api/plugins/' + PLUGIN_ID + '/check-update').then(function (info) {
        RC.updateCheck = { at: Date.now(), info: info };
        showUpdate(info);
      }).catch(function () {});
    }
    function showUpdate(info) {
      upd.info = info && (info.updateAvailable || info.UpdateAvailable) ? info : null;
      var b = $('.rc-update');
      if (!b) return;
      b.hidden = !upd.info;
      if (upd.info) b.title = 'Rotary CAM ' + 'v' + (upd.info.latestVersion || upd.info.LatestVersion) + ' is out: click for how to update';
    }
    function updPop(html) { var pop = $('.rc-updpop'); pop.innerHTML = html; pop.hidden = !html; }
    $('.rc-update').addEventListener('click', function (e) {
      e.stopPropagation();
      var pop = $('.rc-updpop');
      if (!pop.hidden) { pop.hidden = true; return; }
      var i = upd.info || {}, latest = i.latestVersion || i.LatestVersion || '', url = i.releaseUrl || i.ReleaseUrl || '';
      updPop('<b>Rotary CAM v' + esc(latest) + ' is out</b> (this is v' + esc(core.VERSION) + ').' + (url ? ' <a href="' + esc(url) + '" target="_blank" rel="noopener">What\u2019s new</a>' : '') +
        '<div class="rc-updbtns"><button class="rc-btn rc-primary" type="button" data-upd="settings">Open ncSender\u2019s plugin settings</button>' +
        '<button class="rc-btn" type="button" data-upd="now"' + (S.busy ? ' disabled' : '') + '>Update now</button></div>');
    });
    $('.rc-updpop').addEventListener('click', function (e) {
      e.stopPropagation();
      var b = e.target.closest('[data-upd]');
      if (!b) return;
      if (b.getAttribute('data-upd') === 'settings') {
        // ncSender has no link to its settings: close this, press its Settings button, pick Plugins
        var gear = document.querySelector('button.theme-toggle[title="Settings"]');
        if (!gear) { updPop($('.rc-updpop').innerHTML + '<div style="margin-top:8px">Open ncSender\u2019s <b>Settings \u203a Plugins</b> to update Rotary CAM.</div>'); return; }
        closeDialog();
        setTimeout(function () {
          gear.click();
          var tries = 0;
          (function pick() {
            var tab = Array.prototype.filter.call(document.querySelectorAll('.tab-button'), function (t) { return /plugins/i.test(t.textContent); })[0];
            if (tab) tab.click(); else if (++tries < 30) setTimeout(pick, 100);
          })();
        }, 250);
      } else {
        b.disabled = true; b.textContent = 'Updating\u2026';
        api.post('/api/plugins/' + PLUGIN_ID + '/update', {}).then(function (r) {
          if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || j.message || ('ncSender said ' + r.status)); });
          RC.updateCheck = null;
          updPop('<b>Updated.</b> Close Rotary CAM and open it again to use the new version.');
          $('.rc-update').hidden = true;
        }).catch(function (err) { b.disabled = false; b.textContent = 'Update now'; updPop($('.rc-updpop').innerHTML + '<div style="margin-top:8px;color:#d64545">Couldn\u2019t update: ' + esc(err.message) + '</div>'); });
      }
    });
    root.addEventListener('click', function () { var pop = $('.rc-updpop'); if (pop && !pop.hidden) pop.hidden = true; });

    // ---------- status, messages, stats
    function refresh(keepProblems) {
      if (!document.body.contains(root)) return;
      if (viewer && RC.zonesSig !== undefined && JSON.stringify(zonesShown()) !== RC.zonesSig) syncViewer(false);
      syncShows();
      core.prepareJob(S.job);
      if (!keepProblems && S.mesh && !S.busy) S.problems = core.checkSetup(S.job, S.mesh, L);
      var name = $('.rc-name'), meta = $('.rc-meta');
      if (S.mesh) {
        name.textContent = S.fileName;
        meta.textContent = shapeOn() ? 'Drawn here · ' + L(S.mesh.max[0] - S.mesh.min[0], 1) + ' long · Ø' + L(S.mesh.rmax * 2) + ' max' : (Math.abs(core.scaleOf(S.job.model) - 1) > 1e-9 ? 'scaled ' + fmt(100 * core.scaleOf(S.job.model), 1) + '% · ' : '') + (S.solids > 1 ? S.solids + ' bodies · ' : '') + (S.skipped ? S.skipped + ' surface bod' + (S.skipped > 1 ? 'ies' : 'y') + ' ignored · ' : '') + fmt(S.mesh.count, 0) + ' triangles · ' + L(S.mesh.max[0] - S.mesh.min[0], 1) + ' long · Ø' + L(S.mesh.rmax * 2) + ' max';
      } else if (S.busy && S.fileName) { name.textContent = S.fileName; meta.textContent = S.busy; }
      else { name.textContent = 'No part loaded'; meta.textContent = 'Drop a .stl, .step, .stp or .rcam file here.'; }
      var ub = SW.button({ unit: S.units === 'in' ? 'Inches' : 'Millimetres', kind: 'length', scope: 'all', tip: 'Sizes are shown in ' + MM_NAME[S.units] + '. Click to change every size and feed to ' + MM_NAME[S.units === 'in' ? 'mm' : 'in'] + '. The numbers are converted, and the program stays the same: it\u2019s in ncSender\u2019s units (' + MM_NAME[S.mach] + ').' }), uw = $('.rc-units');
      if (uw.rcHtml !== ub) { uw.innerHTML = ub; uw.rcHtml = ub; }
      stockOverview();
      syncThread();
      var pn = side.querySelector('[data-note=parting]');
      if (pn) { var pt = partingNote(S.job, L); if (pn.textContent !== pt) pn.textContent = pt; }
      var tci = side.querySelector('.rc-tcinfo');
      if (tci) { var tch = tcInfoLines(); if (tci.innerHTML !== tch) tci.innerHTML = tch; }
      var zi = side.querySelector('.rc-zoneinfo');
      if (zi) { var zh = zoneInfoLines(); if (zi.innerHTML !== zh) zi.innerHTML = zh; var zm = side.querySelector('.rc-zonemove'); if (zm) zm.hidden = !S.zoneMoved; }
      var msgs = [];
      RC.marks = {};
      var xa = core.x0Ahead(S.job), xs = Number(S.job.rig.x0_set) || 0;
      if (Math.abs(xa - xs) > 0.001) msgs.push('<div class="rc-msg rc-warn"><b>Zero X again</b><span>' + (xa > 0
        ? 'Programs now have X0 ' + esc(L(xa)) + ' in front of the chuck jaw face, not on it. ncSender stops a jog at a keep-out zone by the bit\u2019s centre, not its edge, and starts every program at X0: with X0 out there, the headstock zone can reach to just short of it, and a jog toward the chuck stops a bit up to ' + esc(L(2 * xa, 3)) + ' across before it touches the jaws. Probe the chuck to set X0 there (or zero X on the jaw face and move it ' + esc(L(xa)) + ' toward the part) before running a program made with it.'
        : 'Programs now have X0 on the chuck jaw face. Probe the chuck (or zero X on the jaw face) before running a program made with it.') +
        '</span><button class="rc-btn rc-x0probe" type="button" style="margin-left:0;margin-right:6px">Probe the chuck</button><button class="rc-btn rc-x0done" type="button" style="margin-left:0">X0 is already there</button></div>');
      if (S.libFailed) msgs.push('<div class="rc-msg rc-warn"><b>Tool Library</b><span>' + esc(S.libFailed) + '</span></div>');
      var zhits = zoneHits();
      // the zones are where the rotary was: say so before there's a program to run into them
      if (S.pro && S.zoneMoved && !zonesLeft() && !zhits.some(function (h) { return /^Rotary (headstock|tailstock)$/.test(h.name); })) {
        mark({ sec: 'spindle' }, 'warn');
        msgs.push('<div class="rc-msg rc-warn"><b>Keep-out</b><span>The keep-out zones aren\u2019t round the rotary: the work zero (G54) is now ' + esc(L(Math.hypot(S.zoneMoved.dx, S.zoneMoved.dy), 1)) +
          ' from where they were placed. If the rotary is somewhere else on the table now and G54 is set on it, move the zones to it. If G54 is set for another job and the rotary hasn\u2019t moved, leave them.</span>' +
          '<button class="rc-btn rc-zmove" type="button" style="margin-left:0;margin-right:6px" title="Puts Rotary CAM\u2019s keep-out zones in ncSender round the rotary where the work zero (G54) says it is now">Move the zones to the rotary</button>' +
          '<button class="rc-btn rc-x0probe" type="button" style="margin-left:0;margin-right:6px" title="Measure where the rotary is: the zones go there by themselves">Probe the chuck</button>' +
          '<button class="rc-btn rc-zleave" type="button" style="margin-left:0" title="The rotary hasn\u2019t moved: keep the zones where they are, and don\u2019t ask again until the work zero moves">Leave them</button></div>');
      }
      zhits.forEach(function (h) {
        var own = /^Rotary (headstock|tailstock)$/.test(h.name), mv = own && S.zoneMoved, why, btns = '';
        if (mv) {
          // ours, left where the rotary was because the work zero has moved since: say which way
          // and by how much, and what that means if the rotary hasn't moved
          var Ld = function (v) { return L(v, U() === 'in' ? 3 : 1); }, dx = mv.dx, dy = mv.dy, d = Math.hypot(dx, dy), pa = S.job.keepout.at;
          var way = Math.abs(dy) < 0.5 ? (dx < 0 ? ' toward the chuck' : ' toward the tailstock') : ' (X ' + (dx < 0 ? '\u2212' : '+') + Ld(Math.abs(dx)) + ', Y ' + (dy < 0 ? '\u2212' : '+') + Ld(Math.abs(dy)) + ')';
          var behind = Math.abs(dy) < 0.5 && pa ? (pa.x - core.x0Ahead(S.job)) - (pa.x + dx) : 0;
          why = 'That\u2019s Rotary CAM\u2019s own zone, and it\u2019s still where the rotary was when the zones were placed: the work zero (G54) has moved ' + esc(Ld(d)) + esc(way) + ' since. If the rotary or the chuck was moved, or you zeroed X there on purpose, move the zones to it. If not, check the work zero' +
            (behind > 0.05 ? ': with the rotary where it was, X0 is now ' + esc(Ld(behind)) + ' behind the jaw face, inside the chuck.' : '.');
          btns = '<button class="rc-btn rc-zmove" type="button" style="margin-left:0;margin-right:6px" title="Puts Rotary CAM\u2019s keep-out zones in ncSender round the rotary where the work zero (G54) says it is now">Move the zones to the rotary</button><button class="rc-btn rc-x0probe" type="button" style="margin-left:0">Probe the chuck</button>';
        } else why = own ? 'That\u2019s Rotary CAM\u2019s own zone round the rotary: check the work zero, the stock length and the rotary\u2019s sizes under Settings.' : 'Move or switch off that zone in ncSender\u2019s settings if the move is safe, or move what\u2019s in the way.';
        msgs.push('<div class="rc-msg rc-err"><b>Keep-out</b><span>This program goes through ncSender\u2019s keep-out zone \u201c' + esc(h.name) + '\u201d (line ' + h.line + ', at X' + esc(L(h.x, 1)) + ' Y' + esc(L(h.y, 1)) + '), so ncSender won\u2019t start it. ' + why + '</span>' + btns + '</div>');
      });
      if (S.saveFailed) msgs.push('<div class="rc-msg rc-warn"><b>Settings</b><span>Couldn\u2019t save the settings to ncSender. Still trying; keep this window open until this goes away.</span></div>');
      var clashes = core.setupClashes(S.job);
      S.problems.forEach(function (p) {
        var go = goOf(p);
        mark(go, 'err');
        // each fix names the field it changes and the value it sets
        var fix = '';
        if (/^The part (is|needs)/.test(p) && S.mesh) {
          var fj = JSON.parse(JSON.stringify(S.job)), fs = core.fitStock(fj, S.mesh, fitStep());
          var fset = fs.shape === 'square' ? 'Stock width to ' + L(fs.width) : fs.shape === 'rect' ? 'Width × Height to ' + L(fs.width).replace(/ \S+$/, '') + ' × ' + L(fs.height) : 'Stock diameter to ' + L(fs.dia);
          fix = '<button class="rc-btn rc-fitstock" type="button" title="Make the stock thick enough for the part, with 1 mm to spare all round. The length stays.">Set ' + esc(fset) + '</button><button class="rc-btn rc-fitpart" type="button" style="margin-left:0" title="Shrink the part to fit the stock with 1 mm to spare all round">Scale the part to fit</button>';
        }
        if (/^Parting cuts the tenons down to size/.test(p)) fix = '<button class="rc-btn rc-tenonson" type="button">Turn on Tenons</button>';
        if (/^Part starts at X is inside the keep-away/.test(p)) fix = '<button class="rc-btn rc-fitstart" type="button" title="Start the work (the chuck end tenon, then the part) at the keep-away from the jaws">Set Part starts at X to ' + esc(L(core.chuckKeep(S.job))) + '</button>';
        if (/^The Stock length is too short/.test(p) && S.mesh) {
          var lj = JSON.parse(JSON.stringify(S.job)), clampL = Number(lj.stock && lj.stock.clamp) || 0;
          fix = '<button class="rc-btn rc-fitlength" type="button" title="Long enough for the part, the tailstock end tenon or room for the tools past the end, and the keep-away from the tailstock. The clamping distance stays.">Set Stock length to ' + esc(L(core.fitStockLength(lj, S.mesh, fitStep()) - lj.chuck_face_x + clampL)) + '</button><button class="rc-btn rc-fitpart" type="button" style="margin-left:0" title="Shrink the part to fit the stock">Scale the part to fit</button>';
        }
        fix += threadFix(p, go);
        // one stickout (or flute length) for a tool: pick which
        var cm = p.match(/^T(\d+)(?: sticks out|\u2019s flutes)/);
        if (cm) clashes.forEach(function (c) {
          if (String(c.num) !== cm[1] || c.key !== (/sticks out/.test(p) ? 'stickout' : 'tool_length')) return;
          fix += c.vals.map(function (q) { return '<button class="rc-btn rc-sametool" type="button" style="margin-left:0;margin-right:6px" data-num="' + c.num + '" data-key="' + c.key + '" data-v="' + q.v + '">' + esc(L(q.v)) + ' for all T' + c.num + '</button>'; }).join('');
        });
        if (/^Z travel:/.test(p)) { var zri = core.zRefInfo(S.job); fix += '<button class="rc-btn rc-zspindle" type="button" style="margin-left:0" title="Under Tool changes: how far the tool in the spindle sticks out">' + (zri.how === 'first' && zri.said ? 'Set T' + esc(String(zri.said)) + '\u2019s stickout' : 'Set the tool in the spindle') + '</button>'; }
        // a message of several lines: its first line is the gist
        var ph = esc(p).split('\n');
        if (ph.length > 1) ph[0] = '<span style="display:inline;font-weight:600">' + ph[0] + '</span>';
        msgs.push('<div class="rc-msg rc-err"><b>Fix</b><span>' + ph.join('<br>') + goHtml(go) + '</span>' + fix + '</div>');
      });
      // a thread's notes are live, with their buttons: the program's own copy of them isn't shown too
      var thm = threadMsgs(), thT = core.stratTitles(stratList()).filter(function (t, i) { return stratList()[i].type === 'thread'; });
      msgs = msgs.concat(thm);
      S.warnings.forEach(function (p) {
        if (thT.some(function (t) { return p.indexOf(t + ': ') === 0; })) return;
        var bad = /^!!/.test(p), go = goOf(p), btn = isDir(p) ? [['1', 'Toward me (\u2212Y)'], ['-1', 'Away from me (+Y)']].map(function (o) { return '<button class="rc-btn rc-adir" type="button" style="margin-left:0;margin-right:6px" data-asign="' + o[0] + '">' + o[1] + '</button>'; }).join('') : '';
        mark(go, bad ? 'err' : 'warn');
        msgs.push('<div class="rc-msg ' + (bad ? 'rc-err' : 'rc-warn') + '"><b>' + (bad ? 'Danger' : 'Check') + '</b><span>' + esc(said(p.replace(/^!!/, ''))) + goHtml(go) + '</span>' + btn + '</div>');
      });
      (S.program && S.program.steps || []).forEach(function (stp, q) {
        var f2i = stp.slot === 'finish2' && S.program.stepInfo ? S.program.stepInfo[q] : null, f2s = f2i && stratById(stp.id), nm = esc(stp.title);
        if (!f2i) return;
        if (!f2i.runs) msgs.push('<div class="rc-msg rc-ok"><b>' + nm + '</b><span>The strategies above left nothing as thick as ' + esc(L((f2s || S.job.finish2).min_left)) + ' (Only where at least) that this tool can reach, so ' + nm + ' doesn\u2019t cut.</span></div>');
        else {
          var f2pct = Math.max(1, Math.round(100 * f2i.need / Math.max(1, f2i.samples)));
          msgs.push('<div class="rc-msg rc-ok"><b>' + nm + '</b><span>It cuts in ' + f2i.runs + ' stretch' + (f2i.runs > 1 ? 'es' : '') + (f2i.layers ? ' (' + f2i.layers + ' of them layers, where a lot is left)' : '') + ', about ' + f2pct + '% of its spiral, between X' + esc(L(f2i.x0, 1)) + ' and X' + esc(L(f2i.x1, 1)) + '; the most it takes off in one spot is ' + esc(L(f2i.deepest)) + '. Air-cut it first.</span></div>');
        }
      });
      var ii = S.program && S.program.info && S.program.info.index;
      if (ii) {
        if (!(ii.target > 0.5)) msgs.push('<div class="rc-msg rc-ok"><b>Indexed</b><span>The rotary passes left nothing thicker than ' + esc(L(S.job.index.min_left)) + ' to clean up, so there are no indexed passes.</span></div>');
        else {
          var pct = Math.round(100 * ii.removed / ii.target), where = (ii.missed || []).map(function (mm) { return 'X' + L(mm.x0, 1) + '\u2013' + L(mm.x1, 1); });
          var at = ii.angles.length ? 'At A' + ii.angles.map(function (a) { return fmt(a, 1) + '\u00b0'; }).join(', A') + ' it reaches ' + pct + '%' : 'No A angle reaches any of it with this tool';
          msgs.push('<div class="rc-msg ' + (pct >= 95 ? 'rc-ok' : 'rc-warn') + '"><b>Indexed</b><span>' + at + ' of what the rotary passes left' +
            (where.length && pct < 100 ? '. The rest, near ' + esc(where.join(' and ')) + ', can\u2019t be reached from any angle with this tool; a smaller ball may get some of it.' : '.') +
            (ii.holder && ii.holder.volume >= 1 ? ' The collet nut keeps it off ' + fmt(ii.holder.volume, 0) + ' mm\u00b3 of that; about ' + esc(L(ii.holder.need)) + ' more stickout would reach most of it.' : '') + '</span></div>');
        }
      }
      var sr = S.program && S.simReport;
      if (sr) {
        if (sr.rapids) msgs.push('<div class="rc-msg rc-err"><b>Simulation</b><span>' + sr.rapids + ' rapid move' + (sr.rapids > 1 ? 's cut' : ' cuts') + ' into the stock (up to ' + esc(L(sr.rapidMm)) + '), first at line ' + sr.rapidLine + '.' + ' <i class="rc-simgo">The red marks on Simulate’s timeline show when: click one to go there.</i>' + '</span></div>');
        if (sr.gouges) msgs.push('<div class="rc-msg rc-err"><b>Simulation</b><span>The cutter goes below the part surface in ' + sr.gouges + ' spot' + (sr.gouges > 1 ? 's' : '') + ', up to ' + esc(L(sr.worst)) + ' deep, near X' + esc(L(sr.gx, 1)) + '. They show red in the simulation.' + ' <i class="rc-simgo">The red marks on Simulate’s timeline show when: click one to go there.</i>' + '</span></div>');
        var tc = sr.tenon || { count: 0, sides: [] };
        if (tc.count) msgs.push('<div class="rc-msg rc-err"><b>Simulation</b><span>The cutter goes into the ' + esc(tc.side) + ' end tenon, up to ' + esc(L(tc.worst)) + ' deep, near X' + esc(L(tc.x, 1)) + '.' + ' <i class="rc-simgo">The red marks on Simulate’s timeline show when: click one to go there.</i>' + '</span></div>');
        if (sr.index && sr.index.total > 0.5) msgs.push('<div class="rc-msg rc-ok"><b>Simulation</b><span>Indexed cuts away ' + Math.round(100 * (1 - sr.index.left / sr.index.total)) + '% of what the rotary passes left. What\u2019s still there shows yellow.</span></div>');
        var hc = sr.holder || { count: 0 };
        if (hc.count) msgs.push('<div class="rc-msg rc-err"><b>Simulation</b><span>The ' + esc(hc.comp) + ' runs into the ' + esc(hc.what) + ' in ' + esc(OP_NAMES[hc.op] || hc.op) + ', up to ' + esc(L(hc.worst)) + ', near X' + esc(L(hc.x, 1)) + ' (line ' + hc.line + '; ' + hc.count + ' move' + (hc.count > 1 ? 's' : '') + ', the first at line ' + hc.first + ').' + ' <i class="rc-simgo">The red marks on Simulate’s timeline show when: click one to go there.</i>' + '</span></div>');
        if (!sr.rapids && !sr.gouges && !tc.count && !hc.count) msgs.push('<div class="rc-msg rc-ok"><b>Simulation</b><span>Whole program simulated (' + fmtT(sr.minutes) + '): no rapids into the stock, nothing cut below the part' + (tc.sides && tc.sides.length ? ', ' + (tc.sides.length > 1 ? 'both tenons' : 'the ' + tc.sides[0] + ' end tenon') + ' left whole' : '') + ', the collet nut and spindle clear of the stock and the rotary.</span></div>');
      }
      // a notice (what just happened): first in the list, or floating over the view when the
      // checks have a column of their own (open, shut or not there)
      var land = !!(LAND && LAND.matches);
      if (!S.busy) shapeMsgs().forEach(function (m) {
        var ft = /The finishing cutter/.test(m) && stratList().filter(function (x) { return x.type === 'finish'; })[0];
        mark(ft ? { strat: ft.id } : { sec: 'part' }, 'warn');
        msgs.push(m);
      });
      syncMarks();
      var toast = S.toast ? '<div class="rc-msg rc-' + S.toast.kind + ' rc-toastmsg"><span>' + esc(S.toast.text) + '</span></div>' : '';
      S.toast = null;
      var nk = { err: 0, warn: 0, ok: 0 };
      msgs.forEach(function (m) { var k = m.match(/class="rc-msg rc-(err|warn|ok)/); if (k) nk[k[1]]++; });
      // only when they change: a field's change on blur (clicking a message's button) would
      // otherwise rebuild the button under the pointer and lose the click
      var mh = (land ? '' : toast) + msgs.join('');
      if (RC.msgHtml !== mh || !$('.rc-msgs').childElementCount !== !mh) { $('.rc-msgs').innerHTML = mh; RC.msgHtml = mh; markXs($('.rc-msgs')); }
      var th = land ? toast : '', tEl = $('.rc-toasts');
      if (tEl.rcHtml !== th) { tEl.innerHTML = th; tEl.rcHtml = th; markXs(tEl); }
      if (xatEl && !document.body.contains(xatEl)) xatOut();
      var notes = $('.rc-notes'), shut = S.ui.notes === 'shut';
      notes.classList.toggle('rc-none', !msgs.length);
      $('.rc-main').classList.toggle('rc-nonotes', !msgs.length);
      notes.classList.toggle('rc-shut', shut);
      var hh = '<span class="rc-notestitle">Checks</span>' +
        (nk.err ? '<i class="rc-nb rc-nb-err" title="' + nk.err + ' to fix">' + nk.err + '</i>' : '') +
        (nk.warn ? '<i class="rc-nb rc-nb-warn" title="' + nk.warn + ' to check">' + nk.warn + '</i>' : '') +
        (nk.ok ? '<i class="rc-nb rc-nb-ok" title="' + nk.ok + ' for your information">' + nk.ok + '</i>' : '') +
        '<span class="rc-nchev" aria-hidden="true">' + (shut ? '\u00ab' : '\u00bb') + '</span>';
      var head = $('.rc-noteshead');
      if (head.innerHTML !== hh) head.innerHTML = hh;
      head.title = shut ? 'Show the checks' : 'Hide the checks: more room for the view';
      head.setAttribute('aria-expanded', shut ? 'false' : 'true');
      var st = $('.rc-stats');
      if (S.program) {
        var p = S.program, mins = p.minutes, h = Math.floor(mins / 60), m = Math.round(mins % 60);
        st.innerHTML = [
          ['Cutting time', (h ? h + ' h ' : '') + m + ' min', 'Estimated from the feeds and the axis speed limits'],
          ['G-code', fmt(p.lines, 0) + ' lines', ''],
          ['A turns', fmt(p.maxA / 360, 0), 'A turns continuously; this is how many turns in total'],
          ['Limited by axis speed', fmt(100 * p.limitedMoves / Math.max(1, p.lines), 0) + '% of moves', 'Moves where an axis max rate, not the feed, sets the speed (often A on small diameters)'],
          ['Calculated in', fmt(S.seconds, 1) + ' s', '']
        ].map(function (x) { return '<div title="' + esc(x[2]) + '">' + esc(x[0]) + '<b>' + esc(x[1]) + '</b></div>'; }).join('');
      } else st.innerHTML = '';
      var busy = !!S.busy;
      $('.rc-gen').disabled = busy || !S.mesh || S.problems.length > 0;
      // the form's part buttons (Scale to fit, Size the stock) follow a part being opened
      root.querySelectorAll('.rc-act[data-act=fitscale], .rc-act[data-act=fitstock]').forEach(function (b) { b.disabled = busy || !S.mesh; });
      $('.rc-open').disabled = busy; $('.rc-newshape').disabled = busy;
      $('.rc-saveproj').disabled = busy || !S.raw || !PJ || !!$('.rc-saveproj')._asking;
      $('.rc-savestep').disabled = $('.rc-savethr').disabled = $('.rc-savenut').disabled = busy || !S.raw || !ST;
      $('.rc-savemenu').disabled = busy || !S.raw;
      if (busy) saveMenu(false);
      root.querySelectorAll('.rc-savepop [data-ready]').forEach(function (s) { s.textContent = S.program ? s.getAttribute('data-ready') : 'Generate the toolpaths first'; });
      $('.rc-cancel').hidden = !busy || !/Calculating|Starting|Checking|Finding|Indexed|Writing/.test(S.busy);
      $('.rc-prog').style.display = busy && S.gen ? 'flex' : 'none';
      $('.rc-status').textContent = S.busy || (S.program ? 'Ready: ' + programName() : '');
      ['.rc-load', '.rc-save', '.rc-dl'].forEach(function (s) { $(s).disabled = busy || !S.program; });
      $('.rc-load').classList.toggle('rc-primary', !!S.program && !busy);
      $('.rc-gen').classList.toggle('rc-primary', !S.program || busy);
      syncToolbar();
      syncViewer(S.partDirty); S.partDirty = false;
      syncIndex();
      syncToolChanges();
      if (hlShown && viewer && viewer.highlight) viewer.highlight(hlShown, hlText(hlShown), false);
      if (!S.program && viewer) { viewer.setToolpath('rough', null); viewer.setToolpath('finish', null); }
      draw();
      if (shapeOn()) { syncShapeInputs(); drawProfile(); }
      // a size typed doesn't rebuild the form: the lines that say it follow it here
      syncSums();
    }

    // ---------- unrolled preview (2D)
    var RAMP = ['#cde2fb', '#b7d3f6', '#9ec5f4', '#86b6ef', '#6da7ec', '#5598e7', '#3987e5', '#2a78d6', '#256abf', '#1c5cab', '#184f95', '#104281', '#0d366b'];
    var RAMP_RGB = RAMP.map(function (h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; });
    function rampAt(t) {
      t = Math.max(0, Math.min(1, t)) * (RAMP_RGB.length - 1);
      var i = Math.min(RAMP_RGB.length - 2, Math.floor(t)), f = t - i, a = RAMP_RGB[i], b = RAMP_RGB[i + 1];
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    }
    function draw() {
      if (canvas.hidden) return;
      var dpr = window.devicePixelRatio || 1, W = canvas.clientWidth, H = canvas.clientHeight;
      if (!W || !H) return;
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      var g = canvas.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      var ink = TH.ink, muted = TH.muted, grid = 'rgba(128,128,128,.22)';
      var u = U(), lq = qd('len', u), D = function (v) { return v / lq[1]; };
      g.font = '12px system-ui,sans-serif';
      if (!S.mesh) {
        g.fillStyle = muted; g.textAlign = 'center';
        g.fillText(S.busy || 'Open a part to see it here', W / 2, H / 2);
        return;
      }
      var job = S.job, stock = job.stock_radius;
      var xMin = Math.min(job.chuck_face_x, S.mesh.min[0]) - 5;
      var xMax = job.tailstock_x - S.mesh.max[0] < 60 ? Math.max(job.tailstock_x, S.mesh.max[0]) + 5 : S.mesh.max[0] + 20;
      var Lm = 58, R = 18, top = 26, bottomPad = 56;
      var hTop = S.program ? Math.round((H - top - bottomPad - 40) * 0.48) : 0;
      var pTop = S.program ? top + hTop + 46 : top + 6, pH = H - pTop - bottomPad;
      var sx = function (x) { return Lm + (x - xMin) / (xMax - xMin) * (W - Lm - R); };
      if (S.program && S.maps && S.maps.finZ.length && S.plan.finNrev !== undefined) {
        var fz = S.maps.finZ, nA = fz.length, nC = fz[0].length, zmin = Infinity, zmax = -Infinity, j, c;
        for (j = 0; j < nA; j++) for (c = 0; c < nC; c++) { var v = fz[j][c]; if (isFinite(v)) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; } }
        var x0 = sx(S.plan.finLo), x1 = sx(S.plan.finHi), iw = Math.max(1, Math.round(x1 - x0)), ih = Math.max(1, hTop);
        var img = g.createImageData(Math.round(iw * dpr), Math.round(ih * dpr)), d = img.data, IW = img.width, IH = img.height;
        var pitch = job.finish.pitch;
        for (var py = 0; py < IH; py++) {
          var ang = (1 - (py + 0.5) / IH) * 360, jj = Math.min(nA - 1, Math.floor(ang / S.plan.step));
          for (var px = 0; px < IW; px++) {
            var x = S.plan.finLo + (px + 0.5) / IW * (S.plan.finHi - S.plan.finLo);
            var k = Math.max(0, Math.min(nC - 1, core.finColAt(job, S.plan, jj, x)));
            var z = fz[jj][k], col = isFinite(z) ? rampAt((z - zmin) / Math.max(1e-9, zmax - zmin)) : [200, 200, 200];
            var o = (py * IW + px) * 4;
            d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; d[o + 3] = 255;
          }
        }
        g.putImageData(img, Math.round(x0 * dpr), Math.round(top * dpr));
        g.fillStyle = ink; g.textAlign = 'left'; g.font = '600 12px system-ui,sans-serif';
        g.fillText('Finish surface, unrolled (X along, A around; darker = larger radius)', Lm, top - 9);
        g.font = '11px system-ui,sans-serif'; g.fillStyle = muted; g.textAlign = 'right';
        (ih < 110 ? [0, 180, 360] : [0, 90, 180, 270, 360]).forEach(function (a) { var y = top + ih * (1 - a / 360); g.fillText(a + '°', Lm - 6, y + 4); });
        var lgX = W - R - 150, lgY = top + ih + 8;
        for (var q = 0; q < 120; q++) { var cc = rampAt(q / 119); g.fillStyle = 'rgb(' + cc.map(Math.round).join(',') + ')'; g.fillRect(lgX + q, lgY, 1, 8); }
        g.fillStyle = muted; g.textAlign = 'left'; g.fillText('R' + fmt(D(zmin), u === 'in' ? 3 : 1), lgX - 2, lgY + 21); g.textAlign = 'right'; g.fillText('R' + fmt(D(zmax), u === 'in' ? 3 : 1) + ' ' + lq[0], lgX + 120, lgY + 21);
      }
      var sy = function (r) { return pTop + pH - r / (stock * 1.06) * pH; };
      g.strokeStyle = grid; g.lineWidth = 1; g.fillStyle = muted; g.textAlign = 'right'; g.font = '11px system-ui,sans-serif';
      var stepR = u === 'in' ? (stock > 25 ? 12.7 : 6.35) : (stock > 30 ? 10 : 5);
      for (var rr = 0; rr <= stock + 0.01; rr += stepR) { g.beginPath(); g.moveTo(Lm, sy(rr) + .5); g.lineTo(W - R, sy(rr) + .5); g.stroke(); g.fillText('R' + fmt(D(rr), 2), Lm - 6, sy(rr) + 4); }
      g.textAlign = 'center';
      var span = D(xMax - xMin), xs0 = u === 'in' ? (span > 12 ? 2 : 1) : (span > 300 ? 50 : 25);
      for (var xx = Math.ceil(D(xMin) / xs0) * xs0; xx <= D(xMax); xx += xs0) g.fillText('X' + fmt(xx, 2), sx(xx * lq[1]), pTop + pH + 16);
      g.fillStyle = 'rgba(214,69,69,.10)';
      g.fillRect(sx(xMin), pTop, sx(job.chuck_face_x + core.chuckKeep(job)) - sx(xMin), pH);
      if (job.tailstock_x - job.tailstock_clearance < xMax) g.fillRect(sx(job.tailstock_x - job.tailstock_clearance), pTop, sx(xMax) - sx(job.tailstock_x - job.tailstock_clearance), pH);
      g.fillStyle = muted; g.textAlign = 'left'; g.fillText('chuck', sx(xMin) + 4, pTop + pH - 6);
      if (job.tailstock_x < xMax) { g.textAlign = 'right'; g.fillText('tailstock', sx(xMax) - 4, pTop + pH - 6); }
      g.strokeStyle = muted; g.lineWidth = 1.5; g.beginPath(); g.moveTo(sx(job.chuck_face_x), sy(stock)); g.lineTo(sx(Math.min(job.tailstock_x, xMax)), sy(stock)); g.stroke();
      g.fillStyle = muted; g.textAlign = 'right'; g.fillText('stock, largest radius', sx(Math.min(job.tailstock_x - job.tailstock_clearance, xMax)) - 6, sy(stock) - 5);
      if (S.program && S.program.info.rough) {
        g.setLineDash([3, 4]); g.strokeStyle = OPC.rough; g.lineWidth = 1;
        S.program.info.rough.layers.forEach(function (Lr) { g.beginPath(); g.moveTo(sx(S.plan.roughX[0]), sy(Lr) + .5); g.lineTo(sx(S.plan.roughX[S.plan.roughX.length - 1]), sy(Lr) + .5); g.stroke(); });
        g.setLineDash([]);
      }
      if (S.program && S.maps.finZ.length) {
        var fz2 = S.maps.finZ, n2 = fz2[0].length, lo = [], hi = [], xs = [];
        for (var c2 = 0; c2 < n2; c2++) {
          var mn = Infinity, mx = -Infinity;
          for (var j2 = 0; j2 < fz2.length; j2++) { var v2 = fz2[j2][c2]; if (isFinite(v2)) { if (v2 < mn) mn = v2; if (v2 > mx) mx = v2; } }
          if (!isFinite(mn)) continue;
          var xc = core.finColX(job, S.plan, 0, c2);
          xs.push(xc); lo.push(mn); hi.push(mx);
        }
        g.beginPath();
        xs.forEach(function (x, i) { if (i) g.lineTo(sx(x), sy(hi[i])); else g.moveTo(sx(x), sy(hi[i])); });
        for (var i3 = xs.length - 1; i3 >= 0; i3--) g.lineTo(sx(xs[i3]), sy(lo[i3]));
        g.closePath(); g.fillStyle = '#86b6ef'; g.fill();
        g.strokeStyle = '#1c5cab'; g.lineWidth = 2;
        [hi, lo].forEach(function (arr) { g.beginPath(); xs.forEach(function (x, i) { if (i) g.lineTo(sx(x), sy(arr[i])); else g.moveTo(sx(x), sy(arr[i])); }); g.stroke(); });
        g.fillStyle = ink; g.textAlign = 'left'; g.font = '600 12px system-ui,sans-serif';
        g.fillText('Side profile: finished part (max / min radius), roughing layers dashed', Lm, pTop - 9);
      } else if (S.sil) {
        var sil = S.sil;
        g.beginPath(); g.moveTo(sx(sil.x0), sy(0));
        for (var b = 0; b < sil.r.length; b++) g.lineTo(sx(sil.x0 + b * sil.binW), sy(sil.r[b]));
        g.lineTo(sx(sil.x0 + (sil.r.length - 1) * sil.binW), sy(0)); g.closePath();
        g.fillStyle = 'rgba(134,182,239,.55)'; g.fill(); g.strokeStyle = '#1c5cab'; g.lineWidth = 2; g.stroke();
        g.fillStyle = ink; g.textAlign = 'left'; g.font = '600 12px system-ui,sans-serif';
        g.fillText('Side profile: part as placed (largest radius at each X)', Lm, pTop - 9);
      }
      // tenons on top, so they show inside the part's outline too
      g.font = '11px system-ui,sans-serif';
      core.tenonList(job, S.mesh).forEach(function (t) {
        g.fillStyle = 'rgba(74,222,128,.32)'; g.strokeStyle = TENON_COLOR; g.lineWidth = 1.5;
        g.fillRect(sx(t.x0), sy(t.r), sx(t.x1) - sx(t.x0), sy(0) - sy(t.r));
        g.strokeRect(sx(t.x0) + .5, sy(t.r) + .5, sx(t.x1) - sx(t.x0), sy(0) - sy(t.r));
        g.fillStyle = TENON_COLOR; g.textAlign = 'center'; g.fillText('tenon', sx((t.x0 + t.x1) / 2), sy(t.r / 2) + 4);
      });
    }
    if (window.ResizeObserver) new ResizeObserver(function () { draw(); }).observe(canvas);

    // ---------- a shape drawn here (New shape) instead of a file. Its outline's points are in
    // job.shape; the part's mesh is made from them (core.shapeTris), and from there on it's a
    // part like any other. The Profile view is where it's drawn: drag a point, type its sizes
    // (on the drawing or in the Shape section), double-click to add one. X here is along the
    // part from its chuck end, not from the jaw face.
    var SHAPE_DESC = { dowel: 'One diameter from end to end', taper: 'A straight line from one diameter to another', pin: 'No handles: straight in the middle, a long taper to each end', bat: 'A long barrel easing into a slim handle, with a knob', mallet: 'A carver’s mallet in one piece: a tapered head, a handle that fills the hand', spindle: 'A plain shoulder, one swell, then a long straight taper', candle: 'A wide foot and a slim stem that opens out toward the top', vase: 'A foot, a full belly, a slim neck and a lip', pawn: 'A chess pawn: foot, collar and head', leg: 'A square top, one swell, then a long taper to the foot', barley: 'Two strands wound round each other between square ends', column: 'Hollows cut along it, stopping short of the ends', oval: 'Oval from end to end, so it doesn’t turn in the hand' };
    var SEC_DESC = { poly: 'Square, hexagon, octagon… The outline is half the size across the flats', oval: 'Narrower one way than the other. The outline is the wide way', flute: 'Hollows cut in, with a strip of the round left between them', reed: 'Round strands side by side, with sharp valleys between', wave: 'Strands and hollows that run into each other. Twisted, a barley twist or a rope' };
    var MODEL_DESC = 'The outline of an STL or STEP file, to change here';
    var WOOD = ['#bf976a', '#cfa473', '#d6aa77', '#d8ab78', '#d4a876', '#cca271', '#c1996b', '#b28d63', '#a07e59', '#896c4c', '#6f583e', '#53422e', '#4c3c2a', '#413324'];
    var BANDS = [1, 0.93, 0.82, 0.68, 0.52, 0.36, 0.2, 0.04, -0.14, -0.32, -0.5, -0.66, -0.8, -0.92, -1];
    function shapeOn() { return !!(S.job.shape && S.job.shape.on && S.job.shape.pts); }
    function pfUi() { if (!S.ui.prof) S.ui.prof = { mode: 'r', all: true, snap: true }; return S.ui.prof; }
    function snapStep() { return U() === 'in' ? 25.4 / 16 : 1; }
    function pfSnap(v) { var st = snapStep(); return pfUi().snap ? Math.round(v / st) * st : Math.round(v * 1000) / 1000; }
    function shapeName() { return String(S.job.shape.name || '').trim() || 'Turned shape'; }
    function pfState() { return JSON.stringify({ pts: S.job.shape.pts, name: S.job.shape.name, secs: S.job.shape.secs || [] }); }
    function pfMark(state) { PF.undo.push(state || pfState()); if (PF.undo.length > 60) PF.undo.shift(); }
    // the part made from the outline
    function shapeMesh() {
      var sh = S.job.shape;
      sh.pts = core.shapeFix(sh.pts); sh.secs = core.secFix(sh.secs, sh.pts[sh.pts.length - 1].x);
      S.fileName = shapeName(); S.raw = core.shapeTris(sh.pts, 0, sh.secs); S.source = null; S.solids = 1; S.skipped = 0;
      PF.sel = Math.max(0, Math.min(sh.pts.length - 1, PF.sel));
    }
    // the outline changed for good (a point let go, a size typed): the part is made again
    function shapeCommit() {
      shapeMesh();
      store.save('last', { name: S.fileName, tris: S.raw, solids: 1, skipped: 0, source: null }); touchSession();
      persist(); invalidate(true);
      syncShapeInputs();
    }
    // Split: while a point is dragged the 3D view follows, as often as it can keep up. Only the
    // picture: the part itself is made again when the point is let go (shapeCommit). A part with
    // threads waits for that, as they're cut on the finished shape.
    var liveTimer = null, liveCost = 0;
    function shapeLive() {
      if (liveTimer || !splitShown() || !S.mesh || partTris() !== S.mesh.tris) return;
      liveTimer = setTimeout(function () {
        liveTimer = null;
        if (!PF.drag || !splitShown()) return;
        var t = performance.now(), sh = S.job.shape, pts = core.shapeFix(JSON.parse(JSON.stringify(sh.pts)));
        viewer.setPart(core.placeMesh(core.shapeTris(pts, 0, core.secFix(JSON.parse(JSON.stringify(sh.secs || [])), pts[pts.length - 1].x)), S.job.model, S.lead).tris, { crease: partCrease() });
        RC.partShown = null;
        liveCost = performance.now() - t;
      }, Math.max(16, liveCost * 1.5));
    }
    function shapeLiveEnd() {
      clearTimeout(liveTimer); liveTimer = null;
      if (viewer && RC.partShown === null && S.mesh) syncViewer(false);
    }
    // Pointing at a shape to start from (or moving through them with the arrow keys) shows it in
    // the Profile and 3D views, whichever are on show. Only the picture: yours is back as soon
    // as the pointer leaves the menu, and nothing changes until one is clicked.
    var peekTimer = null, peekCam = null, peekTris = {};
    function peekShape(id) {
      clearTimeout(peekTimer);
      if (!id) { peekEnd(); return; }
      if (PF.peek && PF.peek.id === id) return;
      peekTimer = setTimeout(function () {
        if (S.busy || PF.drag || S.ui.tab === 'sim' || S.ui.tab === '2d') return;
        var sh = S.job.shape, p = id === 'last' ? { name: shapeName(), pts: sh.pts, secs: sh.secs || [] } : core.shapePreset(id, U());
        PF.peek = { id: id, name: p.name, pts: p.pts, secs: p.secs || [] };
        drawProfile();
        if (viewer && !$('.rc-3d').hidden) {
          var key = id === 'last' ? '' : id + U(), m = Object.assign({}, S.job.model, { axis: 'x', flip: false, roll: 0, scale: 1, centre: 'origin' });
          var tris = key && peekTris[key] || core.shapeTris(p.pts, 0, p.secs || []);
          if (key) peekTris[key] = tris;
          if (!peekCam) peekCam = viewer.getCamera();
          (RC.pathIds || []).forEach(function (q) { viewer.setToolpath(q, null); });
          viewer.setTenons([]);
          viewer.setPart(core.placeMesh(tris, m, core.chuckLead(S.job)).tris, { crease: 18 });
          viewer.view('iso');
        }
      }, PF.peek ? 40 : 90);
    }
    function peekEnd() {
      clearTimeout(peekTimer);
      if (!PF.peek) return;
      PF.peek = null; peekTris = {};
      drawProfile();
      if (peekCam) {
        var c = peekCam;
        peekCam = null; RC.partShown = null;
        syncViewer(true); showPaths(); viewer.setCamera(c);
      }
    }
    // a menu of them: what's pointed at, or has the keyboard; up and down move through it
    var byKeys = false;   // the list scrolling under a pointer that hasn't moved isn't pointing
    ['pointermove', 'wheel'].forEach(function (t) { root.addEventListener(t, function () { byKeys = false; }, { passive: true }); });
    function peekMenu(e) {
      var pop = e.target.closest && e.target.closest('.rc-startpop,.rc-shapepop');
      if (!pop) return;
      if (e.type === 'keydown') {
        var d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0, all = Array.prototype.slice.call(pop.querySelectorAll('button')), i = all.indexOf(document.activeElement);
        if (d || e.key === 'Tab') byKeys = true;
        if (d) { e.preventDefault(); all[(i + d + all.length) % all.length].focus(); }
        return;
      }
      var b = e.target.closest('button');
      if (e.type === 'focusin' ? b && !b.matches(':focus-visible') : byKeys) return;
      if (b) peekShape(b.getAttribute('data-shape-preset') || b.getAttribute('data-shape-new'));
    }
    ['pointerover', 'focusin', 'keydown'].forEach(function (t) { root.addEventListener(t, peekMenu); });
    ['pointerout', 'focusout'].forEach(function (t) {
      root.addEventListener(t, function (e) {
        var pop = e.target.closest && e.target.closest('.rc-startpop,.rc-shapepop');
        if (pop && !(e.relatedTarget && pop.contains(e.relatedTarget))) peekShape(null);
      });
    });
    // New shape: one to start from, or the one drawn last
    function newShape(id) {
      peekEnd();
      if (S.busy) return;
      settleFocus();
      startShape(id !== 'last' || !S.job.shape.pts ? core.shapePreset(id === 'last' ? 'candle' : id, U()) : null);
    }
    // a shape becomes the part: this one ({ pts, name }), or the one there is
    function startShape(p) {
      var sh = S.job.shape, was = shapeOn();
      if (p) {
        if (was) pfMark();
        sh.pts = p.pts; sh.name = p.name; sh.secs = p.secs || [];
      }
      sh.on = true;
      // it's drawn along the rotary, on its axis
      var m = S.job.model; m.axis = 'x'; m.flip = false; m.roll = 0; m.scale = 1; m.centre = 'origin';
      PF.sel = Math.min(1, sh.pts.length - 1); PF.hover = null; PF.v = null; PF.cam = null;
      S.indexLeft = null; S.ui.idxSel = -1;
      reveal(side.querySelector('details[data-sec=part]'));
      shapeCommit();
      renderForm(); syncToolbar(); setTab('prof');
      if (!was || p) { S.ui.camUser = false; S.ui.cam = null; if (viewer) viewer.view('iso'); }
    }
    // Start again from › Model: a file's outline, as a shape to draw on. The part there is stays
    // until the outline has been made.
    function shapeFromFile(file) {
      if (!file || S.busy) return;
      settleFocus();
      var isStl = /\.stl$/i.test(file.name);
      if (!isStl && !/\.ste?p$/i.test(file.name)) { S.problems = ['Pick a .stl, .step or .stp model to take the outline from.']; refresh(true); return; }
      S.busy = 'Reading ' + file.name + '…'; refresh();
      file.arrayBuffer().then(function (buf) { return isStl ? { tris: core.parseSTL(buf) } : readStep(host, buf); }).then(function (r) {
        S.busy = 'Taking the outline from ' + file.name + '…'; refresh();
        return new Promise(function (go) { setTimeout(go, 30); }).then(function () { return core.shapeFromModel(r.tris); });
      }).then(function (m) {
        S.busy = '';
        var uneven = m.round < 0.93;
        startShape({ pts: m.pts, name: file.name.replace(/\.[^.]+$/, '') });
        S.toast = { kind: uneven ? 'warn' : 'ok', text: 'Outline taken from ' + file.name + ', turned about its ' + m.axis.toUpperCase() + ' axis: ' + m.pts.length + ' points, within ' + L(Math.max(0.01, m.err), U() === 'in' ? 3 : 2) + ' of the model. ' +
          (uneven ? 'The model isn’t round about that axis, so the outline is the farthest it reaches at each place along it, all the way round. To carve the model as it is, open it with Open instead.' : 'Holes aren’t in it. Flip ends swaps which end goes in the chuck.') };
        refresh(true);
      }).catch(function (e) {
        S.busy = ''; S.problems = ['Could not take an outline from ' + file.name + ': ' + (e.message || e)];
        refresh(true);
      });
    }
    function shapeUndo() {
      if (S.busy || !shapeOn() || !PF.undo.length) return;
      var u = JSON.parse(PF.undo.pop());
      S.job.shape.pts = u.pts; S.job.shape.name = u.name; S.job.shape.secs = u.secs || [];
      shapeCommit(); renderForm();
    }
    // the shape as another computer left it (with the settings): the part follows
    function shapeTaken() {
      PF.reach = null; PF.undo = []; PF.v = null; PF.cam = null;
      if (shapeOn()) { shapeMesh(); placeModel(); S.partDirty = true; }
    }
    // a point's kind: 'smooth', 'sharp' or 'handles' (none given: smooth and sharp swap; handles stay)
    function shapeKind(i, kind) {
      var P = S.job.shape.pts, p = P[i];
      if (!p || S.busy) return;
      var now = p.h ? 'handles' : p.s ? 'smooth' : 'sharp';
      if (kind === undefined) kind = p.h ? 'handles' : p.s ? 'sharp' : 'smooth';
      if (kind === now) { if (PF.sel !== i) { PF.sel = i; syncShapeInputs(); drawProfile(); } return; }
      pfMark();
      // handles start where they leave the outline as it is
      if (kind === 'handles') { p.h = core.shapeHandles(P, i); p.s = !p.h.split; }
      else { delete p.h; p.s = kind === 'smooth'; }
      PF.sel = i;
      shapeCommit();
    }
    // stretched or squeezed, a point's handles go with it
    function pfScale(p, fx, fr) {
      p.x *= fx; p.r *= fr;
      if (p.h) ['in', 'out'].forEach(function (k) { p.h[k] = [p.h[k][0] * fx, p.h[k][1] * fr]; });
    }
    // a handle as a slope and a reach: the slope is the outline's there, in degrees off the axis
    // (0 along the part, 90 straight out, -90 straight in), the same for both handles when they're in line
    function hPolar(v, sg) { var l = Math.hypot(v[0], v[1]); return { l: l, a: l > 1e-6 ? Math.atan2(sg * v[1], sg * v[0]) * 180 / Math.PI : null }; }
    function hSides(i) { var n = S.job.shape.pts.length; return { in: i > 0, out: i < n - 1 }; }
    function hSet(i, k, a, l) {
      var P = S.job.shape.pts, p = P[i], h = p.h, sg = k === 'in' ? -1 : 1, ok = k === 'in' ? 'out' : 'in', cur = hPolar(h[k], sg), oth = hPolar(h[ok], -sg), nb = P[i + sg];
      var ang = a != null ? Math.max(-90, Math.min(90, a)) : cur.a != null ? cur.a : oth.a != null ? oth.a : 0;
      var len = l != null ? Math.max(0, l) : cur.l > 1e-6 ? cur.l : nb ? Math.hypot(nb.x - p.x, nb.r - p.r) / 3 : 0;
      var t = ang * Math.PI / 180, c = Math.abs(Math.cos(t)) < 1e-12 ? 0 : Math.cos(t), s = Math.sin(t);
      h[k] = [sg * len * c, sg * len * s];
      if (!h.split && hSides(i)[ok]) h[ok] = [-sg * oth.l * c, -sg * oth.l * s];
    }
    // the two handles put back in one line (the tailstock one says which way)
    function hAlign(i) {
      var h = S.job.shape.pts[i].h, o = hPolar(h.out, 1), q = hPolar(h.in, -1), a = o.a != null ? o.a : q.a;
      if (a == null) return;
      var t = a * Math.PI / 180, c = Math.abs(Math.cos(t)) < 1e-12 ? 0 : Math.cos(t), s = Math.sin(t);
      h.in = [-q.l * c, -q.l * s]; h.out = [o.l * c, o.l * s];
    }
    // where the chosen point's handles end in the drawing (where the outline has them)
    function pfGrips() {
      var P = S.job.shape.pts, i = Math.min(P.length - 1, PF.sel), p = P[i], out = [];
      if (!p || !p.h) return out;
      var a = i > 0 ? core.shapeCtrl(P, i - 1) : null, b = i < P.length - 1 ? core.shapeCtrl(P, i) : null;
      if (a && Math.hypot(a[1][0] - p.x, a[1][1] - p.r) > 1e-6) out.push({ i: i, h: 'in', x: a[1][0], r: a[1][1] });
      if (b && Math.hypot(b[0][0] - p.x, b[0][1] - p.r) > 1e-6) out.push({ i: i, h: 'out', x: b[0][0], r: b[0][1] });
      return out;
    }
    function shapeDel(i) {
      var P = S.job.shape.pts;
      if (S.busy || i <= 0 || i >= P.length - 1) return;
      pfMark(); P.splice(i, 1); PF.sel = Math.max(0, i - 1);
      shapeCommit(); renderForm();
    }
    function shapeAdd(x, r) {
      var P = S.job.shape.pts, xs = pfSnap(x), at = -1;
      if (S.busy) return;
      for (var i = 1; i < P.length; i++) if (P[i].x > xs) { at = i; break; }
      if (at < 1) return;
      pfMark(); P.splice(at, 0, { x: Math.max(P[at - 1].x, xs), r: Math.max(0, pfSnap(r)), s: true }); PF.sel = at;
      shapeCommit(); renderForm();
    }
    // ---- cross-sections: stretches of the shape that aren't round (job.shape.secs, core.secFix)
    function secs() { return S.job.shape.secs || (S.job.shape.secs = []); }
    function shapeLen() { var P = S.job.shape.pts; return P[P.length - 1].x; }
    function secEnd(o) { return o.x1 === null || o.x1 === undefined ? shapeLen() : o.x1; }
    // how far the outline is from the axis half way along a stretch
    function secMid(o) { var q = core.shapeSample(S.job.shape.pts), x = (o.x0 + secEnd(o)) / 2; return q.r[Math.max(0, Math.min(q.n - 1, Math.round(x / q.dx)))] || 1; }
    function secName(o) { return o.kind === 'oval' ? 'Oval' : o.n + ' ' + { poly: 'flat sides', flute: 'flutes', reed: 'reeds', wave: 'waves' }[o.kind]; }
    // sizes to start with that suit how thick the shape is there
    function secNew(kind, x0, x1, was) {
      var o = { kind: kind, x0: x0, x1: x1, turns: was ? was.turns : 0, at: was ? was.at : 0, fade: was ? was.fade : 0 }, R = secMid(o), st = U() === 'in' ? 25.4 / 64 : 0.5;
      var rd = function (v) { return Math.max(st, Math.round(v / st) * st); };
      if (kind === 'flute') o.depth = rd(R * 0.08);
      if (kind === 'reed') o.depth = rd(R * 0.12);
      if (kind === 'wave') o.depth = rd(R * 0.35);
      if (kind === 'flute' || kind === 'reed') o.n = Math.max(3, Math.min(24, Math.round(2 * Math.PI * R / 11)));   // about 11 mm apart: room for a 1/4" ball
      if (!was && kind === 'wave') o.turns = 1;
      if (kind === 'flute') o.ends = 'round';
      if (!was && kind !== 'poly' && kind !== 'oval' && kind !== 'flute') o.fade = U() === 'in' ? 6.35 : 6;
      return o;
    }
    // a new stretch goes in the longest part that's still round
    function secAdd(kind) {
      var end = 0, best = null, len = shapeLen(), need = 5;
      if (S.busy || !shapeOn()) return;
      secs().concat([{ x0: len, x1: len }]).forEach(function (o) { if (!best || o.x0 - end > best[1] - best[0]) best = [end, o.x0]; end = secEnd(o); });
      if (best[1] - best[0] < need) { S.toast = { kind: 'warn', text: 'There’s no round part left for another cross-section. Make one of the others shorter first (its From or To), or remove one.' }; refresh(true); return; }
      pfMark();
      secs().push(secNew(kind, best[0], best[1] >= len - 1e-6 ? null : best[1]));
      shapeCommit(); renderForm();
    }
    // the shape seen from its end, half way along the stretch: the outline's round dashed behind it
    function secPic(o) {
      var R = secMid(o), d = '', k, mx = R, q, r = [];
      for (k = 0; k < 180; k++) { q = core.secR(o, R, k * Math.PI / 90, 1); r.push(q); mx = Math.max(mx, q); }
      for (k = 0; k < 180; k++) { var a = k * Math.PI / 90 + (Number(o.at) || 0) * Math.PI / 180; d += (k ? 'L' : 'M') + (-r[k] * Math.sin(a)).toFixed(2) + ',' + (-r[k] * Math.cos(a)).toFixed(2); }
      mx *= 1.06;
      return '<svg class="rc-secpic" aria-hidden="true" viewBox="' + [-mx, -mx, 2 * mx, 2 * mx].map(function (v) { return v.toFixed(2); }).join(' ') + '"><path d="' + d + 'Z"/><circle r="' + R.toFixed(2) + '"/></svg>';
    }
    var SEC_FIELDS = [
      { k: 'x0', q: 'len', label: 'From', tip: 'Where this cross-section starts, from the shape’s chuck end' },
      { k: 'x1', q: 'len', label: 'To', tip: 'Where it stops, from the shape’s chuck end' },
      { k: 'n', q: 'n', label: function (o) { return o.kind === 'poly' ? 'Sides' : 'How many'; }, tip: 'How many, counted round the part', step: 1 },
      { k: 'round', q: 'len', label: 'Corner radius', tip: 'Rounds the corners off. 0: sharp' },
      { k: 'flat', q: 'n', label: 'Narrow way, %', tip: 'The narrow way across, as a share of the wide way. 100: round', step: 5 },
      { k: 'depth', q: 'len', label: 'Depth', tip: 'How deep the hollows are, in from the outline' },
      { k: 'width', q: 'n', label: 'Hollow width, %', tip: 'How much of the way from one hollow to the next is hollow. The rest is left round. 100: they meet', step: 5 },
      { k: 'turns', q: 'n', label: 'Twist, turns', tip: 'How many times it turns round the axis over this stretch. 0: straight. Below 0 it twists the other way. More than 0 winds like an ordinary screw', step: 0.25 },
      { k: 'ends', opts: [['round', 'Rounded'], ['square', 'Square'], ['ease', 'Eased in']], label: 'Ends', tip: 'How each flute stops, where that isn’t the end of the shape. Rounded: a clean half circle with a sharp edge, like the end a round-nosed bit leaves. Square: straight across, with a shoulder. Eased in: it gets shallower little by little' },
      { k: 'fade', q: 'len', label: 'Ease in over', tip: 'It grows out of the round part over this length, at each end that isn’t the end of the shape. 0: it starts square, with a shoulder' },
      { k: 'at', q: 'n', label: 'Start turned, °', tip: 'Turns this stretch round the axis, to line it up with the next one', step: 5 }
    ];
    function secHas(o, k) {
      if (k === 'ends') return o.kind === 'flute';
      if (k === 'fade' && o.ends && o.ends !== 'ease') return false;
      return k === 'x0' || k === 'x1' || k === 'turns' || k === 'fade' || k === 'at' || core.SEC_KINDS[o.kind][k] !== undefined;
    }
    function secShown(o, f) { var v = f.k === 'x1' ? secEnd(o) : o[f.k]; return f.q === 'len' ? toDisp(v, 'len', U()) : +(Number(v) || 0).toFixed(3); }
    function secsHtml() {
      var u = unitLabel('len', U());
      return '<div class="rc-sub">Cross-sections</div><div class="rc-hint">The shape is round unless you say otherwise. Give a stretch of it another cross-section, twisted if you like.</div>' +
        core.secFix(secs(), shapeLen()).map(function (o, i) {
          return '<div class="rc-sec" data-sec-card="' + i + '"><div class="rc-sechead">' + secPic(o) +
            '<select data-sec="kind" data-i="' + i + '" aria-label="Cross-section ' + (i + 1) + '" title="' + esc(SEC_DESC[o.kind]) + '">' + Object.keys(core.SEC_KINDS).map(function (k) { return '<option value="' + k + '"' + (k === o.kind ? ' selected' : '') + '>' + esc(core.SEC_KINDS[k].name) + '</option>'; }).join('') + '</select>' +
            '<button type="button" class="rc-sbtn" data-sec-del="' + i + '" title="Remove it: this stretch is round again" aria-label="Remove cross-section ' + (i + 1) + '">' + DEL_SVG + '</button></div><div class="rc-secgrid">' +
            SEC_FIELDS.filter(function (f) { return secHas(o, f.k); }).map(function (f) {
              var lab = typeof f.label === 'function' ? f.label(o) : f.label;
              if (f.opts) return '<label title="' + esc(f.tip) + '"><span>' + esc(lab) + '</span><select data-sec="' + f.k + '" data-i="' + i + '">' + f.opts.map(function (p) { return '<option value="' + p[0] + '"' + (p[0] === o[f.k] ? ' selected' : '') + '>' + esc(p[1]) + '</option>'; }).join('') + '</select></label>';
              return '<label title="' + esc(f.tip) + '"><span>' + esc(lab + (f.q === 'len' ? ' (' + u + ')' : '')) + '</span><input data-sec="' + f.k + '" data-i="' + i + '" data-q="' + f.q + '" ' + (f.q === 'len' ? numAttrs('len', qd('len', U())[3]) : 'type="number" step="' + f.step + '"') + ' value="' + esc(secShown(o, f)) + '"></label>';
            }).join('') + '</div></div>';
        }).join('') +
        '<div class="rc-chips" style="margin-top:6px">' + Object.keys(core.SEC_KINDS).map(function (k) { return '<button type="button" class="rc-pchip" data-sec-add="' + k + '" title="' + esc(SEC_DESC[k]) + '">+ ' + esc(core.SEC_KINDS[k].name) + '</button>'; }).join('') + '</div>';
    }
    // a setting of a cross-section, typed or picked
    function secField(el, live) {
      var k = el.getAttribute('data-sec'), i = Number(el.getAttribute('data-i')), L0 = secs(), o = L0[i];
      if (!shapeOn() || S.busy || !o) return;
      if (k === 'kind') {
        if (live || el.value === o.kind) return;
        pfMark(); L0[i] = secNew(el.value, o.x0, o.x1, o);
        shapeCommit(); renderForm();
        return;
      }
      if (k === 'ends') {
        if (live || el.value === o.ends) return;
        pfMark(); o.ends = el.value;
        if (o.ends === 'ease' && !(o.fade > 0)) o.fade = U() === 'in' ? 6.35 : 6;
        shapeCommit(); renderForm();
        var again = side.querySelector('select[data-sec=ends][data-i="' + i + '"]');
        if (again) again.focus({ preventScroll: true });
        return;
      }
      var f = SEC_FIELDS.filter(function (q) { return q.k === k; })[0], v = typedNum(el, f.q, U());
      if (!isFinite(v)) {
        if (live) markUnread(el, String(el.value).trim() !== '');
        else {
          markUnread(el, false);
          // emptied or not a number: what was typed on the way there goes too
          if (PF.typing) { var u = JSON.parse(PF.typing); PF.typing = null; S.job.shape.secs = u.secs; shapeCommit(); }
          syncSecs(true);
        }
        return;
      }
      markUnread(el, false);
      if (f.q === 'len') v = shownToMm(v, 'len', U());
      if (!PF.typing) PF.typing = pfState();
      var lo = i > 0 ? secEnd(L0[i - 1]) : 0, hi = i < L0.length - 1 ? L0[i + 1].x0 : shapeLen();
      if (k === 'x0') o.x0 = Math.max(lo, Math.min(secEnd(o) - core.SEC_MIN, v));
      else if (k === 'x1') { v = Math.max(o.x0 + core.SEC_MIN, Math.min(hi, v)); o.x1 = v >= shapeLen() - 1e-6 ? null : v; }
      else { o[k] = v; L0[i] = core.secFix([o], shapeLen())[0] || o; }
      if (live) { syncSecs(); drawProfile(); return; }
      var before = PF.typing;
      PF.typing = null;
      if (before !== pfState()) { pfMark(before); shapeCommit(); }
      syncSecs(true);
    }
    // the cards kept in step with the shape (the box being typed in is left alone)
    function syncSecs(force) {
      var cards = side.querySelectorAll('.rc-sec'), act = document.activeElement;
      cards.forEach(function (card, i) {
        var o = secs()[i];
        if (!o) return;
        card.querySelector('.rc-secpic').outerHTML = secPic(o);
        card.querySelectorAll('input[data-sec]').forEach(function (el) {
          if (el === act && !force) return;
          var f = SEC_FIELDS.filter(function (q) { return q.k === el.getAttribute('data-sec'); })[0], t = String(secShown(o, f));
          if (el.value !== t) el.value = t;
          markUnread(el, false);
        });
      });
    }
    // the shape's rings of points, for drawing it from the side: how far it reaches up and down
    // at each place, and the lines along it (corners, the edges and bottoms of hollows)
    function pfSide() {
      var sh = S.job.shape;
      if (!secs().length) return null;
      var key = JSON.stringify([sh.pts, sh.secs]);
      if (PF.side && PF.side.key === key) return PF.side;
      var rg = core.shapeRings(sh.pts, sh.secs), up = [], dn = [], lines = [], max = 0, st = 2 * Math.PI / rg.seg;
      rg.rings.forEach(function (g) {
        var a = 0, b = 0;
        for (var k = 0; k < rg.seg; k++) { var z = g.r[k] * Math.cos(g.t + (g.p ? g.p[k] : k * st)); if (z > a) a = z; if (z < b) b = z; if (g.r[k] > max) max = g.r[k]; }
        up.push([g.x, a]); dn.push([g.x, b]);
      });
      rg.secs.forEach(function (o) {
        if (!o.n) return;
        var m = 2 * Math.PI / o.n, at = o.kind === 'flute' ? [0.5 - o.width / 200, 0.5 + o.width / 200] : [0.5];
        for (var j = 0; j < o.n; j++) at.forEach(function (q) {
          var line = [];
          rg.rings.forEach(function (g) {
            if (g.sec !== o) return;
            var w = core.secFade(o, g.x, rg.len), rnd = o.ends === 'round', p = (j + (rnd ? 0.5 + (q - 0.5) * Math.sqrt(w) : q)) * m, a = p + g.t;   // (round ends: along the rim)
            // (seen from the front: the half with Y below 0)
            if (Math.sin(a) > 0.02 && (rnd || w > 0.02)) line.push([g.x, core.secR(o, g.R, p, w) * Math.cos(a)]);
            else if (line.length) { lines.push(line); line = []; }
          });
          if (line.length > 1) lines.push(line);
        });
      });
      // the flat sides that face the front, by shade (the ones facing up are the lightest)
      var facets = WOOD.map(function () { return []; });
      rg.rings.forEach(function (g, i) {
        var b = rg.rings[i + 1], o = g.sec;
        if (!b || !o || b.sec !== o || o.kind !== 'poly' || b.x - g.x < 1e-9) return;
        var m = 2 * Math.PI / o.n, wa = core.secFade(o, g.x, rg.len), wb = core.secFade(o, b.x, rg.len);
        if (Math.min(wa, wb) < 0.35) return;
        for (var j = 0; j < o.n; j++) {
          var mid = j * m + (g.t + b.t) / 2, z = function (r, t, w, q) { var a = (j + q) * m + t; a = Math.max(0, Math.min(Math.PI, a - 2 * Math.PI * Math.floor((mid - Math.PI) / (2 * Math.PI) + 0.5))); return core.secR(o, r, a - t, w) * Math.cos(a); };
          if (Math.sin(mid) < 1e-3) continue;
          var up3 = Math.cos(mid), q = 0;
          while (q < 13 && BANDS[q + 1] > up3) q++;
          facets[Math.min(13, q)].push([g.x, z(g.R, g.t, wa, -0.5), b.x, z(b.R, b.t, wb, -0.5), z(b.R, b.t, wb, 0.5), z(g.R, g.t, wa, 0.5)]);
        }
      });
      return PF.side = { key: key, up: up, dn: dn, lines: lines, max: max, facets: facets };
    }
    function pfSecReach(cut) {
      var key = JSON.stringify([S.job.shape.pts, secs(), cut && cut.c]);
      if (!PF.secReach || PF.secReach.key !== key) PF.secReach = { key: key, left: cut ? core.secReach(S.job.shape.pts, secs(), cut.c) : [] };
      return PF.secReach.left;
    }
    // the Shape section: its name, its length, shapes to start from, and every point's sizes
    function shapeHtml() {
      var sh = S.job.shape, ui = pfUi(), P = sh.pts, n = P.length, u = unitLabel('len', U()), na = numAttrs('len', qd('len', U())[3]);
      var num = function (v) { return esc(toDisp(v, 'len', U())); };
      return '<div class="rc-shape">' +
        '<div class="rc-row" title="What the shape is called: the program and the project file take this name."><label for="rc-shape-name">Name</label><div class="rc-in"><input id="rc-shape-name" type="text" data-shape="name" value="' + esc(shapeName()) + '"></div></div>' +
        '<div class="rc-row" title="From one end of the shape to the other. Changing it stretches or squeezes the whole shape; to move just the end, change the last point’s X."><label for="rc-shape-len">Length</label><div class="rc-in"><input id="rc-shape-len" data-shape="len" data-q="len" ' + na + ' value="' + num(P[n - 1].x) + '"><span class="rc-unit">' + unitBtn('len') + '</span></div></div>' +
        '<div class="rc-row rc-startrow"><span class="rc-startlab">Start again from</span><button type="button" class="rc-btn rc-startbtn" data-shape-start aria-haspopup="true" aria-expanded="false" title="Replaces what’s drawn with another shape to start from, or the outline of a model. Undo brings it back.">Choose a shape ▾</button>' +
        '<div class="rc-startpop" hidden>' + core.SHAPE_PRESETS.map(function (p) { return '<button type="button" data-shape-preset="' + p.id + '"><b>' + esc(p.name) + '</b><span>' + esc(SHAPE_DESC[p.id] || '') + '</span></button>'; }).join('') +
        '<button type="button" data-shape-model><b>Model…</b><span>' + MODEL_DESC + '</span></button></div></div>' +
        '<div class="rc-sub">Points, from the chuck end ' + unitBtn('len') + '</div>' +
        '<div class="rc-pts"><div class="rc-pt rc-pth"><span></span><span title="How far along the part the point is, from its chuck end">X along the part</span><span class="rc-pthr" title="How far the outline is from the rotary axis there">' + (ui.mode === 'd' ? 'Diameter' : 'From the axis') + '</span><span></span><span></span></div>' +
        P.map(function (p, i) {
          var end = i === 0 || i === n - 1;
          return '<div class="rc-pt' + (i === PF.sel ? ' on' : '') + '" data-pt="' + i + '"><span class="rc-ptn">' + (i + 1) + '</span>' +
            '<input data-shape="x" data-i="' + i + '" data-q="len" ' + na + ' value="' + num(p.x) + '"' + (i === 0 ? ' disabled' : '') + ' aria-label="Point ' + (i + 1) + ': X along the part">' +
            '<input data-shape="r" data-i="' + i + '" data-q="len" ' + na + ' value="' + num(ui.mode === 'd' ? 2 * p.r : p.r) + '" aria-label="Point ' + (i + 1) + ': ' + (ui.mode === 'd' ? 'diameter' : 'distance from the axis') + '">' +
            '<button type="button" class="rc-ptk" data-shape-kind="' + i + '" title="Smooth: the outline curves through this point. Sharp: it turns a corner here; between two sharp points it’s a straight line. Click to switch.">' + (p.h ? 'Handles' : p.s ? 'Smooth' : 'Sharp') + '</button>' +
            '<button type="button" class="rc-sbtn" data-shape-del="' + i + '"' + (end ? ' disabled' : '') + ' title="' + (end ? 'The two ends stay' : 'Remove this point') + '" aria-label="Remove point ' + (i + 1) + '">' + DEL_SVG + '</button></div>';
        }).join('') + '</div>' +
        '<div class="rc-hint" style="margin-top:6px">Or drag the points in the Profile view. Double-click its outline to add a point. Two sharp points at the same X make a square shoulder.</div>' +
        '<div class="rc-hbox"><div class="rc-sub rc-hsub">Handles</div>' +
        '<div class="rc-hoff"><div class="rc-hint">Advanced. Smooth and Sharp work out the curve for you. With handles you set which way the outline leaves this point and how far it holds that way.</div>' +
        '<button type="button" class="rc-ptk rc-hbtn" data-shape-h="on" title="The outline stays as it is; two handles appear on this point in the Profile view.">Give this point handles</button></div>' +
        '<div class="rc-hon"><div class="rc-hrow rc-hhead"><span></span><span title="Which way the outline runs at this point, in degrees off the rotary axis: 0 along the part, 90 straight out from the axis, −90 straight in toward it">Slope °</span><span title="How long the handle is: how far the outline holds that slope. Longer makes a fuller curve.">Reach (' + esc(u) + ')</span></div>' +
        ['in', 'out'].map(function (k) {
          var nm = k === 'in' ? 'Chuck side' : 'Tailstock side';
          return '<div class="rc-hrow" data-hside="' + k + '"><span title="The handle on the ' + (k === 'in' ? 'chuck' : 'tailstock') + ' side of this point">' + nm + '</span>' +
            '<input data-shape="h' + k + '-a" data-sel data-q="deg" type="number" step="1" min="-90" max="90" aria-label="' + nm + ' handle: slope in degrees">' +
            '<input data-shape="h' + k + '-l" data-sel data-q="len" ' + na + ' aria-label="' + nm + ' handle: reach"></div>';
        }).join('') +
        '<label class="rc-hline" title="On: the two handles stay in one line, so the outline runs smoothly through the point. Off: each has its own slope, which makes a corner."><input type="checkbox" data-shape="hline" data-sel> Keep the two in line</label>' +
        '<div class="rc-hint">In the Profile view, drag the round ends of the handles. Hold Alt to move one on its own.</div>' +
        '<button type="button" class="rc-ptk rc-hbtn" data-shape-h="off" title="Back to a smooth point (or a sharp corner, if the handles weren\u2019t in line). Undo brings the handles back.">Take the handles off</button></div></div>' + secsHtml() + '</div>';
    }
    // a size typed for the shape: its name, its length, a point's X or distance from the axis
    function shapeField(el, live) {
      var what = el.getAttribute('data-shape'), sh = S.job.shape;
      if (!shapeOn() || S.busy) return;
      if (what === 'name') {
        if (live) return;
        var nm = el.value.trim() || 'Turned shape';
        if (nm !== sh.name) { pfMark(); sh.name = nm; shapeCommit(); }
        el.value = shapeName();
        return;
      }
      if (what === 'hline') {
        var hp = sh.pts[Math.min(sh.pts.length - 1, PF.sel)];
        if (live || !hp || !hp.h) return;
        pfMark(); hp.h.split = !el.checked; hp.s = !hp.h.split;
        if (!hp.h.split) hAlign(PF.sel);
        shapeCommit();
        return;
      }
      var hm = /^h(in|out)-(a|l)$/.exec(what), deg = hm && hm[2] === 'a';
      var val = typedNum(el, deg ? 'deg' : 'len', U());
      if (!isFinite(val)) {
        if (live) markUnread(el, String(el.value).trim() !== '');
        else { markUnread(el, false); PF.typing = null; syncShapeInputs(true); }
        return;
      }
      markUnread(el, false);
      var mm = deg ? val : shownToMm(val, 'len', U()), P = sh.pts, n = P.length, i = el.hasAttribute('data-sel') ? PF.sel : Number(el.getAttribute('data-i'));
      if (hm && !(P[i] && P[i].h)) return;
      if (!PF.typing) PF.typing = pfState();
      if (what === 'len') { if (mm >= 1) { var f = mm / P[n - 1].x; P.forEach(function (p) { pfScale(p, f, 1); }); core.secScale(sh.secs, f, 1); } }
      else if (!P[i]) return;
      else if (hm) hSet(i, hm[1], deg ? mm : null, deg ? null : mm);
      else if (what === 'x') { if (i > 0) P[i].x = Math.max(P[i - 1].x, Math.min(i < n - 1 ? P[i + 1].x : 5000, mm)); }
      else P[i].r = Math.max(0, pfUi().mode === 'd' ? mm / 2 : mm);
      if (what !== 'len') PF.sel = i;
      if (live) { syncShapeInputs(); drawProfile(); return; }
      var before = PF.typing;
      PF.typing = null;
      if (before !== pfState()) pfMark(before);
      shapeCommit();
      syncShapeInputs(true);
    }
    // the Start again from menu
    function startMenu(open) {
      var p = side.querySelector('.rc-startpop'), b = side.querySelector('.rc-startbtn');
      if (!p || p.hidden === !open) return false;
      p.hidden = !open; b.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open) peekEnd();
      if (open) p.scrollIntoView({ block: 'nearest' });
      return true;
    }
    root.addEventListener('click', function (e) { if (!(e.target.closest && e.target.closest('.rc-startrow'))) startMenu(false); });
    root.addEventListener('keydown', function (e) { if (e.key === 'Escape' && startMenu(false)) { e.stopPropagation(); side.querySelector('.rc-startbtn').focus(); } });
    function shapeClick(e) {
      var b = e.target.closest('[data-shape-start],[data-shape-preset],[data-shape-model],[data-shape-kind],[data-shape-del],[data-shape-h],[data-sec-add],[data-sec-del]');
      if (!b) return false;
      if (S.busy) return true;
      if (b.hasAttribute('data-sec-add')) { secAdd(b.getAttribute('data-sec-add')); return true; }
      if (b.hasAttribute('data-sec-del')) { pfMark(); secs().splice(Number(b.getAttribute('data-sec-del')), 1); shapeCommit(); renderForm(); return true; }
      if (b.hasAttribute('data-shape-start')) { startMenu(side.querySelector('.rc-startpop').hidden); return true; }
      startMenu(false);
      if (b.hasAttribute('data-shape-model')) { modelInput.click(); return true; }
      if (b.hasAttribute('data-shape-h')) {
        var hi = Math.min(S.job.shape.pts.length - 1, PF.sel), hp = S.job.shape.pts[hi];
        shapeKind(hi, b.getAttribute('data-shape-h') === 'on' ? 'handles' : hp.h && hp.h.split ? 'sharp' : 'smooth');
      }
      else if (b.hasAttribute('data-shape-preset')) newShape(b.getAttribute('data-shape-preset'));
      else if (b.hasAttribute('data-shape-kind')) shapeKind(Number(b.getAttribute('data-shape-kind')));
      else shapeDel(Number(b.getAttribute('data-shape-del')));
      return true;
    }
    // the boxes and buttons that show the shape, kept in step with it (the one being typed in is left alone)
    function syncShapeInputs(force) {
      if (!shapeOn()) return;
      var P = S.job.shape.pts, n = P.length, ui = pfUi(), act = document.activeElement, sel = Math.min(n - 1, PF.sel);
      if (side.querySelector('.rc-shape') && (side.querySelectorAll('.rc-pt[data-pt]').length !== n || side.querySelectorAll('.rc-sec').length !== secs().length)) { renderForm(); return; }
      syncSecs(force);
      root.querySelectorAll('input[data-shape]').forEach(function (el) {
        var what = el.getAttribute('data-shape');
        if (what === 'name' || (el === act && !force)) return;
        var i = el.hasAttribute('data-sel') ? sel : Number(el.getAttribute('data-i')), p = P[i];
        if (what !== 'len' && !p) return;
        if (what === 'hline') { el.checked = !!(p.h && !p.h.split); return; }
        var hm = /^h(in|out)-(a|l)$/.exec(what), t;
        if (hm) {
          if (!p.h) return;
          var me = hPolar(p.h[hm[1]], hm[1] === 'in' ? -1 : 1), ot = hPolar(p.h[hm[1] === 'in' ? 'out' : 'in'], hm[1] === 'in' ? 1 : -1);
          t = hm[2] === 'a' ? String(+(me.a != null ? me.a : ot.a != null ? ot.a : 0).toFixed(1)) : String(toDisp(me.l, 'len', U()));
        }
        else t = String(toDisp(what === 'len' ? P[n - 1].x : what === 'x' ? p.x : ui.mode === 'd' ? 2 * p.r : p.r, 'len', U()));
        if (el.value !== t) el.value = t;
        markUnread(el, false);
      });
      side.querySelectorAll('.rc-pt[data-pt]').forEach(function (row) {
        var i = Number(row.getAttribute('data-pt')), kb = row.querySelector('[data-shape-kind]');
        row.classList.toggle('on', i === sel);
        if (kb && P[i]) kb.textContent = P[i].h ? 'Handles' : P[i].s ? 'Smooth' : 'Sharp';
      });
      // the chosen point's handles, or the way to give it some
      var hb = side.querySelector('.rc-hbox'), sh = P[sel].h, hs = hSides(sel);
      if (hb) {
        hb.querySelector('.rc-hsub').textContent = 'Point ' + (sel + 1) + (sh ? '\u2019s handles' : ': handles');
        hb.querySelector('.rc-hoff').hidden = !!sh; hb.querySelector('.rc-hon').hidden = !sh;
        hb.querySelector('[data-hside=in]').hidden = !hs.in; hb.querySelector('[data-hside=out]').hidden = !hs.out;
        hb.querySelector('.rc-hline').hidden = !(hs.in && hs.out);
      }
      var hr = side.querySelector('.rc-pthr');
      if (hr) hr.textContent = ui.mode === 'd' ? 'Diameter' : 'From the axis';
      var on = function (q, v) { var b = root.querySelector('[data-pf=' + q + ']'); if (b) { b.classList.toggle('on', !!v); b.setAttribute('aria-pressed', v ? 'true' : 'false'); } return b; };
      on('r', ui.mode !== 'd'); on('d', ui.mode === 'd'); on('all', ui.all);
      var sb = on('snap', ui.snap);
      if (sb) sb.textContent = 'Snap to ' + (U() === 'in' ? '1/16″' : '1 mm');
      on('smooth', !sh && P[sel].s); on('sharp', !sh && !P[sel].s); on('handles', !!sh);
      var lb = on('line', sh && !sh.split), tip = root.querySelector('.rc-pfread span');
      if (lb) lb.style.display = sh && hs.in && hs.out ? '' : 'none';
      if (tip) tip.textContent = sh ? 'Drag the round ends of the handles: turn them to change the slope, pull them out for a fuller curve · hold Alt to move one on its own'
        : 'Drag a point or type its sizes · double-click the outline to add one, a point for smooth or sharp · scroll to zoom';
      var ub = root.querySelector('[data-pf=undo]'), db = root.querySelector('[data-pf=del]'), lab = $('.rc-ptlab'), rl = $('.rc-pfrl');
      if (ub) ub.disabled = !PF.undo.length || !!S.busy;
      pfFitBtn();
      if (db) db.disabled = sel === 0 || sel === n - 1 || !!S.busy;
      if (lab) lab.textContent = 'Point ' + (sel + 1) + ' of ' + n;
      if (rl) rl.textContent = ui.mode === 'd' ? 'Ø' : 'R';
    }
    // the finishing cutter of the setup on show: what the outline is checked against
    function pfCutter() {
      var st = null;
      stratList().forEach(function (x) { if (!st && x.type === 'finish' && x.mode !== 'rest' && x.enabled !== false && Number(x.tool_dia) > 0) st = x; });
      if (!st) return null;
      var c = core.cutterOf({ finish: st }, 'finish');
      return { c: c, name: 'T' + st.tool_number + ', ' + sizeTxt(Number(st.tool_dia), U()) + ' ' + (c.shape === 'taper' ? 'tapered ball' : c.shape === 'flat' ? 'flat end mill' : 'ball') };
    }
    function pfReach() {
      var cut = pfCutter(), key = JSON.stringify([S.job.shape.pts, cut && cut.c]);
      if (!PF.reach || PF.reach.key !== key) {
        var R = core.shapeReach(S.job.shape.pts, cut ? cut.c : null);
        // an end that comes down to the axis (the top of a ball, a point): the cutter can't follow it
        // all the way without going below the axis, and that's where the tenon holds it. Not a thing to check.
        if (cut) R.left = R.left.filter(function (q) {
          var lo = q.x0 <= R.dx + 1e-9 && R.r[0] < cut.c.maxR, hi = q.x1 >= R.len - R.dx - 1e-9 && R.r[R.n - 1] < cut.c.maxR;
          return !lo && !hi;
        });
        PF.reach = { key: key, R: R };
      }
      return PF.reach.R;
    }
    // the thinnest place away from the two ends (the tenons hold those, and an end may come to a point)
    function pfThin(R) {
      var lo = Infinity, x = 0;
      for (var i = 0; i < R.n; i++) {
        var q = i * R.dx, o = secs().length ? core.secAt(secs(), q, R.len) : null, r = o ? core.secLow(o, R.r[i], core.secFade(o, q, R.len)) : R.r[i];
        if (q > 0.05 * R.len && q < 0.95 * R.len && r < lo) { lo = r; x = q; }
      }
      return { r: lo, x: x };
    }
    // what to check about the shape: a very thin place, and where the finishing cutter can't get in
    function shapeMsgs() {
      if (!shapeOn() || !S.mesh) return [];
      var R = pfReach(), out = [], x0 = S.mesh.min[0], cut = pfCutter(), d3 = U() === 'in' ? 3 : 2;
      var at = function (a, b, text) {
        var one = b === undefined || Math.abs(b - a) < 1e-6;
        return '<span class="rc-xat" data-xat="' + (x0 + a).toFixed(2) + ',' + (x0 + (one ? a : b)).toFixed(2) + '" data-xlab="' + esc('X' + L(x0 + a, 2) + (one ? '' : '|X' + L(x0 + b, 2))) + '" title="Where this is: hover to see it on the part">' + esc(text) + '</span>';
      };
      var thin = pfThin(R), lo = thin.r, xlo = thin.x;
      if (2 * lo < 9.5) out.push('<div class="rc-msg rc-warn"><b>Check</b><span>The shape is only Ø' + esc(L(2 * lo, d3)) + ' at ' + at(xlo, undefined, L(xlo, d3) + ' from its chuck end') + '. Wood that thin bends away from the cutter and can snap: take lighter passes there, or leave it thicker.</span></div>');
      if (cut && R.left.length) {
        var big = R.left.slice().sort(function (a, b) { return b.max - a.max; });
        var where = big.slice(0, 3).map(function (q) { return at(q.x0, q.x1, L(q.x0, d3).replace(/[″ ]+\S*$/, '') + ' to ' + L(q.x1, d3)); });
        out.push('<div class="rc-msg rc-warn"><b>Check</b><span>The finishing cutter (' + esc(cut.name) + ') can\u2019t get all the way into the shape at ' + where.join(', ') + (big.length > 3 ? ' and ' + (big.length - 3) + ' more places' : '') + ' from its chuck end (red in the Profile view). It leaves up to ' + esc(L(big[0].max, d3)) + ' there. A smaller cutter reaches further in, and so does opening the curve up.</span></div>');
      }
      if (cut) pfSecReach(cut).forEach(function (q) {
        var o = secs()[q.i];
        if (!o) return;
        out.push('<div class="rc-msg rc-warn"><b>Check</b><span>The finishing cutter (' + esc(cut.name) + ') is too fat to get to the bottom of the ' + esc(secName(o)) + ' at ' + at(o.x0, secEnd(o), L(o.x0, d3).replace(/[″ ]+\S*$/, '') + ' to ' + L(secEnd(o), d3)) + ' from the shape\u2019s chuck end: it leaves about ' + esc(L(q.left, d3)) + ' there. Use a smaller cutter, or make them fewer or shallower' + (o.kind === 'flute' && o.width < 95 ? ', or wider' : '') + (o.turns ? ', or twist them less' : '') + '.</span></div>');
      });
      return out;
    }
    // ---------- the Profile view
    function pfFitBtn() { var b = root.querySelector('[data-pf=fit]'); if (b) b.disabled = !PF.cam; }
    // moved or zoomed by hand (PF.cam: how big, and what's in the middle of the view), until Fit
    function pfCam(v, k, x, r) {
      var P = S.job.shape.pts, len = P[P.length - 1].x, k0 = v.k0;
      k = Math.max(k0 * 0.4, Math.min(Math.max(60, k0), k));
      PF.cam = { k: k, x: Math.max(0, Math.min(len, x)), r: Math.max(-v.ext, Math.min(v.ext, r)) };
      pfFitBtn(); pfLater();
    }
    // zoom by a factor about a place on the drawing, which stays where it is
    function pfZoom(f, px, py) {
      var v = PF.v;
      if (!v || PF.peek) return;
      var k = Math.max(v.k0 * 0.4, Math.min(Math.max(60, v.k0), v.k * f));
      var x = (px - v.X0) / v.k, r = (v.AY - py) / v.k;
      pfCam(v, k, x + (v.W / 2 - px) / k, r - (v.H / 2 - py) / k);
    }
    function pfPan(dx, dy) { var v = PF.v; if (v && !PF.peek) pfCam(v, v.k, (v.W / 2 - v.X0 - dx) / v.k, (v.AY - v.H / 2 + dy) / v.k); }
    function pfFit() { PF.cam = null; pfFitBtn(); drawProfile(); }
    var pfRaf = 0;
    function pfLater() {
      var v = PF.v, c = PF.cam;
      if (v && c) { v.k = c.k; v.X0 = v.W / 2 - c.x * c.k; v.AY = v.H / 2 + c.r * c.k; }   // (the next event counts from here)
      if (!pfRaf) pfRaf = requestAnimationFrame(function () { pfRaf = 0; drawProfile(); });
    }
    // Looking over the shapes to start from (PF.peek): the one pointed at is drawn in place of
    // yours, which isn't touched
    function drawProfile(hoverOnly) {
      if (!PF.peek) { drawProf(hoverOnly); return; }
      if (hoverOnly || !shapeOn()) return;
      var sh = S.job.shape, own = [sh.pts, sh.secs, sh.name, PF.hl, PF.hover, PF.cam];
      sh.pts = PF.peek.pts; sh.secs = PF.peek.secs; sh.name = PF.peek.name; PF.hl = PF.hover = PF.cam = null;
      try { drawProf(); }
      finally { sh.pts = own[0]; sh.secs = own[1]; sh.name = own[2]; PF.hl = own[3]; PF.hover = own[4]; PF.cam = own[5]; }
    }
    function drawProf(hoverOnly) {
      var box = $('.rc-prof'), peek = !!PF.peek;
      if (!box || box.hidden || !shapeOn()) return;
      var W = box.clientWidth, H = box.clientHeight;
      if (!W || !H) return;
      // notices go under the buttons over the drawing, not on them
      var tb = root.querySelector('.rc-tb.rc-profonly');
      if (tb) $('.rc-toasts').style.top = (tb.offsetTop + tb.offsetHeight + 8) + 'px';
      var svg = box.querySelector('svg'), P = S.job.shape.pts, n = P.length, ui = pfUi(), R = pfReach(), len = R.len, sel = Math.min(n - 1, PF.sel), sp = P[sel];
      var half = core.stockHalf(S.job), stockR = half ? Math.min(half[0], half[1]) : (Number(S.job.stock.dia) / 2 || S.job.stock_radius);
      var v = PF.v, sd3 = pfSide();
      if (!PF.drag || !v || v.W !== W || v.H !== H) {
        var tbar = root.querySelector('.rc-tb.rc-profonly'), ext0 = Math.max(stockR, R.rmax, sd3 ? sd3.max : 0, 1), mx = Math.max(84, Math.min(110, W * 0.09)), top = (tbar ? tbar.offsetTop + tbar.offsetHeight : 60) + 34, bot = splitShown() && splitRows() ? 100 : 146;
        var kk = Math.max(0.01, Math.min((W - 2 * mx) / len, (H - top - bot) / (2 * ext0)));
        v = PF.v = { W: W, H: H, k: kk, k0: kk, X0: (W - len * kk) / 2, AY: top + Math.max(0, H - top - bot) / 2, ext: ext0, top: top - 26, low: H - bot + 24 };
        var cam = PF.cam;
        if (cam) { v.k = cam.k; v.X0 = W / 2 - cam.x * cam.k; v.AY = H / 2 + cam.r * cam.k; }
      }
      var k = v.k, f1 = function (q) { return Math.round(q * 10) / 10; };
      var X = function (x) { return f1(v.X0 + x * k); }, Y = function (r) { return f1(v.AY - r * k); };
      // (zoomed in, the sizes along the part stay in view, over the drawing)
      var top0 = Y(v.ext) - 12, base = PF.cam ? Math.max(v.top + 90, Math.min(v.low, Y(-v.ext) + 24)) : Y(-v.ext) + 24, yb = base + 46, d3 = U() === 'in' ? 3 : 2;
      var pa = function (c, d, st) { return d ? '<path class="rc-pf-' + c + '"' + (st ? ' style="' + st + '"' : '') + ' d="' + d + '"/>' : ''; };
      var tx = function (x, y, t, c) { return '<text class="rc-pf-t' + (c ? ' ' + c : '') + '" x="' + f1(x) + '" y="' + f1(y) + '">' + esc(t) + '</text>'; };
      var circ = function (x, y, r) { return 'M' + (x - r) + ',' + y + 'a' + r + ',' + r + ' 0 1,0 ' + 2 * r + ',0a' + r + ',' + r + ' 0 1,0 ' + -2 * r + ',0'; };
      var dm = function (r) { return ui.mode === 'd' ? 'Ø' + toDisp(2 * r, 'len', U()) : String(toDisp(r, 'len', U())); };
      // what's under the pointer: the cutter sitting on the outline there, and its sizes
      var hov = '', read = '', cut = pfCutter();
      if (PF.hover != null && !PF.drag) {
        var hi = Math.max(0, Math.min(R.n - 1, Math.round(PF.hover / R.dx))), hx = X(hi * R.dx);
        if (cut) {
          var c = cut.c, ty = Y(R.tip[hi]), td = 'M' + hx + ',' + ty, steps = 14, q, rad;
          for (q = 1; q <= steps; q++) { rad = c.maxR * q / steps; td += 'L' + f1(hx + rad * k) + ',' + f1(ty - core.profileZ(c, rad) * k); }
          td += 'V2';
          for (q = steps; q >= 1; q--) { rad = c.maxR * q / steps; td += (q === steps ? 'H' + f1(hx - rad * k) + 'V' + f1(ty - core.profileZ(c, rad) * k) : 'L' + f1(hx - rad * k) + ',' + f1(ty - core.profileZ(c, rad) * k)); }
          hov += pa('tool', td + 'Z');
        }
        hov += pa('hair', 'M' + hx + ',' + Y(R.r[hi]) + 'V' + (base - 10) + circ(hx, Y(R.r[hi]), 3));
        read = 'Under the pointer: X ' + L(hi * R.dx, d3) + ' along · ' + L(R.r[hi], d3) + ' from the axis · Ø' + L(2 * R.r[hi], d3) + (cut && R.cut[hi] - R.r[hi] > 0.05 ? ' · the cutter leaves ' + L(R.cut[hi] - R.r[hi], d3) + ' here' : '');
        var so = sd3 ? core.secAt(secs(), hi * R.dx, len) : null;
        if (so) read += ' · ' + secName(so).toLowerCase() + (so.kind === 'poly' ? ' (Ø is across the flats)' : '');
      } else {
        read = L(len, d3) + ' long · widest Ø' + L(2 * (sd3 ? sd3.max : R.rmax), d3) + (sd3 && sd3.max > R.rmax + 0.01 ? ' corner to corner' : '') + ' · thinnest Ø' + L(2 * pfThin(R).r, d3) + (cut ? ' · finishing cutter: ' + cut.name : '');
      }
      if (peek) read = shapeName() + ', not used yet: click it to use it · ' + read.split(' · thinnest')[0];
      var rd = root.querySelector('.rc-pfread b');
      if (rd && rd.textContent !== read) rd.textContent = read;
      if (hoverOnly && svg.querySelector('.rc-pf-hov')) { svg.querySelector('.rc-pf-hov').innerHTML = hov; return; }
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
      var poly = core.shapePoly(P), i;
      var fw = function (t) { return poly.map(function (p) { return X(p[0]) + ',' + Y(p[1] * t); }).join('L'); };
      var bw = function (t) { var s = ''; for (var j = poly.length - 1; j >= 0; j--) s += 'L' + X(poly[j][0]) + ',' + Y(poly[j][1] * t); return s; };
      var h = '', g = '', gx = U() === 'in' ? 25.4 : 10, gy = U() === 'in' ? 12.7 : 10, x, r;
      while (len / gx > 30) gx *= U() === 'in' ? 2 : 5;
      var gxs = U() === 'in' ? [12.7, 6.35, 3.175, 1.5875] : [5, 2, 1], gi = 0;
      if (PF.cam) { while (W / k / gx < 6 && gi < gxs.length) { gx = gxs[gi]; gy = Math.min(gy, gx); gi++; } }
      while (v.ext / gy > 12) gy *= 2;
      for (x = Math.max(0, Math.ceil(-v.X0 / k / gx) * gx); x <= Math.min(len, (W - v.X0) / k) + 1e-6; x += gx) g += 'M' + X(x) + ',' + top0 + 'V' + (base - 10);
      for (r = gy; r <= v.ext + 1e-6 && r < (H + Math.abs(v.AY)) / k; r += gy) g += 'M' + X(0) + ',' + Y(r) + 'H' + X(len) + 'M' + X(0) + ',' + Y(-r) + 'H' + X(len);
      h += pa('grid', g);
      h += pa('stock', 'M' + X(0) + ',' + Y(stockR) + 'H' + X(len) + 'V' + Y(-stockR) + 'H' + X(0) + 'Z');
      // the tenons that hold it, as they're set
      var ten = '';
      try { if (S.mesh) core.tenonList(S.job, S.mesh).forEach(function (t) { var a = X(t.x0 - S.mesh.min[0]), b = X(t.x1 - S.mesh.min[0]); ten += 'M' + a + ',' + Y(t.r) + 'H' + b + 'V' + Y(-t.r) + 'H' + a + 'Z'; }); } catch (e) {}
      h += pa('tenon', ten);
      // the part from the side: where corners stand out past the outline, then shaded like something
      // round, then the lines along it
      if (sd3) h += pa('sil', 'M' + sd3.up.map(function (p) { return X(p[0]) + ',' + Y(p[1]); }).concat(sd3.dn.slice().reverse().map(function (p) { return X(p[0]) + ',' + Y(p[1]); })).join('L') + 'Z');
      if (sd3) {
        // (as far up and down as it really reaches, hollows and all; flat sides each in one shade)
        var lev = function (j, t) { return X(sd3.up[j][0]) + ',' + Y(t >= 0 ? sd3.up[j][1] * t : -sd3.dn[j][1] * t); };
        for (i = 0; i < 14; i++) {
          var fd = '', bd = '', t1 = Math.max(-1, BANDS[i + 1] - 0.02);
          for (var j3 = 0; j3 < sd3.up.length; j3++) { fd += (j3 ? 'L' : 'M') + lev(j3, BANDS[i]); bd = 'L' + lev(j3, t1) + bd; }
          h += pa('band', fd + bd + 'Z', 'fill:' + WOOD[i]);
        }
        sd3.facets.forEach(function (list, q) {
          h += pa('band', list.map(function (f) { return 'M' + X(f[0]) + ',' + Y(f[1]) + 'L' + X(f[2]) + ',' + Y(f[3]) + 'L' + X(f[2]) + ',' + Y(f[4]) + 'L' + X(f[0]) + ',' + Y(f[5]) + 'Z'; }).join(''), 'fill:' + WOOD[q] + ';stroke:' + WOOD[q] + ';stroke-width:.6');
        });
      }
      else for (i = 0; i < 14; i++) h += pa('band', 'M' + fw(BANDS[i]) + bw(Math.max(-1, BANDS[i + 1] - 0.02)) + 'Z', 'fill:' + WOOD[i]);
      if (sd3) h += pa('edge', sd3.lines.map(function (l) { return 'M' + l.map(function (p) { return X(p[0]) + ',' + Y(p[1]); }).join('L'); }).join(''));
      // where the finishing cutter can't get in
      var left = '';
      R.left.forEach(function (q) {
        var i0 = Math.round(q.x0 / R.dx), i1 = Math.round(q.x1 / R.dx);
        [1, -1].forEach(function (sg) {
          var a = '', b = '';
          for (var j = i0; j <= i1; j++) { a += (j > i0 ? 'L' : 'M') + X(j * R.dx) + ',' + Y(sg * R.cut[j]); b = 'L' + X(j * R.dx) + ',' + Y(sg * R.r[j]) + b; }
          left += a + b + 'Z';
        });
      });
      h += pa('left', left);
      if (PF.hl) h += pa('hl', 'M' + (X(PF.hl[0]) - 5) + ',' + top0 + 'V' + (base - 10) + 'H' + (X(PF.hl[1]) + 5) + 'V' + top0 + 'Z');
      h += pa('axis', 'M' + (X(0) - 70) + ',' + v.AY + 'H' + (X(len) + 70));
      h += pa('bot', 'M' + fw(-1));
      var sm = '', shp = '', drop = '', bs = 'M' + X(0) + ',' + base + 'H' + X(len), labels = '';
      var spx = X(sp.x), spy = Y(sp.r), vy0 = ui.mode === 'd' ? Y(-sp.r) : v.AY;
      var pilX = [Math.max(X(0) + 52, (X(0) + spx) / 2), yb], pilR = [Math.min(W - 60, spx + 58), Math.min(base - 22, (vy0 + spy) / 2 + (Math.abs(vy0 - spy) < 30 ? 18 : 0))];
      if (PF.cam) { pilX[0] = Math.max(60, Math.min(W - 60, spx, (Math.max(0, X(0)) + spx) / 2 + (spx < 120 ? 60 : 0))); pilR[0] = Math.max(60, pilR[0]); pilR[1] = Math.max(v.top + 40, pilR[1]); }
      var rowLast = [-99, -99], lastR = [-99, -99];
      P.forEach(function (p, j) {
        var px = X(p.x), py = Y(p.r);
        if (p.h) shp += 'M' + px + ',' + (py - 6.5) + 'l6.5,6.5l-6.5,6.5l-6.5,-6.5Z';
        else if (p.s) sm += circ(px, py, 5); else shp += 'M' + (px - 4.5) + ',' + (py - 4.5) + 'h9v9h-9Z';
        bs += 'M' + px + ',' + (base - 4) + 'v8';
        if (peek ? j && j < n - 1 : !ui.all || j === sel) return;
        drop += 'M' + px + ',' + py + 'V' + base;
        var row = px - rowLast[0] >= 44 ? 0 : px - rowLast[1] >= 44 ? 1 : -1;
        if (row >= 0) { rowLast[row] = px; labels += tx(px, base + 17 + row * 14, toDisp(p.x, 'len', U()), 'm'); }
        var ly = py - 9;
        if (!(Math.abs(px - pilR[0]) < 66 && Math.abs(ly - pilR[1]) < 24) && !(Math.abs(px - lastR[0]) < 46 && Math.abs(ly - lastR[1]) < 14)) { lastR = [px, ly]; labels += tx(px, ly, dm(p.r)); }
      });
      h += pa('drop', drop) + pa('base', bs) + pa('top', 'M' + fw(1));
      // the chosen point's two sizes: along the part from its chuck end, and out from the axis
      var sd = 'M' + spx + ',' + (ui.mode === 'd' ? vy0 : spy) + 'V' + (yb + 6) + 'M' + spx + ',' + vy0 + 'V' + spy, sa = '';
      if (Math.abs(vy0 - spy) > 16) sa += 'M' + spx + ',' + spy + 'l-3.5,8h7ZM' + spx + ',' + vy0 + 'l-3.5,-8h7Z';
      if (sel > 0) {
        sd += 'M' + X(0) + ',' + yb + 'H' + spx + 'M' + X(0) + ',' + base + 'V' + (yb + 6);
        if (spx - X(0) > 16) sa += 'M' + X(0) + ',' + yb + 'l8,-3.5v7ZM' + spx + ',' + yb + 'l-8,-3.5v7Z';
      }
      var hl = '', hg = '';
      pfGrips().forEach(function (q) { var gx = X(q.x), gy = Y(q.r); hl += 'M' + spx + ',' + spy + 'L' + gx + ',' + gy; hg += circ(gx, gy, 5); });
      if (!peek) h += pa('sel', sd) + pa('arr', sa) + pa('hline', hl) + pa('ring', circ(spx, spy, 10)) + pa('pt', sm) + pa('pt', shp) + pa('grip', hg);
      labels += tx(X(0) - 10, v.AY - 8, '← chuck', 'm e') + tx(X(len) + 10, v.AY - 8, 'tailstock →', 'm s') + tx(X(len) + 10, v.AY + 16, 'rotary axis', 'm s');
      var st = S.job.stock || {};
      labels += tx((Math.max(0, X(0)) + Math.min(W, X(len))) / 2, Y(stockR) - 7, 'stock: ' + (st.shape === 'square' ? L(st.width) + ' square' : st.shape === 'rect' ? L(st.width) + ' × ' + L(st.height) : L(2 * stockR) + ' round'), 'm');
      svg.innerHTML = '<g>' + h + labels + '</g><g class="rc-pf-hov">' + hov + '</g>';
      var px = box.querySelector('.rc-pfx'), pr = box.querySelector('.rc-pfr');
      px.hidden = peek || sel === 0; pr.hidden = peek;
      px.style.left = pilX[0] + 'px'; px.style.top = pilX[1] + 'px';
      pr.style.left = pilR[0] + 'px'; pr.style.top = pilR[1] + 'px';
    }
    function pfLoc(e) {
      var v = PF.v;
      if (!v) return null;
      var b = $('.rc-pfsvg').getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
      return { px: x, py: y, x: (x - v.X0) / v.k, r: Math.abs(v.AY - y) / v.k };
    }
    // the point under the pointer (on the outline above the axis, or its mirror below)
    function pfNear(p) {
      var v = PF.v, best = -1, bd = 14;
      S.job.shape.pts.forEach(function (q, i) {
        var x = v.X0 + q.x * v.k, d = Math.min(Math.hypot(x - p.px, v.AY - q.r * v.k - p.py), Math.hypot(x - p.px, v.AY + q.r * v.k - p.py));
        if (d < bd) { bd = d; best = i; }
      });
      return best;
    }
    // the end of one of the chosen point's handles under the pointer
    function pfGrip(p) {
      var v = PF.v, best = null, bd = 12;
      pfGrips().forEach(function (q) { var d = Math.hypot(v.X0 + q.x * v.k - p.px, v.AY - q.r * v.k - p.py); if (d < bd) { bd = d; best = q; } });
      return best;
    }
    (function () {
      var svg = $('.rc-pfsvg'), box = $('.rc-prof');
      // moving about, as in 3D: the wheel zooms where the pointer is, a drag on the background
      // (or with the right or middle button, anywhere) moves the drawing, two fingers do both
      var fingers = {}, pan = null;
      var two = function () { var q = Object.keys(fingers).map(function (id) { return fingers[id]; }); return q.length === 2 ? { x: (q[0].x + q[1].x) / 2, y: (q[0].y + q[1].y) / 2, d: Math.hypot(q[0].x - q[1].x, q[0].y - q[1].y) || 1 } : null; };
      svg.addEventListener('wheel', function (e) {
        if (!shapeOn() || PF.drag) return;
        e.preventDefault();
        var b = svg.getBoundingClientRect(), dy = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1) * (e.ctrlKey ? 5 : 1);
        pfZoom(Math.exp(-Math.max(-300, Math.min(300, dy)) * 0.0017), e.clientX - b.left, e.clientY - b.top);
      }, { passive: false });
      svg.addEventListener('contextmenu', function (e) { e.preventDefault(); });
      svg.addEventListener('pointerdown', function (e) {
        if (!shapeOn()) return;
        if (e.pointerType === 'touch') fingers[e.pointerId] = { x: e.clientX, y: e.clientY };
        if (two()) {
          if (PF.drag) { var was = PF.drag; PF.drag = null; if (was.moved) { var u = JSON.parse(was.before); S.job.shape.pts = u.pts; S.job.shape.secs = u.secs; syncShapeInputs(true); shapeLiveEnd(); } }
          pan = null; e.preventDefault(); return;
        }
        var hit = pfLoc(e);
        if (!PF.drag && hit && (e.button === 1 || e.button === 2 || (!e.button && !pfGrip(hit) && pfNear(hit) < 0))) {
          pan = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
          if (e.button) e.preventDefault();
          try { svg.setPointerCapture(e.pointerId); } catch (x) {}
        }
      });
      svg.addEventListener('pointermove', function (e) {
        var t0 = two();
        if (fingers[e.pointerId]) {
          fingers[e.pointerId] = { x: e.clientX, y: e.clientY };
          var t1 = two(), b = svg.getBoundingClientRect();
          if (t0 && t1) { pfPan(t1.x - t0.x, t1.y - t0.y); pfZoom(t1.d / t0.d, t1.x - b.left, t1.y - b.top); return; }
        }
        if (!pan || pan.id !== e.pointerId) return;
        if (!pan.moved && Math.hypot(e.clientX - pan.x, e.clientY - pan.y) < 3) return;
        if (!pan.moved) { pan.moved = true; svg.style.cursor = 'grabbing'; PF.hover = null; }
        pfPan(e.clientX - pan.x, e.clientY - pan.y); pan.x = e.clientX; pan.y = e.clientY;
      });
      ['pointerup', 'pointercancel'].forEach(function (t) { svg.addEventListener(t, function (e) { delete fingers[e.pointerId]; if (pan && pan.id === e.pointerId) { pan = null; svg.style.cursor = ''; } }); });
      svg.addEventListener('pointerdown', function (e) {
        if (e.button || S.busy || !shapeOn() || two()) return;
        var p = pfLoc(e), g = p ? pfGrip(p) : null, i = g ? g.i : p ? pfNear(p) : -1;
        settleFocus();
        try { svg.focus({ preventScroll: true }); } catch (x) {}
        if (i < 0) return;
        e.preventDefault();
        try { svg.setPointerCapture(e.pointerId); } catch (x) {}
        PF.sel = i; PF.hover = null;
        PF.drag = { i: i, h: g ? g.h : null, before: pfState(), moved: false, x: e.clientX, y: e.clientY };
        syncShapeInputs(); drawProfile();
      });
      svg.addEventListener('pointermove', function (e) {
        if (!shapeOn()) return;
        var p = pfLoc(e), d = PF.drag;
        if (!p || pan && pan.moved || two()) return;
        if (d) {
          if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 3) return;
          d.moved = true;
          var P = S.job.shape.pts, n = P.length, q = P[d.i];
          if (d.h) {
            // a handle's end: it stays on its own side of the point and short of the next point;
            // the other handle turns with it unless they've been set apart (Alt sets them apart)
            var hh = q.h, sg = d.h === 'in' ? -1 : 1, ok = d.h === 'in' ? 'out' : 'in', nb = P[d.i + sg];
            var hx = pfSnap(p.x) - q.x, hr = Math.max(-q.r, pfSnap((PF.v.AY - p.py) / PF.v.k) - q.r);
            hx = sg < 0 ? Math.min(0, Math.max(nb.x - q.x, hx)) : Math.max(0, Math.min(nb.x - q.x, hx));
            if (e.altKey && !hh.split) { hh.split = true; q.s = false; }
            hh[d.h] = [hx, hr];
            var hl = Math.hypot(hx, hr), ol = Math.hypot(hh[ok][0], hh[ok][1]);
            if (!hh.split && hl > 1e-6 && ol > 1e-6) hh[ok] = [-hx / hl * ol, -hr / hl * ol];
            syncShapeInputs(); drawProfile(); shapeLive();
            return;
          }
          // the two ends stay where they are along the part (their X is typed); they slide in and out
          if (d.i > 0 && d.i < n - 1) q.x = Math.max(P[d.i - 1].x, Math.min(P[d.i + 1].x, pfSnap(p.x)));
          q.r = Math.max(0, pfSnap(p.r));
          syncShapeInputs(); drawProfile(); shapeLive();
          return;
        }
        var len = S.job.shape.pts[S.job.shape.pts.length - 1].x, hv = p.x >= 0 && p.x <= len ? p.x : null;
        if (hv !== PF.hover) { PF.hover = hv; drawProfile(true); }
      });
      var drop = function () {
        var d = PF.drag;
        if (!d) return;
        PF.drag = null;
        if (d.moved && d.before !== pfState()) { pfMark(d.before); shapeCommit(); shapeLiveEnd(); PF.tap = null; return; }
        shapeLiveEnd();
        var now = Date.now(), twice = !d.h && !d.moved && PF.tap && PF.tap.i === d.i && now - PF.tap.t < 450;
        PF.tap = twice || d.moved || d.h ? null : { i: d.i, t: now };
        if (twice) shapeKind(d.i); else drawProfile();
      };
      svg.addEventListener('pointerup', drop);
      svg.addEventListener('pointercancel', drop);
      svg.addEventListener('pointerleave', function () { if (!PF.drag && PF.hover != null) { PF.hover = null; drawProfile(true); } });
      svg.addEventListener('dblclick', function (e) {
        if (S.busy || !shapeOn()) return;
        var p = pfLoc(e), i = p ? pfNear(p) : -1, P = S.job.shape.pts;
        if (!p) return;
        if (i >= 0) return;                               // on a point: smooth or sharp, from the two presses
        if (p.x > 0 && p.x < P[P.length - 1].x) shapeAdd(p.x, p.r);
      });
      // on the drawing: arrows nudge the chosen point, Delete removes it, Ctrl+Z undoes
      svg.addEventListener('keydown', function (e) {
        if (S.busy || !shapeOn()) return;
        var P = S.job.shape.pts, n = P.length, i = Math.min(n - 1, PF.sel), q = P[i], st = pfUi().snap ? snapStep() : (U() === 'in' ? 0.254 : 0.1);
        if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); shapeUndo(); return; }
        if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); shapeDel(i); return; }
        if (!e.ctrlKey && !e.metaKey && PF.v && /^[-+=0]$/.test(e.key)) { e.preventDefault(); if (e.key === '0') pfFit(); else pfZoom(e.key === '-' ? 0.8 : 1.25, PF.v.W / 2, PF.v.H / 2); return; }
        var dx = e.key === 'ArrowRight' ? st : e.key === 'ArrowLeft' ? -st : 0, dr = e.key === 'ArrowUp' ? st : e.key === 'ArrowDown' ? -st : 0;
        if (!dx && !dr) return;
        e.preventDefault();
        var before = pfState();
        if (dx && i > 0 && i < n - 1) q.x = Math.max(P[i - 1].x, Math.min(P[i + 1].x, q.x + dx));
        if (dr) q.r = Math.max(0, q.r + dr);
        if (before !== pfState()) { pfMark(before); shapeCommit(); }
      });
      // the chosen point's sizes, typed on the drawing
      box.addEventListener('input', function (e) { if (e.target.hasAttribute('data-shape')) shapeField(e.target, true); });
      box.addEventListener('change', function (e) { if (e.target.hasAttribute('data-shape')) shapeField(e.target, false); });
      if (window.NcUnitInput) window.NcUnitInput.wireUnitFields(box, { imperial: function () { return U() === 'in'; } });
      if (window.ResizeObserver) new ResizeObserver(function () { if (!box.hidden) drawProfile(); }).observe(box);
      root.addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('[data-pf]');
        if (!b || !shapeOn()) return;
        var a = b.getAttribute('data-pf'), ui = pfUi();
        if (a === 'r' || a === 'd') { if (ui.mode === a) return; ui.mode = a; renderForm(); }
        else if (a === 'all') ui.all = !ui.all;
        else if (a === 'snap') ui.snap = !ui.snap;
        else if (a === 'undo') { shapeUndo(); return; }
        else if (a === 'fit') { pfFit(); return; }
        else if (a === 'flip') {
          if (S.busy) return;
          var fs = S.job.shape;
          pfMark(); PF.sel = fs.pts.length - 1 - Math.min(fs.pts.length - 1, PF.sel); fs.secs = core.secFlip(fs.secs, fs.pts[fs.pts.length - 1].x); fs.pts = core.shapeFlip(fs.pts);
          shapeCommit(); renderForm(); return;
        }
        else if (a === 'smooth' || a === 'sharp' || a === 'handles') { shapeKind(Math.min(S.job.shape.pts.length - 1, PF.sel), a); return; }
        else if (a === 'line') {
          var li = Math.min(S.job.shape.pts.length - 1, PF.sel), lp = S.job.shape.pts[li];
          if (!lp.h || S.busy) return;
          pfMark(); lp.h.split = !lp.h.split; lp.s = !lp.h.split;
          if (!lp.h.split) hAlign(li);
          shapeCommit(); return;
        }
        else if (a === 'del') { shapeDel(PF.sel); return; }
        syncShapeInputs(true); drawProfile(); saveUi();
      });
      // New shape: the ones to start from, and the one drawn last when a file is open
      var nb = $('.rc-newshape'), pop = $('.rc-shapepop');
      var menu = function (open) {
        if (open) {
          var sh = S.job.shape;
          pop.innerHTML = (sh.pts && !shapeOn() ? '<button type="button" data-shape-new="last"><b>Carry on with ' + esc(shapeName()) + '</b><span>The shape you drew last, as you left it</span></button>' : '') +
            core.SHAPE_PRESETS.map(function (p) { return '<button type="button" data-shape-new="' + p.id + '"><b>' + esc(p.name) + '</b><span>' + esc(SHAPE_DESC[p.id] || '') + '</span></button>'; }).join('') +
            '<button type="button" data-shape-model><b>Model…</b><span>' + MODEL_DESC + '</span></button>';
        }
        pop.hidden = !open; nb.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (!open) peekEnd();
      };
      nb.addEventListener('click', function (e) { e.stopPropagation(); if (!S.busy) menu(pop.hidden); });
      pop.addEventListener('click', function (e) {
        var b = e.target.closest('[data-shape-new],[data-shape-model]');
        e.stopPropagation();
        if (!b) return;
        menu(false);
        if (b.hasAttribute('data-shape-model')) { modelInput.click(); return; }
        newShape(b.getAttribute('data-shape-new'));
      });
      root.addEventListener('click', function () { if (!pop.hidden) menu(false); });
      root.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !pop.hidden) { e.stopPropagation(); menu(false); nb.focus(); } });
      side.addEventListener('focusout', function (e) { if (PF.hl && e.target.closest && e.target.closest('.rc-sec')) { PF.hl = null; drawProfile(); } });
      side.addEventListener('focusin', function (e) {
        // a cross-section's settings: its stretch lights up in the drawing
        var card = e.target.closest && e.target.closest('.rc-sec'), so = card && shapeOn() ? secs()[Number(card.getAttribute('data-sec-card'))] : null;
        if (so) { PF.hl = [so.x0, secEnd(so)]; drawProfile(); return; }
        var row = e.target.closest && e.target.closest('.rc-pt[data-pt]');
        if (!row || !shapeOn()) return;
        var i = Number(row.getAttribute('data-pt'));
        if (i !== PF.sel) { PF.sel = i; syncShapeInputs(); drawProfile(); }
      });
    })();

    // ---------- start: restore the view, then settings, units, tools, firmware
    renderForm();
    setOp(S.ui.op);
    setTab(S.ui.tab);
    $('.rc-a').value = S.ui.a; $('.rc-aval').textContent = S.ui.a + '°';
    side.scrollTop = S.ui.scrolls[S.ui.side] || 0;
    if (S.mesh) S.partDirty = true;
    refresh();
    showPaths();
    if (viewer) {
      viewer.setA(S.ui.a);
      if (S.ui.camUser && S.ui.cam) viewer.setCamera(S.ui.cam); else viewer.view(S.mesh ? 'iso' : 'whole');
    }

    var restored = resumed ? Promise.resolve() : store.load('last').then(function (last) {
      if (!last || !last.tris || S.raw) return;
      S.fileName = last.name; S.raw = last.tris; S.solids = last.solids; S.skipped = last.skipped; S.source = last.source || null;
      placeModel(); S.partDirty = true;
      return store.load('result').then(function (r) {
        if (r && r.program) { S.plan = r.plan; S.maps = r.maps; S.program = r.program; S.resultKey = r.key; S.seconds = r.seconds; S.warnings = r.warnings || []; S.indexLeft = r.left || null; }
      });
    }).then(function () {
      // which of ncSender's jobs this browser has, and whether it has a change still to put there
      return store.load('sync').then(function (y) { if (y) { RC.sync.id = y.id || null; RC.sync.at = y.at || 0; RC.sync.dirty = !!y.dirty; } });
    });
    Promise.all([
      restored,
      host.initial && host.initial.job ? Promise.resolve(null) : api.get('/api/plugins/' + PLUGIN_ID + '/settings').catch(function () { return null; }),
      api.get('/api/settings').catch(function () { return {}; }),
      api.get('/api/tools').catch(function () { return []; }),
      api.get('/api/firmware').catch(function () { return null; }),
      api.get('/api/app-info').catch(function () { return null; })
    ]).then(function (r) {
      S.pro = !!(r[5] && String(r[5].edition || r[5].Edition).toLowerCase() === 'pro');
      RC.pro = S.pro;
      if (!resumed && r[1] && r[1].job) { S.job = core.prepareJob(migrate(core.deepMerge(core.DEFAULTS, r[1].job), r[1].job)); project(); S.saveBase = JSON.parse(JSON.stringify(r[1].job)); }
      if (!resumed && shapeOn()) { shapeMesh(); placeModel(); S.partDirty = true; }
      var appSettings = r[2] || {};
      S.mach = appSettings.unitsPreference === 'imperial' ? 'in' : 'mm';
      S.job.units = S.mach;
      takeUnits();
      S.numbering = appSettings.tool && appSettings.tool.numbering === 'toolId' ? 'toolId' : 'slot';
      S.tools = mapTools(r[3]);
      takeZones(appSettings); takeFixture(appSettings);
      S.fw = (r[4] && (r[4].settings || r[4].Settings)) || {};
      S.fwFields = {};
      FIELDS.machine.forEach(function (f) {
        if (!f.fw) return;
        var e = S.fw[f.fw], v = e && parseFloat(e.value !== undefined ? e.value : e.Value);
        if (isFinite(v) && v > 0) { set(S.job, f.k, v); S.fwFields[f.fw] = true; }
      });
      libraryOwn();
      relinkTools();
      // anything that changed under the saved toolpaths (units, rates, tools) means regenerate
      if (S.program && S.resultKey !== jobKey()) { S.program = null; S.plan = null; S.maps = null; S.warnings = []; store.drop('result'); }
      if (!document.body.contains(root)) return;
      renderForm();
      refresh();
      showPaths();
      if (viewer && !S.ui.camUser) viewer.view(S.mesh ? 'iso' : 'whole');
      checkUpdate();
      if (finePrintDue()) finePrint(false);
      if (resumed) flushSave();
      // the job as another computer left it, or this one's still to be put in ncSender
      if (RC.sync.dirty) { clearTimeout(pubTimer); pubTimer = setTimeout(publishSession, 1500); }
      else if (r[1] && r[1].session) { RC.sync.known = r[1].session; noteSession(r[1].session); }
      // where the rotary and the tool change are (quietly; nothing changes under saved toolpaths)
      if (!resumed) readMachine(false).then(function () {
        if (!document.body.contains(root)) return;
        if (S.program && S.resultKey !== jobKey()) { S.program = null; S.plan = null; S.maps = null; S.warnings = []; store.drop('result'); showPaths(); }
        renderForm(); refresh();
      });
    });

    // (toolpaths made while the Profile view is up: over to 3D, where they show)
    RC.session.hooks = { setBusy: setBusy, progress: progress, refresh: refresh, showPaths: showPaths, simReady: simReady, renderForm: renderForm, generated: function () { if (S.ui.tab === 'prof') setTab('3d'); } };

    // test hook
    RC.__state = S;
  };
})();
