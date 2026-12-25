/*
 * Rotary CAM core - shared by the ncSender plugin dialog and the Node test runner.
 * No DOM, no OpenCAMLib: mesh placement, job planning, toolpaths and the grblHAL post.
 *
 * Machine convention: A rotates about X, chuck on -X, tailstock on +X.
 * Work zero: X0 = chuck jaw face, Y0 Z0 = rotary centreline, so Z = tool-tip radius.
 *
 * Port of rotary_cam.py (same job keys, same algorithms).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RotaryCamCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = '0.20.1';

  var DEFAULTS = {
    stock_radius: 20.0,          // largest stock radius (set from `stock` by prepareJob)
    stock: { shape: 'round', dia: 40.0, width: 40.0, height: 40.0, clamp: 12.7 },  // round | square (width) | rect (width x height at A0); clamp: how far it goes into the jaws
    units: 'mm',                 // program units: 'mm' (G21) or 'in' (G20)
    program_mm: false,           // write it in mm even though units is 'in' (the controller would scale A in G20)
    x_start: null,               // leftmost tool-centre X to machine (null = part start)
    x_end: null,                 // rightmost tool-centre X (null = part end)
    chuck_face_x: 0.0,
    chuck_clearance: 3.175,      // the cutter's edge never closer to the jaw face (1/8")
    tailstock_x: 245.0,          // the live centre: the stock's far end (stock length = clamp + this)
    tailstock_clearance: 8.0,
    // ncSender Pro's keep-out zones: Rotary CAM keeps two of its own there (headstock and
    // chuck, live centre and tailstock), `margin` bigger than the rotary all round except on
    // the side facing the part. `at`: the work zero (machine X, Y) they were placed from, so a
    // work offset that moves away from the rotary doesn't drag them along unasked.
    keepout: { on: true, margin: 10.0, at: null, left: null },
    a_sign: 1,                   // +1: A+ turns the top of the stock toward -Y
    safe_clearance: 5.0,
    angle_step_deg: 2.0,
    below_axis: null,            // how far roughing and finishing may go past the rotary axis (mm); null: auto, as far as a spot needs where no other angle reaches it; 0: never
    tool_change: 'm6',           // 'm6': M6 Tn (ncSender's tool change) | 'm0': pause
    setups: [],                  // ways of cutting the part: [{ id, name, list: [strategy...] }] (filled in by migrateSetups)
    setup: 0,                    // the one Generate makes
    dust: 'off',                 // dust collection / dust boot while cutting: 'off' | 'm8' | 'm7' | 'm7m8' (M9 before tool changes and at the end)
    model: {
      axis: 'x',                 // which model axis is the turning axis
      flip: false,               // turn the part end for end
      centre: 'bbox',            // what goes on the rotary axis: bbox | chuck_end | tail_end | origin
      roll: 0,                   // turn the part about the rotary axis (deg): what faces up at A0
      part_start_x: 25.0,        // where the work starts (mm from jaw face): the chuck end tenon or parting neck, then the part
      start_incl: true,          // part_start_x includes the chuck end lead (chuckLead); older settings had the part itself there
      scale: 1                   // size factor on the model as drawn
    },
    // A turned shape drawn in Rotary CAM in place of a file (New shape): the outline's points
    // { x: from the part's chuck end, r: from the rotary axis (mm), s: smooth, or a sharp corner }.
    // `on`: the part is this shape (its mesh is made from it); off, the points wait for next time.
    // `secs`: stretches along it that aren't round (flat sides, flutes, twists: secFix below).
    shape: { on: false, name: 'Turned shape', pts: null, secs: [] },
    machine: { a_max_deg_min: 5400.0, x_max_mm_min: 5000.0, y_max_mm_min: 5000.0, z_max_mm_min: 2500.0 },
    // The rotary and the spindle, for collisions. Lengths in mm from the work zero (X0 at
    // the jaw face, Y0 Z0 on the axis); heights are above the axis. Every tool's holder is
    // its collet nut and the spindle above it; how far each tool sticks out of the nut is
    // the operation's `stickout`.
    rig: {
      look: 'model',    // 3D view: ncSender's model of the rotary when it has one set ('model'), or simple shapes from these sizes ('simple'); drawing only
      chuck: { dia: 100, len: 45, jaws: 4, jaws_out: 0 },   // jaws included, from the jaw face back; 4 (independent) or 3 jaws, for the 3D view; jaws_out: how far the jaws stick out past the face X is measured from
      head: { len: 110, front: 55, back: 55, top: 60 },   // motor / gearbox housing behind the chuck: how far it reaches toward you (-Y) and away (+Y) from the axis
      centre: { dia: 30, len: 28, total: null },    // live centre: its cone (point at tailstock_x), then a cylinder to `total` (null: no cylinder)
      tail: { len: 90, front: 35, back: 35, top: 45 },    // tailstock body behind the live centre (lock lever, handwheel and all)
      nut: { dia: 35, len: 20 },                    // collet nut (ER20 ~ 35 x 20)
      spindle: { dia: 80 },
      clear: 2.0,                                   // kept between the holder and anything
      // the work zero's X (X0) this far in front of the jaw face, toward the part: ncSender
      // draws a program from X0 Y0 before its first move, so the headstock keep-out zone can
      // reach to just short of X0 and still let programs start, and a jog stops a tool that
      // wide (5/16" from its centre: a 1/2" bit) short of the jaws. Everything here still
      // measures from the jaw face (X 0 inside Rotary CAM); only the program's X shifts.
      // `x0_set`: the value X0 was last set for (Probe the chuck, a corner, or said so)
      x0_ahead: 7.9375, x0_set: null,
      // tool changes: where the rotary and the tool change are on the machine (machine
      // coordinates, mm), read from ncSender when it's connected
      // ztop / zbot: how far the top (machine Z0) and the bottom of Z travel are above the rotary
      // axis for the tool in the spindle (zso: its stickout, if known), read from ncSender
      tc: { route: true, zero: null, change: null, setter: null, zsafe: null, limits: null, from: '', ztop: null, zbot: null, zso: null, ztool: null },
      // Work zero from a corner of the rotary: zero X, Y and Z on a corner you can touch off
      // (headstock housing, say), then add these to the work offset to put X0 at the jaw face
      // and Y0 Z0 on the axis. Measured (the axis point minus the corner), not the keep-out
      // boxes above, which can be as generous as you like. `axisAt` / `cornerAt`: G54 values
      // remembered to work them out; `moved`: the last move, so it isn't added twice.
      corner: { dx: null, dy: null, dz: null, axisAt: null, cornerAt: null, moved: null },
      // Probe the chuck (lib/chuck-probe.js): what to set (xyz | yz | x | y | z); with a pin
      // (and a clip), a 3D probe or a fluted bit (and a clip); the chuck body's diameter
      // (behind the jaws); how far below the top the sides are touched (null: auto); how far
      // the jaw face is in front of the tool at the start and the gap it leaves to it before
      // coming down (`past`, null: 10 mm); how far below the top of the chuck body the jaw is
      // touched (`x_below`, null: auto); the half turn; the connection test; whether the
      // stock is in the chuck (the X touch comes down over it). The 3D probe's sizes are the
      // common "V6 anti-roll" one's, from its maker's drawing: a 2 mm ball 26 mm below a body
      // 33 mm across and 21 mm tall (on a 6 mm shank).
      probe: { what: 'xyz', tool: 'pin', pin_dia: 6.35, pin_reach: 25, ball: 2, probe_dia: 33, probe_reach: 26,
        bit_dia: null, bit_shape: 'flat', flutes: 2, bit_reach: null,
        body: null, depth: null, ahead: 20, past: null, half: true, x_below: null, stock_in: true, test: true, rapid: null }
    },
    // round stubs on the rotary axis at the part's ends, left uncut so the part stays
    // joined to the stock; `same` uses the chuck end's size at both ends
    tenons: {
      enabled: true, ends: 'both', same: true,
      chuck: { dia: 12.7, depth: 6.35, len: null },       // len: how far it runs out of the part (null: the room the tools need)
      tailstock: { dia: 12.7, depth: 6.35, len: null }
    },
    // square / rectangular stock only: lock A with each corner up and face it flat (3+1)
    corners: {
      enabled: true, tool_number: 1, tool_desc: '6.35mm (1/4in) 2-flute flat end mill',
      tool_dia: 6.35, tool_length: 25.0, stickout: 31.0, rpm: 18000, feed: 2000.0, plunge_feed: 600.0,
      stepdown: 2.5, stepover: 3.8, leave: 0.5,
      round: false               // carry on past the four corners until the stock is round (cornerPlan)
    },
    // after finishing: cut each tenon down to its diameter along its length, ready to cut the
    // part free (the tenons set where and how thin: Tenons)
    parting: {
      enabled: false,
      tool_number: 1, tool_desc: '6.35mm (1/4in) 2-flute flat end mill',
      tool_dia: 6.35, tool_length: 25.0, stickout: 31.0, rpm: 18000, feed: 1200.0, plunge_feed: 400.0, stepdown: 1.5,
      single: false              // one cut only: a single slot beside the part, the rest of the tenon left as it is
    },
    // a screw thread on a plain round stretch of the part (threadOn, genThread). Sizes in mm;
    // x0, x1: where it runs, from the part's chuck end (null: the end of the part); chuck,
    // tail: how each end finishes ('fade' | 'groove' | 'chamfer'); tool_dia: the bit across
    // its widest, tip_dia and tip_angle (between its sides; 0: a flat end mill)
    thread: {
      enabled: false, preset: 'vise-2.5x2', form: 'wood',
      d: 63.5, p: 12.7, starts: 1, hand: 'R', angle: 90, depth: 5.715, crest: 1.27, fit: 0.5,
      nut_gap: 0.2,              // only for the nut cutter's STEP file (threadCutter): the toolpaths don't use it
      x0: null, x1: null, chuck: 'fade', tail: 'chamfer',
      tool_number: 5, tool_desc: '19.05mm (3/4in) 90deg V bit',
      tool_dia: 19.05, tip_dia: 0, tip_angle: 90, tool_length: 12.0, stickout: 30.0, rpm: 16000, feed: 1500.0, plunge_feed: 400.0, stepdown: 1.0,
      spring: true               // the last trip again, to clean up
    },
    my_threads: [],              // sizes saved under My threads
    rough: {
      enabled: true, tool_number: 1, tool_desc: '6.35mm (1/4in) 2-flute flat end mill',
      tool_dia: 6.35, tool_length: 25.0, stickout: 31.0, rpm: 18000, feed: 2000.0, plunge_feed: 600.0,
      stepdown: 2.5, pitch: 3.5, leave: 0.5, x_grid: 0.5,
      relief: true               // make room for the collet nut beside the ends of the part (reliefBands), the corners too
    },
    finish: {
      enabled: true, tool_number: 2, tool_desc: '6.35mm (1/4in) ball end mill',
      tool_dia: 6.35, tool_length: 25.0, stickout: 28.0, rpm: 18000, feed: 1500.0, plunge_feed: 600.0,
      pitch: 0.5, tolerance: 0.01,
      pattern: 'spiral',         // 'spiral': round the part, X creeping along a stepover per turn | 'lines': along the part (along the grain), A turning a stepover between lines
      shape: 'ball', taper_deg: 3.6, shank_dia: 3.175     // 'ball' | 'flat' (a flat end mill) | 'taper': tool_dia is the tip, the cone widens to the shank
    },
    // after finishing: a second tool on the same spiral, only where what finishing left stands
    // at least min_left proud of what this tool can reach (a flat end mill into the square
    // corners a tapered ball can't get into, a smaller ball into creases); stepdown: layers
    // where a lot is left
    finish2: {
      enabled: false, tool_number: 4, tool_desc: '3.175mm (1/8in) flat end mill',
      tool_dia: 3.175, tool_length: 12.0, stickout: 18.0, rpm: 18000, feed: 1000.0, plunge_feed: 300.0,
      pitch: 0.3, stepdown: 1.0, min_left: 0.2,
      shape: 'flat', taper_deg: 3.6, shank_dia: 3.175
    },
    // after finishing: lock A at a few angles and raster the spots no line through the
    // axis could reach (under a jaw, a chin), with the tool offset in Y (3+1)
    index: {
      enabled: false, what: 'all', auto: false, max_angles: 4, angle_list: '90, 270', min_left: 0.25, side_finish: false,   // auto: try every 15 deg and pick (slower)
      tool_number: 3, tool_desc: '3.175mm (1/8in) ball end mill',
      tool_dia: 3.175, tool_length: 12.0, stickout: 18.0, rpm: 18000, feed: 1000.0, plunge_feed: 300.0,
      stepover: 0.3, stepdown: 1.0,
      shape: 'ball', taper_deg: 3.6, shank_dia: 3.175
    }
  };

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function deepMerge(base, over) {
    var out = clone(base);
    if (!over || typeof over !== 'object') return out;
    Object.keys(over).forEach(function (k) {
      var v = over[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') {
        out[k] = deepMerge(out[k], v);
      } else if (v !== undefined) {
        out[k] = v;
      }
    });
    return out;
  }

  // ---------------------------------------------------------------- stock
  // Square / rectangular stock half-sizes along the part's Y and Z at A0 (null = round)
  function stockHalf(job) {
    var s = job.stock || {};
    if (s.shape === 'square') return [s.width / 2, s.width / 2];
    if (s.shape === 'rect') return [s.width / 2, s.height / 2];
    return null;
  }
  function stockMaxRadius(job) {
    var h = stockHalf(job);
    if (h) return Math.hypot(h[0], h[1]);
    return job.stock && Number(job.stock.dia) > 0 ? job.stock.dia / 2 : job.stock_radius;
  }
  // Distance from the axis to the stock surface straight under the tool at angle A
  function stockRadiusAt(job, aDeg) {
    var h = stockHalf(job);
    if (!h) return stockMaxRadius(job);
    var t = aDeg * job.a_sign * Math.PI / 180, sy = Math.abs(Math.sin(t)), cz = Math.abs(Math.cos(t));
    return Math.min(sy > 1e-9 ? h[0] / sy : Infinity, cz > 1e-9 ? h[1] / cz : Infinity);
  }
  // Fills in derived values; call before planning
  function prepareJob(job) {
    if (!job.stock) job.stock = { shape: 'round', dia: 2 * job.stock_radius, width: 2 * job.stock_radius, height: 2 * job.stock_radius };
    job.stock_radius = stockMaxRadius(job);
    syncPct(job);
    return job;
  }
  // Stepovers can be typed as a length or as a % of the tool's diameter. Typed as a %
  // (`<key>_pct` set), it stays that % of whatever tool is picked: the length follows it.
  var PCT_FIELDS = [['corners', 'stepover'], ['rough', 'pitch'], ['finish', 'pitch'], ['finish2', 'pitch'], ['index', 'stepover']];
  function pctOf(job, op, key) {
    var t = job[op] || {}, p = t[key + '_pct'];
    return p === null || p === undefined || p === '' || !isFinite(Number(p)) ? null : Number(p);
  }
  function syncPct(job) {
    PCT_FIELDS.forEach(function (f) {
      var t = job[f[0]], p = pctOf(job, f[0], f[1]);
      if (t && p !== null && Number(t.tool_dia) > 0) t[f[1]] = Math.round(p / 100 * Number(t.tool_dia) * 1e4) / 1e4;
    });
    return job;
  }

  // ---------------------------------------------------------------- mesh
  // tris: Float32Array of n*9 (x0,y0,z0, x1,y1,z1, x2,y2,z2 per triangle)

  // Which centring a model uses (older settings had a boolean `center`)
  function centreMode(model) {
    if (model && typeof model.centre === 'string') return model.centre;
    if (model && model.center === true) return 'bbox';
    if (model && model.center === false) return 'origin';
    return 'bbox';
  }

  // Settings saved before 0.7.1 gave the headstock and tailstock one width, centred on the
  // axis; now each has its own reach toward you (front, -Y) and away (back, +Y)
  function migrateRig(job, saved) {
    var sr = saved && saved.rig;
    if (!sr || !job.rig) return job;
    ['head', 'tail'].forEach(function (k) {
      var o = sr[k];
      if (o && o.width !== undefined && o.front === undefined && o.back === undefined) {
        job.rig[k].front = job.rig[k].back = num(o.width) / 2;
      }
      if (job.rig[k]) delete job.rig[k].width;
    });
    // the 3D probe's sizes as first shipped in test builds (never changed): the ones above
    var sp = sr.probe, jp = job.rig.probe;
    if (sp && jp && num(sp.probe_dia) === 25 && num(sp.probe_reach) === 30 && num(sp.ball) === 2) { jp.probe_dia = 33; jp.probe_reach = 26; }
    // "Touch the jaw at" was a height above the axis in the first test builds: now it's how
    // far below the top of the chuck body
    if (sp && jp && sp.x_height !== undefined) {
      if (num(sp.x_height) > 0 && num(sp.body) > 0 && (sp.x_below === undefined || sp.x_below === null)) jp.x_below = num(sp.body) / 2 - num(sp.x_height);
      delete jp.x_height;
    }
    return job;
  }

  // Settings saved before 0.9.0 had Indexed picking its own angles by default: listing them
  // is the default now (much faster). Someone who ticks it again keeps it (auto_chosen).
  function migrateIndex(job, saved) {
    var si = saved && saved.index;
    if (si && si.auto === true && !si.auto_chosen && job.index) job.index.auto = false;
    return job;
  }

  // Settings saved before 0.11.5 put the part itself at part_start_x; now it's where the work
  // starts (the chuck end tenon or parting neck first). The old value is moved back by that
  // lead so the part stays where it was. Needs a prepared job.
  function migrateStart(job, saved) {
    var sm = saved && saved.model;
    if (!job.model || job.model.start_incl === false) return job;
    if (sm && sm.start_incl === undefined && sm.part_start_x !== undefined && sm.part_start_x !== null && sm.part_start_x !== '' && isFinite(sm.part_start_x)) {
      job.model.part_start_x = Math.round((Number(sm.part_start_x) - chuckLead(job)) * 1e4) / 1e4;
    }
    job.model.start_incl = true;
    return job;
  }

  // How much is left on the chuck end beyond the part: the chuck end tenon's whole length.
  // 0 without one.
  function chuckLead(job) {
    return tenonExt(job, 'chuck');
  }

  // the part's scale factor (1 = as drawn)
  function scaleOf(model) {
    var s = model && Number(model.scale);
    return isFinite(s) && s > 0 ? s : 1;
  }

  // Longest side of the raw model: the usual turning axis
  function longestAxis(t) {
    var b = bounds(t), d = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
    return d[0] >= d[1] && d[0] >= d[2] ? 'x' : d[1] >= d[2] ? 'y' : 'z';
  }

  // Raw model -> machine frame at A0: turning axis on X, centred on Y0 Z0 by the chosen
  // rule, turned by `roll` about the rotary axis, chuck end at part_start_x + lead (what's
  // left on the chuck end beyond the part: chuckLead).
  function placeMesh(src, model, lead) {
    model = model || {};
    var n = src.length / 9;
    var out = new Float32Array(src.length);
    var axis = model.axis || 'x', sc = scaleOf(model);
    var i, k, x, y, z, nx, ny, nz;
    // cyclic permutation keeps the mesh right-handed; scaled about the model's origin
    for (i = 0; i < n * 3; i++) {
      x = src[i * 3] * sc; y = src[i * 3 + 1] * sc; z = src[i * 3 + 2] * sc;
      if (axis === 'y') { nx = y; ny = z; nz = x; }
      else if (axis === 'z') { nx = z; ny = x; nz = y; }
      else { nx = x; ny = y; nz = z; }
      if (model.flip) { nx = -nx; ny = -ny; }   // 180 deg about Z
      out[i * 3] = nx; out[i * 3 + 1] = ny; out[i * 3 + 2] = nz;
    }
    var b = bounds(out);
    var dy = 0, dz = 0, mode = centreMode(model);
    if (mode === 'bbox') { dy = -(b.min[1] + b.max[1]) / 2; dz = -(b.min[2] + b.max[2]) / 2; }
    else if (mode === 'chuck_end' || mode === 'tail_end') {
      // centre of the cross-section within a short slice at that end
      var len = b.max[0] - b.min[0], slice = Math.max(1.0, len * 0.03);
      var lo = mode === 'chuck_end' ? b.min[0] : b.max[0] - slice, hi = mode === 'chuck_end' ? b.min[0] + slice : b.max[0];
      var ylo = Infinity, yhi = -Infinity, zlo = Infinity, zhi = -Infinity;
      for (i = 0; i < n * 3; i++) {
        x = out[i * 3];
        if (x < lo || x > hi) continue;
        y = out[i * 3 + 1]; z = out[i * 3 + 2];
        if (y < ylo) ylo = y; if (y > yhi) yhi = y; if (z < zlo) zlo = z; if (z > zhi) zhi = z;
      }
      if (isFinite(ylo)) { dy = -(ylo + yhi) / 2; dz = -(zlo + zhi) / 2; }
      else { dy = -(b.min[1] + b.max[1]) / 2; dz = -(b.min[2] + b.max[2]) / 2; }
    }
    var start = isFinite(model.part_start_x) && model.part_start_x !== null && model.part_start_x !== '' ? Number(model.part_start_x) + (Number(lead) || 0) : b.min[0];
    var dx = start - b.min[0];
    var roll = (Number(model.roll) || 0) * Math.PI / 180, c = Math.cos(roll), s = Math.sin(roll);
    var min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], rmax = 0;
    for (i = 0; i < n * 3; i++) {
      x = out[i * 3] + dx; y = out[i * 3 + 1] + dy; z = out[i * 3 + 2] + dz;
      // roll about the rotary axis, the same sense as the A axis with a_sign = +1 (+Z toward -Y)
      ny = y * c - z * s; nz = y * s + z * c;
      out[i * 3] = x; out[i * 3 + 1] = ny; out[i * 3 + 2] = nz;
      var v = [x, ny, nz];
      for (k = 0; k < 3; k++) { if (v[k] < min[k]) min[k] = v[k]; if (v[k] > max[k]) max[k] = v[k]; }
      var r = Math.hypot(ny, nz);
      if (r > rmax) rmax = r;
    }
    return { tris: out, count: n, min: min, max: max, rmax: rmax, ends: endsSurround(out, min[0], max[0]) };
  }

  // Does the part's end go all the way round the rotary axis? Only then may the tools run
  // past that end: if the end sits off to one side, a tool past it would drop down beside
  // the part and cut through the stock that holds it.
  function endsSurround(t, lo, hi) {
    var slab = Math.max(0.5, (hi - lo) * 0.01);
    function surrounds(a, b) {
      var ang = [], centre = false;
      for (var i = 0; i < t.length; i += 3) {
        var x = t[i];
        if (x < a - 1e-4 || x > b + 1e-4) continue;   // kept as 32-bit floats: one right on the end can sit a hair outside the bounds
        var r = Math.hypot(t[i + 1], t[i + 2]);
        if (r < 0.05) { centre = true; continue; }
        ang.push(Math.atan2(t[i + 1], t[i + 2]));
      }
      if (ang.length < 3) return false;
      ang.sort(function (p, q) { return p - q; });
      var gap = ang[0] + 2 * Math.PI - ang[ang.length - 1];
      for (var k = 1; k < ang.length; k++) gap = Math.max(gap, ang[k] - ang[k - 1]);
      return gap < 170 * Math.PI / 180 || (centre && gap < Math.PI);
    }
    return { lo: surrounds(lo, lo + slab), hi: surrounds(hi - slab, hi) };
  }

  function bounds(t) {
    var min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (var i = 0; i < t.length; i += 3) {
      for (var k = 0; k < 3; k++) {
        var v = t[i + k];
        if (v < min[k]) min[k] = v;
        if (v > max[k]) max[k] = v;
      }
    }
    return { min: min, max: max };
  }

  // Parse binary or ASCII STL into Float32Array n*9
  function parseSTL(buffer) {
    var bytes = new Uint8Array(buffer);
    var dv = new DataView(buffer);
    if (bytes.length >= 84) {
      var n = dv.getUint32(80, true);
      if (84 + n * 50 === bytes.length) {
        var t = new Float32Array(n * 9);
        for (var i = 0; i < n; i++) {
          var o = 84 + i * 50 + 12;
          for (var k = 0; k < 9; k++) t[i * 9 + k] = dv.getFloat32(o + 4 * k, true);
        }
        return t;
      }
    }
    var text = new TextDecoder().decode(bytes);
    var re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g, m, vals = [];
    while ((m = re.exec(text))) vals.push(+m[1], +m[2], +m[3]);
    if (!vals.length || vals.length % 9) throw new Error('Not a readable STL file');
    return new Float32Array(vals);
  }

  // occt-import-js result -> { tris: Float32Array n*9, solids, skipped }
  // Bodies that enclose no volume (construction surfaces, stray sheets) are left out:
  // the cutter would otherwise ride over them.
  function trisFromOcct(result) {
    if (!result || !result.success) throw new Error('STEP import failed');
    var keep = [], skipped = 0, total = 0;
    result.meshes.forEach(function (m) {
      var p = m.attributes.position.array, idx = m.index.array, vol = 0;
      var lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (var i = 0; i < idx.length; i += 3) {
        var a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
        vol += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
      }
      for (var v = 0; v < p.length; v += 3) for (var k = 0; k < 3; k++) { if (p[v + k] < lo[k]) lo[k] = p[v + k]; if (p[v + k] > hi[k]) hi[k] = p[v + k]; }
      var box = Math.max(1e-9, (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]), (hi[0] - lo[0]) * (hi[1] - lo[1]), (hi[1] - lo[1]) * (hi[2] - lo[2]), (hi[0] - lo[0]) * (hi[2] - lo[2]));
      if (idx.length && Math.abs(vol) > 1e-4 * box) { keep.push(m); total += idx.length / 3; } else skipped++;
    });
    if (!total) throw new Error('This STEP file has no solid body. Export the part as a solid (AP214 or AP242).');
    var out = new Float32Array(total * 9), o = 0;
    keep.forEach(function (m) {
      var p = m.attributes.position.array, idx = m.index.array;
      for (var i = 0; i < idx.length; i++) {
        var v = idx[i] * 3;
        out[o++] = p[v]; out[o++] = p[v + 1]; out[o++] = p[v + 2];
      }
    });
    return { tris: out, solids: keep.length, skipped: skipped };
  }

  // ---------------------------------------------------------------- tenons
  // A tenon is a solid cylinder on the rotary axis. It runs from `depth` inside the part's
  // end out past the end as far as any cutter reaches, so nothing cuts it (Parting's neck
  // aside, which is cut through it beside the part on purpose). It is added to the part
  // the drop-cutter sees, so every operation treats it like part of the model.
  function tenonReach(job) {
    var r = 0, ext = 5;
    if (cornersActive(job)) r = Math.max(r, job.corners.tool_dia / 2);
    if (job.rough && job.rough.enabled) r = Math.max(r, job.rough.tool_dia / 2);
    ['finish', 'finish2', 'index'].forEach(function (op) {
      if (!job[op] || !job[op].enabled) return;
      var c = cutterOf(job, op);
      r = Math.max(r, c.maxR);
      if (c.shape === 'taper') ext = Math.max(ext, taperReach(c) + 1);   // roughing clears this far past the end for the cone
    });
    return Math.max(ext, 2 * r + 1);
  }

  // ---------------------------------------------------------------- cutter shapes
  // Finishing and Indexed take a ball, a flat end mill or a tapered ball: a ball tip (tool_dia)
  // on a cone that widens at taper_deg per side up to the shank. maxR is how far the tool
  // reaches sideways anywhere up its length: what keep-outs and clearances use.
  function cutterOf(job, op) {
    var t = job[op] || {}, tip = Number(t.tool_dia) / 2;
    var ballish = op === 'finish' || op === 'finish2' || op === 'index';
    if (ballish && t.shape === 'taper' && Number(t.taper_deg) > 0 && Number(t.shank_dia) / 2 > tip + 1e-6) {
      return { shape: 'taper', tipR: tip, maxR: Number(t.shank_dia) / 2, taper: Number(t.taper_deg) * Math.PI / 180 };
    }
    if (op === 'thread' && Number(t.tip_angle) > 0) return { shape: 'vee', tipR: Math.max(0, Number(t.tip_dia) || 0) / 2, maxR: tip, taper: Number(t.tip_angle) / 2 * Math.PI / 180 };
    return { shape: ballish && t.shape !== 'flat' ? 'ball' : 'flat', tipR: tip, maxR: tip, taper: 0 };
  }
  // how far past the end of the part a tapered tool can reach: the tip runs half its radius
  // past the end, the cone can stick out to the shank's radius beyond that
  function taperReach(c) { return 0.5 * c.tipR + c.maxR; }
  function taperOps(job) {
    return ['finish', 'finish2', 'index'].filter(function (op) { return job[op] && job[op].enabled && cutterOf(job, op).shape === 'taper'; });
  }
  // Height of the tool's surface above its tip at a given distance from its axis (Infinity past the shank)
  function profileZ(c, rad) {
    if (rad > c.maxR + 1e-9) return Infinity;
    if (c.shape === 'flat') return 0;
    if (c.shape === 'vee') return rad <= c.tipR ? 0 : (rad - c.tipR) / Math.tan(c.taper);
    if (c.shape !== 'taper') return rad > c.tipR + 1e-9 ? Infinity : c.tipR - Math.sqrt(Math.max(0, c.tipR * c.tipR - rad * rad));
    var rc = c.tipR * Math.cos(c.taper), zc = c.tipR - Math.sqrt(Math.max(0, c.tipR * c.tipR - rc * rc));
    return rad <= rc ? c.tipR - Math.sqrt(Math.max(0, c.tipR * c.tipR - rad * rad)) : zc + (rad - rc) / Math.tan(c.taper);
  }
  // ---------------------------------------------------------------- drawn shapes
  // A turned shape drawn in Rotary CAM instead of opened from a file (job.shape): an outline
  // from the chuck end of the part to the other, as points { x, r, s }. Through a smooth point
  // the outline curves; at a sharp one it turns a corner; between two sharp ones it's a straight
  // line (two at the same x make a square shoulder). Turned round the rotary axis the outline is
  // the part: a mesh like any other, so everything after it works as it does for a file.
  //   The outline never folds back over itself: a cutter coming straight down at the axis
  // couldn't reach under an overhang.
  var SHAPE_SEG = 96;          // sides round the axis (a multiple of 4: as wide in Y as in Z)
  // shapes to start from, [x, r, smooth], in inches for an inch job and 25 mm steps for a metric one
  var SHAPE_PRESETS = [
    { id: 'dowel', name: 'Dowel', pts: [[0, 0.5, 0], [6, 0.5, 0]] },
    { id: 'taper', name: 'Taper', pts: [[0, 0.75, 0], [6, 0.375, 0]] },
    // a French rolling pin: no handles, straight in the middle, a long easy taper to each end (20 x 1 3/4 in). A point's fourth is
    // its handles, [in x, in r, out x, out r]: here they keep the middle straight
    { id: 'pin', name: 'French rolling pin', pts: [[0, 0.42, 0], [0.12, 0.5, 0], [7, 0.875, 1, [-2.4, 0, 1, 0]], [13, 0.875, 1, [-1, 0, 2.4, 0]], [19.88, 0.5, 0], [20, 0.42, 0]] },
    // a bat: the barrel at the chuck, 33 x 2 1/2 in, a 15/16 in handle and its knob
    { id: 'bat', name: 'Baseball bat', pts: [[0, 0.8, 0], [0.4, 1.15, 1], [1.3, 1.25, 1], [9, 1.22, 1], [17, 0.86, 1], [24.5, 0.5, 1], [30.5, 0.47, 1], [32, 0.62, 1], [32.55, 0.98, 1], [32.85, 0.9, 1], [33, 0.6, 0]] },
    // a carver's mallet, turned in one piece: the head at the chuck, narrower toward the handle
    { id: 'mallet', name: 'Woodworking mallet', pts: [[0, 1.3, 0], [0.2, 1.5, 0], [4.6, 1.28, 0], [4.85, 1.05, 0], [5.3, 0.62, 1], [6.3, 0.5, 1], [8.2, 0.62, 1], [9.7, 0.52, 1], [10.3, 0.62, 1], [10.6, 0.45, 0]] },
    // plain ones, at the size they're made: a shoulder, one swell, and a long straight taper (the spindle and the candle stick are Stefan's)
    { id: 'spindle', name: 'Spindle', pts: [[0, 0.8, 0], [2.4, 0.8, 0], [2.4, 0.6, 0], [5.125, 0.9, 1], [6.625, 0.6, 1], [24, 0.3, 0]] },
    { id: 'candle', name: 'Candle stick', pts: [[0, 0.95, 0], [0.525, 0.95, 0], [0.9, 0.55, 1], [4.5, 0.25, 1], [9, 0.4375, 0]] },
    { id: 'vase', name: 'Vase', pts: [[0, 0.5, 0], [0.5, 0.8, 1], [1.5, 0.95, 1], [3, 0.6, 1], [4.6, 0.32, 1], [5.5, 0.38, 1], [6, 0.6, 0]] },
    // a chess pawn, its base at the chuck: two rings, a waisted stem, a collar, and a ball for a head (0.28 in radius about x 1.72).
    // Tournament proportions: 2 in tall, its base 47% of that across (they run 40% to 50%); the stem a little stouter than most, to carve well
    { id: 'pawn', name: 'Pawn', pts: [[0, 0.44, 0], [0.07, 0.47, 1], [0.17, 0.42, 0], [0.27, 0.465, 1], [0.43, 0.4, 1], [0.63, 0.3, 1], [0.93, 0.215, 1], [1.25, 0.195, 1], [1.34, 0.2, 0], [1.39, 0.29, 1], [1.44, 0.195, 0],
      [1.52, 0.195, 0], [1.58, 0.24, 1], [1.72, 0.28, 1], [1.86, 0.24, 1], [1.96, 0.145, 1], [2, 0, 0]] },
    // the ones that aren't round all along: `secs`, their sizes in the same units
    { id: 'leg', name: 'Table leg', pts: [[0, 0.875, 0], [5, 0.875, 0], [5, 0.66, 0], [8, 0.86, 1], [10, 0.68, 1], [28, 0.42, 0]],
      secs: [{ kind: 'poly', n: 4, x0: 0, x1: 5 }] },
    { id: 'barley', name: 'Barley twist', pts: [[0, 0.7, 0], [2.5, 0.7, 0], [2.5, 0.62, 0], [15.5, 0.62, 0], [15.5, 0.7, 0], [18, 0.7, 0]],
      secs: [{ kind: 'poly', n: 4, x0: 0, x1: 2.5 }, { kind: 'wave', n: 2, x0: 2.5, x1: 15.5, depth: 0.24, turns: 4, fade: 0.4 }, { kind: 'poly', n: 4, x0: 15.5, x1: null }] },
    { id: 'column', name: 'Fluted column', pts: [[0, 0.85, 0], [0.3, 0.85, 0], [0.3, 0.7, 0], [5.7, 0.6, 0], [5.7, 0.78, 0], [6, 0.78, 0]],
      secs: [{ kind: 'flute', n: 10, x0: 0.6, x1: 5.4, depth: 0.06, width: 75, ends: 'round' }] },
    { id: 'oval', name: 'Oval handle', pts: [[0, 0.5, 0], [0.5, 0.64, 1], [2, 0.52, 1], [4, 0.66, 1], [5.5, 0.55, 1], [6, 0.42, 0]],
      secs: [{ kind: 'oval', x0: 0, x1: null, flat: 70 }] }
  ];
  function shapePreset(id, units) {
    var p = SHAPE_PRESETS.filter(function (q) { return q.id === id; })[0] || SHAPE_PRESETS[0], k = units === 'in' ? 25.4 : 25;
    return { id: p.id, name: p.name, pts: p.pts.map(function (a) {
      var o = { x: a[0] * k, r: a[1] * k, s: !!a[2] }, h = a[3];
      if (h) o.h = { in: [h[0] * k, h[1] * k], out: [h[2] * k, h[3] * k], split: false };
      return o;
    }),
      secs: secFix(secScale(clone(p.secs || []), k, k), p.pts[p.pts.length - 1][0] * k) };
  }
  // the points as the outline needs them: numbers, from x = 0, never going back along the part.
  // A point may carry handles (`h`): where the curve's two control points are from the point,
  // `in` on its chuck side (never forward) and `out` on its tailstock side (never back), and
  // `split` when the two aren't kept in one line.
  function shapeFix(pts) {
    var rnd = function (v) { return Math.round(v * 1e6) / 1e6; };
    var vec = function (v, sign) { return Array.isArray(v) && isFinite(Number(v[0])) && isFinite(Number(v[1])) ? [rnd(sign * Math.max(0, sign * Number(v[0]))), rnd(Number(v[1]))] : [0, 0]; };
    var out = (Array.isArray(pts) ? pts : []).filter(function (p) { return p && isFinite(Number(p.x)) && isFinite(Number(p.r)); })
      .map(function (p) {
        var o = { x: Number(p.x), r: Math.max(0, Number(p.r)), s: !!p.s };
        if (p.h && typeof p.h === 'object') o.h = { in: vec(p.h.in, -1), out: vec(p.h.out, 1), split: !!p.h.split };
        return o;
      });
    if (out.length < 2) return shapePreset('dowel').pts;
    // (to a millionth of a mm: 27.5 stays 27.5 through inches and back, and two points at the same x stay there)
    var x0 = out[0].x;
    out.forEach(function (p, i) { p.x = i ? Math.max(out[i - 1].x, rnd(p.x - x0)) : 0; p.r = rnd(p.r); });
    if (!(out[out.length - 1].x > 0.01)) out[out.length - 1].x = 1;
    return out;
  }
  // the outline as a line of [x, r]: each stretch a curve whose handles follow the points on
  // either side of a smooth point (none at a sharp one), kept from running back along x
  // which way the outline heads through a smooth point: from the point before to the one after
  function shapeDir(P, j) { var a = P[Math.max(0, j - 1)], b = P[Math.min(P.length - 1, j + 1)], dx = b.x - a.x, dr = b.r - a.r, m = Math.hypot(dx, dr) || 1; return [dx / m, dr / m]; }
  // The handles a point has, or the ones that leave the outline as it is when it's given some:
  // a smooth point's are in line, a third of the way to each neighbour; a sharp corner's lie
  // along the lines to its neighbours (two straight sides stay straight).
  function shapeHandles(pts, i) {
    var P = shapeFix(pts), n = P.length, p = P[i];
    if (!p) return null;
    if (p.h) return p.h;
    var a = P[Math.max(0, i - 1)], b = P[Math.min(n - 1, i + 1)], rnd = function (v) { return Math.round(v * 1e6) / 1e6; };
    if (!p.s) return { in: [rnd((a.x - p.x) / 3), rnd((a.r - p.r) / 3)], out: [rnd((b.x - p.x) / 3), rnd((b.r - p.r) / 3)], split: true };
    var d = shapeDir(P, i), hi = Math.hypot(p.x - a.x, p.r - a.r) / 3, ho = Math.hypot(b.x - p.x, b.r - p.r) / 3;
    return { in: [rnd(-d[0] * hi), rnd(-d[1] * hi)], out: [rnd(d[0] * ho), rnd(d[1] * ho)], split: false };
  }
  // the two control points of the stretch from point i to the next, where the outline has them
  // (never back along the part, whatever the handles say)
  function ctrlOf(P, i) {
    var a = P[i], b = P[i + 1], h = Math.hypot(b.x - a.x, b.r - a.r) / 3, c1 = [a.x, a.r], c2 = [b.x, b.r], d;
    var cl = function (v, lo, hi) { return Math.max(lo, Math.min(hi, v)); };
    if (a.h) c1 = [a.x + a.h.out[0], a.r + a.h.out[1]];
    else if (a.s) { d = shapeDir(P, i); c1 = [a.x + d[0] * h, a.r + d[1] * h]; }
    if (b.h) c2 = [b.x + b.h.in[0], b.r + b.h.in[1]];
    else if (b.s) { d = shapeDir(P, i + 1); c2 = [b.x - d[0] * h, b.r - d[1] * h]; }
    c1[0] = cl(c1[0], a.x, b.x); c2[0] = cl(c2[0], c1[0], b.x);
    return [c1, c2];
  }
  function shapeCtrl(pts, i) { var P = shapeFix(pts); return i >= 0 && i < P.length - 1 ? ctrlOf(P, i) : null; }
  function shapePoly(pts, steps) {
    var P = shapeFix(pts), n = P.length, poly = [[P[0].x, P[0].r]], i, q;
    steps = steps || 16;
    for (i = 0; i < n - 1; i++) {
      var a = P[i], b = P[i + 1], cc = ctrlOf(P, i), c1 = cc[0], c2 = cc[1];
      var st = a.s || b.s || a.h || b.h ? steps : 1;
      for (q = 1; q <= st; q++) {
        var t = q / st, u = 1 - t;
        var px = u * u * u * a.x + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * b.x;
        var pr = Math.max(0, u * u * u * a.r + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * b.r);
        var last = poly[poly.length - 1];
        if (Math.abs(px - last[0]) > 1e-9 || Math.abs(pr - last[1]) > 1e-9) poly.push([px, pr]);
      }
    }
    return poly;
  }
  // ---- cross-sections
  // The outline turned round the axis makes something round. A stretch of it (job.shape.secs) can
  // have another cross-section, twisted along its length if it likes: { kind, x0, x1 (from the
  // part's chuck end, mm; x1 null: to the end), n (sides, or how many round), turns (over the
  // stretch; more than 0 turns like an ordinary right-hand screw), at (deg it starts turned by),
  // fade (mm over which it comes in from round, where it doesn't start at the part's end) } and
  //   poly:  flat sides, the outline half the size across the flats (a square as wide as the outline
  //          is thick); `round`: the corners' radius
  //   oval:  the outline is the wide way (up at A0), `flat` the other way as a % of it
  //   flute: hollows `depth` deep, `width` % of the way from one to the next, the rest left round.
  //          `ends`: 'round' (a half circle, hollowed like the end a round-nosed bit leaves, with a
  //          sharp rim), 'square' (a straight shoulder) or 'ease' (over `fade`)
  //   reed:  round strands with sharp valleys `depth` deep
  //   wave:  strands and hollows alike (twisted: a barley twist), `depth` deep
  // From the axis every direction meets the surface once, so a cutter pointing at the axis
  // reaches all of it that it isn't too fat for.
  var SEC_KINDS = {
    poly: { name: 'Flat sides', n: 4, round: 0 },
    oval: { name: 'Oval', flat: 70 },
    flute: { name: 'Flutes', n: 8, depth: 1.5, width: 70 },
    reed: { name: 'Reeds', n: 8, depth: 1.5 },
    wave: { name: 'Waves', n: 3, depth: 4 }
  };
  var SEC_ENDS = ['round', 'square', 'ease'];
  var SEC_MIN = 1;             // the shortest stretch, mm
  // the stretches as they're used: numbers in range, in order along the part, none over another
  function secFix(secs, len) {
    var no = function (v, d, lo, hi) { v = v === null || v === undefined || v === '' ? d : Number(v); return Math.max(lo, Math.min(hi, isFinite(v) ? v : d)); }, end = 0;
    return (Array.isArray(secs) ? secs : []).filter(function (q) { return q && SEC_KINDS[q.kind]; }).map(function (q) {
      var K = SEC_KINDS[q.kind], o = { kind: q.kind, x0: no(q.x0, 0, 0, 1e5), x1: q.x1 === null || q.x1 === undefined || !isFinite(Number(q.x1)) ? null : Number(q.x1) };
      if (K.n) o.n = Math.round(no(q.n, K.n, q.kind === 'poly' ? 3 : 2, 48));
      if (K.round !== undefined) o.round = no(q.round, 0, 0, 1e4);
      if (K.flat) o.flat = no(q.flat, K.flat, 20, 100);
      if (K.depth) o.depth = no(q.depth, K.depth, 0, 1e4);
      if (K.width) o.width = no(q.width, K.width, 10, 100);
      o.turns = no(q.turns, 0, -100, 100); o.at = no(q.at, 0, -360, 360); o.fade = no(q.fade, 0, 0, 1e4);
      // (shapes saved before there was a choice: as they were)
      if (q.kind === 'flute') o.ends = SEC_ENDS.indexOf(q.ends) >= 0 ? q.ends : o.fade > 0 ? 'ease' : 'square';
      return o;
    }).sort(function (a, b) { return a.x0 - b.x0; }).filter(function (o) {
      o.x0 = Math.max(o.x0, end);
      if (o.x1 !== null && o.x1 >= len - 1e-6) o.x1 = null;
      if ((o.x1 === null ? len : o.x1) - o.x0 < SEC_MIN - 1e-6) return false;
      end = o.x1 === null ? len : o.x1;
      return true;
    });
  }
  // stretched along the part by fx and out from the axis by fr
  function secScale(secs, fx, fr) {
    (secs || []).forEach(function (o) {
      o.x0 *= fx; if (o.x1 !== null && o.x1 !== undefined) o.x1 *= fx;
      if (o.fade) o.fade *= fx;
      if (o.depth) o.depth *= fr;
      if (o.round) o.round *= fr;
    });
    return secs;
  }
  // end for end, with the shape: a twist keeps its hand, and starts where it used to stop
  function secFlip(secs, len) {
    return secFix(secFix(secs, len).map(function (o) {
      var a = o.x1 === null ? 0 : len - o.x1, b = o.x0 > 0 ? len - o.x0 : null, per = 360 / (o.kind === 'oval' ? 2 : o.n), t = -(o.at + 360 * o.turns);
      t -= per * Math.round(t / per);
      return Object.assign({}, o, { x0: a, x1: b, at: Math.abs(t) < 1e-9 ? 0 : t });
    }), len);
  }
  // How long a flute's round ends are: half as long as the flute is wide there, so they're half
  // circles. Worked out once for a list from secFix (`o.el`), with the outline's distance from the
  // axis at x (`at`).
  function secEnds(fix, len, at) {
    fix.forEach(function (o) {
      if (o.ends !== 'round') return;
      var x1 = o.x1 === null ? len : o.x1, h = (x1 - o.x0) / 2, a = Math.PI / o.n * o.width / 100;
      o.el = [o.x0, x1].map(function (x, e) {
        var l = Math.min(h, at(x + (e ? -1e-4 : 1e-4)) * a);
        return Math.max(1e-3, Math.min(h, at(x + (e ? -l : l)) * a));
      });
    });
    return fix;
  }
  function polyAt(poly) {
    return function (x) {
      for (var i = 0; i < poly.length - 1; i++) if (x <= poly[i + 1][0] && poly[i + 1][0] > poly[i][0]) return poly[i][1] + (poly[i + 1][1] - poly[i][1]) * Math.max(0, x - poly[i][0]) / (poly[i + 1][0] - poly[i][0]);
      return poly[poly.length - 1][1];
    };
  }
  // how much of it there is at x: 0 round, 1 all of it. In a flute's round end that's the square
  // of how wide the hollow is there
  function secFade(o, x, len) {
    if (o.ends === 'square') return 1;
    if (o.ends === 'round') {
      var t = 0, X1 = o.x1 === null ? len : o.x1;
      if (!o.el) return 1;
      if (o.x0 > 1e-6) t = Math.max(t, 1 - (x - o.x0) / o.el[0]);
      if (X1 < len - 1e-6) t = Math.max(t, 1 - (X1 - x) / o.el[1]);
      return Math.max(0, 1 - Math.min(1, t) * Math.min(1, t));
    }
    var x1 = o.x1 === null ? len : o.x1, f = Math.min(o.fade || 0, (x1 - o.x0) / 2), w = 1;
    if (!(f > 1e-6)) return 1;
    if (o.x0 > 1e-6) w = Math.min(w, (x - o.x0) / f);
    if (x1 < len - 1e-6) w = Math.min(w, (x1 - x) / f);
    w = Math.max(0, Math.min(1, w));
    return w * w * (3 - 2 * w);
  }
  function secTurn(o, x, len) { var x1 = o.x1 === null ? len : o.x1; return (o.at + 360 * o.turns * (x - o.x0) / (x1 - o.x0)) * Math.PI / 180; }   // radians
  // how far the surface is from the axis where the outline is R from it, `p` radians round from its
  // top (before any twist), `w` of the way from round
  function secR(o, R, p, w) {
    var r = R, d = Math.min(o.depth || 0, 0.8 * R), m = 2 * Math.PI / (o.n || 1), q = p - m * Math.round(p / m), b, D, e;
    if (!(R > 0)) return 0;
    if (o.kind === 'poly') {
      var c = Math.min(o.round, R);
      if (Math.abs(Math.tan(q)) * R <= (R - c) * Math.tan(m / 2) + 1e-12) r = R / Math.cos(q);
      else { D = (R - c) / Math.cos(m / 2); e = m / 2 - Math.abs(q); r = D * Math.cos(e) + Math.sqrt(Math.max(0, c * c - D * D * Math.sin(e) * Math.sin(e))); }
    } else if (o.kind === 'oval') { b = R * o.flat / 100; r = R * b / Math.hypot(b * Math.cos(p), R * Math.sin(p)); }
    else if (o.ends === 'round') {
      // a round-nosed bit's hollow: the same arc along it and across it, down to the rim
      var W = R * m / 2 * o.width / 100, e2 = (m / 2 - Math.abs(q)) / (m / 2 * o.width / 100);
      e2 = e2 * e2 + 1 - w;
      if (!(e2 < 1) || !(d > 0)) return R;
      if (d >= W) return R - d * Math.sqrt(1 - e2);
      D = (W * W + d * d) / (2 * d);
      return R - (Math.sqrt(D * D - W * W * e2) - (D - d));
    } else if (o.kind === 'flute') { e = (m / 2 - Math.abs(q)) / (m / 2 * o.width / 100); r = R - d * Math.max(0, 1 - e * e); }
    else if (o.kind === 'reed') { e = q / (m / 2); r = R - d * e * e; }
    else r = R - d * (1 - Math.cos(o.n * q)) / 2;
    return R + (r - R) * w;
  }
  // the nearest the surface comes to the axis there
  function secLow(o, R, w) { return o.ends === 'round' ? secR(o, R, Math.PI / o.n, w) : o.kind === 'poly' ? R : R + ((o.kind === 'oval' ? R * o.flat / 100 : R - Math.min(o.depth, 0.8 * R)) - R) * w; }
  function secAt(secs, x, len) { return secs.filter(function (o) { return x >= o.x0 && x <= (o.x1 === null ? len : o.x1); })[0] || null; }
  // The shape as rings of points round the axis: { seg, rings: [{ x, R, sec, t (turned by, radians),
  // r (from the axis, at t + a quarter turn + k / seg of a turn) }] }. The points follow a twist, so
  // a corner runs along one row of them. Along flutes with round ends they're spaced to have a row
  // on each rim, all the way round the ends: `p` has their angles, in place of k / seg of a turn.
  var END_STEPS = 14;
  function rimAngles(o, seg, w) {
    var nc = seg / o.n, half = nc / 2, h, land, p = new Float64Array(seg), wd = o.width / 100 * Math.sqrt(w), k, j;
    if (half !== Math.round(half) || half < 4) return null;
    h = Math.round(half * 0.6); land = half - h;           // rows across half a hollow, and half the strip beside it
    for (k = 0; k < seg; k++) {
      j = k % nc;
      var jj = j <= half ? j : nc - j, u = jj <= land ? jj / land * (1 - wd) : 1 - wd * (half - jj) / h;
      p[k] = (Math.floor(k / nc) + (j <= half ? u / 2 : 1 - u / 2)) * 2 * Math.PI / o.n;
    }
    return p;
  }
  function shapeRings(pts, secs, poly) {
    poly = poly || shapePoly(pts);
    var len = poly[poly.length - 1][0], fix = secFix(secs, len), cuts = [], seg = 4, most = 0, i, k;
    var gcd = function (a, b) { return b ? gcd(b, a % b) : a; };
    secEnds(fix, len, polyAt(poly));
    fix.forEach(function (o) {
      var x1 = o.x1 === null ? len : o.x1, f = o.ends && o.ends !== 'ease' ? 0 : Math.min(o.fade, (x1 - o.x0) / 2);
      cuts.push(o.x0, x1);
      if (o.ends === 'round') {
        for (k = 1; k <= END_STEPS; k++) {
          var c = 1 - Math.cos(Math.PI / 2 * k / END_STEPS);
          if (o.x0 > 1e-6) cuts.push(o.x0 + c * o.el[0]);
          if (x1 < len - 1e-6) cuts.push(x1 - c * o.el[1]);
        }
        most = Math.max(most, 2 * o.n);
      }
      if (f > 1e-6) cuts.push(o.x0 + f, x1 - f);
      if (o.n) { seg = seg / gcd(seg, 2 * o.n) * 2 * o.n; most = Math.max(most, o.n); }
    });
    cuts.sort(function (a, b) { return a - b; });
    var want = Math.max(240, 16 * most);
    seg = seg > 960 ? 960 : seg * Math.ceil(want / seg);
    var rings = [], turn = 0;
    var put = function (x, R, o) {
      var l = rings[rings.length - 1];
      if (l && l.sec === o && Math.abs(l.x - x) < 1e-9 && Math.abs(l.R - R) < 1e-9) return;
      var w = o ? secFade(o, x, len) : 0, r = new Float64Array(seg), k;
      if (o) turn = secTurn(o, x, len);
      var p = o && o.ends === 'round' ? rimAngles(o, seg, w) : null;
      for (k = 0; k < seg; k++) r[k] = o ? secR(o, R, p ? p[k] : 2 * Math.PI * k / seg, w) : R;
      rings.push({ x: x, R: R, sec: o, t: turn, r: r, p: p });
    };
    for (i = 0; i < poly.length - 1; i++) {
      var a = poly[i], b = poly[i + 1], dx = b[0] - a[0];
      if (!(dx > 1e-9)) continue;                          // a square shoulder: the rings either side of it make it
      var stops = [a[0]].concat(cuts.filter(function (c, j) { return c > a[0] + 1e-7 && c < b[0] - 1e-7 && (!j || c - cuts[j - 1] > 1e-7); }), [b[0]]);
      for (k = 0; k < stops.length - 1; k++) {
        var u0 = stops[k], u1 = stops[k + 1], mid = (u0 + u1) / 2, o = secAt(fix, mid, len), m = 1, q;
        if (o) {
          var ol = (o.x1 === null ? len : o.x1) - o.x0, fw = secFade(o, mid, len);
          m = Math.max(1, Math.ceil(Math.abs(o.turns) * 72 * (u1 - u0) / ol - 1e-9));                             // 5 degrees of twist
          if (fw < 1 && o.ends !== 'round') m = Math.max(m, Math.ceil(12 * (u1 - u0) / Math.min(o.fade, ol / 2) - 1e-9));               // coming in from round
          if (Math.abs(b[1] - a[1]) > 1e-6) m = Math.max(m, Math.ceil((u1 - u0) / 3));                            // depths and corners don't grow with the outline
        }
        for (q = 0; q <= m; q++) { var x = q === m ? u1 : u0 + (u1 - u0) * q / m; put(x, a[1] + (b[1] - a[1]) * (x - a[0]) / dx, o); }
      }
    }
    // where round-ended flutes start from the round part, their first ring stands in for the round one
    rings = rings.filter(function (g, i) {
      return g.sec || ![rings[i - 1], rings[i + 1]].some(function (q) { return q && q.p && Math.abs(q.x - g.x) < 1e-9 && Math.abs(q.R - g.R) < 1e-9 && secFade(q.sec, q.x, len) < 1e-9; });
    });
    return { seg: seg, rings: rings, len: len, secs: fix };
  }
  function ringTris(S) {
    var out = [], seg = S.seg, st = 2 * Math.PI / seg, i, k;
    var pt = function (g, k) { k = ((k % seg) + seg) % seg; var a = Math.PI / 2 + g.t + (g.p ? g.p[k] : k * st), r = g.r[k]; return [g.x, r * Math.cos(a), r * Math.sin(a)]; };
    var same = function (a, b) { return Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(a[2] - b[2]) < 1e-6; };
    var tri = function (a, b, c) { if (!same(a, b) && !same(b, c) && !same(a, c)) out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); };
    // two rings with their points at different angles: joined to whichever comes next
    var ang = function (g, k) { return g.t + (g.p ? g.p[((k % seg) + seg) % seg] + 2 * Math.PI * Math.floor(k / seg) : k * st); };
    var zip = function (a, b) {
      var i = 0, j = 0, j0 = 0, i1 = seg, a0 = ang(a, 0);
      while (ang(b, j0) > a0) j0--;
      while (ang(b, j0 + 1) <= a0) j0++;
      j = j0;
      while (i < i1 || j < j0 + seg) {
        if (j >= j0 + seg || (i < i1 && ang(a, i + 1) <= ang(b, j + 1))) { tri(pt(a, i), pt(a, i + 1), pt(b, j)); i++; }
        else { tri(pt(b, j), pt(a, i), pt(b, j + 1)); j++; }
      }
    };
    var g0 = S.rings[0], g1 = S.rings[S.rings.length - 1];
    for (k = 0; k < seg; k++) { tri([g0.x, 0, 0], pt(g0, k + 1), pt(g0, k)); tri([g1.x, 0, 0], pt(g1, k), pt(g1, k + 1)); }
    for (i = 0; i < S.rings.length - 1; i++) {
      var a = S.rings[i], b = S.rings[i + 1];
      if (!a.p !== !b.p) { zip(a, b); continue; }
      var sh = a.sec === b.sec ? 0 : Math.round((a.t - b.t) / st);   // from one stretch to the next, the points nearest each other
      var a0 = pt(a, 0), b0 = pt(b, sh);
      for (k = 0; k < seg; k++) { var a1 = pt(a, k + 1), b1 = pt(b, k + 1 + sh); tri(a0, a1, b0); tri(b0, a1, b1); a0 = a1; b0 = b1; }
    }
    return new Float32Array(out);
  }
  // What the finishing cutter leaves round each stretch, where a hollow is narrower than it is:
  // { i (which stretch), left (mm proud of the surface, the most), x (where) } for those over `tol`.
  // Seen end on with the cutter coming straight down at the axis; a twist makes a hollow narrower
  // across than it looks from the end.
  function secReach(pts, secs, c, tol) {
    var S = shapeSample(pts), out = [];
    if (!c || !(c.maxR > 0)) return out;
    secEnds(secFix(secs, S.len), S.len, function (x) { return S.r[Math.max(0, Math.min(S.n - 1, Math.round(x / S.dx)))]; }).forEach(function (o, i) {
      if (!o.n || o.kind === 'poly') return;               // flat and bulging sides: any cutter sits on them
      var x1 = o.x1 === null ? S.len : o.x1, worst = 0, wx = 0, N = 60, m = 2 * Math.PI / o.n;
      for (var q = 0; q < 5; q++) {
        var x = o.x0 + (x1 - o.x0) * (0.1 + 0.2 * q), R = S.r[Math.min(S.n - 1, Math.round(x / S.dx))], w = secFade(o, x, S.len);
        if (!(R > 0.5) || w <= 0) continue;
        var lean = 1 / Math.hypot(1, 2 * Math.PI * o.turns * R / (x1 - o.x0)), st = m / N, span = Math.min(Math.floor(Math.PI / 2 / st), Math.ceil(Math.asin(Math.min(1, c.maxR / lean / secLow(o, R, w))) / st));
        var r = [], tip = [], h = [], k, j, d;
        for (k = 0; k < N; k++) r.push(secR(o, R, k * st, w));
        for (j = 0; j <= span; j++) h.push([Math.cos(j * st), Math.sin(j * st) * lean]);
        for (k = 0; k < N; k++) {
          var t = 0;
          for (j = -span; j <= span; j++) { d = r[((k + j) % N + N) % N]; var p = profileZ(c, d * h[Math.abs(j)][1]); if (isFinite(p)) t = Math.max(t, d * h[Math.abs(j)][0] - p); }
          tip.push(t);
        }
        for (k = 0; k < N; k++) {
          var lo = r[k], hi = R + 1e-3;
          for (var n = 0; n < 14 && hi - lo > 0.005; n++) {
            var v = (lo + hi) / 2, cut = false;
            for (j = -span; j <= span && !cut; j++) { var pz = profileZ(c, v * h[Math.abs(j)][1]); cut = isFinite(pz) && v * h[Math.abs(j)][0] > tip[((k + j) % N + N) % N] + pz + 1e-6; }
            if (cut) hi = v; else lo = v;
          }
          if (lo - r[k] > worst) { worst = lo - r[k]; wx = x; }
        }
      }
      if (worst > (tol === undefined ? 0.1 : tol)) out.push({ i: i, left: worst, x: wx });
    });
    return out;
  }
  // the outline turned round the axis (X): triangles like a file's, closed at both ends
  function shapeTris(pts, seg, secs) {
    if (secs && secs.length) { var rg = shapeRings(pts, secs); if (rg.secs.length) return ringTris(rg); }
    var poly = shapePoly(pts), out = [], k, i, EPS = 1e-6;
    seg = seg || SHAPE_SEG;
    var cs = [];
    for (k = 0; k <= seg; k++) cs.push([Math.cos(2 * Math.PI * k / seg), Math.sin(2 * Math.PI * (k % seg) / seg)]);
    cs[seg] = cs[0];
    var first = poly[0], end = poly[poly.length - 1];
    for (k = 0; k < seg; k++) {
      var c0 = cs[k][0], s0 = cs[k][1], c1 = cs[k + 1][0], s1 = cs[k + 1][1];
      if (first[1] > EPS) out.push(first[0], 0, 0, first[0], first[1] * c1, first[1] * s1, first[0], first[1] * c0, first[1] * s0);
      for (i = 0; i < poly.length - 1; i++) {
        var x0 = poly[i][0], r0 = poly[i][1], x1 = poly[i + 1][0], r1 = poly[i + 1][1];
        if (r0 > EPS) out.push(x0, r0 * c0, r0 * s0, x0, r0 * c1, r0 * s1, x1, r1 * c0, r1 * s0);
        if (r1 > EPS) out.push(x1, r1 * c0, r1 * s0, x0, r0 * c1, r0 * s1, x1, r1 * c1, r1 * s1);
      }
      if (end[1] > EPS) out.push(end[0], 0, 0, end[0], end[1] * c0, end[1] * s0, end[0], end[1] * c1, end[1] * s1);
    }
    return new Float32Array(out);
  }
  // the outline's distance from the axis at even steps along the part
  function shapeSample(pts, n) {
    var poly = shapePoly(pts), len = poly[poly.length - 1][0], j = 0, i;
    n = n || Math.max(400, Math.min(3000, Math.ceil(len / 0.1) + 1));
    var dx = len / (n - 1), r = new Float64Array(n);
    for (i = 0; i < n; i++) {
      var x = i * dx;
      while (j < poly.length - 2 && poly[j + 1][0] < x) j++;
      var a = poly[j], b = poly[j + 1], w = b[0] - a[0];
      r[i] = w > 1e-9 ? a[1] + (b[1] - a[1]) * Math.max(0, Math.min(1, (x - a[0]) / w)) : Math.max(a[1], b[1]);
    }
    return { dx: dx, r: r, len: len, n: n };
  }
  // What a cutter coming straight down at the axis makes of the outline (cutterOf's cutter):
  // `tip`: how low its tip gets at each step (it can run off either end of the part, never
  // below the axis), `cut`: the surface that leaves, `left`: the stretches where that's more
  // than `tol` proud of the outline (a curve tighter than the cutter, the inside of a square
  // corner). Also the widest and thinnest places.
  function shapeReach(pts, c, tol) {
    var S = shapeSample(pts), n = S.n, dx = S.dx, r = S.r, i, q;
    var w = c && c.maxR > 0 ? Math.floor(c.maxR / dx + 1e-9) : 0, h = [];
    for (q = -w; q <= w; q++) h.push(c ? profileZ(c, Math.abs(q) * dx) : 0);
    var tipE = new Float64Array(n + 2 * w), tip = new Float64Array(n), cut = new Float64Array(n);
    for (i = -w; i < n + w; i++) {
      var m = 0;
      for (q = -w; q <= w; q++) { var z = i + q; if (z >= 0 && z < n && isFinite(h[q + w])) m = Math.max(m, r[z] - h[q + w]); }
      tipE[i + w] = m;
      if (i >= 0 && i < n) tip[i] = m;
    }
    var left = [], cur = null, rmax = 0, xmax = 0, rmin = Infinity, xmin = 0;
    tol = tol === undefined ? 0.05 : tol;
    for (i = 0; i < n; i++) {
      var lo = Infinity;
      for (q = -w; q <= w; q++) if (isFinite(h[q + w])) lo = Math.min(lo, tipE[i + q + w] + h[q + w]);
      cut[i] = lo;
      var over = lo - r[i];
      if (over > tol) { if (!cur) { cur = { x0: i * dx, x1: i * dx, max: 0 }; left.push(cur); } cur.x1 = i * dx; cur.max = Math.max(cur.max, over); } else cur = null;
      if (r[i] > rmax) { rmax = r[i]; xmax = i * dx; }
      if (r[i] < rmin) { rmin = r[i]; xmin = i * dx; }
    }
    return { dx: dx, n: n, len: S.len, r: r, tip: tip, cut: cut, left: left, rmax: rmax, xmax: xmax, rmin: rmin, xmin: xmin };
  }

  // the shape the other way round: its chuck end at the tailstock
  function shapeFlip(pts) {
    var P = shapeFix(pts), len = P[P.length - 1].x;
    return shapeFix(P.reverse().map(function (p) {
      var o = { x: len - p.x, r: p.r, s: p.s };
      if (p.h) o.h = { in: [-p.h.out[0], p.h.out[1]], out: [-p.h.in[0], p.h.in[1]], split: p.h.split };
      return o;
    }));
  }

  // ---- a drawn shape taken from a model (Start again from › Model)
  // The model is turned about one of its own axes, and at every place along it the outline is
  // the farthest it reaches from that axis. Holes, and anything else inside, don't show in it.
  //   How round it is about an axis (`ix`: 0 x, 1 y, 2 z), 0 to 1: at places along it, the least
  // it reaches from the axis on any side against the most.
  function roundAbout(t, ix, b, c) {
    var iy = (ix + 1) % 3, iz = (ix + 2) % 3, NS = 40, NB = 36, lo = b.min[ix], len = b.max[ix] - lo;
    var st = [], bins = new Float64Array(NS * NB), i, k, s, q, sum = 0;
    for (s = 0; s < NS; s++) st.push(lo + len * (s + 0.4837) / NS);
    for (i = 0; i < t.length; i += 9) {
      var a = Math.min(t[i + ix], t[i + 3 + ix], t[i + 6 + ix]), z = Math.max(t[i + ix], t[i + 3 + ix], t[i + 6 + ix]);
      for (s = Math.max(0, Math.floor((a - lo) / len * NS - 1)); s < NS && st[s] <= z; s++) {
        if (st[s] < a) continue;
        var pt = [];
        for (k = 0; k < 3; k++) {
          var u = i + 3 * k, v = i + 3 * ((k + 1) % 3), xu = t[u + ix], xv = t[v + ix];
          if ((xu <= st[s]) === (xv <= st[s])) continue;
          var w = (st[s] - xu) / (xv - xu);
          pt.push([t[u + iy] + w * (t[v + iy] - t[u + iy]) - c[0], t[u + iz] + w * (t[v + iz] - t[u + iz]) - c[1]]);
        }
        if (pt.length < 2) continue;
        var turn = Math.abs(Math.atan2(pt[0][0] * pt[1][1] - pt[0][1] * pt[1][0], pt[0][0] * pt[1][0] + pt[0][1] * pt[1][1])), n = Math.ceil(turn / (Math.PI / NB)) + 1;
        for (q = 0; q <= n; q++) {
          var y = pt[0][0] + (pt[1][0] - pt[0][0]) * q / n, zz = pt[0][1] + (pt[1][1] - pt[0][1]) * q / n;
          var bi = s * NB + Math.min(NB - 1, Math.floor((Math.atan2(zz, y) / (2 * Math.PI) + 0.5) * NB)), r = Math.hypot(y, zz);
          if (r > bins[bi]) bins[bi] = r;
        }
      }
    }
    for (s = 0; s < NS; s++) {
      var mn = Infinity, mx = 0;
      for (k = 0; k < NB; k++) { mn = Math.min(mn, bins[s * NB + k]); mx = Math.max(mx, bins[s * NB + k]); }
      sum += mx > 0 ? mn / mx : 0;
    }
    return sum / NS;
  }
  // Where the model's centreline is about axis `ix`: the middle of its box, or its centre of mass
  // when that's as good as there (a circle of few or odd sides doesn't sit in the middle of its box).
  function centreAbout(t, ix, b) {
    var iy = (ix + 1) % 3, iz = (ix + 2) % 3, vol = 0, cy = 0, cz = 0;
    var my = (b.min[iy] + b.max[iy]) / 2, mz = (b.min[iz] + b.max[iz]) / 2, mx = b.min[ix], R = Math.max(b.max[iy] - b.min[iy], b.max[iz] - b.min[iz]) / 2;
    for (var i = 0; i < t.length; i += 9) {
      var ax = t[i + ix] - mx, ay = t[i + iy] - my, az = t[i + iz] - mz, bx = t[i + 3 + ix] - mx, by = t[i + 3 + iy] - my, bz = t[i + 3 + iz] - mz, dx = t[i + 6 + ix] - mx, dy = t[i + 6 + iy] - my, dz = t[i + 6 + iz] - mz;
      var v = (ax * (by * dz - bz * dy) - ay * (bx * dz - bz * dx) + az * (bx * dy - by * dx)) / 6;
      vol += v; cy += v * (ay + by + dy) / 4; cz += v * (az + bz + dz) / 4;
    }
    if (Math.abs(vol) > 1e-6 && Math.hypot(cy / vol, cz / vol) < 0.02 * R) { my += cy / vol; mz += cz / vol; }
    return [my, mz];
  }
  // The farthest the model reaches from its centreline all along it, as a line of [x, r] from
  // x = 0. Read where the model has corners of its triangles: there a round part is exact.
  function modelProfile(t, ix, b, c, round) {
    var iy = (ix + 1) % 3, iz = (ix + 2) % 3, lo = b.min[ix], len = b.max[ix] - lo, TOL = 0.002, i, j, k;
    var rad = function (o) { return Math.hypot(t[o + iy] - c[0], t[o + iz] - c[1]); };
    var NC = 1500, best = new Float64Array(NC).fill(-1), bx = new Float64Array(NC), xs = [0, len];
    for (i = 0; i < t.length; i += 3) {
      var x = t[i + ix] - lo, r = rad(i), ce = Math.min(NC - 1, Math.floor(x / len * NC));
      if (r > best[ce] + 1e-6) { best[ce] = r; bx[ce] = x; }
    }
    for (j = 0; j < NC; j++) if (best[j] >= 0) xs.push(bx[j]);
    // square shoulders: the faces straight across the axis
    var flat = {};
    for (i = 0; i < t.length; i += 9) {
      var x0 = t[i + ix], x1 = t[i + 3 + ix], x2 = t[i + 6 + ix];
      if (Math.max(x0, x1, x2) - Math.min(x0, x1, x2) < TOL / 2) flat[Math.round((x0 - lo) / TOL)] = x0 - lo;
    }
    Object.keys(flat).forEach(function (q) { xs.push(flat[q]); });
    // between its corners a part that isn't round can bow
    if (round < 0.95) for (j = 1; j < 400; j++) xs.push(len * j / 400);
    xs.sort(function (p, q) { return p - q; });
    var X = [xs[0]];
    xs.forEach(function (v) { if (v - X[X.length - 1] > TOL) X.push(v); });
    X[X.length - 1] = len;
    var m = X.length, L = new Float64Array(m), R = new Float64Array(m);
    for (i = 0; i < t.length; i += 9) {
      for (k = 0; k < 3; k++) {
        var u = i + 3 * k, v = i + 3 * ((k + 1) % 3), xa = t[u + ix] - lo, xb = t[v + ix] - lo;
        if (xa > xb) { var sw = u; u = v; v = sw; sw = xa; xa = xb; xb = sw; }
        if (xb - xa < TOL) continue;
        var p0 = 0, p1 = m;
        while (p0 < p1) { var md = (p0 + p1) >> 1; if (X[md] < xa - TOL) p0 = md + 1; else p1 = md; }
        for (j = p0; j < m && X[j] <= xb + TOL; j++) {
          var w = Math.max(0, Math.min(1, (X[j] - xa) / (xb - xa)));
          var h = Math.hypot(t[u + iy] + w * (t[v + iy] - t[u + iy]) - c[0], t[u + iz] + w * (t[v + iz] - t[u + iz]) - c[1]);
          if (xa < X[j] - TOL && h > L[j]) L[j] = h;
          if (xb > X[j] + TOL && h > R[j]) R[j] = h;
        }
      }
    }
    var out = [];
    for (j = 0; j < m; j++) {
      if (j === 0) out.push([X[j], R[j]]);
      else if (j === m - 1) out.push([X[j], L[j]]);
      else if (Math.abs(L[j] - R[j]) > 0.01) out.push([X[j], L[j]], [X[j], R[j]]);
      else out.push([X[j], Math.max(L[j], R[j])]);
    }
    return out;
  }
  function segDist(p, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy, w = l > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return Math.hypot(p[0] - a[0] - w * dx, p[1] - a[1] - w * dy);
  }
  // the places in a line of points that matter: the rest are within `eps` of straight between them
  // (`must`: places to keep whatever happens)
  function lineKeep(p, eps, must) {
    var keep = [0].concat(must, [p.length - 1]), todo = keep.slice(1).map(function (v, i) { return [keep[i], v]; });
    while (todo.length) {
      var s = todo.pop(), far = eps, at = -1;
      for (var i = s[0] + 1; i < s[1]; i++) { var d = segDist(p[i], p[s[0]], p[s[1]]); if (d > far) { far = d; at = i; } }
      if (at > 0) { keep.push(at); todo.push([s[0], at], [at, s[1]]); }
    }
    return keep.sort(function (a, b) { return a - b; });
  }
  // where the line is at its widest and its thinnest between one turn and the next, leaving
  // out ups and downs of less than `least`: the sizes anyone would want to type
  function linePeaks(p, least) {
    var out = [], hi = 0, lo = 0, up = 0;
    for (var i = 1; i < p.length; i++) {
      if (p[i][1] > p[hi][1]) hi = i;
      if (p[i][1] < p[lo][1]) lo = i;
      if (up >= 0 && p[hi][1] - p[i][1] > least) { if (hi > 0) out.push(hi); up = -1; lo = i; hi = i; }
      else if (up <= 0 && p[i][1] - p[lo][1] > least) { if (lo > 0) out.push(lo); up = 1; hi = i; lo = i; }
    }
    return out;
  }
  // A drawn shape's points through a line of [x, r]: as few as keep it within `tol`. A corner of
  // the line is a sharp point; between corners it's one curve, or more joined smoothly. A point
  // gets handles only where Smooth or Sharp by themselves would miss.
  function fitShape(line, tol) {
    var eps = tol / 8, peaks = linePeaks(line, 4 * tol), K = lineKeep(line, eps, peaks), n = K.length, i, q;
    var peak = K.map(function (v) { return peaks.indexOf(v) >= 0; });
    var ang = [], len = [];
    for (i = 0; i < n - 1; i++) { var a = line[K[i]], b = line[K[i + 1]]; ang.push(Math.atan2(b[1] - a[1], b[0] - a[0])); len.push(Math.hypot(b[0] - a[0], b[1] - a[1])); }
    var turn = K.map(function (_, j) { return j && j < n - 1 ? ang[j] - ang[j - 1] : 0; });
    // the sides of a curve turn alike, one after the next; a corner turns by itself, or a lot
    var alike = function (j, o) { return turn[o] * turn[j] > 0 && turn[o] / turn[j] > 0.3 && turn[o] / turn[j] < 3.3; };
    var corner = turn.map(function (v, j) { return j === 0 || j === n - 1 || Math.abs(v) > 25 * Math.PI / 180 || (Math.abs(v) > Math.PI / 180 && !alike(j, j - 1) && !alike(j, j + 1)); });
    // a file whose curves are made of long flats: following each flat isn't the point
    var sag = 0;
    corner.forEach(function (c, j) { if (!c) sag = Math.max(sag, Math.min(len[j - 1], len[j]) * Math.abs(turn[j]) / 8); });
    tol = Math.max(tol, Math.min(4 * tol, 1.2 * sag));
    // the line again, with places all along it, and where each kept point is in it
    var total = len.reduce(function (s, v) { return s + v; }, 0), step = Math.max(0.02, total / 1200), D = [], at = [];
    for (i = 0; i < line.length; i++) {
      if (i === K[at.length]) at.push(D.length);
      D.push(line[i]);
      if (i < line.length - 1) {
        var u = line[i], v = line[i + 1], c = Math.floor(Math.hypot(v[0] - u[0], v[1] - u[1]) / step);
        for (q = 1; q <= c; q++) D.push([u[0] + (v[0] - u[0]) * q / (c + 1), u[1] + (v[1] - u[1]) * q / (c + 1)]);
      }
    }
    // which way the line heads through kept point j: the longer side counts for more
    var dir = function (j) { if (peak[j]) return [1, 0]; var g = (ang[j - 1] * len[j - 1] + ang[j] * len[j]) / (len[j - 1] + len[j]); return [Math.max(0, Math.cos(g)), Math.sin(g)]; };
    // one curve from kept point i to j: its two control points and how far off it is, and where
    var miss = function (P0, c1, c2, P3, d0, d1) {
      var c = [P0], w, worst = 0, where = d0;
      for (w = 1; w <= 40; w++) { var t = w / 40, m = 1 - t; c.push([m * m * m * P0[0] + 3 * m * m * t * c1[0] + 3 * m * t * t * c2[0] + t * t * t * P3[0], m * m * m * P0[1] + 3 * m * m * t * c1[1] + 3 * m * t * t * c2[1] + t * t * t * P3[1]]); }
      for (w = d0; w <= d1; w++) {
        var bd = Infinity;
        for (var k = 0; k < 40; k++) { if (Math.min(c[k][0], c[k + 1][0]) - D[w][0] >= bd || D[w][0] - Math.max(c[k][0], c[k + 1][0]) >= bd) continue; bd = Math.min(bd, segDist(D[w], c[k], c[k + 1])); }
        if (bd > worst) { worst = bd; where = w; }
      }
      return { err: worst, at: where };
    };
    var tame = function (P0, c1, c2, P3) {
      var x1 = Math.max(P0[0], Math.min(P3[0], c1[0]));
      return [[x1, c1[1]], [Math.max(x1, Math.min(P3[0], c2[0])), c2[1]]];
    };
    var memo = {};
    var fit = function (i, j) {
      var key = i + ',' + j;
      if (memo[key]) return memo[key];
      var d0 = at[i], d1 = at[j], P0 = D[d0], P3 = D[d1], w;
      if (j === i + 1) return (memo[key] = { c1: [P0[0] + (P3[0] - P0[0]) / 3, P0[1] + (P3[1] - P0[1]) / 3], c2: [P3[0] - (P3[0] - P0[0]) / 3, P3[1] - (P3[1] - P0[1]) / 3], err: 0, at: d0, line: true });
      var T = [0], t1 = corner[i] ? null : dir(i), t2 = corner[j] ? null : dir(j), bestFit = null;
      for (w = d0 + 1; w <= d1; w++) T.push(T[T.length - 1] + Math.hypot(D[w][0] - D[w - 1][0], D[w][1] - D[w - 1][1]));
      T = T.map(function (v) { return v / T[T.length - 1]; });
      // the ways each control point may move: along the line's heading where the next curve joins, any way at a corner
      var ways = (t1 ? [[1, t1]] : [[1, [1, 0]], [1, [0, 1]]]).concat(t2 ? [[2, [-t2[0], -t2[1]]]] : [[2, [1, 0]], [2, [0, 1]]]);
      for (var round = 0; round < 8; round++) {
        var N = ways.length, M = [], s, z;
        for (s = 0; s < N; s++) M.push(new Array(N + 1).fill(0));
        for (w = 0; w < T.length; w++) {
          var t = T[w], m = 1 - t, B1 = 3 * m * m * t, B2 = 3 * m * t * t, a0 = m * m * m + B1, a3 = t * t * t + B2;
          var ex = D[d0 + w][0] - a0 * P0[0] - a3 * P3[0], ey = D[d0 + w][1] - a0 * P0[1] - a3 * P3[1];
          for (s = 0; s < N; s++) {
            var fs = ways[s][0] === 1 ? B1 : B2, vs = ways[s][1];
            for (z = 0; z < N; z++) M[s][z] += fs * (ways[z][0] === 1 ? B1 : B2) * (vs[0] * ways[z][1][0] + vs[1] * ways[z][1][1]);
            M[s][N] += fs * (vs[0] * ex + vs[1] * ey);
          }
        }
        var sol = solveN(M), c1 = P0.slice(), c2 = P3.slice();
        if (!sol) break;
        ways.forEach(function (wy, s) {
          var amt = (wy[0] === 1 && t1) || (wy[0] === 2 && t2) ? Math.max(0, sol[s]) : sol[s], c = wy[0] === 1 ? c1 : c2;
          c[0] += amt * wy[1][0]; c[1] += amt * wy[1][1];
        });
        var tm = tame(P0, c1, c2, P3), e = miss(P0, tm[0], tm[1], P3, d0, d1);
        if (!bestFit || e.err < bestFit.err) bestFit = { c1: tm[0], c2: tm[1], err: e.err, at: e.at };
        if (e.err < tol / 4) break;
        // where along the curve each place really is
        for (w = 1; w < T.length - 1; w++) {
          var tt = T[w], g = 1 - tt, px = D[d0 + w][0], py = D[d0 + w][1];
          var bxx = g * g * g * P0[0] + 3 * g * g * tt * c1[0] + 3 * g * tt * tt * c2[0] + tt * tt * tt * P3[0] - px, byy = g * g * g * P0[1] + 3 * g * g * tt * c1[1] + 3 * g * tt * tt * c2[1] + tt * tt * tt * P3[1] - py;
          var d1x = 3 * (g * g * (c1[0] - P0[0]) + 2 * g * tt * (c2[0] - c1[0]) + tt * tt * (P3[0] - c2[0])), d1y = 3 * (g * g * (c1[1] - P0[1]) + 2 * g * tt * (c2[1] - c1[1]) + tt * tt * (P3[1] - c2[1]));
          var d2x = 6 * (g * (c2[0] - 2 * c1[0] + P0[0]) + tt * (P3[0] - 2 * c2[0] + c1[0])), d2y = 6 * (g * (c2[1] - 2 * c1[1] + P0[1]) + tt * (P3[1] - 2 * c2[1] + c1[1]));
          var den = d1x * d1x + d1y * d1y + bxx * d2x + byy * d2y;
          if (Math.abs(den) > 1e-12) T[w] = Math.max(0, Math.min(1, tt - (bxx * d1x + byy * d1y) / den));
        }
      }
      if (!bestFit) { var th = [[P0[0] + (P3[0] - P0[0]) / 3, P0[1] + (P3[1] - P0[1]) / 3], [P3[0] - (P3[0] - P0[0]) / 3, P3[1] - (P3[1] - P0[1]) / 3]], e2 = miss(P0, th[0], th[1], P3, d0, d1); bestFit = { c1: th[0], c2: th[1], err: e2.err, at: e2.at }; }
      return (memo[key] = bestFit);
    };
    var stops = [0], split = function (i, j) {
      var f = fit(i, j);
      if (j > i + 1 && f.err > tol) {
        var m = i + 1;
        for (var q = i + 1; q < j; q++) if (Math.abs(at[q] - f.at) < Math.abs(at[m] - f.at)) m = q;
        split(i, m); split(m, j);
      } else stops.push(j);
    };
    for (i = 0; i < n - 1; i = q) { for (q = i + 1; !corner[q] && !peak[q]; q++); split(i, q); }
    // joins that turn out not to be needed
    for (i = 1; i < stops.length - 1;) {
      if (!corner[stops[i]] && !peak[stops[i]] && fit(stops[i - 1], stops[i + 1]).err <= tol) { stops.splice(i, 1); if (i > 1) i--; } else i++;
    }
    var rnd = function (v) { return Math.round(v * 1e4) / 1e4; };
    var pts = stops.map(function (k, j) {
      var p = D[at[k]], f0 = j ? fit(stops[j - 1], k) : null, f1 = j < stops.length - 1 ? fit(k, stops[j + 1]) : null, end = !f0 || !f1;
      var o = { x: rnd(p[0]), r: rnd(p[1]), s: false, h: { in: f0 ? [f0.c2[0] - p[0], f0.c2[1] - p[1]] : [0, 0], out: f1 ? [f1.c1[0] - p[0], f1.c1[1] - p[1]] : [0, 0], split: corner[k] && !end } };
      o.s = !o.h.split;
      return o;
    });
    // handles off wherever the outline stays put without them: Sharp, or Smooth
    var off = function (P, i) {
      var F = shapeFix(P), worst = 0;
      for (var j = Math.max(0, i - 1); j <= Math.min(F.length - 2, i); j++) {
        var cc = ctrlOf(F, j);
        worst = Math.max(worst, miss([F[j].x, F[j].r], cc[0], cc[1], [F[j + 1].x, F[j + 1].r], at[stops[j]], at[stops[j + 1]]).err);
      }
      return worst;
    };
    pts.forEach(function (p, i) {
      var h = p.h, s = p.s, kinds = corner[stops[i]] ? [false, true] : [true];
      delete p.h;
      for (var q = 0; q < kinds.length; q++) { p.s = kinds[q]; if (off(pts, i) <= Math.max(tol, 0)) return; }
      p.h = h; p.s = s;
    });
    var err = 0;
    for (i = 0; i < pts.length - 1; i++) err = Math.max(err, off(pts, i));
    return { pts: shapeFix(pts), err: err };
  }
  // M (N rows of N + 1) solved in place, or null
  function solveN(M) {
    var N = M.length, i, j, k;
    for (i = 0; i < N; i++) {
      var p = i;
      for (j = i + 1; j < N; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j;
      if (Math.abs(M[p][i]) < 1e-12) return null;
      var sw = M[i]; M[i] = M[p]; M[p] = sw;
      for (j = 0; j < N; j++) if (j !== i) { var f = M[j][i] / M[i][i]; for (k = i; k <= N; k++) M[j][k] -= f * M[i][k]; }
    }
    return M.map(function (r, i) { return r[N] / r[i]; });
  }
  // A model as a shape to draw on: { pts, axis (the model's own, the one it's roundest about;
  // its longest side when there's little in it), round (0 to 1), err (mm the outline is off by) }
  var OUTLINE_MAX = 40;        // more points than this is no fun to edit: the outline follows the model less closely
  function shapeFromModel(tris) {
    var b = bounds(tris), names = ['x', 'y', 'z'], best = names.indexOf(longestAxis(tris));
    if (!tris.length || !(Math.min(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) > 0.01)) throw new Error('the model has no thickness');
    var c = names.map(function (_, i) { return centreAbout(tris, i, b); });
    var R = names.map(function (_, i) { return roundAbout(tris, i, b, c[i]); });
    R.forEach(function (v, i) { if (v > R[best] + 0.05) best = i; });
    var line = modelProfile(tris, best, b, c[best], R[best]), tol = Math.min(0.1, (b.max[best] - b.min[best]) / 500), f;
    for (var k = 0; k < 14; k++, tol *= 1.6) { f = fitShape(line, tol); if (f.pts.length <= OUTLINE_MAX) break; }
    return { pts: f.pts, axis: names[best], round: R[best], err: f.err };
  }

  // ---------------------------------------------------------------- holder and rotary
  // Collisions with what holds the tool and what holds the part. The tool, from its tip up:
  // the cutter at its widest, up to where it goes into the collet nut (`stickout`), then
  // the nut, then the spindle. [{ name, r, h0, h1 }], heights above the tip.
  function num(v) { v = Number(v); return isFinite(v) && v > 0 ? v : 0; }
  function rigOf(job) { return job.rig || DEFAULTS.rig; }
  function clearOf(job) { var c = Number(rigOf(job).clear); return isFinite(c) && c >= 0 ? c : 2; }
  // how far the program's X0 is in front of the jaw face (mm)
  function x0Ahead(job) { var v = Number(rigOf(job).x0_ahead); return isFinite(v) && v > 0 ? v : 0; }
  // how far the jaws stick out past the face X is measured from (0: X was set on the jaws)
  function jawsOut(job) { var c = rigOf(job).chuck; return num(c && c.jaws_out); }
  // The lowest X a tool's centre may have (`r`: the cutter's radius). Its edge stays Keep away
  // from the jaws off the jaws (and whatever they stick out), and its centre never goes past
  // X0 toward the chuck: ncSender's headstock keep-out zone stops just short of X0, and it
  // checks the tool's centre.
  function chuckLo(job, r) {
    var cf = Number(job.chuck_face_x) || 0, c = (Number(job.chuck_clearance) || 0) + jawsOut(job), a = x0Ahead(job);
    return cf + Math.max(c + r, a > 0 ? a : -Infinity);
  }
  // how close to the jaw face roughing's cutter edge comes (what the tenon or neck must start past)
  function chuckKeep(job) {
    var r = job.rough && job.rough.enabled ? Number(job.rough.tool_dia) / 2 || 0 : 0;
    return chuckLo(job, r) - (Number(job.chuck_face_x) || 0) - r;
  }
  function stackOf(job, op) {
    var g = rigOf(job), so = num((job[op] || {}).stickout), nl = num(g.nut && g.nut.len);
    return [
      { name: 'tool', r: cutterOf(job, op).maxR, h0: 0, h1: so },
      { name: 'collet nut', r: num(g.nut && g.nut.dia) / 2, h0: so, h1: so + nl },
      { name: 'spindle', r: num(g.spindle && g.spindle.dia) / 2, h0: so + nl, h1: Infinity }
    ].filter(function (c) { return c.r > 0; });
  }
  // The chuck, headstock, live centre and tailstock body, in work coordinates. Round ones
  // (kind cyl / cone) are on the rotary axis; boxes stand on the table, `top` above the axis.
  function fixtures(job) {
    var g = rigOf(job), cf = Number(job.chuck_face_x) || 0, T = Number(job.tailstock_x) || 0;
    var cl = num(g.chuck && g.chuck.len), hl = num(g.head && g.head.len), ccl = num(g.centre && g.centre.len), tl = num(g.tail && g.tail.len);
    // the live centre: its cone, then a cylinder (bearing housing, quill) back to the body
    var ctot = Math.max(ccl, num(g.centre && g.centre.total)), cr = num(g.centre && g.centre.dia) / 2;
    return [
      { name: 'chuck', kind: 'cyl', x0: cf - cl, x1: cf + jawsOut(job), r: num(g.chuck && g.chuck.dia) / 2 },
      { name: 'headstock', kind: 'box', x0: cf - cl - hl, x1: cf - cl, y0: -sideOf(g.head, 'front'), y1: sideOf(g.head, 'back'), top: Number(g.head && g.head.top) || 0 },
      { name: 'live centre', kind: 'cone', x0: T, x1: T + ccl, r: cr },
      { name: 'live centre', kind: 'cyl', part: 'body', x0: T + ccl, x1: T + ctot, r: cr },
      { name: 'tailstock', kind: 'box', x0: T + ctot, x1: T + ctot + tl, y0: -sideOf(g.tail, 'front'), y1: sideOf(g.tail, 'back'), top: Number(g.tail && g.tail.top) || 0 }
    ].filter(function (f) { return f.x1 > f.x0 && (f.kind === 'box' ? f.y1 > f.y0 : f.r > 0); });
  }
  // how far a box reaches to one side of the axis (settings from before 0.7.1 had one width)
  function sideOf(b, side) {
    if (!b) return 0;
    if (b[side] !== undefined && b[side] !== null && b[side] !== '') return Math.max(0, Number(b[side]) || 0);
    return num(b.width) / 2;
  }
  // Highest point of a fixture over the disc at (x, y) of radius rc (-Infinity: not under it)
  function fixtureTop(f, x, y, rc) {
    if (f.kind === 'box') {
      var ddx = Math.max(f.x0 - x, 0, x - f.x1), ddy = Math.max(f.y0 - y, 0, y - f.y1);
      return ddx * ddx + ddy * ddy < rc * rc ? f.top : -Infinity;
    }
    var a = Math.max(f.x0, x - rc), b = Math.min(f.x1, x + rc);
    if (a > b) return -Infinity;
    var cone = f.kind === 'cone', n = cone ? Math.max(1, Math.ceil((b - a) / 0.5)) : 0, best = -Infinity;
    for (var k = 0; k <= n; k++) {
      var xp = cone ? a + (b - a) * k / n : Math.min(Math.max(x, f.x0), f.x1);
      var R = cone ? f.r * (xp - f.x0) / (f.x1 - f.x0) : f.r;
      var w = Math.sqrt(Math.max(0, rc * rc - (xp - x) * (xp - x)));
      var yc = Math.min(Math.max(0, y - w), y + w);     // the nearest the slice gets to the axis
      if (Math.abs(yc) < R) best = Math.max(best, Math.sqrt(R * R - yc * yc));
    }
    return best;
  }
  // Lowest tool-tip height at (x, y) that keeps the whole tool, nut and spindle off the
  // chuck, headstock, live centre and tailstock (by `clear`). { z, comp, fix }
  function fixtureFloor(job, stack, fx, x, y) {
    var clr = clearOf(job), out = { z: -Infinity, comp: null, fix: null };
    for (var c = 0; c < stack.length; c++) for (var q = 0; q < fx.length; q++) {
      var top = fixtureTop(fx[q], x, y, stack[c].r + clr);
      if (top > -Infinity && top + clr - stack[c].h0 > out.z) { out.z = top + clr - stack[c].h0; out.comp = stack[c].name; out.fix = fx[q].name; }
    }
    return out;
  }
  // The material as a solid of revolution: the largest radius at each X of the part and
  // tenons, and of the stock left uncut past what roughing (or facing) cut. { x0, dx, n, r,
  // src (what each sample is: ENV_WHAT), lo, hi (the part's ends) }. A wall's `kind` says what
  // stock it is: 'jaws' (left full size beside the jaws), 'tail' (at the tailstock end),
  // 'relief' (turned down beside an end of the part)
  var ENV_WHAT = [null, 'part', 'jaws stock', 'tail stock', 'relief'];
  function envelope(job, mb, walls) {
    var dx = 0.25, x0 = Math.min(Number(job.chuck_face_x) || 0, mb.min[0]) - 1, x1 = Math.max(Number(job.tailstock_x) || 0, mb.max[0]) + 1;
    var n = Math.ceil((x1 - x0) / dx) + 1, r = new Float64Array(n), src = new Uint8Array(n), t = mb.solid || mb.tris;
    for (var k = 0; k < t.length; k += 9) {
      var xa = Math.min(t[k], t[k + 3], t[k + 6]), xb = Math.max(t[k], t[k + 3], t[k + 6]);
      var rr = Math.max(Math.hypot(t[k + 1], t[k + 2]), Math.hypot(t[k + 4], t[k + 5]), Math.hypot(t[k + 7], t[k + 8]));
      for (var i = Math.max(0, Math.floor((xa - x0) / dx)); i <= Math.min(n - 1, Math.ceil((xb - x0) / dx)); i++) if (rr > r[i]) { r[i] = rr; src[i] = 1; }
    }
    var R = stockMaxRadius(job), mid = (mb.min[0] + mb.max[0]) / 2;
    (walls || []).forEach(function (w) {
      var code = w.kind === 'relief' ? 4 : w.kind === 'jaws' ? 2 : w.kind === 'tail' ? 3 : (w[0] + w[1]) / 2 < mid ? 2 : 3;
      for (var i = Math.max(0, Math.floor((w[0] - x0) / dx)); i <= Math.min(n - 1, Math.ceil((w[1] - x0) / dx)); i++) {
        var rw = R;
        if (w.length > 2) { var f = w[1] > w[0] ? Math.min(1, Math.max(0, (x0 + i * dx - w[0]) / (w[1] - w[0]))) : 0; rw = w[2] + (w[3] - w[2]) * f; }
        if (rw > r[i]) { r[i] = rw; src[i] = code; }
      }
    });
    return { x0: x0, dx: dx, n: n, r: r, src: src, lo: mb.min[0], hi: mb.max[0] };
  }
  // what the envelope's sample i is: 'part', 'tenon' (the part's solid past its ends) or a stock
  function envWhat(env, i) {
    var s = env.src ? env.src[i] : 1;
    if (s !== 1) return ENV_WHAT[s] || 'part';
    var xp = env.x0 + i * env.dx;
    return isFinite(env.lo) && (xp < env.lo - 0.5 || xp > env.hi + 0.5) ? 'tenon' : 'part';
  }
  // Highest point of the envelope over the disc at (x, y) of radius rc (o.i: the sample it's at)
  function envelopeTop(env, x, y, rc, o) {
    var best = -Infinity, i0 = Math.max(0, Math.ceil((x - rc - env.x0) / env.dx)), i1 = Math.min(env.n - 1, Math.floor((x + rc - env.x0) / env.dx));
    for (var i = i0; i <= i1; i++) {
      var R = env.r[i];
      if (!(R > 0)) continue;
      var xp = env.x0 + i * env.dx, w = Math.sqrt(Math.max(0, rc * rc - (xp - x) * (xp - x)));
      var yc = Math.min(Math.max(0, y - w), y + w);
      if (Math.abs(yc) < R) { var h = Math.sqrt(R * R - yc * yc); if (h > best) { best = h; if (o) o.i = i; } }
    }
    return best;
  }
  // Lowest tip height at (x, y) that keeps the nut and spindle off the material envelope.
  // (The cutter itself is the drop-cutter's job.) { z, comp, what (envWhat) }
  function materialFloor(job, stack, env, x, y) {
    var clr = clearOf(job), out = { z: -Infinity, comp: null, what: null }, o = {};
    for (var c = 1; c < stack.length; c++) {
      var top = envelopeTop(env, x, y, stack[c].r + clr, o);
      if (top > -Infinity && top + clr - stack[c].h0 > out.z) { out.z = top + clr - stack[c].h0; out.comp = stack[c].name; out.what = envWhat(env, o.i); }
    }
    return out;
  }
  // For an operation that runs along the axis at Y0: the lowest tip height at each X that
  // keeps its holder clear of the rotary and of the material. { x0, dx, n, z, fix, mat, why }
  function holderFloors(job, op, env, fx) {
    var st = stackOf(job, op), n = env.n, z = new Float64Array(n), fz = new Float64Array(n), mz = new Float64Array(n), why = new Array(n);
    for (var i = 0; i < n; i++) {
      var x = env.x0 + i * env.dx, f = fixtureFloor(job, st, fx, x, 0), m = materialFloor(job, st, env, x, 0);
      fz[i] = f.z; mz[i] = m.z; z[i] = Math.max(f.z, m.z);
      why[i] = f.z >= m.z ? (f.comp ? f.comp + ':' + f.fix : null) : m.comp + ':' + (m.what || 'part');
    }
    return { x0: env.x0, dx: env.dx, n: n, z: z, fix: fz, mat: mz, why: why, stickout: num((job[op] || {}).stickout) };
  }
  // the floor at x (the higher of the two samples either side)
  function holdAt(h, x) {
    if (!h) return -Infinity;
    var f = (x - h.x0) / h.dx, i = Math.floor(f);
    if (i < 0) return h.z[0];
    if (i >= h.n - 1) return h.z[h.n - 1];
    return Math.max(h.z[i], h.z[i + 1]);
  }

  // Where an operation had to stay up off what it would cut, for the holder: the most it
  // stayed off, over what X, and why (the floor's cause where it bit hardest). `lift` is what
  // that leaves (for finishing: on the part), `raise` how far the tool stayed up (default: lift)
  function noteLimit(p, op, x, lift, zHold, raise) {
    if (!(lift > 0.01) || !p.hold || !p.hold[op]) return;
    if (!(raise >= lift)) raise = lift;
    // roughing staying up past the ends of the part (the relief, a tenon Parting cuts) leaves
    // nothing on the part: not worth a word
    if (op === 'rough' && p.roughX && isFinite(p.partLo) && (x < p.partLo - 1 || x > p.partHi + 1)) return;
    var L = p.limits[op] || (p.limits[op] = { lift: 0, raise: 0, x0: x, x1: x, why: null, zHold: -Infinity, whys: {} });
    L.x0 = Math.min(L.x0, x); L.x1 = Math.max(L.x1, x);
    var h = p.hold[op], i = Math.max(0, Math.min(h.n - 1, Math.round((x - h.x0) / h.dx))), why = h.why[i];
    // the separate stretches it happened over, each with its own causes: one spot at each end
    // of the part is two places, not everything between them
    var S = L.spans || (L.spans = []), sp = null;
    for (var k = 0; k < S.length && !sp; k++) if (x >= S[k].x0 - SPAN_GAP && x <= S[k].x1 + SPAN_GAP) sp = S[k];
    if (!sp) S.push(sp = { x0: x, x1: x, lift: 0, raise: 0, whys: {} });
    sp.x0 = Math.min(sp.x0, x); sp.x1 = Math.max(sp.x1, x); sp.lift = Math.max(sp.lift, lift); sp.raise = Math.max(sp.raise, raise);
    if (why) { L.whys[why] = true; sp.whys[why] = true; }
    L.raise = Math.max(L.raise || 0, raise);
    if (lift > L.lift) { L.lift = lift; L.zHold = zHold; L.x = x; L.why = why; L.byFix = h.fix[i] >= h.mat[i]; }
    // a spot past the rotary axis (the inside of a gap or a curl) the holder keeps it out of
    var want = zHold - raise;
    if (want < -0.01) L.pastWant = Math.max(L.pastWant || 0, -want);
  }
  var SPAN_GAP = 10;
  // the stretches worth a word: spans merged where they've grown together, each that stayed up
  // enough to mention (limits from before 0.15.1 have no spans: the whole range, as before)
  function limitSpans(L, min) {
    if (!(min > 0)) min = 0.05;
    var S = (L.spans || []).slice().sort(function (a, b) { return a.x0 - b.x0; }), m = [];
    S.forEach(function (s) {
      var q = m[m.length - 1];
      if (q && s.x0 <= q.x1 + SPAN_GAP) {
        q.x1 = Math.max(q.x1, s.x1); q.lift = Math.max(q.lift, s.lift); q.raise = Math.max(q.raise, s.raise || s.lift);
        Object.keys(s.whys || {}).forEach(function (w) { q.whys[w] = true; });
      } else m.push({ x0: s.x0, x1: s.x1, lift: s.lift, raise: s.raise || s.lift, whys: Object.assign({}, s.whys) });
    });
    var big = m.filter(function (s) { return s.lift > min; });
    return big.length ? big : [{ x0: L.x0, x1: L.x1, lift: L.lift, raise: L.raise || L.lift, whys: Object.assign({}, L.whys) }];
  }
  function spanWhere(s, fx) { return Math.abs(s.x1 - s.x0) < 0.5 ? 'near X' + fx(s.x0) : 'between X' + fx(s.x0) + ' and X' + fx(s.x1); }
  // where it stayed up, in words: 'near X…', 'between X… and X…', several joined with 'and'
  function limitWhere(L, fx, min) {
    var w = limitSpans(L, min).map(function (s) { return spanWhere(s, fx); });
    return w.length < 3 ? w.join(' and ') : w.slice(0, -1).join(', ') + ' and ' + w[w.length - 1];
  }
  // How much a pass has to stay off what it would cut before a check says so. Finishing counts
  // what it leaves on the part: under 0.1 mm (0.004″) is a light sanding, not a Danger.
  function limitMin(op) { return op === 'finish' || op === 'finish2' ? 0.1 : 0.05; }
  var OPN = { corners: 'Corners', rough: 'Roughing', finish: 'Finishing', finish2: 'Rest finishing', index: 'Indexed', thread: 'Threads', parting: 'Parting' };
  // what a holder floor's cause ('collet nut:jaws stock') came too close to, in words
  var HIT = { part: 'the part', tenon: 'the tenon', 'jaws stock': 'the stock left full size beside the jaws', 'tail stock': 'the stock left full size at the tailstock end', relief: 'the stock turned down beside the end of the part' };
  function holderWarnings(job, p, warn) {
    var fmt = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(3) + '″' : v.toFixed(1) + ' mm'; };
    var fx = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(2) + '″' : v.toFixed(0) + ' mm'; };
    var clr = clearOf(job), close = clr > 0.001;
    var cap = function (s) { return s.charAt(0).toUpperCase() + s.slice(1); };
    var whysOf = function (s, L) { var w = Object.keys(s.whys || {}); return w.length ? w : [L.why || 'collet nut:part']; };
    // 'the collet nut would come too close to the stock left full size beside the jaws, and the
    // cutter itself to the live centre'
    var causes = function (ws) {
      var by = {}, order = [];
      ws.forEach(function (w) {
        var q = w.split(':'), t = HIT[q[1]] || 'the ' + q[1];
        if (!by[q[0]]) { by[q[0]] = []; order.push(q[0]); }
        if (by[q[0]].indexOf(t) < 0) by[q[0]].push(t);
      });
      // parts that come too close to the same things are said together
      var groups = [];
      order.forEach(function (c) {
        var t = by[c].join(' or '), g = groups.filter(function (q) { return q.t === t; })[0];
        if (g) g.cs.push(c); else groups.push({ t: t, cs: [c] });
      });
      return groups.map(function (g, k) {
        var who = g.cs.map(function (c, i) { return c === 'tool' ? (i ? 'cutter' : 'the cutter itself') : (i ? c : 'the ' + c); }).join(' and ');
        return who + (k ? ' to ' : close ? ' would come too close to ' : ' would hit ') + g.t;
      }).join(', and ');
    };
    // what would let it down there, for these causes
    var fixesOf = function (op, ws, raise) {
      var so = num(job[op] && job[op].stickout), out = [];
      if (ws.some(function (w) { return /^(collet nut|spindle):/.test(w); })) out.push('give the tool at least ' + fmt(so + raise) + ' stickout (it has ' + fmt(so) + ')');
      if (ws.some(function (w) { return /^collet nut:/.test(w); })) out.push('fit a smaller collet nut (Settings › Spindle)');
      if (ws.some(function (w) { return /:(chuck|headstock|jaws stock)$/.test(w); })) out.push('move the part further from the jaws');
      if (ws.some(function (w) { return /:(live centre|tailstock|tail stock)$/.test(w); })) out.push('give it more room before the tailstock');
      return out;
    };
    Object.keys(p.limits || {}).forEach(function (op) {
      var L = p.limits[op];
      var min = limitMin(op);
      if (!L || !(L.lift > min)) return;
      var spans = limitSpans(L, min), one = spans.length === 1, all = [];
      spans.forEach(function (s) { whysOf(s, L).forEach(function (w) { if (all.indexOf(w) < 0) all.push(w); }); });
      var comps = [];
      all.forEach(function (w) { var c = w.split(':')[0]; c = c === 'tool' ? 'cutter' : c; if (comps.indexOf(c) < 0) comps.push(c); });
      // (several places: each gets its own sentence, so the opening just counts them)
      var comp = comps.join(' or '), where = one ? limitWhere(L, fx, min) : 'in ' + spans.length + ' places';
      // each place: how much, what comes too close to what, and what would fix it there (one
      // place: said once, the fixes at the end as before)
      var places = one ? 'Any lower and ' + causes(all) + '.' : spans.map(function (s) {
        var ws = whysOf(s, L), f = fixesOf(op, ws, s.raise);
        return cap(spanWhere(s, fx)) + ', up to ' + fmt(s.lift) + ': ' + causes(ws) + (f.length ? '; to fix that, ' + f.join(', or ') : '') + '.';
      }).join(' ');
      var fixOne = one ? fixesOf(op, all, spans[0].raise).join(', or ') : '';
      var tooClose = close ? ' Too close means nearer than Keep the holder clear by (' + fmt(clr) + ', Settings › Spindle).' : '';
      // how deep it goes there is set by the holder, not the part: and past the rotary axis
      // that's what keeps it out of the middle
      var depth = ' So it’s the ' + comp + ', not the shape of the part, that sets how deep the tool goes there.';
      if (L.pastWant > 0.05) {
        var got = p.belowSeen && p.belowSeen[op] ? p.belowSeen[op].depth : 0;
        depth += ' That’s why it doesn’t reach all of the middle: the spots past the rotary axis there (the inside of a gap, a hole or a curl) need the tip ' + fmt(L.pastWant) + ' past the axis, and the ' + comp + ' lets it get ' + (got > 0.05 ? 'only ' + fmt(got) : 'no further than the axis') + '.';
      }
      // a finishing pass (or Parting) that can't get down to the part leaves it not as drawn:
      // said loudly. Roughing staying up only leaves more for finishing.
      var title = job._title || OPN[op];
      if (op === 'parting')
        warn(title + ' can’t cut the tenon all the way down ' + where + (one ? ': it leaves it up to ' + fmt(L.lift) + ' thicker than set there. ' : ', so it’s left thicker than set there. ') + places + tooClose + ' The part itself isn’t affected; saw it off a little further out' + (fixOne ? ', or: ' + fixOne : '') + '.' + partingFixText(job, p.partingFix));
      else if (op !== 'rough' && op !== 'corners')
        warn('!!The part won’t come out as drawn ' + where + ': ' + title + ' can’t get down to it there and leaves ' + (one ? 'up to ' + fmt(L.lift) + ' uncut. ' : 'it uncut. ') + places + depth + tooClose + ' The program still runs; fix it first if ' + (one ? 'that spot matters' + (fixOne ? ': ' + fixOne : '') : 'those spots matter') + '.');
      else warn(title + (one ? ' stays up to ' + fmt(L.lift) + ' off' : ' stays up off') + ' what it would cut ' + where + '. ' + places + depth + tooClose + (fixOne ? ' ' + cap(fixOne) + '.' : ''));
    });
  }

  // where the rotary passes go past the axis (applyBelowAxis), as written into the program
  function noteBelow(p, op, x, z) {
    var b = p.belowSeen || (p.belowSeen = {}), o = b[op] || (b[op] = { depth: 0, x0: Infinity, x1: -Infinity });
    if (-z <= 0.01) return;
    if (-z > o.depth) o.depth = -z;
    if (x < o.x0) o.x0 = x;
    if (x > o.x1) o.x1 = x;
  }
  // when the relief beside an end of the part is what made room for the collet nut: say so
  function reliefNotes(job, p, warn) {
    var fd = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(3) + '″' : v.toFixed(1) + ' mm'; };
    var fx = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(2) + '″' : v.toFixed(0) + ' mm'; };
    (p.bands || []).forEach(function (b) {
      var off = b.side === 'tailstock' ? b.xc >= job.tailstock_x - 1e-6 : false;
      var end = (b.side === 'tailstock' ? 'tailstock' : 'chuck') + ' end of the part', where = ' (' + (off ? 'from X' + fx(b.x0) + ' to the end of the stock' : 'X' + fx(Math.min(b.x0, b.xc)) + ' to X' + fx(Math.max(b.x1, b.xc))) + ')';
      // on square stock Corners faces that stock as deep as over the part: with the corners
      // off it's already thinner than the nut needs, and roughing has nothing left to turn
      // (where it got down: beside the chuck its own holder can keep it up for a little way)
      var fa = Infinity, fb = -Infinity;
      if (p.corners && p.corners.done && p.cornersDone) for (var xq = b.x0; xq <= b.x1 + 1e-9; xq += Math.max(0.25, (b.x1 - b.x0) / 200)) {
        if (cornersLeft(job, p.corners, xq, xq) <= b.r + 0.05) { fa = Math.min(fa, xq); fb = Math.max(fb, xq); }
      }
      var faced = fb - fa >= (b.x1 - b.x0) / 2 && fb > fa;
      if (faced && !(off && fb >= b.x1 - 0.3)) where = ' (X' + fx(fa) + ' to X' + fx(fb) + ')';
      warn((faced ? 'Corners takes the corners off the stock beside the ' + end + ' too, as deep as over the part' + where
        : 'Roughing turns the stock beside the ' + end + ' round to \u00d8' + fd(2 * b.r) + where) +
        ', so the collet nut clears it while the tools work right to the end of the part and down to the tenon. The rest of the stock stays full size, holding the part stiffly. Air-cut it first.');
    });
    jawNote(job, p, warn);
  }
  // Roughing or the corners coming close to the jaws: a word to check they don't stick out
  // past the face X is measured from (Chuck & headstock › Jaws stick out past X0's face)
  var JAW_NOTE = 6.35;
  function jawEdge(job, p) {
    var e = Infinity, cf = Number(job.chuck_face_x) || 0;
    if (p.roughX && p.roughX.length && job.rough && job.rough.enabled) e = Math.min(e, p.roughX[0] - job.rough.tool_dia / 2 - cf);
    if (p.corners) e = Math.min(e, p.corners.lo - job.corners.tool_dia / 2 - cf);
    return e;
  }
  function jawNote(job, p, warn) {
    if (p._jawNoted) return;
    var e = jawEdge(job, p), jo = jawsOut(job);
    if (!(e < JAW_NOTE + jo)) return;
    p._jawNoted = true;
    var fd = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(3) + '″' : v.toFixed(1) + ' mm'; };
    warn('The cutter comes within ' + fd(Math.max(0, e)) + ' of the jaw face (Keep away from the jaws). ' + (jo > 0
      ? 'That’s ' + fd(Math.max(0, e - jo)) + ' from the jaws themselves, which stick out ' + fd(jo) + ' past it (Settings › Chuck & headstock). Check that’s still right for these jaws.'
      : 'Check the jaws don’t stick out past the face X was set from: on many chucks they stand proud of the chuck body. If yours do, measure how far and put it in Settings › Chuck & headstock › Jaws stick out past X’s face; the cuts stay that much further away.') + ' Air-cut it first.');
  }
  function belowWarnings(job, p, warn) {
    var fmt = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(3) + '″' : v.toFixed(1) + ' mm'; };
    var fx = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(2) + '″' : v.toFixed(0) + ' mm'; };
    var b = p.belowSeen || {}, ops = ['rough', 'finish'].filter(function (op) { return b[op] && b[op].depth > 0.05; });
    if (!ops.length) return;
    var d = Math.max.apply(null, ops.map(function (op) { return b[op].depth; }));
    var x0 = Math.min.apply(null, ops.map(function (op) { return b[op].x0; })), x1 = Math.max.apply(null, ops.map(function (op) { return b[op].x1; }));
    var who = ops.length > 1 ? 'Roughing and finishing go' : (job._title || OPN[ops[0]]) + ' goes';
    var where = Math.abs(x1 - x0) < 0.5 ? 'near X' + fx(x0) : 'between X' + fx(x0) + ' and X' + fx(x1);
    var cap = job.below_axis !== null && job.below_axis !== undefined && job.below_axis !== '';
    // each operation against how deep it got itself
    var held = ['rough', 'finish'].filter(function (op) { return p.limits && p.limits[op] && p.limits[op].pastWant > (b[op] ? b[op].depth : 0) + 0.05; });
    var short = held.length ? ' Some spots need it deeper (up to ' + fmt(Math.max.apply(null, held.map(function (op) { return p.limits[op].pastWant; }))) + ' past the axis), but the tool holder (collet nut and spindle) keeps it up: see the stickout message' + (held.length > 1 ? 's for roughing and finishing.' : ' for ' + OPN[held[0]].toLowerCase() + '.') : '';
    warn(who + ' up to ' + fmt(d) + ' past the rotary axis ' + where + ', to reach spots no other angle can (a gap, a hole, the inside of a curl).' + short + ' It reaches deep into the part there, so air-cut it first. ' +
      (cap ? 'Deepest below the axis (Stock & rotary) lets it go ' + fmt(Math.max(0, Number(job.below_axis))) + '; empty lets each spot go as deep as it needs, 0 keeps it above the axis.' : 'To keep it above the axis, set Deepest below the axis (Stock & rotary) to 0; Indexed can clean up those spots instead.'));
  }

  // [{ side, r, x0, x1 (whole protected length), in0, in1 (the part inside the part) }]
  // How long a tenon is set to run out of the part at that end (0: just the room the tools need)
  function tenonLen(job, side) {
    var T = job.tenons;
    if (!T || !T.enabled) return 0;
    if ((T.ends === 'chuck' && side !== 'chuck') || (T.ends === 'tailstock' && side !== 'tailstock')) return 0;
    var t = (T.same && T.ends !== 'tailstock' ? T.chuck : T[side]) || {}, v = Number(t.len);
    return t.len !== null && t.len !== '' && isFinite(v) && v > 0 ? v : 0;
  }
  // A tenon's whole length out of the part: as set, but never shorter than the room the tools
  // need, and with Parting on, than a parting cutter (Parting cuts the tenon to size). 0: none.
  function tenonExt(job, side) {
    var T = job.tenons;
    if (!T || !T.enabled) return 0;
    if ((T.ends === 'chuck' && side !== 'chuck') || (T.ends === 'tailstock' && side !== 'tailstock')) return 0;
    var t = (T.same && T.ends !== 'tailstock' ? T.chuck : T[side]) || {};
    if (!(Number(t.dia) > 0)) return 0;
    var auto = tenonReach(job);
    if (job.parting && job.parting.enabled) auto = Math.max(auto, (Number(job.parting.tool_dia) || 0) + 1);
    return Math.max(auto, tenonLen(job, side));
  }
  function tenonList(job, mb) {
    var T = job.tenons, out = [];
    if (!T || !T.enabled || !mb) return out;
    var ends = T.ends === 'chuck' ? ['chuck'] : T.ends === 'tailstock' ? ['tailstock'] : ['chuck', 'tailstock'];
    ends.forEach(function (side) {
      var t = (T.same && T.ends !== 'tailstock' ? T.chuck : T[side]) || {}, ext = tenonExt(job, side);
      var r = Number(t.dia) / 2, d = Math.max(0, Number(t.depth) || 0);
      if (!(r > 0)) return;
      if (side === 'chuck') out.push({ side: side, r: r, depth: d, x0: Math.max(job.chuck_face_x, mb.min[0] - ext), x1: mb.min[0] + d, in0: mb.min[0], in1: mb.min[0] + d });
      else out.push({ side: side, r: r, depth: d, x0: mb.max[0] - d, x1: Math.min(job.tailstock_x, mb.max[0] + ext), in0: mb.max[0] - d, in1: mb.max[0] });
    });
    return out;
  }
  // closed cylinder along X, outward-facing triangles
  function cylinderTris(x0, x1, r, seg) {
    var out = new Float32Array(seg * 4 * 9), o = 0;
    function put(x, y, z) { out[o++] = x; out[o++] = y; out[o++] = z; }
    for (var k = 0; k < seg; k++) {
      var a0 = 2 * Math.PI * k / seg, a1 = 2 * Math.PI * (k + 1) / seg;
      var y0 = r * Math.cos(a0), z0 = r * Math.sin(a0), y1 = r * Math.cos(a1), z1 = r * Math.sin(a1);
      put(x0, y0, z0); put(x0, y1, z1); put(x1, y0, z0);
      put(x1, y0, z0); put(x0, y1, z1); put(x1, y1, z1);
      put(x0, 0, 0); put(x0, y1, z1); put(x0, y0, z0);
      put(x1, 0, 0); put(x1, y0, z0); put(x1, y1, z1);
    }
    return out;
  }
  // a cone round the axis from radius r0 at x0 to r1 at x1, closed at both ends
  function coneTris(x0, x1, r0, r1, seg) {
    var out = new Float32Array(seg * 4 * 9), o = 0;
    function put(x, y, z) { out[o++] = x; out[o++] = y; out[o++] = z; }
    for (var k = 0; k < seg; k++) {
      var a0 = 2 * Math.PI * k / seg, a1 = 2 * Math.PI * (k + 1) / seg, c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      put(x0, r0 * c0, r0 * s0); put(x0, r0 * c1, r0 * s1); put(x1, r1 * c0, r1 * s0);
      put(x1, r1 * c0, r1 * s0); put(x0, r0 * c1, r0 * s1); put(x1, r1 * c1, r1 * s1);
      put(x0, 0, 0); put(x0, r0 * c1, r0 * s1); put(x0, r0 * c0, r0 * s0);
      put(x1, 0, 0); put(x1, r1 * c0, r1 * s0); put(x1, r1 * c1, r1 * s1);
    }
    return out;
  }
  // Relief beside an end of the part. Past roughing, the stock stays full size (stiff) up to
  // the chuck or the tailstock. Near that end of the part the collet nut (or the spindle) of
  // a tool working on the part can reach over it and would hit its corners, so the tool would
  // have to stay up off the part there. Roughing then turns a band of it, beside the part, down
  // to just what the nut needs (never thinner than the tenon), with a 45 degree chamfer back
  // up to the full stock: the rest stays full size. [{ side: 'chuck'|'tailstock', x0, x1
  // (the band), xc (where the chamfer meets the full stock), r (the band's radius) }]
  var RELIEF_OPS = ['rough', 'finish', 'finish2', 'parting'];
  function reliefBands(job, part, ends, rr) {
    if (!job.rough || !job.rough.enabled || job.rough.relief === false || !rr) return [];
    var R = stockMaxRadius(job), clr = clearOf(job), rR = job.rough.tool_dia / 2, lv = Number(job.rough.leave) || 0;
    var keepLo = chuckLo(job, rR) - rR, keepHi = job.tailstock_x - job.tailstock_clearance;
    var ts = tenonList(job, part), out = [], pt = part.tris;
    // the widest tool working on the part (how far past its end a tool's centre goes)
    var rT = Math.max.apply(null, RELIEF_OPS.map(function (op) { return job[op] && job[op].enabled ? cutterOf(job, op).maxR : 0; }).concat([rR]));
    // the part's lowest surface between a and b: points over each triangle (a flat face's
    // middle is nearer the axis than its corners)
    var lowR = function (a, b) {
      var m = Infinity, N = 6;
      for (var k = 0; k < pt.length; k += 9) {
        var xa = Math.min(pt[k], pt[k + 3], pt[k + 6]), xb = Math.max(pt[k], pt[k + 3], pt[k + 6]);
        if (xb < a || xa > b) continue;
        // a face square to the axis (the end of the part) isn't where the tip rides: past it
        // there's the tenon, or air
        var e1x = pt[k + 3] - pt[k], e1y = pt[k + 4] - pt[k + 1], e1z = pt[k + 5] - pt[k + 2], e2x = pt[k + 6] - pt[k], e2y = pt[k + 7] - pt[k + 1], e2z = pt[k + 8] - pt[k + 2];
        var nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x, nl = Math.hypot(nx, ny, nz);
        if (!(nl > 0) || Math.abs(nx) / nl > 0.9) continue;
        for (var u = 0; u <= N; u++) for (var v = 0; v <= N - u; v++) {
          var w0 = u / N, w1 = v / N, w2 = 1 - w0 - w1;
          var x = w0 * pt[k] + w1 * pt[k + 3] + w2 * pt[k + 6];
          if (x < a || x > b) continue;
          var r = Math.hypot(w0 * pt[k + 1] + w1 * pt[k + 4] + w2 * pt[k + 7], w0 * pt[k + 2] + w1 * pt[k + 5] + w2 * pt[k + 8]);
          if (r < m) m = r;
        }
      }
      return m;
    };
    var ops = RELIEF_OPS.filter(function (op) { return op === 'finish2' ? finish2Active(job) : !!(job[op] && job[op].enabled); });
    [['tailstock', ends.hi, rr[1] + rR, 1], ['chuck', ends.lo, rr[0] - rR, -1]].forEach(function (e) {
      var side = e[0], w = e[2], d = e[3];
      if (!e[1] || (d > 0 ? w >= job.tailstock_x - 0.01 : w <= job.chuck_face_x + 0.01)) return;
      var rb = Infinity, reach = 0;
      ops.forEach(function (op) {
        stackOf(job, op).forEach(function (c, ci) {
          if (ci === 0) return;
          // the lowest the tip goes there: the part's lowest surface within the nut's reach of
          // the stock (none there: nothing to reach for)
          var rc = c.r + clr, z = lowR(d > 0 ? w - rc : w, d > 0 ? w : w + rc);
          // past the end of the part the tools work down to the tenon (a ball rolls off the
          // edge onto it, Parting cuts it to size): as low as that, if lower
          var te = ts.filter(function (q) { return q.side === side; })[0];
          if (te) z = Math.min(z, te.r);
          if (!isFinite(z)) return;
          if (R + clr - c.h0 > z + 0.05) { rb = Math.min(rb, z + c.h0 - clr - lv - 0.5); reach = Math.max(reach, rc); }
        });
      });
      if (!isFinite(rb)) return;
      var t = ts.filter(function (q) { return q.side === side; })[0];
      rb = Math.max(rb, t ? t.r : 0, 0.5);
      if (rb >= R - 0.1) return;
      // At the tailstock end the keep-away is for the live centre, a narrow cone in the middle
      // of the stock's end: a band that keeps the tool's tip well above it (tailTipClear) runs
      // on to the end of the stock. The holder checks still keep the tool and nut off the
      // centre and the tailstock body. At the chuck end the keep-away from the jaws stands.
      var lim = d > 0 ? (rb >= tailTipClear(job) ? job.tailstock_x : keepHi) : keepLo;
      // as far as a nut reaches from the furthest a tool works at this end of the part
      var far = d > 0 ? Math.max(w, part.max[0] + rT) : Math.min(w, part.min[0] - rT);
      // Parting works the whole length of the tenon, out to its far end
      var tp = ts.filter(function (q) { return q.side === side; })[0];
      if (tp && ops.indexOf('parting') >= 0) far = d > 0 ? Math.max(far, tp.x1) : Math.min(far, tp.x0);
      var x1 = far + d * reach, xc = x1 + d * (R - rb);
      // a ring of full stock narrower than the nut's reach left past the chamfer holds
      // nothing up, and it's what a nut would catch: the band runs on to the limit instead
      if (d * (lim - xc) < reach) x1 = xc = lim;
      if (d * (x1 - lim) > 0) x1 = lim;
      if (d * (xc - lim) > 0) xc = lim;
      // too narrow to be worth a pass, unless it runs off the end of the stock: then it's the
      // sliver roughing's last pass stops short of (a fraction of a millimetre, full size),
      // just what a nut catches. Roughing's last pass then runs off the end at the band's height.
      var offEnd = d > 0 && x1 >= job.tailstock_x - 1e-6;
      if (!offEnd && !(d * (x1 - w) >= job.rough.tool_dia)) return;
      out.push({ side: side, x0: d > 0 ? w : x1, x1: d > 0 ? x1 : w, xc: xc, r: rb, R: R });
    });
    return out;
  }
  // How high above the axis a tool's tip at the very end of the stock stays clear of the live
  // centre: the holder's clearance above a quarter of the centre's cone (more than a centre is
  // ever pushed into the wood)
  // how far past the end of the stock a pass that runs off it goes, so not even a sliver is left
  var END_PAST = 0.5;
  function tailTipClear(job) { return num(job.rig && job.rig.centre && job.rig.centre.dia) / 2 * 0.25 + clearOf(job); }
  // an envelope wall, [a, b] (full stock) or [a, b, r at a, r at b], and what stock it is
  function wallOf(kind, a, b, ra, rb) { var w = ra === undefined ? [a, b] : [a, b, ra, rb]; w.kind = kind; return w; }
  // the band's profile as envelope walls: [a, b, r at a, r at b]
  function reliefWalls(bands) {
    var w = [];
    (bands || []).forEach(function (b) {
      w.push(wallOf('relief', b.x0, b.x1, b.r, b.r));
      if (b.side === 'tailstock') { if (b.xc > b.x1 + 1e-6) w.push(wallOf('relief', b.x1, b.xc, b.r, b.R)); }
      else if (b.x0 > b.xc + 1e-6) w.push(wallOf('relief', b.xc, b.x0, b.R, b.r));
    });
    return w;
  }
  // What the cutters work against: the part plus its tenons. Bounds stay the part's; an
  // end with a tenon goes all the way round the axis, so the tools may run past it.
  function workMesh(job, mb) {
    var ts = tenonList(job, mb), ends = { lo: !mb.ends || mb.ends.lo, hi: !mb.ends || mb.ends.hi };
    var tris = mb.tris;
    if (ts.length) {
      var parts = ts.map(function (t) { return cylinderTris(t.x0, t.x1, t.r, 128); });
      var n = mb.tris.length + parts.reduce(function (a, p) { return a + p.length; }, 0);
      tris = new Float32Array(n);
      tris.set(mb.tris, 0);
      var o = mb.tris.length;
      parts.forEach(function (p) { tris.set(p, o); o += p.length; });
      ts.forEach(function (t) { if (t.side === 'chuck') ends.lo = true; else ends.hi = true; });
    }
    // A tapered tool's cone reaches well out from its tip: the stock past what roughing cut
    // is a wall it must not run into. (A plain ball never gets near it.)
    var walls = [], solid = tris;              // part + tenons, without the walls
    var bands = job.rough && job.rough.enabled ? reliefBands(job, { min: mb.min, max: mb.max, tris: mb.tris }, ends, roughRange(job, { min: mb.min, max: mb.max, ends: ends })) : [];
    if (bands.length) {
      // roughing drops onto the band and its chamfer like any other surface
      var bt = [];
      bands.forEach(function (b) {
        bt.push(cylinderTris(b.x0, b.x1, b.r, 128));
        // a band that runs to its limit has no chamfer: no flat ring there for roughing's
        // last pass to catch on (at the end of the stock there's nothing past it at all)
        if (Math.abs(b.side === 'tailstock' ? b.xc - b.x1 : b.x0 - b.xc) > 1e-6)
          bt.push(b.side === 'tailstock' ? coneTris(b.x1, b.xc, b.r, b.R, 128) : coneTris(b.xc, b.x0, b.R, b.r, 128));
      });
      var t1 = new Float32Array(tris.length + bt.reduce(function (a, q) { return a + q.length; }, 0)), o1 = tris.length;
      t1.set(tris, 0);
      bt.forEach(function (q) { t1.set(q, o1); o1 += q.length; });
      tris = t1;
    }
    if (taperOps(job).length && job.rough && job.rough.enabled && !job._test_no_walls) {
      var rr = roughRange(job, { min: mb.min, max: mb.max, ends: ends, bands: bands }), rR = job.rough.tool_dia / 2, R = stockMaxRadius(job);
      // roughing's passes sit on its X grid from the low end: the last one can stop short of rr[1]
      rr[1] = rr[0] + Math.floor((rr[1] - rr[0]) / job.rough.x_grid + 1e-9) * job.rough.x_grid;
      if (rr[0] - rR > job.chuck_face_x + 0.01) walls.push([job.chuck_face_x, rr[0] - rR]);
      if (rr[1] + rR < job.tailstock_x - 0.01) walls.push([rr[1] + rR, job.tailstock_x]);
      if (walls.length) {
        var wt = walls.map(function (w) { return cylinderTris(w[0], w[1], R, 128); }), add = wt.reduce(function (a, p) { return a + p.length; }, 0);
        var t2 = new Float32Array(tris.length + add);
        t2.set(tris, 0);
        var o2 = tris.length;
        wt.forEach(function (p) { t2.set(p, o2); o2 += p.length; });
        tris = t2;
      }
    }
    return { tris: tris, solid: solid, wallTri: solid.length / 9, count: tris.length / 9, min: mb.min, max: mb.max, rmax: mb.rmax, ends: ends, tenons: ts, walls: walls, bands: bands, raw: mb };
  }

  // ---------------------------------------------------------------- planning

  // Tool-centre X range. The contact point, not the cutter, has to reach the ends of the
  // part, so the centre runs past each end: a flat end mill by nearly its radius (its
  // bottom still sits on the end edge), a ball by half its radius (it rolls just over the
  // edge, at most 0.13 x radius below it). Never into the chuck or tailstock keep-outs.
  function xLimits(job, mb, toolDia, over, keepR) {
    var r = toolDia / 2, e = (over === undefined ? 0.98 : over) * r, k = keepR || r;
    var ends = mb.ends || { lo: true, hi: true };
    var lo = chuckLo(job, k);
    var hi = job.tailstock_x - job.tailstock_clearance - k;
    // an end that doesn't surround the axis keeps the whole cutter over the part
    var wantLo = (job.x_start !== null && job.x_start !== '' && isFinite(job.x_start)) ? Number(job.x_start) : ends.lo ? mb.min[0] - e : mb.min[0] + r;
    var wantHi = (job.x_end !== null && job.x_end !== '' && isFinite(job.x_end)) ? Number(job.x_end) : ends.hi ? mb.max[0] + e : mb.max[0] - r;
    return [Math.max(lo, wantLo), Math.min(hi, wantHi)];
  }

  // Roughing's tool-centre range. With a tapered tool to follow, roughing clears further
  // past each end that goes round the axis, so the cone has room beside the part's end.
  function roughRange(job, mb) {
    var rr = xLimits(job, mb, job.rough.tool_dia), r = job.rough.tool_dia / 2, ends = mb.ends || { lo: true, hi: true };
    var keepLo = chuckLo(job, r), keepHi = job.tailstock_x - job.tailstock_clearance - r;
    var setLo = job.x_start !== null && job.x_start !== '' && isFinite(job.x_start), setHi = job.x_end !== null && job.x_end !== '' && isFinite(job.x_end);
    taperOps(job).forEach(function (op) {
      var reach = taperReach(cutterOf(job, op));
      if (ends.lo && !setLo) rr[0] = Math.max(keepLo, Math.min(rr[0], mb.min[0] - reach + r));
      if (ends.hi && !setHi) rr[1] = Math.min(keepHi, Math.max(rr[1], mb.max[0] + reach - r));
    });
    // a tenon set longer than that: roughing takes it down to size all the way out, unless
    // Parting does that at the end (the tenon stays thick stock, and stiff, while carving)
    var parts = !!(job.parting && job.parting.enabled);
    var Lc = parts ? 0 : tenonLen(job, 'chuck'), Lt = parts ? 0 : tenonLen(job, 'tailstock');
    if (Lc > 0 && ends.lo && !setLo) rr[0] = Math.max(keepLo, Math.min(rr[0], mb.min[0] - Lc + r));
    if (Lt > 0 && ends.hi && !setHi) rr[1] = Math.min(keepHi, Math.max(rr[1], mb.max[0] + Lt - r));
    // the relief beside an end of the part (reliefBands), chamfer included
    (mb.bands || []).forEach(function (b) {
      // (run off the end of the stock, the last pass goes END_PAST past it: nothing left there)
      var past = b.xc >= job.tailstock_x - 1e-6 ? END_PAST : 0;
      if (b.side === 'tailstock' && !setHi) rr[1] = Math.min(Math.max(keepHi, b.xc - r + past), Math.max(rr[1], b.xc - r + past));
      if (b.side === 'chuck' && !setLo) rr[0] = Math.max(keepLo, Math.min(rr[0], b.xc + r));
    });
    return rr;
  }

  // The X range a tapered tool's axis can be in without its cone reaching the uncut stock
  // past what roughing cut ([-Inf, Inf] when there are no walls)
  function wallLimits(mb, c) {
    var lo = -Infinity, hi = Infinity;
    var mid = (mb.min[0] + mb.max[0]) / 2;   // the chuck end's wall ends left of the part's middle, the tailstock's starts right of it
    (mb.walls || []).forEach(function (w) {
      if (w[1] <= mid) lo = Math.max(lo, w[1] + c.maxR + 0.05);
      else if (w[0] >= mid) hi = Math.min(hi, w[0] - c.maxR - 0.05);
    });
    return [lo, hi];
  }

  // ---- corners (square / rectangular stock)
  function cornersActive(job) {
    return !!(job.corners && job.corners.enabled && stockHalf(job));
  }
  // Stock rectangle at A where the corner at part angle phi points up (machine Y, Z)
  function stockPolyAt(job, phi) {
    var h = stockHalf(job), c = Math.cos(phi), s = Math.sin(phi);
    return [[h[0], h[1]], [h[0], -h[1]], [-h[0], -h[1]], [-h[0], h[1]]].map(function (v) {
      return [v[0] * c - v[1] * s, v[0] * s + v[1] * c];
    });
  }
  function sliceY(poly, z) {
    var lo = Infinity, hi = -Infinity;
    for (var i = 0; i < poly.length; i++) {
      var a = poly[i], b = poly[(i + 1) % poly.length];
      if ((a[1] - z) * (b[1] - z) <= 0 && a[1] !== b[1]) {
        var y = a[0] + (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]);
        if (y < lo) lo = y;
        if (y > hi) hi = y;
      }
    }
    return [lo, hi];
  }
  // a convex outline ([y, z] points) cut back to the side of a flat at `depth` along angle phi
  function clipPoly(poly, phi, depth) {
    var sp = Math.sin(phi), cp = Math.cos(phi), out = [];
    for (var i = 0; i < poly.length; i++) {
      var a = poly[i], b = poly[(i + 1) % poly.length], da = a[0] * sp + a[1] * cp - depth, db = b[0] * sp + b[1] * cp - depth;
      if (da <= 0) out.push(a);
      if ((da < 0 && db > 0) || (da > 0 && db < 0)) { var f = da / (da - db); out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]); }
    }
    return out;
  }
  // how far the corners between the flats of a rounded stock may stand out of the round (mm)
  var ROUND_TOL = 0.1;
  // Each corner is faced flat at the depth where the facet just touches the largest round
  // that fits the stock, but never closer to the part than `leave`. With `corners.round` it
  // carries on: flats half way between the ones before, then half way between those, each cut
  // from what the ones before left, until the stock is round to within ROUND_TOL (64 flats
  // on 3" stock). The flats are in the order they're cut.
  function cornerPlan(job, mb) {
    if (!cornersActive(job)) return null;
    var c = job.corners, h = stockHalf(job), R = Math.hypot(h[0], h[1]);
    var lim = xLimits(job, mb, c.tool_dia);
    if (!(lim[1] > lim[0])) return null;
    // Beside an end with a relief (reliefBands), the corners come off there too, out to where
    // the band's chamfer meets the full stock, as deep as over the part (over the chamfer, no
    // deeper than it: cornerFloor): usually that's all the room the nut needs
    var cr = c.tool_dia / 2, bands = mb.bands || [];
    var setLo = job.x_start !== null && job.x_start !== '' && isFinite(job.x_start), setHi = job.x_end !== null && job.x_end !== '' && isFinite(job.x_end);
    bands.forEach(function (b) {
      if (b.side === 'chuck' && !setLo) lim[0] = Math.min(lim[0], Math.max(chuckLo(job, cr), b.xc + cr));
      if (b.side === 'tailstock' && !setHi) lim[1] = Math.max(lim[1], b.xc >= job.tailstock_x - 1e-6 ? job.tailstock_x - cr + END_PAST : Math.min(job.tailstock_x - job.tailstock_clearance - cr, b.xc - cr));
    });
    var target = Math.min(h[0], h[1]), t = mb.solid || mb.tris, out = [], skipped = 0;
    // how deep a flat at angle phi goes: to the round, or as close to the part as `leave`
    var depthAt = function (phi) {
      var sp = Math.sin(phi), cp = Math.cos(phi), maxDot = -Infinity;
      for (var i = 0; i < t.length; i += 3) {
        var d = t[i + 1] * sp + t[i + 2] * cp;
        if (d > maxDot) maxDot = d;
      }
      return Math.max(target, maxDot + c.leave);
    };
    [[1, 1], [1, -1], [-1, -1], [-1, 1]].forEach(function (sg) {
      var phi = Math.atan2(sg[0] * h[0], sg[1] * h[1]);            // from +Z toward +Y
      if (phi < 0) phi += 2 * Math.PI;
      var depth = depthAt(phi);
      if (depth > R - 0.05) { skipped++; return; }
      var poly = stockPolyAt(job, phi), levels = [], z = R;
      while (z > depth + 1e-6) {
        z = Math.max(depth, z - c.stepdown);
        var sl = sliceY(poly, z);
        levels.push({ z: z, y0: sl[0], y1: sl[1] });
      }
      out.push({ phi: phi, depth: depth, levels: levels });
    });
    out.sort(function (a, b) { return a.phi - b.phi; });
    var faced = out.length, startR = 0;
    if (c.round) {
      // what the four corners left, in the part's own frame, cut back flat by flat
      var cur = [[h[0], h[1]], [h[0], -h[1]], [-h[0], -h[1]], [-h[0], h[1]]];
      out.forEach(function (cn) { cur = clipPoly(cur, cn.phi, cn.depth); });
      var N = 8;
      while (N < 256 && target * (1 / Math.cos(Math.PI / N) - 1) > ROUND_TOL) N *= 2;
      for (var st = N / 4; st >= 1; st /= 2) {
        for (var q = 0; q < N; q += st) {
          if (st < N / 4 && (q / st) % 2 === 0) continue;          // done a round before
          var ph = q * 2 * Math.PI / N, sq = Math.sin(ph), cq = Math.cos(ph), dq = depthAt(ph), top = -Infinity;
          cur.forEach(function (v) { top = Math.max(top, v[0] * sq + v[1] * cq); });
          if (!(top > dq + 0.02)) continue;                         // nothing stands above this flat
          var pr = cur.map(function (v) { return [v[0] * cq - v[1] * sq, v[0] * sq + v[1] * cq]; }), lv2 = [], zq = top;
          while (zq > dq + 1e-6) {
            zq = Math.max(dq, zq - c.stepdown);
            var s2 = sliceY(pr, zq);
            if (s2[1] >= s2[0]) lv2.push({ z: zq, y0: s2[0], y1: s2[1] });
          }
          if (lv2.length) out.push({ phi: ph, depth: dq, levels: lv2, flat: true });
          cur = clipPoly(cur, ph, dq);
        }
      }
      // (the corners of what's left: exactly what roughing starts from)
      cur.forEach(function (v) { startR = Math.max(startR, Math.hypot(v[0], v[1])); });
    } else {
      // largest radius left once the corners are off (what roughing starts from)
      for (var k = 0; k < 720; k++) {
        var th = k * Math.PI / 360, r = stockRadiusAt(job, th * 180 / Math.PI * job.a_sign);
        out.forEach(function (cn) {
          var cd = Math.cos(th - cn.phi);
          if (cd > 1e-9) r = Math.min(r, cn.depth / cd);
        });
        if (r > startR) startR = r;
      }
    }
    return { corners: out, faced: faced, round: !!c.round, lo: lim[0], hi: lim[1], startR: startR, skipped: skipped, bands: bands, leave: c.leave };
  }
  // The lowest a flat cutter centred at x (radius hw) may go over the chamfer of a relief band
  // (where the band comes back up to the full stock): the chamfer plus `leave`, at the band's
  // outer side of the cutter. -Infinity over the part and over the flat of the band: there the
  // corner's own depth decides, so the corners come off beside the part as deep as over it
  // (unless the collet nut needs the tool higher: cornerHold).
  function cornerFloor(cp, x, hw, leave) {
    var f = -Infinity;
    ((cp && cp.bands) || []).forEach(function (b) {
      var d = b.side === 'tailstock' ? 1 : -1, xo = x + d * hw;
      var past = d * (xo - (d > 0 ? b.x1 : b.x0));          // how far past the flat of the band
      if (past <= 1e-6) return;                              // over the part, or the flat of the band
      var r = Math.min(b.R, b.r + past);                    // 45 degree chamfer
      if (d * (xo - b.xc) > 0 && Math.abs(b.xc - (d > 0 ? b.x1 : b.x0)) > 1e-6) r = b.R;
      f = Math.max(f, r + (leave || 0));
    });
    return f;
  }
  // The lowest Corners' tip may go at (x, y) for its holder: the collet nut and spindle clear
  // of the chuck, the tailstock and the live centre, and of the stock Corners leaves full size
  // past its ends (the strip beside the jaws, say). -Infinity: nothing near.
  function cornerHold(job, p, x, y) {
    var st = stackOf(job, 'corners');
    return Math.max(fixtureFloor(job, st, p.fixtures || [], x, y).z, p.envCorners ? materialFloor(job, st, p.envCorners, x, y).z : -Infinity);
  }
  // The Y positions of a corner level's passes (tool centres), from its high side across
  function cornerCentres(lv, rad, so) {
    var w = lv.y1 - lv.y0, out = [];
    if (w <= 2 * rad) return [(lv.y0 + lv.y1) / 2];
    var n = Math.ceil((w - 2 * rad) / so - 1e-9) + 1;
    for (var k = 0; k < n; k++) out.push(lv.y1 - rad - k * (w - 2 * rad) / (n - 1));
    return out;
  }
  // How far the stock still reaches from the axis between X xa and xb once Corners has run:
  // from the heights its last passes were at (`cp.done`, written by genCorners: a pass kept up
  // for the holder or a band's chamfer leaves more). Roughing starts each column from this.
  function cornersLeft(job, cp, xa, xb) {
    var d = cp && cp.done, R = stockMaxRadius(job);
    if (!d) return R;
    var cr = d.rad, dx = (d.hi - d.lo) / d.n, E = 1e-6;
    // where what covers a spot changes: a pass's cutter reaches cr either side of its centre
    var bp = [xa, xb];
    for (var k = 0; k <= d.n; k++) [d.lo + k * dx - cr, d.lo + k * dx + cr].forEach(function (b) { if (b > xa && b < xb) bp.push(b); });
    bp.sort(function (a, b) { return a - b; });
    var zs = d.z.map(function () { return -Infinity; });
    for (var q = 0; q < bp.length - 1; q++) {
      var X = (bp[q] + bp[q + 1]) / 2;
      if (bp[q + 1] - bp[q] < E && bp.length > 2) continue;
      var k0 = Math.max(0, Math.floor((X - cr - d.lo) / dx) - 1), k1 = Math.min(d.n - 1, Math.ceil((X + cr - d.lo) / dx));
      d.z.forEach(function (z, c) {
        var m = Infinity;
        for (var s = k0; s <= k1; s++) {
          if (d.lo + s * dx - cr - E > X || d.lo + (s + 1) * dx + cr + E < X) continue;   // that stretch of the pass doesn't reach here
          m = Math.min(m, Math.max(z[s], z[s + 1]));
        }
        zs[c] = Math.max(zs[c], m);
      });
    }
    if (zs.every(function (z, c) { return z <= d.depth[c] + 1e-6; })) return d.startR;
    var key = zs.map(function (z) { return isFinite(z) ? z.toFixed(3) : 'x'; }).join(','), memo = d.memo || (d.memo = {});
    if (memo[key] !== undefined) return memo[key];
    var out = 0;
    for (var t = 0; t < 720; t++) {
      var th = t * Math.PI / 360, r = stockRadiusAt(job, th * 180 / Math.PI * job.a_sign);
      for (var c2 = 0; c2 < zs.length; c2++) {
        var cd = Math.cos(th - d.phi[c2]);
        if (isFinite(zs[c2]) && cd > 1e-9) r = Math.min(r, zs[c2] / cd);
      }
      if (r > out) out = r;
    }
    return (memo[key] = out);
  }

  // ---------------------------------------------------------------- threads
  // A screw thread cut by a V bit (or a flat one) pointing straight at the axis at Y0 while A
  // turns and X follows: the bit goes along the groove, trip after trip, deeper each time. The
  // part is a plain rod there, already at the thread's outside size: the other strategies make
  // it, Threads only cuts the grooves. Sizes in mm; x0, x1 from the part's chuck end.
  //   A form gives the groove from the pitch: the angle between its sides, the flat left on
  // top (crest) and the depth. `fit` comes off the diameter so it turns in its nut.
  function tanD(d) { return Math.tan(d * Math.PI / 180); }
  var THREAD_FORMS = {
    // to the bit's point at the bottom: no flat there to clear
    wood: { name: 'V for wood', fit: 0.5, make: function (p, a) { return { angle: a || 60, crest: 0.1 * p, depth: 0.9 * p / (2 * tanD((a || 60) / 2)) }; }, nut: function (p, t) { return Number(t.depth); } },
    // Unified and ISO metric external: 17/24 of the sharp V's height
    v60: { name: 'Standard 60° V', fit: 0.1, make: function (p) { return { angle: 60, crest: p / 8, depth: 0.6134 * p }; }, nut: function (p) { return 0.5413 * p; } },
    // ASME B1.5 general purpose: 0.010 in of clearance at the bottom (0.005 finer than 10 TPI)
    acme: { name: 'Acme (29°)', fit: 0.2, make: function (p) { return { angle: 29, crest: 0.3707 * p, depth: p / 2 + (p < 2.54 - 1e-6 ? 0.127 : 0.254) }; }, nut: function (p) { return p / 2; } },
    // DIN 103 / ISO 2904: the clearance at the bottom goes by the pitch
    tr: { name: 'Trapezoidal (30°)', fit: 0.2, make: function (p) { return { angle: 30, crest: 0.366 * p, depth: p / 2 + (p > 12 ? 1 : p > 5 ? 0.5 : p >= 2 ? 0.25 : 0.15) }; }, nut: function (p) { return p / 2; } }
  };
  var THREAD_KINDS = (function () {
    var IN = 25.4, fr = { 0.5: '1/2', 0.625: '5/8', 0.75: '3/4', 0.875: '7/8', 1: '1', 1.125: '1-1/8', 1.1875: '1-3/16', 1.25: '1-1/4', 1.375: '1-3/8', 1.5: '1-1/2', 1.75: '1-3/4', 2: '2', 2.25: '2-1/4', 2.5: '2-1/2', 3: '3' };
    var inch = function (k, d, t, form, x) { x = x || {}; return Object.assign({ id: k + '-' + d + 'x' + t + (x.starts ? 'x' + x.starts : ''), name: fr[d] + '″ × ' + t + ' TPI' + (x.starts ? ', ' + x.starts + ' starts' : '') + (x.by ? ' · ' + x.by : ''), d: d * IN, p: IN / t, form: form, starts: 1 }, x); };
    var mm = function (k, d, p, form, pre, x) { x = x || {}; return Object.assign({ id: k + '-' + d + 'x' + p, name: pre + d + ' × ' + p + (x.by ? ' · ' + x.by : ''), d: d, p: p, form: form, starts: 1 }, x); };
    var NOANG = 'The maker gives the size and pitch but not the angle, so the angle is our choice. Cut your own nut to match.';
    return [
      { id: 'vise', name: 'Wooden vise screws', list: [
        inch('vise', 2.5, 2, 'wood', { angle: 90, by: 'leg vise', src: 'The size Lake Erie Toolworks sells. ' + NOANG }),
        inch('vise', 3, 2, 'wood', { angle: 90, starts: 2, by: 'fast, 1″ a turn', src: 'Like Lake Erie Toolworks’ double-start screw. ' + NOANG }),
        inch('vise', 2, 3, 'wood', { angle: 60, by: 'bench screw', src: 'What woodworkers’ forums suggest for 2″. There’s no standard behind it.' }),
        inch('vise', 1.5, 6, 'wood', { angle: 60, by: 'clamps, small vises', src: 'A common 1-1/2″ wood tap and die size.' })] },
      { id: 'metalvise', name: 'Metal vise screw sizes', list: [
        inch('metalvise', 1.25, 4, 'acme', { by: 'Benchcrafted tail vise', src: 'Fits a 1-1/4″ × 4 TPI Acme nut. (Standard Acme at this size is 5 TPI.)' }),
        inch('metalvise', 1.1875, 3, 'acme', { by: 'Taytools leg vise', src: 'The size Taytools lists. Not a standard Acme size.' }),
        inch('metalvise', 1.125, 5.5, 'acme', { by: 'Veritas front vise', src: 'Veritas gives the size, not the shape. Acme is our guess: check it against your nut.' }),
        mm('metalvise', 28, 5, 'tr', 'Tr ', { by: 'European bench', src: 'European bench screws are sold as about 27 to 28 mm trapezoidal. Measure yours: the pitch is rarely given.' })] },
      { id: 'tapmm', name: 'Wood taps (European sizes)', list: [[10, 9], [13, 8], [16, 7], [19, 6], [22, 5.5], [25, 5], [28, 4.5], [32, 4], [38, 3.5], [44, 3], [50, 2.5], [62, 2]].map(function (q) {
        return { id: 'tapmm-' + q[0], name: q[0] + ' mm × ' + q[1] + ' TPI', d: q[0], p: IN / q[1], form: 'wood', angle: 60, starts: 1, src: 'From Weiblen’s wood tap list, so you can buy a tap for the nut. They don’t give the angle: try it on scrap.' }; }) },
      { id: 'tapin', name: 'Wood taps (inch sizes)', list: [[0.5, 8], [0.75, 6], [1, 6], [1.25, 6], [1.5, 6]].map(function (q) { return inch('tapin', q[0], q[1], 'wood', { angle: 60, src: 'The usual inch wood tap and die set. Try the fit on scrap.' }); }) },
      { id: 'acme', name: 'Acme (inch)', list: [[0.5, 10], [0.625, 8], [0.75, 6], [0.875, 6], [1, 5], [1.125, 5], [1.25, 5], [1.375, 4], [1.5, 4], [1.75, 4], [2, 4], [2.25, 3], [2.5, 3], [3, 2]].map(function (q) { return inch('acme', q[0], q[1], 'acme', { src: 'Standard: ASME B1.5.' }); }) },
      { id: 'tr', name: 'Trapezoidal (metric)', list: [[12, 3], [16, 4], [20, 4], [24, 5], [28, 5], [30, 6], [32, 6], [36, 6], [40, 7], [50, 8], [60, 9]].map(function (q) { return mm('tr', q[0], q[1], 'tr', 'Tr ', { src: 'Standard: DIN 103 / ISO 2904.' }); }) },
      { id: 'unc', name: 'Bolt threads (inch, UNC)', list: [[0.5, 13], [0.625, 11], [0.75, 10], [1, 8], [1.25, 7], [1.5, 6], [2, 4.5]].map(function (q) { return inch('unc', q[0], q[1], 'v60', { src: 'Standard: coarse Unified (UNC).' }); }) },
      { id: 'metric', name: 'Bolt threads (metric, M)', list: [[12, 1.75], [16, 2], [20, 2.5], [24, 3], [30, 3.5], [36, 4], [42, 4.5], [48, 5]].map(function (q) { return mm('metric', q[0], q[1], 'v60', 'M', { src: 'Standard: ISO metric coarse.' }); }) }
    ];
  })();
  function threadPreset(id) {
    for (var i = 0; i < THREAD_KINDS.length; i++) for (var k = 0; k < THREAD_KINDS[i].list.length; k++) if (THREAD_KINDS[i].list[k].id === id) return THREAD_KINDS[i].list[k];
    return null;
  }
  // the sizes a preset (or one of My threads, which carries its own) sets on a thread
  function threadApply(t, q) {
    var F = THREAD_FORMS[q.form] || THREAD_FORMS.wood;
    Object.assign(t, F.make(q.p, q.angle), { d: q.d, p: q.p, starts: q.starts || 1, form: q.form, fit: F.fit, preset: q.id });
    ['angle', 'depth', 'crest', 'fit'].forEach(function (k) { if (q[k] !== undefined && q.own) t[k] = q[k]; });
    t.stepdown = t.depth > 4 ? 1 : 0.5;
    delete t.from;
    return t;
  }
  // after one size is typed in: the ones that follow from it. The pitch redoes the flat and the
  // depth; the angle, the depth (as deep as fits under the flat on top)
  function threadChanged(t, k) {
    var F = THREAD_FORMS[t.form] || THREAD_FORMS.wood;
    if (k === 'form') { Object.assign(t, F.make(Number(t.p), t.form === 'wood' ? 60 : 0)); t.fit = F.fit; }
    else if (k === 'p') { var m = F.make(Number(t.p), Number(t.angle)); t.crest = m.crest; t.depth = m.depth; }
    else if (k === 'angle') {
      t.depth = Math.min(F.make(Number(t.p), Number(t.angle)).depth, (Number(t.p) - Number(t.crest)) / 2 / tanD(Number(t.angle) / 2));
      t.form = 'wood';
    }
    return t;
  }
  // what follows from the sizes: the flat at the bottom (root), how far it goes in a turn (lead),
  // the outside radius (R), half the groove's width on top (w), the slope of the thread (deg)
  function threadGeo(t) {
    var p = Number(t.p), D = Number(t.depth), st = Math.max(1, Math.round(Number(t.starts) || 1)), tn = tanD(Number(t.angle) / 2);
    var root = p - Number(t.crest) - 2 * D * tn, R = (Number(t.d) - (Number(t.fit) || 0)) / 2;
    return { p: p, D: D, tn: tn, starts: st, root: root, lead: p * st, R: R, core: R - D, w: Math.max(0, root) / 2 + D * tn, hand: t.hand === 'L' ? -1 : 1, slope: Math.atan(p * st / (Math.PI * Math.max(0.1, Number(t.d) - D))) * 180 / Math.PI };
  }
  function threadNutBore(t) { return Math.max(0, Number(t.d) - 2 * (THREAD_FORMS[t.form] || THREAD_FORMS.wood).nut(Number(t.p), t)); }
  // The nut's side: the same thread grown by a gap all round (square to its faces), as a body to take away
  // from a block. It runs the whole length, with no fades or chamfers, and lines up with the screw: same
  // place, same turn. len is the part's; x from its chuck end. The groove gets narrower as its sides
  // come in, and when they meet above its bottom it's that much less deep.
  function threadCutter(t, gap, len) {
    gap = Math.max(0, Number(gap) || 0);
    var o = threadOn(t, { min: [0, 0, 0], max: [len, 0, 0] }), g = o.g, a = Math.atan(g.tn), r0 = Math.max(0, g.root) / 2 - gap * (1 - Math.sin(a)) / Math.cos(a), D = g.D;
    if (r0 < 0) { D += r0 / g.tn; r0 = 0; }
    if (!(D > 0.05)) return null;
    var w = r0 + D * g.tn, G = Object.assign({}, g, { R: g.R + gap, D: D, core: g.R + gap - D, root: 2 * r0, w: w });
    if (2 * w > g.p + 1e-9) return null;
    return Object.assign({}, o, { g: G, ends: ['none', 'none'], cLo: -Infinity, cHi: Infinity, x0: o.x0, x1: o.x1, run: true });
  }
  // the bit: tip width, half angle, and how deep a groove it can cut
  function threadBit(t) {
    var dia = Number(t.tool_dia), a = Math.max(0, Number(t.tip_angle) || 0), tip = a > 0 ? Math.max(0, Number(t.tip_dia) || 0) : dia, th = tanD(a / 2);
    return { a: a, tip: tip, th: th, dia: dia, reach: a > 0 ? (dia - tip) / 2 / th : Number(t.tool_length) || 3 * dia };
  }
  // does a bit cut this thread? null, or what's wrong ('sizes', 'angle', 'tip', 'reach')
  function threadBitBad(t, bit) {
    var g = threadGeo(t), b = bit || threadBit(t);
    if (g.root < -0.01) return 'sizes';
    if (b.a > Number(t.angle) + 0.5) return 'angle';
    if (b.tip > g.root + 0.01) return 'tip';
    if (!b.a && b.reach < g.D - 0.01) return 'reach';      // (a V bit that's shorter goes down in layers: threadTrips)
    return null;
  }
  // Where the bit's tip goes across the groove (x) and down (d), one trip along the thread
  // each. A bit with the thread's angle goes down the middle, then out to each side. When its
  // sloped sides are shorter than the groove is deep it does that in layers, each no deeper than
  // they reach, so its straight part only goes where the layer above has cleared the groove to
  // its walls. A narrower bit works across at every depth.
  function threadTrips(t) {
    var g = threadGeo(t), b = threadBit(t), sd = Math.max(0.05, Number(t.stepdown) || 1), list = [], i, j, m, o, d;
    var same = Math.abs(Number(t.angle) - b.a) < 1.5, side = Math.max(0, g.root - b.tip) / 2, layers = 1, n = 0;
    if (threadBitBad(t, b)) return { list: [], same: same, side: 0, depths: 0, layers: 0 };
    var reach = !b.a || b.reach >= g.D - 0.01 ? g.D : Math.max(0.2, 0.95 * b.reach);    // (its widest edge isn't left to cut)
    var half = function (q) { return (g.root + 2 * (g.D - q) * g.tn - b.tip) / 2; };
    if (same) {
      // how far apart the trips out to the sides are, and the ridges they leave between them:
      // the next layer goes down that much less, so the straight part stays above those too
      var over = 0.6 * b.tip + sd * b.th, more = reach, from = 0, to;
      if (reach < g.D) { over = Math.min(over, 0.6 * b.tip + 0.5 * b.reach * b.th); more = reach - Math.max(0, over - b.tip) / 2 / b.th; }
      over = Math.max(0.15, over);
      for (layers = 0; from < g.D - 1e-6; layers++, from = to) {
        to = Math.min(g.D, from + (layers ? more : reach));
        var q = Math.max(1, Math.ceil((to - from) / sd - 1e-6));
        for (i = 1; i <= q; i++) list.push({ x: 0, d: from + (to - from) * i / q });
        n += q; o = half(to);
        if (o < 0.005) continue;
        m = Math.max(1, Math.ceil(o / over - 1e-9));
        [-1, 1].forEach(function (s) { for (j = 1; j <= m; j++) list.push({ x: s * o * j / m, d: to }); });
      }
    } else {
      sd = Math.min(sd, reach); n = Math.max(1, Math.ceil(g.D / sd - 1e-6));
      over = Math.max(0.15, 0.6 * b.tip + g.D / n * b.th);
      for (i = 1; i <= n; i++) {
        d = g.D * i / n; o = half(d);
        if (o < 0.005) { list.push({ x: 0, d: d }); continue; }
        m = Math.max(1, Math.ceil(2 * o / over - 1e-9));
        for (j = 0; j <= m; j++) list.push({ x: -o + 2 * o * j / m, d: d });
      }
    }
    return { list: list, same: same, side: side < 0.005 ? 0 : side, depths: n, layers: layers, reach: reach };
  }
  // a V bit's angle between its sides, from its name in the Tool Library ("60° V-bit", "30 deg
  // engraver"), or twice the angle per side it has there; 0 when neither says. A tapered ball is
  // kept as a V bit too, and isn't one
  function vBitAngle(name, taper) {
    name = String(name || '');
    if (/ball/i.test(name)) return 0;
    var m = name.match(/(\d+(?:\.\d+)?)\s*-?\s*(?:°|º|deg)/i), a = m ? Number(m[1]) : 0;
    if (!(a >= 10 && a <= 150)) a = Number(taper) > 0 ? (Number(taper) > 45 ? Number(taper) : 2 * Number(taper)) : 0;
    return a >= 10 && a <= 150 ? a : 0;
  }
  // a drawn shape made a plain rod of radius r from a to b (from its chuck end), the rest as it is
  function shapeBand(pts, secs, a, b, r) {
    var P = shapeFix(pts), len = P[P.length - 1].x, poly = shapePoly(P), out = [], E = 0.01;
    a = Math.max(0, a); b = Math.min(len, b);
    var rAt = function (x) {
      for (var i = 1; i < poly.length; i++) { var p = poly[i - 1], q = poly[i], px = p[0], qx = q[0], pr = p[1], qr = q[1]; if (x <= qx + 1e-9 && qx - px > 1e-9) return pr + (qr - pr) * Math.max(0, Math.min(1, (x - px) / (qx - px))); }
      return r;
    };
    if (a > E) { out = P.filter(function (p) { return p.x < a - E; }); out.push({ x: a, r: rAt(a - E), s: false }); }
    out.push({ x: a > E ? a : 0, r: r, s: false }, { x: b < len - E ? b : len, r: r, s: false });
    if (b < len - E) { out.push({ x: b, r: rAt(b + E), s: false }); out = out.concat(P.filter(function (p) { return p.x > b + E; })); }
    var cut = [];
    (secs || []).forEach(function (q) {
      var z = q.x1 === null || q.x1 === undefined ? len : q.x1;
      if (z <= a || q.x0 >= b) { cut.push(clone(q)); return; }
      if (a - q.x0 >= SEC_MIN) cut.push(Object.assign(clone(q), { x1: a }));
      if (z - b >= SEC_MIN) cut.push(Object.assign(clone(q), { x0: b }));
    });
    return { pts: shapeFix(out), secs: secFix(cut, len) };
  }
  // The largest and smallest radius of the part between a and b (its sides, not faces square to X)
  function bandRadii(tris, a, b) {
    var lo = Infinity, hi = 0;
    for (var k = 0; k < tris.length; k += 9) {
      var xa = Math.min(tris[k], tris[k + 3], tris[k + 6]), xb = Math.max(tris[k], tris[k + 3], tris[k + 6]);
      if (xb <= a || xa >= b || xb - xa < 1e-6) continue;
      var e1 = [tris[k + 3] - tris[k], tris[k + 4] - tris[k + 1], tris[k + 5] - tris[k + 2]], e2 = [tris[k + 6] - tris[k], tris[k + 7] - tris[k + 1], tris[k + 8] - tris[k + 2]];
      var nx = e1[1] * e2[2] - e1[2] * e2[1], ny = e1[2] * e2[0] - e1[0] * e2[2], nz = e1[0] * e2[1] - e1[1] * e2[0], nn = Math.hypot(nx, ny, nz);
      if (!(nn > 0) || Math.abs(nx) > 0.95 * nn) continue;
      clipX(clipX([[tris[k], tris[k + 1], tris[k + 2]], [tris[k + 3], tris[k + 4], tris[k + 5]], [tris[k + 6], tris[k + 7], tris[k + 8]]], a, 1), b, -1).forEach(function (q) {
        var r = Math.hypot(q[1], q[2]); if (r < lo) lo = r; if (r > hi) hi = r;
      });
    }
    return hi > 0 ? { lo: lo, hi: hi } : null;
  }
  // the piece of a polygon on one side of a plane square to X (s: 1 keeps x >= at, -1 x <= at)
  function clipX(poly, at, s) {
    var out = [];
    for (var i = 0; i < poly.length; i++) {
      var p = poly[i], q = poly[(i + 1) % poly.length], dp = (p[0] - at) * s, dq = (q[0] - at) * s;
      if (dp >= 0) out.push(p);
      if ((dp > 0 && dq < 0) || (dp < 0 && dq > 0)) { var f = dp / (dp - dq); out.push([at, p[1] + (q[1] - p[1]) * f, p[2] + (q[2] - p[2]) * f]); }
    }
    return out;
  }
  // The thread on the placed part: x0..x1 from the jaw face, its ends, and the first and last
  // place the groove's middle goes (cLo, cHi). A chamfer needs the end of the part (past it
  // the bit would meet the rest of the part): anywhere else the thread fades out.
  function threadOn(t, mb) {
    var g = threadGeo(t), b = threadBit(t), len = mb.max[0] - mb.min[0], set = function (v) { return v !== null && v !== undefined && v !== '' && isFinite(Number(v)); };
    var a = set(t.x0) ? Number(t.x0) : 0, z = set(t.x1) ? Number(t.x1) : len;
    var o = { t: t, g: g, b: b, x0: mb.min[0] + a, x1: mb.min[0] + z, len: len, ends: [t.chuck || 'fade', t.tail || 'fade'], noChamfer: [] };
    [[a, 0], [z - len, 1]].forEach(function (q) { if (o.ends[q[1]] === 'chamfer' && Math.abs(q[0]) > 0.5) { o.ends[q[1]] = 'fade'; o.noChamfer.push(q[1]); } });
    var past = Math.max(0, g.root) / 2 + (g.tn > 1 ? g.D * (g.tn - 1) : 0), off = { fade: 0, groove: g.w, chamfer: -past };
    o.cLo = o.x0 + off[o.ends[0]]; o.cHi = o.x1 - off[o.ends[1]];
    o.m = Math.max(1, b.th);         // the chamfer's length over its depth: 45 degrees, or a wide bit's own side
    return o;
  }
  // how much a groove whose middle is at xc is lifted, fading out over the last half turn
  function threadLift(o, xc) {
    var h = o.g.lead / 2, l = 0;
    if (o.ends[0] === 'fade') l = Math.max(l, 1 - (xc - o.x0) / h);
    if (o.ends[1] === 'fade') l = Math.max(l, 1 - (o.x1 - xc) / h);
    return o.g.D * Math.min(1, Math.max(0, l));
  }
  // The rod's radius with the thread cut, at x and the part's own angle th (rad, from the top
  // at A0 toward +Y, as the simulation has it). Infinity where the thread doesn't reach.
  function threadRadius(o, x, th) {
    var g = o.g;
    if (x < o.x0 - 1e-9 || x > o.x1 + 1e-9) return Infinity;
    var s = (x - o.x0 + g.hand * g.lead * th / (2 * Math.PI)) / g.p, n = Math.round(s), d = 0;
    var at = function (u) { u = Math.abs(u) - Math.max(0, g.root) / 2; return u <= 0 ? g.D : g.D - u / g.tn; };
    var xc = x - (s - n) * g.p;
    if (xc >= o.cLo - 1e-9 && xc <= o.cHi + 1e-9) d = at(x - xc) - threadLift(o, xc);
    if (o.ends[0] === 'groove') d = Math.max(d, at(x - o.cLo));
    if (o.ends[1] === 'groove') d = Math.max(d, at(x - o.cHi));
    if (o.ends[0] === 'chamfer') d = Math.max(d, g.D - (x - o.x0 + (o.m - 1) * g.D) / o.m);
    if (o.ends[1] === 'chamfer') d = Math.max(d, g.D - (o.x1 - x + (o.m - 1) * g.D) / o.m);
    return g.R - Math.max(0, Math.min(g.D, d));
  }
  // the threads a job cuts, on the placed part (the current setup's strategies, or job.thread)
  function threadsOf(job, mb) {
    var L = Array.isArray(job.setups) && job.setups.length ? curSetup(job).list.filter(function (s) { return s.type === 'thread'; }) : job.thread && job.thread.enabled ? [job.thread] : [];
    return L.map(function (t) { return threadOn(t, mb); }).filter(function (o) { return o.x1 > o.x0 && o.g.root >= -0.01 && o.g.D > 0 && o.g.core > 0 && o.g.p > 0; });
  }
  function threadPlan(job, mb) {
    var t = job.thread;
    if (!t || !t.enabled) return null;
    var o = threadOn(t, mb), r = bandRadii((mb.raw || mb).tris, Math.max(o.x0, mb.min[0]) + 0.01, Math.min(o.x1, mb.max[0]) - 0.01);
    o.trips = threadTrips(t); o.part = r; o.top = Math.max(o.g.R, r ? r.hi : 0);
    o.lo = Math.min(o.cLo, o.x0) - o.g.w; o.hi = Math.max(o.cHi, o.x1) + o.g.w;
    return o;
  }
  // What stops a thread being cut, each starting with 'Threads'
  function threadProblems(job, mb, fmtLen) {
    var t = job.thread, out = [], say = function (s) { out.push('Threads ' + s); }, bad = false;
    [['d', 'diameter'], ['p', 'pitch'], ['angle', 'angle'], ['depth', 'groove depth'], ['tool_dia', 'tool diameter'], ['feed', 'feed'], ['plunge_feed', 'plunge feed'], ['stepdown', 'stepdown']].forEach(function (q) {
      if (!(Number(t[q[0]]) > 0)) { bad = true; say(q[1] + ' must be more than 0'); }
    });
    if (Number(t.angle) >= 150) { bad = true; say('angle must be less than 150°'); }
    if (bad) return out;
    var o = threadOn(t, mb), g = o.g, b = o.b, deg = function (v) { return (Math.round(v * 10) / 10) + '°'; };
    if (g.root < -0.01) say('sizes don’t fit together: at ' + deg(Number(t.angle)) + ' a groove this deep is wider than the pitch leaves. Make it no deeper than ' + fmtLen((g.p - Number(t.crest)) / 2 / g.tn) + ', or use a smaller angle.');
    if (g.core < 0.5) say('groove depth is more than the rod has: nothing would be left in the middle.');
    if (o.x0 < mb.min[0] - 0.01 || o.x1 > mb.max[0] + 0.01) say('run past the part, which is ' + fmtLen(o.len) + ' long.');
    if (o.x1 - o.x0 < g.lead - 1e-6) say('are too short: less than one turn (' + fmtLen(g.lead) + '). Move the start and the end further apart.');
    var why = threadBitBad(t, b);
    if (why === 'angle') say('bit is too wide: a ' + deg(b.a) + ' bit can’t cut a ' + deg(Number(t.angle)) + ' groove. It needs one of ' + deg(Number(t.angle)) + ' or less.');
    else if (why === 'tip') say('bit tip is too wide: the bottom of the groove is ' + fmtLen(Math.max(0, g.root)) + ' wide and the tip is ' + fmtLen(b.tip) + ', so it can’t reach full depth.');
    else if (why === 'reach') say('bit isn’t long enough: its flutes are ' + fmtLen(b.reach) + ' and the thread is ' + fmtLen(g.D) + ' deep. Use one with longer flutes, or a V bit.');
    return out;
  }
  // What a thread is cut on. turned: the strategies above it that make the stock round; stockOk:
  // the stock is a dowel of the thread's size; partOk: so is the part where the thread goes;
  // plain: the part is a plain rod; extra: the strategies a stock like that leaves nothing to do.
  function threadStock(job, t, mb) {
    var list = Array.isArray(job.setups) && job.setups.length ? curSetup(job).list : [], at = -1, o = threadOn(t, mb), R = o.g.R, raw = (mb.raw || mb).tris;
    list.forEach(function (s, i) { if (s === t || (t.id && s.id === t.id)) at = i; });
    var above = at < 0 ? [] : list.slice(0, at), turned = above.filter(function (s) { return s.type === 'rough' || s.type === 'finish'; });
    var near = function (r) { return !!r && Math.abs(r.hi - R) <= 0.05 && Math.abs(r.lo - R) <= 0.1; };
    var r = bandRadii(raw, Math.max(o.x0, mb.min[0]) + 0.01, Math.min(o.x1, mb.max[0]) - 0.01), all = bandRadii(raw, mb.min[0] + 0.01, mb.max[0] - 0.01);
    var plain = !!all && all.hi - all.lo < 0.1, ok = !stockHalf(job) && Math.abs(stockMaxRadius(job) - R) <= 0.05;
    return { R: R, turned: turned, stockOk: ok, partOk: near(r), plain: plain,
      extra: ok && plain && near(all) ? above.filter(function (s) { return s.type === 'corners' || s.type === 'rough' || s.type === 'finish'; }) : [] };
  }
  // What's worth knowing about one that can be cut: [{ k, text }]
  function threadNotes(job, mb, fmtLen) {
    var t = job.thread, out = [];
    if (!t || !(Number(t.p) > 0) || !(Number(t.d) > 0)) return out;
    var o = threadPlan(Object.assign({}, job, { thread: Object.assign({}, t, { enabled: true }) }), mb), g = o.g, add = function (k, s) { out.push({ k: k, text: s }); };
    var w = threadStock(job, t, mb), need = 'Ø' + fmtLen(2 * g.R), st = job.stock || {};
    if (o.part && !w.partOk) {
      var a = 2 * o.part.lo, c = 2 * o.part.hi;
      add('size', 'The part isn’t the thread’s diameter: it’s Ø' + fmtLen(c) + (c - a > 0.2 ? ' down to Ø' + fmtLen(a) : '') + ' where the thread goes, and the thread needs ' + need + '. Threads only cuts the grooves, so the part has to be shaped to that size first.');
    }
    if (!w.turned.length && !w.stockOk) {
      add('stock', 'Nothing cuts the stock down to ' + need + ' before the thread. It’s ' + (st.shape === 'square' ? fmtLen(Number(st.width)) + ' square' : st.shape === 'rect' ? fmtLen(Number(st.width)) + ' × ' + fmtLen(Number(st.height)) : 'Ø' + fmtLen(2 * job.stock_radius)) + ' now. Add Roughing and Finishing above Threads.');
    } else if (w.extra.length && w.stockOk) {
      var nm = w.extra.map(function (s) { return stratTitles(curSetup(job).list)[curSetup(job).list.indexOf(s)]; }), last = nm.pop(), many = nm.length > 0;
      add('extra', 'The stock is already a ' + need + ' dowel, so ' + (many ? nm.join(', ') + ' and ' : '') + last + (many ? ' aren’t' : ' isn’t') + ' needed to make it round.' +
        (tenonList(job, mb).length && !curSetup(job).list.some(function (s) { return s.type === 'parting'; }) ? ' Keep ' + (many ? 'them' : 'it') + ' if you want the tenons cut.' : ''));
    }
    o.noChamfer.forEach(function (e) { add('chamfer', 'The ' + (e ? 'tailstock' : 'chuck') + ' end of the thread isn’t at the end of the part, so it can’t be chamfered there. It fades out instead.'); });
    var ts = tenonList(job, mb);
    [0, 1].forEach(function (e) {
      var tn = ts.filter(function (q) { return q.side === (e ? 'tailstock' : 'chuck'); })[0];
      if (o.ends[e] === 'chamfer' && tn && tn.r > g.core + 0.05) add('tenon', 'The chamfer cuts into the ' + tn.side + ' end tenon: it’s Ø' + fmtLen(2 * tn.r) + ' and the thread goes down to Ø' + fmtLen(2 * g.core) + '. Make the tenon thinner than that (Part › Tenons), or let the thread fade out.');
    });
    if (!threadBitBad(t) && o.b.a < Number(t.angle) - 1.5) add('steps', 'The sides are cut in small steps, because the bit is narrower than the groove. It works, but it takes longer. A bit with the thread’s own angle is quicker and smoother.');
    if (g.p < 3) add('fine', t.form === 'wood' ? 'Small threads crumble in wood. Use a hard, close-grained wood such as hard maple, and try it on scrap.' : 'Fine threads crumble in wood. This suits plastic or aluminium better.');
    if (g.core < 0.3 * Number(t.d)) add('thin', 'Thin in the middle: only Ø' + fmtLen(Math.max(0, 2 * g.core)) + ' is left under the thread. A wider angle or a smaller pitch leaves more.');
    return out;
  }
  // The part with its threads, for the 3D view: the part's own mesh outside them, and between,
  // rows that follow the groove's edges round
  function threadTris(mb, list) {
    var out = [], T = mb.tris, k;
    if (!list.length) return T;
    var spans = list.map(function (o) { return [o.x0, o.x1]; }).sort(function (a, b) { return a[0] - b[0]; });
    var push = function (poly) { for (var i = 1; i + 1 < poly.length; i++) out.push(poly[0][0], poly[0][1], poly[0][2], poly[i][0], poly[i][1], poly[i][2], poly[i + 1][0], poly[i + 1][1], poly[i + 1][2]); };
    for (k = 0; k < T.length; k += 9) {
      var tri = [[T[k], T[k + 1], T[k + 2]], [T[k + 3], T[k + 4], T[k + 5]], [T[k + 6], T[k + 7], T[k + 8]]];
      var xa = Math.min(tri[0][0], tri[1][0], tri[2][0]), xb = Math.max(tri[0][0], tri[1][0], tri[2][0]);
      // an end face the thread runs out to is made again below, as wide as the thread leaves it
      if (xb - xa < 1e-4 && spans.some(function (s) { return xa > s[0] - 0.01 && xb < s[1] + 0.01; })) continue;
      var rest = [tri];
      spans.forEach(function (s) {
        rest = [].concat.apply([], rest.map(function (p) { return [clipX(p, s[0], -1), clipX(p, s[1], 1)].filter(function (q) { return q.length > 2; }); }));
      });
      rest.forEach(push);
    }
    list.forEach(function (o) {
      var g = o.g, N = Math.ceil((o.x1 - o.x0) / g.p), sub = N > 60 ? 1 : N > 25 ? 2 : 4, nth = N > 60 ? 72 : 120;
      var r0 = Math.max(0, g.root) / 2, ph = [], q;
      for (q = 0; q < sub; q++) ph.push(-g.w + (g.w - r0) * q / sub);
      if (r0 > 1e-4) ph.push(-r0);
      for (q = 0; q <= sub; q++) ph.push(r0 + (g.w - r0) * q / sub);
      if (g.p - 2 * g.w > 1e-4) ph.push(g.p / 2);
      // over the chamfers and end grooves, whose edges go straight round, rows close together
      var rows = [], fine = [];
      [0, 1].forEach(function (e) { if (o.ends[e] !== 'fade') for (q = 0; q <= 24; q++) fine.push(e ? o.x1 - 2 * g.w * q / 24 : o.x0 + 2 * g.w * q / 24); });
      var pr = bandRadii(T, o.x0, o.x1), cap = pr ? pr.hi : g.R, ring = [], prev = null;
      for (var n = -o.g.starts - 1; n <= N + o.g.starts + 1; n++) ph.forEach(function (u) { rows.push(n * g.p + u); });
      for (var j = 0; j <= nth; j++) {
        var th = 2 * Math.PI * j / nth, sh = -g.hand * g.lead * j / nth, sn = Math.sin(th), cs = Math.cos(th);
        var xs = rows.map(function (v) { return Math.min(o.x1, Math.max(o.x0, o.x0 + v + sh)); });
        var col = xs.map(function (x) { var r = Math.min(cap, threadRadius(o, x, th)); return [x, r * sn, r * cs]; });
        if (prev) for (q = 0; q + 1 < col.length; q++) {
          if (col[q + 1][0] - col[q][0] > 1e-6) push([prev[q], col[q + 1], col[q]]);
          if (prev[q + 1][0] - prev[q][0] > 1e-6) push([prev[q], prev[q + 1], col[q + 1]]);
        }
        // the ends: out to the part beside the thread, or in to the axis at the end of the part
        [o.x0, o.x1].forEach(function (x, e) {
          var r = Math.min(cap, threadRadius(o, x, th)), atEnd = Math.abs(x - (e ? mb.max[0] : mb.min[0])) < 0.01, r2 = atEnd ? 0 : cap;
          var a = [x, r * sn, r * cs], b = [x, r2 * sn, r2 * cs], was = ring[e];
          if (was && Math.abs(r - r2) > 1e-4) { var f = (e === 1) === (r > r2); push(f ? [was[0], was[1], b, a] : [was[1], was[0], a, b]); }
          ring[e] = [a, b];
        });
        prev = col;
      }
    });
    return Float32Array.from(out);
  }
  // one bit, one trip after another: the thread in the program
  function genThread(post, job, p, log, warn) {
    var o = p.thread, t = job.thread, g = o.g, b = o.b, hold = p.hold && p.hold.thread, D = g.D, trips = o.trips.list.slice(), who = job._title || post.stepTitle || OPN.thread;
    var fmt = function (v) { return job.units === 'in' ? String(Math.round(v / 25.4 * 1000) / 1000) + '″' : String(Math.round(v * 100) / 100) + ' mm'; };
    if (p.partMesh) threadNotes(job, p.partMesh, fmt).forEach(function (n) { warn(who + ': ' + n.text); });
    if (!trips.length) return null;
    if (t.spring) trips.push(trips[trips.length - 1]);
    // which way X goes as A counts up: a right-hand thread runs back toward the chuck as the
    // part's own angle grows (and that goes with A, or against it: a_sign)
    var dir = -g.hand * job.a_sign, STEP = 5, clearR = o.top + 0.5, moves = 0;
    var put = function (pts, x, z, a, feed) {
      var hz = holdAt(hold, x);
      if (hz > z) { if (z < o.top) noteLimit(p, 'thread', x, hz - z, hz); z = hz; }
      post.feedTo(x, z, a, feed); pts.push([x, z, a]); moves++;
    };
    var start = function (x, z, a) {
      var hz = Math.max(job.stock_radius, holdAt(hold, x)), pts = [];
      post.retract(); post.rapid(x, null, a); post.rapid(null, hz + 0.5, null);
      put(pts, x, z, a, t.plunge_feed);
      return pts;
    };
    var next = function (ph) { ph = ((ph % 360) + 360) % 360; return ph + 360 * Math.ceil((post.a - ph) / 360 - 1e-9); };
    // the chamfers first: round and round, a little deeper each turn, so the thread runs out of them
    o.ends.forEach(function (kind, e) {
      if (kind !== 'chamfer') return;
      var out = e ? 1 : -1, end = e ? o.x1 : o.x0, turns = Math.max(1, Math.ceil(D / Math.min(0.5, Number(t.stepdown)) - 1e-9)), n = Math.round(360 / STEP);
      var xAt = function (d) { return end - out * (D - d * o.m) + out * b.tip / 2; };
      var a0 = next(0), pts = start(xAt(0), g.R, a0);
      for (var s = 1; s <= (turns + 1) * n; s++) { var d = Math.min(D, D * s / (turns * n)); put(pts, xAt(d), g.R - d, a0 + s * STEP, t.feed); }
      post.retract();
      if (post.paths) collect(post.paths.thread, pts);
    });
    var c0 = dir > 0 ? o.cLo : o.cHi, c1 = dir > 0 ? o.cHi : o.cLo, e0 = dir > 0 ? 0 : 1, sweep = Math.abs(c1 - c0) / g.lead * 360;
    // where along it the depth changes (the ends of the fades), so the moves meet there
    var marks = [0, sweep];
    if (o.ends[e0] === 'fade') marks.push(180);
    if (o.ends[1 - e0] === 'fade') marks.push(sweep - 180);
    marks = marks.filter(function (v) { return v >= 0 && v <= sweep; }).sort(function (u, v) { return u - v; });
    for (var k = 0; k < g.starts; k++) trips.forEach(function (q) {
      var zAt = function (c) { return Math.min(clearR, g.R - q.d + threadLift(o, c)); };
      var a = next(job.a_sign * g.hand * 360 / g.lead * (o.x0 - c0 + k * g.p)), i, s;
      var pts = start(c0 + q.x, zAt(c0), a);
      var round = function (c) { for (i = 1; i <= 360 / STEP; i++) put(pts, c + q.x, zAt(c), a + i * STEP, t.feed); a += 360; };
      if (o.ends[e0] === 'groove') round(c0);
      for (i = 1; i < marks.length; i++) {
        var from = marks[i - 1], n = Math.ceil((marks[i] - from) / STEP - 1e-9);
        for (s = 1; s <= n; s++) { var w = from + (marks[i] - from) * s / n, c = c0 + dir * g.lead * w / 360; put(pts, c + q.x, zAt(c), a + w, t.feed); }
      }
      a += sweep;
      if (o.ends[1 - e0] === 'groove') round(c1);
      post.retract();
      if (post.paths) collect(post.paths.thread, pts);
    });
    log('threads: D' + (2 * g.R).toFixed(2) + ', ' + g.lead.toFixed(3) + ' mm a turn, ' + (t.hand === 'L' ? 'left' : 'right') + '-hand, ' + trips.length * g.starts + ' trips');
    return { trips: trips.length * g.starts, turns: (o.x1 - o.x0) / g.lead, moves: moves };
  }

  // ---- parting: each tenon cut down to its diameter along its whole length, from beside the
  // part's end (a hair off its end face) out to where the tenon meets the stock. Columns of
  // full-width slots, 80% of a cutter apart; none in the keep-aways. `single`: only the slot
  // beside the part. The tailstock end goes first: the chuck end drives the part, so it
  // stays whole until the other end is done.
  function partingPlan(job, mb) {
    var c = job.parting;
    if (!c || !c.enabled) return null;
    var r = c.tool_dia / 2, out = [], skipped = [], NEAR = 0.05;
    var lo = chuckLo(job, r), hi = job.tailstock_x - job.tailstock_clearance - r;
    tenonList(job, mb).forEach(function (t) {
      var len = t.side === 'chuck' ? mb.min[0] - t.x0 : t.x1 - mb.max[0];
      var span = Math.max(0, len - NEAR - c.tool_dia), n = !c.single && span > 1e-6 ? Math.ceil(span / (0.8 * c.tool_dia) - 1e-9) + 1 : 1;
      var cols = [];
      for (var k = 0; k < n; k++) {
        var off = NEAR + r + (n > 1 ? k * span / (n - 1) : 0);
        var x = t.side === 'chuck' ? mb.min[0] - off : mb.max[0] + off;
        if (x >= lo - 1e-6 && x <= hi + 1e-6) cols.push(x);
      }
      if (cols.length) out.push({ side: t.side, cols: cols, full: cols.length === n, r: t.r, len: len, single: !!c.single });
      else skipped.push(t.side);
    });
    out.sort(function (a, b) { return (a.side === 'chuck' ? 1 : 0) - (b.side === 'chuck' ? 1 : 0); });
    return { ends: out, skipped: skipped };
  }

  // ---- when Parting's holder can't get down to a tenon: how far it stays up at each end
  // ({ chuck, tailstock } mm), the band, the roughing range and the parting cuts worked out
  // afresh for this job and part (`raw`: the part as placed, without tenons or bands)
  function partingLifts(job, raw) {
    var wm = workMesh(job, raw), pp = partingPlan(job, wm), out = { chuck: 0, tailstock: 0 };
    if (!pp) return out;
    var walls = [], cf = Number(job.chuck_face_x) || 0, T = Number(job.tailstock_x) || 0;
    if (job.rough && job.rough.enabled) {
      var rr = roughRange(job, wm), rR = job.rough.tool_dia / 2;
      if (rr[0] - rR > cf + 0.01) walls.push(wallOf('jaws', cf, rr[0] - rR));
      if (rr[1] + rR < T - 0.01) walls.push(wallOf('tail', rr[1] + rR, T));
    }
    var env = envelope(job, wm, walls.concat(reliefWalls(wm.bands))), fx = fixtures(job), st = stackOf(job, 'parting');
    pp.ends.forEach(function (e) {
      // as plan's holder floors read it (holdAt: the higher of the samples either side)
      e.cols.forEach(function (x) {
        [x - env.dx, x, x + env.dx].forEach(function (xq) {
          var z = Math.max(fixtureFloor(job, st, fx, xq, 0).z, materialFloor(job, st, env, xq, 0).z);
          out[e.side] = Math.max(out[e.side], z - e.r);
        });
      });
    });
    pp.skipped.forEach(function (s) { out[s] = Infinity; });
    return out;
  }
  function shiftMesh(mb, d) {
    if (!d) return mb;
    var t = Float32Array.from(mb.tris);
    for (var k = 0; k < t.length; k += 3) t[k] += d;
    return Object.assign({}, mb, { tris: t, solid: t, min: [mb.min[0] + d, mb.min[1], mb.min[2]], max: [mb.max[0] + d, mb.max[1], mb.max[2]] });
  }
  // Changes to the tenons (or where the part starts) that let Parting's nut get down to the
  // tenon at the end(s) it's held up at (`sides`), each checked: [{ k: 'dia'|'len'|'start',
  // side, v (mm) }]. One step at a time (1/16" or 1 mm) from what's set, the nearest that does.
  function partingFixes(job, raw, sides) {
    var T = job.tenons, out = [], step = job.units === 'in' ? 1.5875 : 1, TOL = 0.02;
    if (!T || !T.enabled || !sides.length) return out;
    var same = T.same && T.ends === 'both';
    // clear at this end, and the other end no worse than it is now
    var base = partingLifts(job, raw);
    var clears = function (j, mb, side) {
      var L = partingLifts(j, mb);
      return ['chuck', 'tailstock'].every(function (s) { return !(L[s] > (s === side ? TOL : Math.max(TOL, base[s] + TOL))); });
    };
    var spec = function (j, side) { return same || (T.ends === 'chuck' && side === 'chuck') ? j.tenons.chuck : j.tenons[side]; };
    var tryJob = function (side, edit) {
      var j = JSON.parse(JSON.stringify(job)), lead0 = chuckLead(job);
      edit(j, spec(j, side));
      return { j: j, mb: shiftMesh(raw, chuckLead(j) - lead0) };   // a longer chuck end tenon moves the part out
    };
    var stockHalfMin = stockHalf(job) ? Math.min(stockHalf(job)[0], stockHalf(job)[1]) : job.stock_radius;
    sides.forEach(function (side) {
      var t0 = spec(job, side);
      // a thicker tenon: the tip stays higher, and so does the nut
      for (var k = 1, d0 = Number(t0.dia) || 0; k <= 60; k++) {
        var d = Math.ceil((d0 + 1e-6) / step) * step + (k - 1) * step;
        if (d / 2 >= stockHalfMin - 1) break;
        var c = tryJob(side, function (j, t) { t.dia = d; });
        if (clears(c.j, c.mb, side)) { out.push({ k: 'dia', side: side, v: d }); break; }
      }
      // a shorter tenon: Parting works less far out, toward what holds the nut up
      var L0 = tenonExt(job, side), Lmin = (Number(job.parting.tool_dia) || 0) + 1;
      for (var L = Math.floor((L0 - 1e-6) / step) * step; L >= Lmin - 1e-6; L -= step) {
        var c2 = tryJob(side, function (j, t) { t.len = L; });
        if (tenonExt(c2.j, side) >= L0 - 1e-6) break;     // the tools need that much: can't go shorter
        if (clears(c2.j, c2.mb, side)) { out.push({ k: 'len', side: side, v: tenonExt(c2.j, side) }); break; }
      }
      // at the chuck end: the part further from the jaws (Part starts at X)
      if (side === 'chuck' && job.model && isFinite(Number(job.model.part_start_x))) {
        for (var m = 1; m <= 16; m++) {
          var j3 = JSON.parse(JSON.stringify(job)), dd = m * step;
          j3.model.part_start_x = Number(job.model.part_start_x) + dd;
          var mb3 = shiftMesh(raw, dd);
          if (mb3.max[0] > job.tailstock_x) break;
          if (clears(j3, mb3, side)) { out.push({ k: 'start', side: side, v: j3.model.part_start_x }); break; }
        }
      }
    });
    return out;
  }
  function partingFixText(job, fixes) {
    if (!fixes || !fixes.length) return '';
    var f = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(3) + '″' : v.toFixed(1) + ' mm'; };
    var same = job.tenons && job.tenons.same && job.tenons.ends === 'both';
    var bits = fixes.map(function (q) {
      var who = same ? 'the tenons' : 'the ' + q.side + ' end tenon';
      if (q.k === 'dia') return 'make ' + who + ' Ø' + f(q.v);
      if (q.k === 'len') return 'make ' + who + ' ' + f(q.v) + ' long (Length out of the part)';
      return 'set Part starts at X to ' + f(q.v) + ', further from the jaws';
    });
    return ' Or change the tenons: any one of these lets Parting cut the tenon to size with nothing in the way (each checked): ' + bits.join('; or ') + '.';
  }

  function plan(job, mb) {
    var step = job.angle_step_deg;
    var nAng = Math.round(360 / step);
    var angles = new Float64Array(nAng);
    for (var j = 0; j < nAng; j++) angles[j] = j * step;
    var p = { nAng: nAng, angles: angles, step: step, halfW: 0, partLo: mb.min[0], partHi: mb.max[0], tenons: mb.tenons || [] };
    // the workers load the part down to this far below the axis (all of it on auto)
    var bc = belowCap(job);
    p.loadBelow = isFinite(bc) ? bc : 1e9;
    var widths = [];
    if (job.rough.enabled) {
      var rl = roughRange(job, mb);
      if (!(rl[1] > rl[0])) throw new Error('Roughing X range is empty - check part position, chuck and tailstock clearances');
      // a relief that runs off the end of the stock, or roughing that reaches the end anyway:
      // the last pass right at its end, not up to a grid step short of it with a sliver of full
      // stock left there for a nut to catch (the first one moves out toward the chuck to keep
      // the grid, or in if there's no room)
      var tb = (mb.bands || []).filter(function (b) { return b.side === 'tailstock' && b.xc >= job.tailstock_x - 1e-6; })[0];
      if (tb || rl[1] + job.rough.tool_dia / 2 >= job.tailstock_x - 1e-6) {
        var xg0 = job.rough.x_grid, rem = (rl[1] - rl[0]) - Math.floor((rl[1] - rl[0]) / xg0 + 1e-9) * xg0;
        if (rem > 1e-6) { var lo0 = chuckLo(job, job.rough.tool_dia / 2); rl[0] = rl[0] - (xg0 - rem) >= lo0 - 1e-6 ? rl[0] - (xg0 - rem) : rl[0] + rem; }
      }
      var nx = Math.floor((rl[1] - rl[0]) / job.rough.x_grid + 1e-9) + 1;
      p.roughX = new Float64Array(nx);
      for (var i = 0; i < nx; i++) p.roughX[i] = rl[0] + i * job.rough.x_grid;
      widths.push(job.rough.tool_dia / 2 + job.rough.leave);
    }
    if (job.finish.enabled) {
      var cf = cutterOf(job, 'finish'), fl = xLimits(job, mb, job.finish.tool_dia, 0.5, cf.maxR);
      if (cf.shape === 'taper') {
        var wl = wallLimits(mb, cf), want = fl.slice();
        fl = [Math.max(fl[0], wl[0]), Math.min(fl[1], wl[1])];
        p.finShort = { lo: fl[0] - want[0], hi: want[1] - fl[1] };
      }
      if (!(fl[1] > fl[0])) throw new Error('Finishing X range is empty - check part position, chuck and tailstock clearances');
      p.finLo = fl[0]; p.finHi = fl[1];
      if (finLines(job)) {
        // lines along the part: the map's columns are an even step apart, the same at every angle
        var wantDx = Math.min(0.5, Math.max(0.15, job.finish.tool_dia / 12)), nseg = Math.max(2, Math.ceil((fl[1] - fl[0]) / wantDx - 1e-9));
        p.finDx = (fl[1] - fl[0]) / nseg; p.finNrev = nseg - 1;
      } else p.finNrev = Math.floor((fl[1] - fl[0]) / job.finish.pitch + 1e-9);
      widths.push(cf.maxR);
    }
    if (finish2Active(job)) {
      var c2 = cutterOf(job, 'finish2'), f2 = xLimits(job, mb, job.finish2.tool_dia, 0.5, c2.maxR);
      if (c2.shape === 'taper') { var wl2 = wallLimits(mb, c2); f2 = [Math.max(f2[0], wl2[0]), Math.min(f2[1], wl2[1])]; }
      if (!(f2[1] > f2[0])) throw new Error('Rest finishing X range is empty - check part position, chuck and tailstock clearances');
      p.f2Lo = f2[0]; p.f2Hi = f2[1];
      p.f2Nrev = Math.floor((f2[1] - f2[0]) / job.finish2.pitch + 1e-9);
      widths.push(c2.maxR);
    }
    p.wallTri = mb.walls && mb.walls.length ? mb.wallTri : undefined;
    p.indexLimits = indexActive(job) && cutterOf(job, 'index').shape === 'taper' ? wallLimits(mb, cutterOf(job, 'index')) : [-Infinity, Infinity];
    p.corners = cornerPlan(job, mb);
    p.parting = partingPlan(job, mb);
    p.thread = threadPlan(job, mb);
    p.partMesh = p.thread ? mb : null;
    // the holder: lowest tip heights along X that keep the nut and spindle off the rotary
    // and off the material (the part, its tenons, and the stock past what roughing cut)
    var fx = fixtures(job), cf = Number(job.chuck_face_x) || 0, T = Number(job.tailstock_x) || 0, walls = [];
    if (job.rough.enabled && p.roughX) {
      var rR0 = job.rough.tool_dia / 2;
      // (a hair's width isn't stock: the envelope would make a whole sample of it full size)
      if (p.roughX[0] - rR0 > cf + 0.01) walls.push(wallOf('jaws', cf, p.roughX[0] - rR0));
      if (p.roughX[p.roughX.length - 1] + rR0 < T - 0.01) walls.push(wallOf('tail', p.roughX[p.roughX.length - 1] + rR0, T));
    }
    p.bands = mb.bands || [];
    var env = envelope(job, mb, walls.concat(reliefWalls(p.bands)));
    p.fixtures = fx; p.hold = {}; p.limits = {};
    if (job.rough.enabled) p.hold.rough = holderFloors(job, 'rough', env, fx);
    if (job.finish.enabled) p.hold.finish = holderFloors(job, 'finish', env, fx);
    if (finish2Active(job)) p.hold.finish2 = holderFloors(job, 'finish2', env, fx);
    if (p.parting) {
      p.hold.parting = holderFloors(job, 'parting', env, fx);
      // held up at an end, more room past the part can't fix: tenon sizes that would
      var held = p.parting.ends.filter(function (e) {
        return e.cols.some(function (x) { return holdAt(p.hold.parting, x) > e.r + 0.05; });
      }).map(function (e) { return e.side; });
      if (held.length && mb.raw && !job._no_fixes) p.partingFix = partingFixes(job, mb.raw, held);
    }
    if (p.thread) p.hold.thread = holderFloors(job, 'thread', env, fx);
    if (p.corners) {
      var cr0 = job.corners.tool_dia / 2, cw = [];
      if (p.corners.lo - cr0 > cf) cw.push([cf, p.corners.lo - cr0]);
      if (p.corners.hi + cr0 < T) cw.push([p.corners.hi + cr0, T]);
      p.envCorners = envelope(job, { min: mb.min, max: mb.max, solid: new Float32Array(0) }, cw);
    }
    if (indexActive(job)) p.hold.index = holderFloors(job, 'index', env, fx);   // its travel heights (the passes use the real leftovers)
    // travel heights: the job's safe height, or higher where the holder needs it
    var safe0 = job.stock_radius + job.safe_clearance;
    p.travel = {};
    var spanMax = function (h, a, b) { var m = -Infinity; if (!h) return m; for (var q = Math.max(0, Math.floor((a - h.x0) / h.dx)); q <= Math.min(h.n - 1, Math.ceil((b - h.x0) / h.dx)); q++) m = Math.max(m, h.z[q]); return m; };
    // (holdNeed: what the collet nut and spindle need alone, without the retract height)
    p.holdNeed = {};
    if (p.hold.rough) p.travel.rough = Math.max(safe0, p.holdNeed.rough = spanMax(p.hold.rough, p.roughX[0], p.roughX[p.roughX.length - 1]));
    if (p.hold.finish) p.travel.finish = Math.max(safe0, p.holdNeed.finish = spanMax(p.hold.finish, p.finLo, p.finHi));
    if (p.hold.finish2) p.travel.finish2 = Math.max(safe0, p.holdNeed.finish2 = spanMax(p.hold.finish2, p.f2Lo, p.f2Hi));
    if (p.hold.parting && p.parting.ends.length) {
      var cols = [].concat.apply([], p.parting.ends.map(function (e) { return e.cols; }));
      p.travel.parting = Math.max(safe0, p.holdNeed.parting = spanMax(p.hold.parting, Math.min.apply(null, cols), Math.max.apply(null, cols)));
    }
    if (p.hold.thread) p.travel.thread = Math.max(safe0, p.holdNeed.thread = spanMax(p.hold.thread, p.thread.lo, p.thread.hi));
    if (p.hold.index) p.travel.index = Math.max(safe0, p.holdNeed.index = spanMax(p.hold.index, mb.min[0], mb.max[0]));
    if (p.corners) {
      var stc = stackOf(job, 'corners'), tc0 = -Infinity;
      p.corners.corners.forEach(function (cn) {
        cn.levels.forEach(function (lv) {
          [lv.y0, lv.y1, (lv.y0 + lv.y1) / 2].forEach(function (yy) {
            for (var xx = p.corners.lo; xx <= p.corners.hi + 1e-9; xx += 1) tc0 = Math.max(tc0, fixtureFloor(job, stc, fx, xx, yy).z);
          });
        });
      });
      p.holdNeed.corners = tc0;
      p.travel.corners = Math.max(safe0, tc0);
    }
    if (!widths.length && !p.corners && !p.parting && !p.thread) throw new Error('All the operations are turned off');
    p.halfW = widths.length ? Math.max.apply(null, widths) : 1;
    return p;
  }

  // X positions the finish pass samples at angle a: start ring, helix turns, end ring
  function finishXs(p, pitch, a) {
    var xs = new Float64Array(p.finNrev + 2);
    xs[0] = p.finLo;
    for (var k = 0; k < p.finNrev; k++) xs[k + 1] = p.finLo + k * pitch + pitch * (a / 360);
    xs[p.finNrev + 1] = p.finHi;
    return xs;
  }

  // ---------------------------------------------------------------- indexed (3+1)
  function indexActive(job) { return !!(job.index && job.index.enabled); }
  function finish2Active(job) { return !!(job.finish2 && job.finish2.enabled); }
  // A angles to try: every 15 deg, or the ones the user listed
  function indexAngles(job) {
    var ix = job.index, out = [];
    if (ix.auto === false) {
      String(ix.angle_list || '').split(/[\s,;]+/).forEach(function (v) {
        if (v === '' || !isFinite(Number(v))) return;
        var a = ((Number(v) % 360) + 360) % 360;
        if (out.indexOf(a) < 0) out.push(a);
      });
      return out;
    }
    for (var a = 0; a < 360; a += 15) out.push(a);
    return out;
  }

  // Plans the indexed passes.
  //   left: { n, x, y, z (part frame), w (mm3), target (Uint8Array) } - what's still there
  //         after finishing; target points are what this op is for, the rest is only
  //         material to cut through safely
  //   drop(groups) -> Promise of z arrays: ball drop-cutter (part + tenons) at machine
  //         (x, y) with A locked; groups [{ a, xy: Float64Array x0,y0,x1,y1,... }]
  //   hullTop(x, y, a): top of everything still there along that vertical line
  // Resolves { angles: [{ a, zLocal, passes: [[[x, y, z], ...], ...], removed }], target, removed, missed }
  function planIndexed(job, left, drop, hullTop, onStep, xLim) {
    var ix = job.index, R = ix.tool_dia / 2, n = left.n, EPS = 0.02, R2 = R * R, Rw = cutterOf(job, 'index').maxR;
    var flatEnd = cutterOf(job, 'index').shape === 'flat', endR = flatEnd ? 0 : R;
    var xMin = chuckLo(job, Rw), xMax = job.tailstock_x - job.tailstock_clearance - Rw;
    if (xLim) { xMin = Math.max(xMin, xLim[0]); xMax = Math.min(xMax, xLim[1]); }   // a tapered tool's cone off the uncut stock
    var sign = job.a_sign, alive = new Uint8Array(n).fill(1), cands = indexAngles(job);
    var total = 0;
    for (var i = 0; i < n; i++) if (left.target[i]) total += left.w[i];
    // progress: onStep(text, how much of the Indexed planning is done, 0..1). Each step
    // gets a share; the drops in it report as they come back, so it moves within an angle
    var sayText = '', span = { lo: 0, hi: 0 };
    var say = function (t, f) { if (t !== undefined) sayText = t; if (onStep) onStep(sayText, Math.max(0, Math.min(1, f))); };
    var phase = function (lo, hi, t) { span.lo = lo; span.hi = hi; say(t, lo); };
    var dropTick = function (f) { say(undefined, span.lo + (span.hi - span.lo) * 0.8 * f); };
    if (!n || total <= 0 || !cands.length) return Promise.resolve({ angles: [], target: total, removed: 0, missed: [] });

    function machine(a) {
      var t = a * sign * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), my = new Float32Array(n), mz = new Float32Array(n);
      for (var k = 0; k < n; k++) { my[k] = left.y[k] * c - left.z[k] * s; mz[k] = left.y[k] * s + left.z[k] * c; }
      return { my: my, mz: mz };
    }
    // a grid in machine X, Y around the given points (dilated by R + pad)
    function gridAround(m, pick, ddx, ddy, pad, sx, sy) {
      var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (var k = 0; k < n; k++) if (pick(k)) {
        if (left.x[k] < x0) x0 = left.x[k]; if (left.x[k] > x1) x1 = left.x[k];
        if (m.my[k] < y0) y0 = m.my[k]; if (m.my[k] > y1) y1 = m.my[k];
      }
      if (!isFinite(x0)) return null;
      var e = R + pad;
      x0 -= e; x1 += e; y0 -= e; y1 += e;
      x0 -= sx || 0; y0 -= sy || 0;
      var gnx = Math.max(1, Math.ceil((x1 - x0) / ddx) + 1), gny = Math.max(1, Math.ceil((y1 - y0) / ddy) + 1);
      return { x0: x0, y0: y0, dx: ddx, dy: ddy, nx: gnx, ny: gny, H: new Float32Array(gnx * gny).fill(NaN), want: new Uint8Array(gnx * gny) };
    }
    // every grid node within R (horizontally) of point k: fn(node, d2)
    function near(g, px, py, fn) {
      var ia = Math.max(0, Math.ceil((px - R - g.x0) / g.dx)), ib = Math.min(g.nx - 1, Math.floor((px + R - g.x0) / g.dx));
      var ja = Math.max(0, Math.ceil((py - R - g.y0) / g.dy)), jb = Math.min(g.ny - 1, Math.floor((py + R - g.y0) / g.dy));
      for (var jj = ja; jj <= jb; jj++) {
        var ddy = g.y0 + jj * g.dy - py;
        for (var ii = ia; ii <= ib; ii++) {
          var ddx = g.x0 + ii * g.dx - px, d2 = ddx * ddx + ddy * ddy;
          if (d2 <= R2) fn(jj * g.nx + ii, d2);
        }
      }
    }
    // drop the tool at the wanted nodes; nodes with nothing under them get a floor below
    // the lowest material near them (nothing of the part is there to stop it)
    function dropGrid(a, g, m, pick) {
      var idx = [], xy = [];
      for (var q = 0; q < g.want.length; q++) if (g.want[q]) { idx.push(q); xy.push(g.x0 + (q % g.nx) * g.dx, g.y0 + Math.floor(q / g.nx) * g.dy); }
      if (!idx.length) return Promise.resolve(g);
      return drop([{ a: a, xy: Float64Array.from(xy) }], dropTick).then(function (res) {
        var z = res[0], floor = new Float32Array(g.H.length).fill(Infinity);
        // (a ball's tip goes R under a point to reach it with its side; a flat end reaches it at its own height)
        for (var k = 0; k < n; k++) if (pick(k)) near(g, left.x[k], m.my[k], function (node) { var f = m.mz[k] - endR; if (f < floor[node]) floor[node] = f; });
        idx.forEach(function (q, t) { g.H[q] = isFinite(z[t]) ? z[t] : floor[q]; });
        return g;
      });
    }
    // can the tool, tip at height zt over node, reach point k (its end, or the shank above)?
    function reaches(zt, mzk, d2) { return isFinite(zt) && mzk >= zt + (flatEnd ? 0 : R - Math.sqrt(Math.max(0, R2 - d2))) - EPS; }
    function inRange(g, node) { var x = g.x0 + (node % g.nx) * g.dx; return x >= xMin - 1e-6 && x <= xMax + 1e-6; }

    // ---- the holder: lowest tip height at each spot that keeps the collet nut and spindle
    // off everything still there (and the whole tool off the chuck and tailstock). Worked
    // out on a 1 mm map of what's there round the patch, each holder part's footprint
    // taken as the most of the map under it.
    var st = stackOf(job, 'index'), fxs = fixtures(job), clr = clearOf(job);
    var needK = new Float32Array(n), heldAny = new Uint8Array(n);   // how much more stickout would reach each point; whether any angle reaches it with the holder clear
    var noteNeed = function (k, v) { needK[k] = needK[k] > 0 ? Math.min(needK[k], v) : v; };
    // ext: work the floor out that much further round the patch, so the passes at this angle
    // (a little wider than where it can reach) can use the same map: hmCache[a]
    var hmCache = {};
    function holderFor(a, g) {
      var c = hmCache[a];
      if (c && g.x0 >= c.px0 - 1e-9 && g.y0 >= c.py0 - 1e-9 && g.x0 + g.dx * (g.nx - 1) <= c.px1 + 1e-9 && g.y0 + g.dy * (g.ny - 1) <= c.py1 + 1e-9) return c;
      return holderMap(a, g);
    }
    function holderMap(a, g, ext) {
      var hs = st.slice(1), Rm = 0;
      hs.forEach(function (c) { Rm = Math.max(Rm, c.r + clr); });
      ext = ext || 0;
      var d = 1, x0 = g.x0 - Rm - 1 - ext, y0 = g.y0 - Rm - 1 - ext, nx = Math.ceil((g.dx * (g.nx - 1) + 2 * Rm + 2 + 2 * ext) / d) + 1, ny = Math.ceil((g.dy * (g.ny - 1) + 2 * Rm + 2 + 2 * ext) / d) + 1;
      var T = new Float32Array(nx * ny), i, j;
      for (j = 0; j < ny; j++) for (i = 0; i < nx; i++) { var tp = hullTop(x0 + i * d, y0 + j * d, a); T[j * nx + i] = tp > -Infinity ? tp + 0.2 : -Infinity; }
      // each row as a sparse table, so the most along any stretch of it is two lookups
      var LV = Math.ceil(Math.log2(nx)) + 1, sp = [T];
      for (var l = 1; l < LV; l++) {
        var prev = sp[l - 1], cur = new Float32Array(nx * ny), h = 1 << (l - 1);
        for (j = 0; j < ny; j++) for (i = 0; i < nx; i++) { var o = j * nx + i; cur[o] = i + h < nx ? Math.max(prev[o], prev[o + h]) : prev[o]; }
        sp.push(cur);
      }
      var rowMax = function (j, ia, ib) {
        ia = Math.max(0, ia); ib = Math.min(nx - 1, ib);
        if (j < 0 || j >= ny || ia > ib) return -Infinity;
        var l = Math.floor(Math.log2(ib - ia + 1)), t = sp[l];
        return Math.max(t[j * nx + ia], t[j * nx + ib - (1 << l) + 1]);
      };
      var F = new Float32Array(nx * ny).fill(-Infinity);
      // the floor is only read over the patch (its nodes, the moves between them): work it out
      // there, not across the whole margin the spindle's footprint needs in the material map
      var fi0 = Math.max(0, Math.floor(Rm / d)), fi1 = Math.min(nx - 1, Math.ceil((Rm + 2 + 2 * ext + g.dx * (g.nx - 1)) / d) + 1);
      var fj0 = Math.max(0, Math.floor(Rm / d)), fj1 = Math.min(ny - 1, Math.ceil((Rm + 2 + 2 * ext + g.dy * (g.ny - 1)) / d) + 1);
      for (j = fj0; j <= fj1; j++) for (i = fi0; i <= fi1; i++) {
        var x = x0 + i * d, y = y0 + j * d, f = fixtureFloor(job, st, fxs, x, y).z;
        hs.forEach(function (c) {
          var rr = c.r + clr, kr = Math.ceil(rr / d), top = -Infinity;
          for (var dj = -kr; dj <= kr; dj++) {
            var w = Math.sqrt(Math.max(0, rr * rr - (dj * d) * (dj * d)));
            top = Math.max(top, rowMax(j + dj, i - Math.ceil(w / d), i + Math.ceil(w / d)));
          }
          if (top > -Infinity) f = Math.max(f, top + clr - c.h0);
        });
        F[j * nx + i] = f;
      }
      // the patch this map's floor covers (where floorAt can be read)
      return { x0: x0, y0: y0, d: d, nx: nx, ny: ny, F: F, px0: g.x0 - ext, py0: g.y0 - ext, px1: g.x0 + g.dx * (g.nx - 1) + ext, py1: g.y0 + g.dy * (g.ny - 1) + ext };
    }
    // the floor at (x, y): the most of the map cells round it
    function floorAt(hm, x, y) {
      if (!hm) return -Infinity;
      var fi = (x - hm.x0) / hm.d, fj = (y - hm.y0) / hm.d, i = Math.floor(fi), j = Math.floor(fj), m = -Infinity;
      for (var dj = 0; dj <= 1; dj++) for (var di = 0; di <= 1; di++) {
        var ii = Math.min(hm.nx - 1, Math.max(0, i + di)), jj = Math.min(hm.ny - 1, Math.max(0, j + dj));
        m = Math.max(m, hm.F[jj * hm.nx + ii]);
      }
      return m;
    }

    // ---- 1. which target material an angle can reach (a coarse drop over it: bounds the
    // fine passes to what that angle can get at)
    var cover = {}, ci = 0, auto = ix.auto !== false, TRY = auto ? 0.35 : 0;   // TRY: the share for trying every angle first
    var STEEP = Math.tan(55 * Math.PI / 180);      // the whole side: no steeper across the passes than this
    // trial: picking the angles only needs to rank them, so it looks on a coarser grid (each
    // one picked is looked at again finely before it's planned)
    function reachAt(a, pick, trial) {
      var m = machine(a), cv = new Uint8Array(n), any = false;
      for (var k = 0; k < n && !any; k++) if (pick(k)) any = true;
      if (!any) { cover[a] = cv; return Promise.resolve(); }
      var cell = trial ? Math.max(0.15, Math.min(0.6, R / 2)) : Math.max(0.15, Math.min(0.6, R / 2, Number(ix.stepover) || 0.3)), g = gridAround(m, pick, cell, cell, 0.5);
      for (k = 0; k < n; k++) if (pick(k)) near(g, left.x[k], m.my[k], function (node) { g.want[node] = 1; });
      return dropGrid(a, g, m, pick).then(function () {
        // only where the holder lets the tool down too, so the angles picked are ones the
        // collet nut and spindle allow
        var hm = trial ? holderMap(a, g) : (hmCache[a] = holderMap(a, g, 2 + Math.max(0.05, Number(ix.stepover) || 0.3)));
        for (var k = 0; k < n; k++) if (pick(k)) near(g, left.x[k], m.my[k], function (node, d2) {
          if (cv[k] || !inRange(g, node) || !reaches(g.H[node], m.mz[k], d2)) return;
          var f = floorAt(hm, g.x0 + (node % g.nx) * g.dx, g.y0 + Math.floor(node / g.nx) * g.dy);
          if (!(g.H[node] < f - 1e-6)) { cv[k] = 1; heldAny[k] = 1; } else noteNeed(k, f - g.H[node]);
        });
        cover[a] = cv;
      });
    }
    // picking the angles: try every candidate against all of the target up front.
    // With the user's own angles there's nothing to pick, so each one is only checked
    // just before it's planned, against what the angles before it left.
    function evalNext() {
      if (!auto || ci >= cands.length) return Promise.resolve();
      var a = cands[ci++];
      phase(TRY * (ci - 1) / cands.length, TRY * ci / cands.length, 'Trying A' + a + '\u00b0 (' + ci + ' of ' + cands.length + ')');
      return reachAt(a, function (k) { return left.target[k] === 1; }, true).then(evalNext);
    }

    // ---- 2. fewest angles that reach the most (or the user's list)
    function choose() {
      var chosen = [];
      if (ix.auto === false) return cands.slice();
      var gone = new Uint8Array(n), maxA = Math.max(1, Math.round(Number(ix.max_angles) || 4));
      while (chosen.length < maxA) {
        var best = null, bestV = 0;
        cands.forEach(function (a) {
          if (chosen.indexOf(a) >= 0) return;
          var v = 0, cv = cover[a];
          for (var k = 0; k < n; k++) if (cv[k] && !gone[k]) v += left.w[k];
          if (v > bestV + 1e-9) { bestV = v; best = a; }
        });
        if (best === null || bestV < Math.max(0.5, 0.01 * total)) break;
        chosen.push(best);
        for (var k = 0; k < n; k++) if (cover[best][k]) gone[k] = 1;
      }
      return chosen.sort(function (p, q) { return p - q; });
    }

    // ---- 3. passes at one angle: layers stepdown apart, raster along X, stepping in Y
    // half: shift the passes half a stepover across, to catch what the first set missed
    // side: the whole side this angle faces, not just the spots left (see sidePass)
    function passesAt(a, half, side) {
      var m = machine(a), cv = cover[a];
      var pickT = function (k) { return alive[k] && left.target[k] && cv[k]; };
      var vol = 0, xa = Infinity, xb = -Infinity, ya = Infinity, yb = -Infinity;
      for (var k = 0; k < n; k++) if (pickT(k)) {
        vol += left.w[k];
        xa = Math.min(xa, left.x[k]); xb = Math.max(xb, left.x[k]); ya = Math.min(ya, m.my[k]); yb = Math.max(yb, m.my[k]);
      }
      if (!side && vol < (half ? 0.2 : 1e-6)) return Promise.resolve(null);
      // passes run the long way of the patch: fewer, longer passes (the whole side: along X)
      var alongX = side || xb - xa >= yb - ya, so = Math.max(0.05, Number(ix.stepover) || 0.3), fine = Math.min(0.25, so), g;
      if (side) {
        // the part's length (within reach of the keep-aways) and across the stock
        var px0 = Math.max(xMin, isFinite(left.xLo) ? left.xLo - R : xMin), px1 = Math.min(xMax, isFinite(left.xHi) ? left.xHi + R : xMax), pr = (Number(left.rmax) || job.stock_radius) + R;
        if (!(px1 > px0)) return Promise.resolve(null);
        var gnx = Math.ceil((px1 - px0) / fine) + 1, gny = Math.ceil(2 * pr / so) + 1;
        g = { x0: px0, y0: -pr, dx: fine, dy: so, nx: gnx, ny: gny, H: new Float32Array(gnx * gny).fill(NaN), want: new Uint8Array(gnx * gny).fill(1) };
      } else g = alongX ? gridAround(m, pickT, fine, so, 1.0, 0, half ? so / 2 : 0) : gridAround(m, pickT, so, fine, 1.0, half ? so / 2 : 0, 0);
      var lines = alongX ? g.ny : g.nx, len = alongX ? g.nx : g.ny;
      var nodeAt = alongX ? function (ln, t) { return ln * g.nx + t; } : function (ln, t) { return t * g.nx + ln; };
      if (!side) {
        for (k = 0; k < n; k++) if (alive[k]) near(g, left.x[k], m.my[k], function (node) { g.want[node] = 1; });
        // one more node either end along each pass, for the lead in and out
        var w2 = Uint8Array.from(g.want);
        for (var ln0 = 0; ln0 < lines; ln0++) for (var t0 = 0; t0 < len; t0++) if (g.want[nodeAt(ln0, t0)]) {
          if (t0 > 0) w2[nodeAt(ln0, t0 - 1)] = 1;
          if (t0 < len - 1) w2[nodeAt(ln0, t0 + 1)] = 1;
        }
        g.want = w2;
      }
      // the whole side: the tool dropped on every node; nothing under it is off the part.
      // A tapered ball beside the part can come down on its cone, resting on the part's side
      // with the tip far below (an inch under the axis): not the side it faces. So it's
      // dropped again as the ball alone, and only where that's the ball touching does it count
      var sxy = null;
      if (side) { sxy = new Float64Array(2 * g.nx * g.ny); for (var q1 = 0; q1 < g.nx * g.ny; q1++) { sxy[2 * q1] = g.x0 + (q1 % g.nx) * g.dx; sxy[2 * q1 + 1] = g.y0 + Math.floor(q1 / g.nx) * g.dy; } }
      var dropped = side ? drop([{ a: a, xy: sxy }], dropTick).then(function (res) {
        var z = res[0];
        for (var q = 0; q < g.H.length; q++) g.H[q] = isFinite(z[q]) ? z[q] : NaN;
        if (cutterOf(job, 'index').shape !== 'taper') return;
        return drop([{ a: a, xy: sxy, ball: R }]).then(function (rb) {
          var zb = rb[0];
          for (var q = 0; q < g.H.length; q++) if (!(isFinite(zb[q]) && g.H[q] - zb[q] <= 0.02)) g.H[q] = NaN;
        });
      }).then(function () {
        // and never below the part's own outline at that Y (it's all within rmax of the axis)
        var rm = Number(left.rmax) || job.stock_radius;
        for (var q = 0; q < g.H.length; q++) {
          var y = g.y0 + Math.floor(q / g.nx) * g.dy, lo = Math.abs(y) < rm ? -Math.sqrt(rm * rm - y * y) - 0.05 : Infinity;
          if (!(g.H[q] >= lo)) g.H[q] = NaN;
        }
      }) : dropGrid(a, g, m, function (q) { return alive[q]; });
      return dropped.then(function () {
        var hm = holderFor(a, g), Fn = new Float32Array(g.H.length);
        for (var q0 = 0; q0 < Fn.length; q0++) Fn[q0] = floorAt(hm, g.x0 + (q0 % g.nx) * g.dx, g.y0 + Math.floor(q0 / g.nx) * g.dy);
        var held = function (node) { return !(g.H[node] < Fn[node] - 1e-6); };
        // nodes worth cutting: they reach target material at full depth, with the holder clear;
        // the whole side: every node on the part, holder clear, inside the keep-aways, and not
        // steeper across the passes than STEEP (the next angle round finishes those)
        var mask = new Uint8Array(g.H.length), need = {};
        if (side) for (var qs = 0; qs < mask.length; qs++) {
          if (!isFinite(g.H[qs]) || !inRange(g, qs) || !held(qs)) continue;
          var steep = false;
          [qs - g.nx, qs + g.nx].forEach(function (o) { if (o < 0 || o >= mask.length || !isFinite(g.H[o]) || Math.abs(g.H[o] - g.H[qs]) > STEEP * g.dy) steep = true; });
          if (!steep) mask[qs] = 1;
        }
        if (!side) for (var k = 0; k < n; k++) if (pickT(k)) {
          var ok = false, best = Infinity;
          near(g, left.x[k], m.my[k], function (node, d2) {
            if (!inRange(g, node) || !reaches(g.H[node], m.mz[k], d2)) return;
            if (held(node)) { mask[node] = 1; ok = true; } else best = Math.min(best, Fn[node] - g.H[node]);
          });
          if (ok) heldAny[k] = 1;
          else if (isFinite(best)) need[k] = best;    // only a longer stickout would reach it
        }
        Object.keys(need).forEach(function (k) { noteNeed(k, need[k]); });
        var zTop = -Infinity, zMin = Infinity, zLocal = -Infinity, q;
        for (k = 0; k < n; k++) if (alive[k]) near(g, left.x[k], m.my[k], function (node) { if (mask[node] && m.mz[k] > zTop) zTop = m.mz[k]; });
        for (q = 0; q < mask.length; q++) if (mask[q]) zMin = Math.min(zMin, g.H[q]);
        // a height to move at inside this patch: above every height the tool is dropped to,
        // and above everything still there under it and as far round it as the tool reaches
        for (q = 0; q < g.H.length; q++) { if (isFinite(g.H[q])) zLocal = Math.max(zLocal, g.H[q]); if (isFinite(Fn[q])) zLocal = Math.max(zLocal, Fn[q] - 1.0); }
        var hs = Math.min(0.5, Rw), hx0 = g.x0 - Rw, hy0 = g.y0 - Rw, hx1 = g.x0 + (g.nx - 1) * g.dx + Rw, hy1 = g.y0 + (g.ny - 1) * g.dy + Rw;
        for (var yy = hy0; yy <= hy1 + 1e-9; yy += hs) for (var xx = hx0; xx <= hx1 + 1e-9; xx += hs) zLocal = Math.max(zLocal, hullTop(xx, yy, a));
        zLocal = Math.max(zLocal, zTop) + 1.0;
        var sd = Math.max(0.1, Number(ix.stepdown) || 1), levels = [];
        for (var L = zTop - sd; L > zMin + 1e-6; L -= sd) levels.push(L);
        levels.push(-Infinity);
        var passes = [], removed = 0;
        levels.forEach(function (L, li) {
          var cut = new Uint8Array(mask.length), zAt = function (node) { return Math.max(g.H[node], L); };
          var top = new Float32Array(mask.length).fill(-Infinity), last = null;   // material over each node before this layer
          for (var k = 0; k < n; k++) {
            if (!alive[k]) continue;
            var hit = false;
            near(g, left.x[k], m.my[k], function (node, d2) {
              if (m.mz[k] > top[node]) top[node] = m.mz[k];
              if (mask[node] && reaches(zAt(node), m.mz[k], d2)) { cut[node] = 1; hit = true; }
            });
            if (hit) { alive[k] = 0; if (left.target[k]) removed += left.w[k]; }
          }
          // the whole side, last layer: every node of it, a finishing pass over the surface
          if (side && L === -Infinity) for (var qf = 0; qf < mask.length; qf++) if (mask[qf]) cut[qf] = 1;
          // runs of cut nodes along each line (gaps of one bridged), one node of lead in and out
          var runs = [];
          for (var jr = 0; jr < lines; jr++) {
            var row = [], i2, st = -1;
            for (i2 = 0; i2 < len; i2++) row.push(cut[nodeAt(jr, i2)] || (i2 > 0 && i2 < len - 1 && cut[nodeAt(jr, i2 - 1)] && cut[nodeAt(jr, i2 + 1)]));
            for (i2 = 0; i2 <= len; i2++) {
              if (i2 < len && row[i2]) { if (st < 0) st = i2; }
              else if (st >= 0) { runs.push({ line: jr, a: Math.max(0, st - 1), b: Math.min(len - 1, i2), id: runs.length }); st = -1; }
            }
          }
          // patches: runs on neighbouring lines that overlap belong together
          var parent = runs.map(function (r) { return r.id; });
          var find = function (q) { while (parent[q] !== q) q = parent[q] = parent[parent[q]]; return q; };
          var byLine = {};
          runs.forEach(function (r) { (byLine[r.line] = byLine[r.line] || []).push(r); });
          runs.forEach(function (r) {
            (byLine[r.line + 1] || []).forEach(function (o) { if (o.a <= r.b + 1 && r.a <= o.b + 1) parent[find(o.id)] = find(r.id); });
          });
          var groups = {};
          runs.forEach(function (r) { var k = find(r.id); (groups[k] = groups[k] || []).push(r); });
          var patches = Object.keys(groups).map(function (k) { return groups[k].sort(function (p, q) { return p.line - q.line || p.a - q.a; }); });
          // one patch at a time, nearest next, each zigzagged line by line
          var at = null;
          while (patches.length) {
            var bi = 0, bd = Infinity;
            patches.forEach(function (pt, i3) {
              var r0 = pt[0], q = nodeAt(r0.line, r0.a), px = g.x0 + (q % g.nx) * g.dx, py = g.y0 + Math.floor(q / g.nx) * g.dy;
              var dd = at ? Math.hypot(px - at[0], py - at[1]) : r0.line * 1e6 + r0.a;
              if (dd < bd) { bd = dd; bi = i3; }
            });
            var patch = patches.splice(bi, 1)[0], flip = false, lastLine = null;
            last = null;
            patch.forEach(function (rn) {
              if (lastLine !== null && rn.line !== lastLine) flip = !flip;
              lastLine = rn.line;
              var pts = [];
              for (var t2 = rn.a; t2 <= rn.b; t2++) {
                var node = nodeAt(rn.line, t2), z = zAt(node), src = side && L === -Infinity ? 'side' : 'node';
                if (!isFinite(z) && side && (t2 === rn.a || t2 === rn.b)) continue;    // (the whole side: no lead in off the part)
                if (!isFinite(z)) { z = zLocal - 1; src = 'unknown'; }
                if (Fn[node] > z) { z = Fn[node]; src = 'holder'; }     // lead in / out nodes
                var pt = [g.x0 + (node % g.nx) * g.dx, g.y0 + Math.floor(node / g.nx) * g.dy, z];
                pt.src = src;
                pts.push(pt);
              }
              if (flip) pts.reverse();
              if (!pts.length) return;
              var n0 = nodeAt(rn.line, flip ? rn.b : rn.a);
              // the next pass one stepover across starts near where this one ended: carry on
              // instead of lifting out (the link is checked like any other move)
              if (last && last.line === rn.line - 1 && Math.hypot(pts[0][0] - last[last.length - 1][0], pts[0][1] - last[last.length - 1][1]) <= 1.5 * so + fine) {
                last.links.push(last.length - 1);
                for (var q2 = 0; q2 < pts.length; q2++) last.push(pts[q2]);
                last.line = rn.line;
              } else {
                pts.L = L; pts.links = []; pts.line = rn.line;
                // rapid to just above the material where the pass starts, then plunge: above the
                // leftovers there, and above anything at all still there under the tool
                // (thin skins the leftovers don't count included)
                var p0 = pts[0], foot = -Infinity;
                [[0, 0], [Rw, 0], [-Rw, 0], [0, Rw], [0, -Rw]].forEach(function (o) { foot = Math.max(foot, hullTop(p0[0] + o[0], p0[1] + o[1], a)); });
                pts.approach = Math.min(zLocal, Math.max(top[n0] + 1.0, p0[2] + 1.0, foot + 0.5, Fn[n0]));
                passes.push(pts); last = pts;
              }
              at = last[last.length - 1];
            });
          }
        });
        return refinePasses(a, passes, zLocal, hm).then(function () { hops(a, passes, zLocal, hm); return { a: a, zLocal: zLocal, passes: passes, removed: removed }; });
      });
    }
    // From the end of one pass to the start of the next, lift only as high as whatever is
    // still there along the way (the tool's width either side), plus 1 mm
    function hops(a, passes, zLocal, hm) {
      for (var i = 1; i < passes.length; i++) {
        var e = passes[i - 1][passes[i - 1].length - 1], b = passes[i][0];
        var dx = b[0] - e[0], dy = b[1] - e[1], d = Math.hypot(dx, dy), nx = d > 1e-9 ? -dy / d : 0, ny = d > 1e-9 ? dx / d : 1;
        var top = Math.max(e[2], passes[i].approach !== undefined ? passes[i].approach : b[2]);
        var steps = Math.max(1, Math.ceil(d / 0.5));
        for (var k = 0; k <= steps && top < zLocal; k++) {
          var x = e[0] + dx * k / steps, y = e[1] + dy * k / steps;
          for (var o = -1; o <= 1; o++) top = Math.max(top, hullTop(x + nx * Rw * o, y + ny * Rw * o, a));
          top = Math.max(top, floorAt(hm, x, y) - 1.0);
        }
        passes[i].hop = Math.min(zLocal, top + 1.0);
      }
    }
    // A straight move between two correct points can clip an edge (running off the end of
    // a jaw). Check the middle of every move where the path bends, add the true point
    // where it's off by more than the tolerance, and repeat on the halves.
    function refinePasses(a, passes, zLocal, hm) {
      var tol = Math.max(0.002, Number(job.finish.tolerance) || 0.01), round = 0, cand = [];
      passes.forEach(function (pts, pi) {
        var link = {};
        (pts.links || []).forEach(function (k) { link[k] = 1; });
        for (var k = 0; k + 1 < pts.length; k++) {
          var d2a = k > 0 ? Math.abs(pts[k - 1][2] - 2 * pts[k][2] + pts[k + 1][2]) : 0;
          var d2b = k + 2 < pts.length ? Math.abs(pts[k][2] - 2 * pts[k + 1][2] + pts[k + 2][2]) : 0;
          if (link[k] || Math.max(d2a, d2b) > 2 * tol || Math.abs(pts[k + 1][2] - pts[k][2]) > 4 * tol) cand.push([pi, k]);
        }
      });
      function step() {
        if (!cand.length || round >= 8) return Promise.resolve();
        round++;
        // the middle and both quarter points of each move
        var xy = [];
        cand.forEach(function (c) {
          var p0 = passes[c[0]][c[1]], p1 = passes[c[0]][c[1] + 1];
          [0.5, 0.25, 0.75].forEach(function (f) { xy.push(p0[0] + (p1[0] - p0[0]) * f, p0[1] + (p1[1] - p0[1]) * f); });
        });
        return drop([{ a: a, xy: Float64Array.from(xy) }]).then(function (res) {
          var zz = res[0], add = {}, z = [];
          for (var q = 0; q < zz.length; q += 3) z.push(zz[q]);
          cand.forEach(function (c, t) {
            var pts = passes[c[0]], p0 = pts[c[1]], p1 = pts[c[1] + 1], lin = (p0[2] + p1[2]) / 2;
            // a quarter point off the line counts too: the surface can bend between the middle and an end
            var qOff = [[zz[3 * t + 1], 0.25], [zz[3 * t + 2], 0.75]].some(function (e) {
              return isFinite(e[0]) && Math.min(Math.max(e[0], pts.L), zLocal) - (p0[2] + (p1[2] - p0[2]) * e[1]) > tol * 0.75;
            });
            // nothing under the middle: the part's edge is between the middle and the higher
            // end, where the straight move would graze it. Go over at the higher end's height
            // instead (nothing is under the middle, so any height is free there)
            if (!isFinite(z[t])) {
              if (Math.abs(p1[2] - p0[2]) > tol) { var mid = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, Math.max(p0[2], p1[2])]; mid.over = true; mid.src = 'over'; (add[c[0]] = add[c[0]] || {})[c[1]] = mid; }
              return;
            }
            // off either way: below the line means the surface steps up somewhere in the other
            // half (a cliff), so split and look at both halves
            var zt = Math.max(z[t], pts.L, floorAt(hm, (p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2));
            if (qOff || Math.abs(zt - lin) > tol * 0.75) { var mp = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, zt]; mp.src = 'mid' + round; (add[c[0]] = add[c[0]] || {})[c[1]] = mp; }
          });
          var next = [];
          Object.keys(add).forEach(function (pi) {
            var pts = passes[pi], ins = add[pi], out = [], L = pts.L;
            for (var k = 0; k < pts.length; k++) {
              out.push(pts[k]);
              if (ins[k]) { out.push(ins[k]); if (!ins[k].over) next.push([Number(pi), out.length - 2], [Number(pi), out.length - 1]); }
            }
            out.L = L; out.approach = pts.approach; out.hop = pts.hop;
            passes[pi] = out;
          });
          cand = next;
          return step();
        });
      }
      return step();
    }

    return evalNext().then(function () {
      var chosen = choose(), out = [];
      var next = function (t) {
        if (t >= chosen.length) { say(undefined, 1); return Promise.resolve(); }
        // this angle's share: where it can reach (a quarter), its passes, the half-step passes
        var base = TRY + (1 - TRY) * t / chosen.length, sp = (1 - TRY) / chosen.length, txt = 'Planning A' + chosen[t] + '\u00b0 (' + (t + 1) + ' of ' + chosen.length + ')';
        var whole = !!ix.side_finish, s1 = whole ? 0.18 : 0.25, s2 = whole ? 0.42 : 0.65, s3 = whole ? 0.55 : 1;
        phase(base, base + s1 * sp, txt);
        var join = function (r, r2) {
          if (r2 && r2.passes.length) {
            if (r) { r.passes = r.passes.concat(r2.passes); r.zLocal = Math.max(r.zLocal, r2.zLocal); r.removed += r2.removed; } else r = r2;
          }
          return r;
        };
        var ready = reachAt(chosen[t], function (k) { return alive[k] && left.target[k] === 1; });
        return ready.then(function () { phase(base + s1 * sp, base + s2 * sp); return passesAt(chosen[t], false); }).then(function (r) {
          phase(base + s2 * sp, base + s3 * sp);
          return passesAt(chosen[t], true).then(function (r2) {
            r = join(r, r2);
            if (!whole) return r;
            // then the whole side it faces, one even finishing pass over the surface
            phase(base + s3 * sp, base + sp, txt + ': the whole side');
            return passesAt(chosen[t], false, true).then(function (r3) { return join(r, r3); });
          }).then(function (r) {
            if (r && r.passes.length) out.push(r);
            return next(t + 1);
          });
        });
      };
      return next(0).then(function () {
        var removed = out.reduce(function (v, r) { return v + r.removed; }, 0);
        // what's left of the target, gathered along X for the report
        var miss = {}, missed = [];
        for (var k = 0; k < n; k++) if (alive[k] && left.target[k]) { var b = Math.floor(left.x[k] / 5); miss[b] = (miss[b] || 0) + left.w[k]; }
        Object.keys(miss).sort(function (p, q) { return p - q; }).forEach(function (b) {
          var last = missed[missed.length - 1], x = Number(b) * 5;
          if (last && x - last.x1 < 0.1) { last.x1 = x + 5; last.volume += miss[b]; } else missed.push({ x0: x, x1: x + 5, volume: miss[b] });
        });
        // what only a longer stickout would have reached: how much, and how much longer for most of it
        var hv = [], hvol = 0;
        for (k = 0; k < n; k++) if (alive[k] && left.target[k] && needK[k] > 0 && !heldAny[k]) { hv.push([needK[k], left.w[k]]); hvol += left.w[k]; }
        hv.sort(function (p, q) { return p[0] - q[0]; });
        var acc = 0, most = 0;
        for (var hi = 0; hi < hv.length; hi++) { acc += hv[hi][1]; most = hv[hi][0]; if (acc >= 0.9 * hvol) break; }
        return { angles: out, target: total, removed: removed, missed: missed.filter(function (mm) { return mm.volume >= 1; }), alive: alive, holder: { volume: hvol, need: most, needAll: hv.length ? hv[hv.length - 1][0] : 0 } };
      });
    });
  }

  // ---------------------------------------------------------------- tool changes
  // ncSender's Manual Tool Changer lifts to its safe Z, goes straight to the tool change
  // position, then to the tool setter, and back to where the M6 was. Straight lines can
  // cross the rotary, and a long tool at safe Z may not clear the chuck or tailstock. So
  // before each M6 the program goes up to safe Z and round the rotary itself, to the
  // change position, and comes back the same way after. Nothing is assumed about how tall
  // the rotary is: no line in XY crosses its footprint, grown by the spindle's radius.
  // Work coordinates throughout; machine positions go through the rotary's zero (G54).
  function tcInfo(job) {
    var tc = rigOf(job).tc || {};
    if (!tc.route || job.tool_change === 'm0') return null;
    var z = tc.zero, ok = function (q) { return q && isFinite(q.x) && isFinite(q.y); };
    if (!ok(z) || !ok(tc.change)) return null;
    var a = x0Ahead(job), w = function (q) { return ok(q) ? { x: q.x - z.x + a, y: q.y - z.y } : null; };
    var L = tc.limits, lim = L && L.x && L.y ? { x0: L.x[0] - z.x + a, x1: L.x[1] - z.x + a, y0: L.y[0] - z.y, y1: L.y[1] - z.y } : null;
    return { change: w(tc.change), setter: w(tc.setter), zsafe: isFinite(tc.zsafe) && tc.zsafe !== null ? Number(tc.zsafe) : null, lim: lim };
  }
  function tcObstacles(job) {
    var g = rigOf(job), grow = num(g.spindle && g.spindle.dia) / 2 + clearOf(job) + 3;
    return fixtures(job).map(function (f) {
      var lo = f.kind === 'box' ? f.y0 : -f.r, hi = f.kind === 'box' ? f.y1 : f.r;
      return { name: f.name, x0: f.x0 - grow, x1: f.x1 + grow, y0: lo - grow, y1: hi + grow };
    });
  }
  // does the segment pass through the inside of the rectangle?
  function segHitsRect(ax, ay, bx, by, r) {
    var t0 = 0, t1 = 1, dx = bx - ax, dy = by - ay, P = [-dx, dx, -dy, dy], Q = [ax - r.x0, r.x1 - ax, ay - r.y0, r.y1 - ay];
    for (var i = 0; i < 4; i++) {
      if (Math.abs(P[i]) < 1e-12) { if (Q[i] <= 1e-9) return false; }
      else { var t = Q[i] / P[i]; if (P[i] < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t); }
    }
    return t1 - t0 > 1e-6;
  }
  function inRect(pt, r) { return pt.x > r.x0 + 1e-9 && pt.x < r.x1 - 1e-9 && pt.y > r.y0 + 1e-9 && pt.y < r.y1 - 1e-9; }
  // Shortest way from a to b in XY that crosses none of the rectangles (and stays inside
  // the machine's travel when that's known): [a, ..., b], or { blocked: name } when a or b
  // is inside one, or null when there's no way round.
  function routeXY(a, b, rects, lim) {
    // a keep-out zone the move starts or ends in can't be gone round: the zone check says so
    rects = rects.filter(function (r) { return !(r.zone && (inRect(a, r) || inRect(b, r))); });
    for (var i = 0; i < rects.length; i++) { if (inRect(a, rects[i])) return { blocked: rects[i].name, at: 'from' }; if (inRect(b, rects[i])) return { blocked: rects[i].name, at: 'to' }; }
    var inLim = function (q) { return !lim || (q.x >= lim.x0 - 1e-6 && q.x <= lim.x1 + 1e-6 && q.y >= lim.y0 - 1e-6 && q.y <= lim.y1 + 1e-6); };
    var nodes = [a, b];
    rects.forEach(function (r) {
      [[r.x0 - 0.5, r.y0 - 0.5], [r.x0 - 0.5, r.y1 + 0.5], [r.x1 + 0.5, r.y0 - 0.5], [r.x1 + 0.5, r.y1 + 0.5]].forEach(function (c) {
        var q = { x: c[0], y: c[1] };
        if (inLim(q) && !rects.some(function (o) { return inRect(q, o); })) nodes.push(q);
      });
    });
    var clear = function (p0, p1) { return !rects.some(function (r) { return segHitsRect(p0.x, p0.y, p1.x, p1.y, r); }); };
    var n = nodes.length, dist = [], prev = [], done = [];
    for (i = 0; i < n; i++) { dist.push(Infinity); prev.push(-1); done.push(false); }
    dist[0] = 0;
    for (;;) {
      var u = -1;
      for (i = 0; i < n; i++) if (!done[i] && (u < 0 || dist[i] < dist[u])) u = i;
      if (u < 0 || !isFinite(dist[u]) || u === 1) break;
      done[u] = true;
      for (var v = 0; v < n; v++) {
        if (done[v]) continue;
        var d = dist[u] + Math.hypot(nodes[v].x - nodes[u].x, nodes[v].y - nodes[u].y);
        if (d < dist[v] - 1e-9 && clear(nodes[u], nodes[v])) { dist[v] = d; prev[v] = u; }
      }
    }
    if (!isFinite(dist[1])) return null;
    var path = [];
    for (v = 1; v !== -1; v = prev[v]) path.unshift(nodes[v]);
    return path;
  }
  // what the program will do about tool changes, and anything to say about it
  function tcPlan(job, p) {
    var info = tcInfo(job), out = { on: !!info, info: info, notes: [] };
    if (!info) return out;
    var tc = rigOf(job).tc, z = tc.zero, xa = x0Ahead(job);
    // ncSender's other keep-out zones (an ATC's, ones drawn in Settings): go round them too,
    // unless the tool change position or the tool setter is in one (its owner deals with it)
    var others = (tc.zones || []).map(zoneRect).filter(Boolean).map(function (r) {
      return { name: r.name, zone: true, x0: r.x0 - z.x + xa, x1: r.x1 - z.x + xa, y0: r.y0 - z.y, y1: r.y1 - z.y };
    }).filter(function (r) { return !inRect(info.change, r) && !(info.setter && inRect(info.setter, r)); });
    var rects = tcObstacles(job).concat(others);
    out.rects = rects;
    // ncSender's own move between the change position and the tool setter
    if (info.setter) {
      var hit = rects.filter(function (r) { return !r.zone && segHitsRect(info.change.x, info.change.y, info.setter.x, info.setter.y, r); }).map(function (r) { return r.name; });
      if (hit.length) out.notes.push('ncSender\u2019s own move from the tool change position to the tool setter passes over the ' + hit.join(' and ') + '. Rotary CAM can\u2019t steer that move; check a long tool clears it at safe Z, or move one of them.');
      out.setterHits = hit;
    }
    rects.forEach(function (r) { if (inRect(info.change, r)) out.notes.push('The tool change position is over the ' + r.name + ', so tool changes can\u2019t go round it.'); });
    return out;
  }

  // ---------------------------------------------------------------- keep-out zones
  // ncSender Pro keeps zones in machine X and Y (any height): nothing may jog or travel
  // through one, and it won't start a program that does. Rotary CAM keeps two of its own
  // there, from the setup: the chuck and headstock, and the live centre and tailstock.
  // `margin` all round, except on the side facing the part: the tool works right up to
  // the jaw face and the end of the stock, so there they stop ZONE_GAP short. ncSender
  // draws a program from work X0 Y0 (the jaw face on the axis) before its first move: a
  // zone that reached X0 would count that as crossing it. Work coordinates.
  var ZONE_GAP = 0.1;
  var ZONE_IDS = { head: 'rotary-cam:headstock', tail: 'rotary-cam:tailstock' };
  function zoneBoxes(job) {
    var g = rigOf(job), m = Math.max(0, Number(job.keepout && job.keepout.margin) || 0), out = [];
    var cf = Number(job.chuck_face_x) || 0, T = Number(job.tailstock_x) || 0;
    var cl = num(g.chuck && g.chuck.len), hl = num(g.head && g.head.len), cr = num(g.chuck && g.chuck.dia) / 2;
    if (cl + hl > 0) out.push({ id: ZONE_IDS.head, name: 'Rotary headstock', x0: cf - cl - hl - m, x1: cf + x0Ahead(job) - ZONE_GAP,
      y0: -Math.max(cr, sideOf(g.head, 'front')) - m, y1: Math.max(cr, sideOf(g.head, 'back')) + m });
    var ccl = num(g.centre && g.centre.len), ctot = Math.max(ccl, num(g.centre && g.centre.total)), rr = num(g.centre && g.centre.dia) / 2, tl = num(g.tail && g.tail.len);
    if (ctot + tl > 0) out.push({ id: ZONE_IDS.tail, name: 'Rotary tailstock', x0: T + ZONE_GAP, x1: T + ctot + tl + m,
      y0: -Math.max(rr, sideOf(g.tail, 'front')) - m, y1: Math.max(rr, sideOf(g.tail, 'back')) + m });
    return out;
  }
  // the same as ncSender keeps them: machine coordinates from the work zero `at` ({ x, y })
  function zonesFor(job, at, source) {
    var r3 = function (v) { return Math.round(v * 1000) / 1000; }, ax = at.x - x0Ahead(job);
    return zoneBoxes(job).map(function (b) {
      return { id: b.id, name: b.name, kind: 'keepout', enabled: true, minX: r3(b.x0 + ax), minY: r3(b.y0 + at.y), maxX: r3(b.x1 + ax), maxY: r3(b.y1 + at.y), source: source };
    });
  }
  function zoneRect(z) {
    var x0 = z.min ? z.min.x : z.minX, y0 = z.min ? z.min.y : z.minY, x1 = z.max ? z.max.x : z.maxX, y1 = z.max ? z.max.y : z.maxY;
    x0 = Number(x0); y0 = Number(y0); x1 = Number(x1); y1 = Number(y1);
    return isFinite(x0) && isFinite(y0) && x1 > x0 && y1 > y0 ? { name: z.name || 'a keep-out zone', x0: x0, y0: y0, x1: x1, y1: y1 } : null;
  }
  // Where a program travels through zones ([{ id?, name, minX..maxY, enabled }], machine
  // coordinates), with the work zero at `at`: [{ name, line, x, y }], the first crossing of
  // each zone (`line` from 1). The tool's centre, in XY, as ncSender checks it: from work
  // X0 Y0 before the first move (where ncSender's drawing of a program starts); G53 moves
  // are in machine coordinates.
  function programZoneHits(gcode, zones, at) {
    var rects = (zones || []).filter(function (z) { return z && z.enabled !== false; }).map(zoneRect).filter(Boolean);
    if (!rects.length || !at) return [];
    var lines = String(gcode).split('\n'), scale = 1, X = at.x, Y = at.y, hits = {}, out = [], word = /([A-Z])\s*(-?\d*\.?\d+)/g;
    for (var n = 0; n < lines.length && out.length < rects.length; n++) {
      var code = lines[n].replace(/\([^)]*\)/g, '').replace(/;.*$/, '').toUpperCase();
      if (!code.trim()) continue;
      var w = {}, g = [], mm;
      word.lastIndex = 0;
      while ((mm = word.exec(code))) { if (mm[1] === 'G') g.push(Number(mm[2])); else w[mm[1]] = Number(mm[2]); }
      if (g.indexOf(20) >= 0) scale = 25.4; else if (g.indexOf(21) >= 0) scale = 1;
      if (w.X === undefined && w.Y === undefined) continue;
      var mach = g.indexOf(53) >= 0;
      var nx = w.X !== undefined ? w.X * scale + (mach ? 0 : at.x) : X, ny = w.Y !== undefined ? w.Y * scale + (mach ? 0 : at.y) : Y;
      if (nx === null) nx = X; if (ny === null) ny = Y;
      if (X !== null && Y !== null && nx !== null && ny !== null) {
        for (var i = 0; i < rects.length; i++) {
          var r = rects[i];
          if (hits[i]) continue;
          if (segHitsRect(X, Y, nx, ny, r) || inRect({ x: nx, y: ny }, r)) { hits[i] = true; out.push({ name: r.name, line: n + 1, x: nx - at.x, y: ny - at.y }); }
        }
      }
      X = nx; Y = ny;
    }
    return out;
  }

  // ---------------------------------------------------------------- Z travel
  // ncSender checks a program against the machine's Z travel using the work offset as it is
  // when the program is loaded (the length of the tool in the spindle included): nothing may
  // go above machine Z0, the top, or below the bottom. A tool that sticks out further than the
  // one in now sits that much higher up the spindle, so its tip can't rise as far; a shorter
  // one can't reach as low. zRoom(job, op): { top, bottom } for that operation's tool tip,
  // above the rotary axis (work Z), with a little to spare; null until the machine has said.
  var ZMARGIN = 0.5;
  function setNum(v) { return v !== null && v !== undefined && v !== '' && isFinite(Number(v)); }
  function opsInOrder(job) {
    return ['corners', 'rough', 'finish', 'finish2', 'index', 'thread', 'parting'].filter(function (op) {
      if (op === 'corners') return cornersActive(job);
      if (op === 'index') return indexActive(job);
      return !!(job[op] && job[op].enabled);
    });
  }
  // The tool in the spindle, whose length is in ncSender's work offset, and how far it sticks
  // out: typed in under Tool changes ('typed'); or the one ncSender says is in, its stickout
  // from this job or the Tool Library ('tool'); or else the program's first tool, taken to be
  // the one Z was zeroed with ('first'; `said` is the tool ncSender named, if any).
  // The tool in the spindle stays what it is until the machine says otherwise, so what was
  // worked out when Z was read (tc.zref) holds while stickouts are changed here: shortening a
  // tool in the settings is a plan for the next time it goes in, not the one that's in now.
  // Only typing its stickout in, or a new reading (Z zeroed again, another tool), changes it.
  function zRefInfo(job) {
    var tc = rigOf(job).tc || {}, typed = tc.typed || {};
    if (typed.zso && setNum(tc.zso) && Number(tc.zso) > 0) return { so: Number(tc.zso), how: 'typed', tool: tc.ztool || null };
    var z = tc.zref;
    if (z && Number(z.so) > 0) return { so: Number(z.so), how: z.how, tool: z.tool, op: z.op, said: z.said || null, held: true };
    return zRefLive(job);
  }
  // the same, from the settings as they are now (taken when Z is read)
  function zRefLive(job) {
    var tc = rigOf(job).tc || {};
    if (setNum(tc.zso) && Number(tc.zso) > 0) return { so: Number(tc.zso), how: 'tool', tool: tc.ztool || null };
    var ops = opsInOrder(job);
    return ops.length ? { so: num(job[ops[0]].stickout), how: 'first', op: ops[0], tool: job[ops[0]].tool_number, said: tc.ztool || null } : { so: NaN, how: 'none' };
  }
  function zRefStickout(job) { return zRefInfo(job).so; }
  // Z0 at or above the top of the travel can't be the rotary axis: it isn't zeroed there yet
  function zNotOnAxis(job) { var tc = rigOf(job).tc || {}; return setNum(tc.ztop) && Number(tc.ztop) <= 0; }
  function zRoom(job, op) {
    var tc = rigOf(job).tc || {};
    if (!setNum(tc.ztop) || Number(tc.ztop) <= 0) return null;     // not known, or not zeroed on the axis yet
    var ref = zRefStickout(job), so = num(job[op] && job[op].stickout), d = isFinite(ref) && so > 0 ? so - ref : 0;
    return { top: Number(tc.ztop) - Math.max(0, d) - ZMARGIN, bottom: setNum(tc.zbot) ? Number(tc.zbot) + Math.max(0, -d) + ZMARGIN : -Infinity, d: d, ref: ref, so: so, inSpindle: setNum(tc.zso) && Number(tc.zso) > 0 };
  }
  // How far a tool may stick out and still clear the stock as A turns with Z at the top of its
  // travel. The spindle nose is ztop + the spindle tool's stickout above the axis, so
  // soMax = nose - (stock + 1 mm) - the margin. ncSender checks the whole program with the
  // tool in the spindle when it's loaded, so a shorter tool later gets no more room than that
  // one: if it's too long itself (refOver), every operation is out.
  function zFit(job) {
    var tc = rigOf(job).tc || {};
    if (!setNum(tc.ztop) || Number(tc.ztop) <= 0) return null;
    var ref = zRefInfo(job);
    if (!(ref.so > 0)) return null;
    var ztop = Number(tc.ztop), R = job.stock_radius, need = R + 1, soMax = ztop + ref.so - ZMARGIN - need;
    var over = opsInOrder(job).filter(function (op) { return num(job[op].stickout) > soMax + 1e-6; }).map(function (op) {
      var so = num(job[op].stickout);
      return { op: op, tool: job[op].tool_number, so: so, by: so - soMax };
    });
    var h = stockHalf(job);
    return { ztop: ztop, ref: ref, R: R, need: need, soMax: soMax, nose: ztop + ref.so, over: over, refOver: ref.so > soMax + 1e-6, stockTop: h ? h[1] : R };
  }

  // One tool number is one tool, in one holder: the same kind and size, and the same stickout
  // and flute length wherever it's used (ncSender doesn't even change tools between operations
  // with the same number). toolClashes(job): [{ num, key, vals: [{ v, ops }] }], key one of
  // 'kind' (flat / ball / tapered ball), 'tool_dia', 'stickout', 'tool_length'.
  function toolKind(job, op) {
    var t = job[op] || {};
    if (op === 'thread' && Number(t.tip_angle) > 0) return Math.round(Number(t.tip_angle) * 10) / 10 + '° V bit';
    return op === 'finish' || op === 'finish2' || op === 'index' ? (t.shape === 'taper' ? 'tapered ball' : t.shape === 'flat' ? 'flat' : 'ball') : 'flat';
  }
  function toolClashes(job) {
    var by = {}, out = [];
    opsInOrder(job).forEach(function (op) {
      var n = Number(job[op].tool_number);
      if (n > 0) (by[n] = by[n] || []).push(op);
    });
    Object.keys(by).forEach(function (n) {
      var ops = by[n];
      if (ops.length < 2) return;
      var group = function (key, val, same) {
        var vals = [];
        ops.forEach(function (op) {
          var v = val(op);
          if (v === null || v === undefined || v === '' || (typeof v === 'number' && !(v > 0))) return;
          var hit = vals.filter(function (q) { return same(q.v, v); })[0];
          if (hit) hit.ops.push(op); else vals.push({ v: v, ops: [op] });
        });
        if (vals.length > 1) out.push({ num: Number(n), key: key, vals: vals });
        return vals.length > 1;
      };
      var near = function (a, b) { return Math.abs(a - b) < 0.005; };
      // a different kind or size is a different tool: its stickout can't be compared
      if (group('kind', function (op) { return toolKind(job, op); }, function (a, b) { return a === b; })) return;
      if (group('tool_dia', function (op) { return num(job[op].tool_dia); }, near)) return;
      group('stickout', function (op) { return num(job[op].stickout); }, near);
      group('tool_length', function (op) { return num(job[op].tool_length); }, near);
    });
    return out;
  }
  // the operations that share op's tool (same number, kind and size), not op itself; `on`:
  // only those that are on
  function sameTool(job, op, on) {
    var t = job[op], n = Number(t && t.tool_number);
    if (!(n > 0)) return [];
    return (on ? opsInOrder(job) : ['corners', 'rough', 'finish', 'finish2', 'index', 'thread', 'parting']).filter(function (o) {
      return o !== op && job[o] && Number(job[o].tool_number) === n && toolKind(job, o) === toolKind(job, op) && Math.abs(num(job[o].tool_dia) - num(t.tool_dia)) < 0.005;
    });
  }

  // ---------------------------------------------------------------- post

  function Post(job) {
    this.job = job; this.m = job.machine;
    this.lines = []; this.x = null; this.y = 0; this.z = null; this.a = 0; this.mode = null; this.toolNo = null;
    this.x0 = x0Ahead(job);       // the program's X0 is this far in front of the jaw face
    this.cutMin = 0; this.limited = 0;
    this.safeZ = this.safe0 = job.stock_radius + job.safe_clearance;
    // grblHAL scales every axis word by 25.4 in G20 unless that axis is set as rotary ($376):
    // where A isn't, the program is in mm, which nothing scales
    this.inch = job.units === 'in' && !job.program_mm;
    this.midX = 0; this.tc = null;
    this.zr = null; this.zop = null; this.zcap = {};
  }
  // never above the top of Z travel (machine Z0) or below the bottom: note what had to give
  Post.prototype.capZ = function (z, kind) {
    if (!this.zr || z === null || z === undefined) return z;
    var c = this.zcap[this.zop] = this.zcap[this.zop] || { op: this.zop, top: this.zr.top, bottom: this.zr.bottom, rapids: 0, feeds: 0, want: -Infinity, low: 0, lowest: Infinity };
    if (z > this.zr.top + 1e-9) { if (kind === 'feed') c.feeds++; else c.rapids++; if (z > c.want) c.want = z; return this.zr.top; }
    if (z < this.zr.bottom - 1e-9) { c.low++; if (z < c.lowest) c.lowest = z; }
    return z;
  };
  function f3(v) { return v.toFixed(3); }
  // lengths in the program's units (inputs are mm)
  Post.prototype.L = function (v) { return this.inch ? (v / 25.4).toFixed(4) : v.toFixed(3); };
  // an X in the program: from its X0, not the jaw face
  Post.prototype.LX = function (x) { return this.L(x - this.x0); };
  Post.prototype.unit = function () { return this.inch ? 'in' : 'mm'; };
  function r3(v) { return Math.round(v * 1000) / 1000; }
  Post.prototype.emit = function (s) { this.lines.push(s); };
  // A comment ends at the first ')' and can't nest; keep it ASCII for older controllers
  var ASCII = { '\u2033': 'in', '\u201d': 'in', '\u2032': "'", '\u00b0': 'deg', '\u00d8': 'D', '\u2013': '-', '\u2014': '-', '\u00bd': '1/2', '\u00bc': '1/4', '\u00be': '3/4' };
  function ascii(s) { return String(s).replace(/[^\x20-\x7e]/g, function (c) { return ASCII[c] || ''; }); }
  Post.prototype.comment = function (s) { this.emit('(' + ascii(s).replace(/\(/g, '[').replace(/\)/g, ']') + ')'); };
  Post.prototype.setMode = function (m) { if (this.mode !== m) { this.emit(m); this.mode = m; } };
  Post.prototype.rapidY = function (y) {
    y = this.rl(y);
    if (y !== this.y) { this.emit('G0 Y' + this.L(y)); this.y = y; }
  };
  // straight feed move in units per minute (G94), for the corners op
  Post.prototype.feedLin = function (x, y, z, feed) {
    x = this.rl(x); y = this.rl(y); z = this.rl(this.capZ(z, 'feed'));
    var dx = x - this.x, dy = y - this.y, dz = z - this.z;
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-6) return;
    var t = len / feed;
    var tLim = Math.max(Math.abs(dx) / this.m.x_max_mm_min, Math.abs(dy) / (this.m.y_max_mm_min || this.m.x_max_mm_min), Math.abs(dz) / this.m.z_max_mm_min);
    var f = feed;
    if (tLim > t) { t = tLim; f = len / t; this.limited++; }
    this.setMode('G94');
    var w = [];
    if (Math.abs(dx) > 0) w.push('X' + this.LX(x));
    if (Math.abs(dy) > 0) w.push('Y' + this.L(y));
    if (Math.abs(dz) > 0) w.push('Z' + this.L(z));
    this.emit('G1 ' + w.join(' ') + ' F' + (this.inch ? (f / 25.4).toFixed(1) : f.toFixed(0)));
    this.cutMin += t;
    this.x = x; this.y = y; this.z = z;
  };
  // one straight rapid in X and Y together (the path the indexed hops were checked along)
  Post.prototype.rapidXY = function (x, y) {
    x = this.rl(x); y = this.rl(y);
    var w = [];
    if (x !== this.x) { w.push('X' + this.LX(x)); this.x = x; }
    if (y !== this.y) { w.push('Y' + this.L(y)); this.y = y; }
    if (w.length) this.emit('G0 ' + w.join(' '));
  };
  Post.prototype.rapid = function (x, z, a) {
    var w = [];
    if (z !== undefined && z !== null) z = this.capZ(z, 'rapid');
    if (z !== undefined && z !== null && z !== this.z) { w.push('Z' + this.L(z)); this.z = z; }
    if (x !== undefined && x !== null && x !== this.x) { w.push('X' + this.LX(x)); this.x = x; }
    if (a !== undefined && a !== null && a !== this.a) { w.push('A' + f3(a)); this.a = a; }
    if (w.length) this.emit('G0 ' + w.join(' '));
  };
  Post.prototype.retract = function () { this.rapid(null, this.safeZ, null); };
  // round to what the program will say, so the timing matches the moves exactly
  Post.prototype.rl = function (v) { return this.inch ? Math.round(v / 25.4 * 1e4) / 1e4 * 25.4 : r3(v); };
  Post.prototype.feedTo = function (x, z, a, feed) {
    x = this.rl(x); z = this.rl(this.capZ(z, 'feed')); a = r3(a);
    var dx = x - this.x, dz = z - this.z, da = a - this.a;
    var rAvg = Math.max(0, 0.5 * (this.z + z));
    var arc = rAvg * Math.abs(da) * Math.PI / 180;
    var len = Math.sqrt(dx * dx + dz * dz + arc * arc);
    if (len < 1e-6 && Math.abs(da) < 1e-6) return;
    var t = len / feed;
    var tLim = Math.max(Math.abs(da) / this.m.a_max_deg_min, Math.abs(dx) / this.m.x_max_mm_min, Math.abs(dz) / this.m.z_max_mm_min);
    if (tLim > t) { t = tLim; this.limited++; }
    t = Math.max(t, 1e-6);
    this.setMode('G93');
    var w = [];
    if (Math.abs(dx) > 0) w.push('X' + this.LX(x));
    if (Math.abs(dz) > 0) w.push('Z' + this.L(z));
    if (Math.abs(da) > 0) w.push('A' + f3(a));
    this.emit('G1 ' + w.join(' ') + ' F' + (1 / t).toFixed(2));
    this.cutMin += t;
    this.x = x; this.z = z; this.a = a;
  };
  Post.prototype.header = function (name) {
    var j = this.job;
    this.comment('Rotary CAM ' + VERSION + ' (ncSender plugin) - simultaneous 4th axis for grblHAL');
    this.comment('Part: ' + name);
    if (this.x0 > 0) this.comment('Work zero: X0 = ' + this.L(this.x0) + ' ' + this.unit() + ' in front of the chuck jaw face [x0 ahead ' + this.x0.toFixed(4) + ' mm], Y0 Z0 = rotary centreline');
    else this.comment('Work zero: X0 = chuck jaw face, Y0 Z0 = rotary centreline');
    this.comment('A rotates about X, chuck -X, tailstock +X, a_sign=' + j.a_sign);
    var st = j.stock || {}, u = this.unit();
    var desc = st.shape === 'square' ? 'square ' + this.L(st.width) : st.shape === 'rect' ? this.L(st.width) + ' x ' + this.L(st.height) : 'round D' + this.L(2 * j.stock_radius);
    this.comment('Stock ' + desc + ' ' + u + ', largest radius ' + this.L(j.stock_radius) + '  safe Z ' + this.L(this.safeZ));
    // what ncSender Pro's 3D view reads for the stock it draws: a diameter in a comment (for
    // square stock, the side, with its view set to Square; it has no rectangle)
    var nd = st.shape === 'square' ? Number(st.width) : st.shape === 'rect' ? Math.max(Number(st.width), Number(st.height)) : 2 * j.stock_radius;
    this.comment('Stock diameter: ' + this.L(nd) + ' ' + u + (st.shape === 'square' ? ' - the side of the square: set the 3D view in ncSender to Square stock' : st.shape === 'rect' ? ' - the wider side: ncSender draws no rectangle' : ''));
    this.comment('Feeds are G93 inverse time: F = 1 / minutes for that line');
    var tc = this.tc && this.tc.on ? this.tc.info : null, zero = rigOf(j).tc && rigOf(j).tc.zero;
    if (tc) {
      this.comment('Tool changes go round the rotary: rotary zero (G54) was at machine X' + this.L(zero.x) + ' Y' + this.L(zero.y) + ', tool change at X' + this.L(tc.change.x + zero.x) + ' Y' + this.L(tc.change.y + zero.y) + ' when this was made');
      this.comment('Start the job with the spindle over the rotary: it goes up to safe Z, then over the part');
    }
    if (this.job.units === 'in' && this.job.program_mm) this.comment('In millimetres: the controller does not have A set as a rotary axis ($376), so in inches (G20) it would turn A 25.4 times too far');
    var dm = { m8: 'M8', m7: 'M7', m7m8: 'M7 and M8' }[this.job.dust];
    if (dm) this.comment('Dust collection: ' + dm + ' on while cutting, M9 (off) before each tool change and at the end');
    this.emit((this.inch ? 'G20' : 'G21') + ' G90 G17 G94');
    this.mode = 'G94';
    if (tc) return;   // the first tool change goes up and over the part itself
    var ops = this.firstOp ? [this.firstOp] : opsInOrder(j);
    if (ops.length) { this.zop = ops[0]; this.zr = zRoom(j, ops[0]); }
    var z0 = this.capZ(this.safeZ, 'rapid');
    this.emit('G0 Z' + this.L(z0));
    this.z = z0;
    this.emit('G0 Y' + this.L(0));
  };
  Post.prototype.tool = function (op, first) {
    var t = this.job[op], same = !first && String(t.tool_number) === String(this.toolNo);
    this.setMode('G94');
    if (!first) this.retract();
    if (same) {
      this.comment('Same tool T' + t.tool_number + ': no tool change');
    } else if (!first) { this.dustOff(); this.emit('M5'); }
    if (same) {
      // keep going with the tool that's in
    } else if (this.job.tool_change === 'm0') {
      if (!first) {
        this.comment('TOOL CHANGE: load T' + t.tool_number + ' ' + t.tool_desc);
        this.comment('Re-touch Z so Z0 is still the rotary centreline, then resume');
        this.emit('M0');
      }
    } else if (this.tc && this.tc.on) {
      this.routedChange(t, first);
    } else {
      this.emit('M6 T' + t.tool_number);
    }
    // this operation's travel height (the holder may need more than the stock does), and how
    // high and low its tool can go
    this.zop = op; this.zr = zRoom(this.job, op);
    this.safeZ = Math.max(this.safe0, (this.travel && this.travel[op]) || -Infinity);
    var c = cutterOf(this.job, op);
    this.comment('OP ' + op + ' T' + t.tool_number + ' D' + this.L(Number(t.tool_dia)) + ' ' + t.tool_desc +
      (c.shape === 'taper' ? ' [tapered ball: taper ' + (c.taper * 180 / Math.PI).toFixed(2) + 'deg shank D' + this.L(2 * c.maxR) + ']' : c.shape === 'vee' ? ' [v bit: ' + (c.taper * 360 / Math.PI).toFixed(2) + 'deg tip D' + this.L(2 * c.tipR) + ']' : ' [' + c.shape + ' end]') +
      ' [stickout ' + this.L(num(t.stickout)) + ']' + (this.stepNo ? ' [step ' + this.stepNo + ']' : ''));
    this.emit('M3 S' + Math.round(t.rpm));
    if (!same) this.emit('G4 P3');
    this.dustOn();
    this.toolNo = t.tool_number;
  };
  // dust collection / dust boot: on while cutting, off (the boot up) before anything moves
  // the spindle away: a tool change, the way round the rotary to it, the end
  Post.prototype.dustOn = function () {
    var d = this.job.dust;
    if (this.dust || !d || d === 'off') return;
    if (d === 'm7' || d === 'm7m8') this.emit('M7');
    if (d === 'm8' || d === 'm7m8') this.emit('M8');
    this.dust = true;
  };
  Post.prototype.dustOff = function () { if (this.dust) { this.emit('M9'); this.dust = false; } };
  // Up to ncSender's safe Z, round the rotary to the tool change position, M6 there, and
  // back the same way: ncSender's tool change then only moves between the change position
  // and the tool setter, and returns to the change position.
  Post.prototype.routedChange = function (t, first) {
    var tc = this.tc, info = tc.info, self = this, from;
    var zsafe = info.zsafe !== null ? info.zsafe : 0;
    var up = function () { self.emit('G53 G0 Z' + self.L(zsafe)); self.z = null; };
    if (first) {
      // start: up, then over the middle of the part (start the job with the spindle over the rotary)
      up();
      from = { x: this.midX, y: 0 };
      this.comment('Start: up to safe Z, then over the part');
      this.x = null; this.y = null;        // wherever it is now: say both
      this.rapidXY(from.x, 0);
    } else {
      up();
      from = { x: this.x === null ? this.midX : this.x, y: this.y || 0 };
    }
    var path = routeXY(from, info.change, tc.rects, info.lim);
    if (!path || path.blocked) {
      this.comment('Tool change: no clear way round the rotary from here; ncSender goes straight');
      if (!tc.failed) tc.failed = path && path.blocked ? 'The ' + (path.at === 'to' ? 'tool change position' : 'spindle') + ' is over the ' + path.blocked + ', so tool changes can\u2019t go round it' : 'There\u2019s no way round the rotary to the tool change position inside the machine\u2019s travel';
      this.emit('M6 T' + t.tool_number);
      return;
    }
    this.comment('Tool change: round the rotary to the change position (X' + this.LX(info.change.x) + ' Y' + this.L(info.change.y) + ' from the rotary zero)');
    for (var i = 1; i < path.length; i++) this.rapidXY(path[i].x, path[i].y);
    this.emit('M6 T' + t.tool_number);
    this.comment('Back round the rotary');
    for (i = path.length - 2; i >= 0; i--) this.rapidXY(path[i].x, path[i].y);
    tc.count = (tc.count || 0) + 1;
    tc.paths = tc.paths || [];
    tc.paths.push(path.map(function (q) { return [q.x, q.y]; }));
  };
  Post.prototype.footer = function () {
    this.setMode('G94'); this.retract(); this.dustOff(); this.emit('M5'); this.emit('M30');
  };

  // ---------------------------------------------------------------- toolpaths
  // maps: { roughZ: Float64Array[nAng] (per angle, nx values, NaN = no contact),
  //         finZ:   Float64Array[nAng] (per angle, nrev+2 values) }

  function fillNoContact(rows, stock, label, warn, xOf, p) {
    var bad = 0;
    var out = rows.map(function (r) {
      var c = Float64Array.from(r);
      for (var i = 0; i < c.length; i++) if (!isFinite(c[i])) {
        c[i] = stock;
        var x = xOf ? xOf(i) : null;
        if (x === null || !p || (x > p.partLo + 1 && x < p.partHi - 1)) bad++;
      }
      return c;
    });
    if (bad) warn(label + ': ' + bad + ' samples had no model under the tool; holding them at stock radius (no cut). Check the model covers the X range.');
    return out;
  }

  function genCorners(post, job, p, log) {
    var c = job.corners, cp = p.corners, rad = c.tool_dia / 2, so = Math.max(0.05, c.stepover);
    var aBase = Math.ceil(post.a / 360 - 1e-9) * 360, passes = 0, pts = [];
    // the heights each corner's last passes were at, a millimetre or less apart along X (the
    // steps a pass takes): what roughing starts from (cornersLeft)
    var nX = Math.max(1, Math.ceil(Math.abs(cp.hi - cp.lo)));
    var done = cp.done = { lo: cp.lo, hi: cp.hi, n: nX, rad: rad, startR: cp.startR, z: [], phi: [], depth: [] };
    cp.corners.forEach(function (cn) {
      var a = aBase + cn.phi * 180 / Math.PI * job.a_sign;
      var rec = new Float64Array(nX + 1).fill(-Infinity);
      done.z.push(rec); done.phi.push(cn.phi); done.depth.push(cn.depth);
      post.retract();
      post.rapid(null, null, a);
      cn.levels.forEach(function (lv, li) {
        var centres = cornerCentres(lv, rad, so), last = li === cn.levels.length - 1;
        var lead = lv.y1 + rad + 1, xs = [cp.lo, cp.hi], dir = 0;
        // never lower than the holder allows there: beside an end of the part the collet nut
        // can be over the chuck or the tailstock, or the stock left full size past the cut
        var zAt = function (x, y) {
          var f = cornerHold(job, p, x, y);
          if (f > lv.z) noteLimit(p, 'corners', x, f - lv.z, f);
          // (over a band's chamfer back up to the full stock: no deeper than the chamfer)
          return Math.max(lv.z, f, cornerFloor(cp, x, rad, c.leave));
        };
        post.retract();
        post.rapid(xs[0], null, null); post.rapidY(lead);
        var z0 = zAt(xs[0], lead);
        post.rapid(null, z0 + 1, null);
        post.feedLin(xs[0], lead, z0, c.plunge_feed);
        var seg = [[xs[0], lead, z0, a]];
        centres.forEach(function (yc) {
          var zs = zAt(post.x, yc);
          if (zs > post.z) post.feedLin(post.x, post.y, zs, c.feed);
          post.feedLin(post.x, yc, zs, c.feed); seg.push([post.x, yc, zs, a]);
          var xe = xs[1 - dir], n = Math.max(1, Math.ceil(Math.abs(xe - post.x))), xb = post.x, lifted = false;
          var zz = [];
          for (var q = 1; q <= n; q++) { zz.push(zAt(xb + (xe - xb) * q / n, yc)); if (zz[q - 1] > lv.z + 1e-9) lifted = true; }
          if (last && n === nX) {
            var k0 = dir === 0 ? 0 : nX, kd = dir === 0 ? 1 : -1;
            rec[k0] = Math.max(rec[k0], zs);
            for (q = 1; q <= n; q++) rec[k0 + kd * q] = Math.max(rec[k0 + kd * q], zz[q - 1]);
          }
          if (!lifted && zs <= lv.z + 1e-9) { post.feedLin(xe, yc, lv.z, c.feed); seg.push([xe, yc, lv.z, a]); }
          else for (q = 1; q <= n; q++) {
            // where the floor rises go up first, where it falls go along first: never under it
            var xq = xb + (xe - xb) * q / n, zq = zz[q - 1];
            if (zq > post.z) post.feedLin(post.x, yc, zq, c.feed);
            post.feedLin(xq, yc, post.z, c.feed);
            if (zq < post.z) post.feedLin(xq, yc, zq, c.feed);
            seg.push([xq, yc, zq, a]);
          }
          dir = 1 - dir; passes++;
        });
        post.retract();
        if (post.paths) collect4(post.paths.corners, seg);
      });
    });
    post.retract();
    post.rapidY(0);
    var nFaced = cp.faced === undefined ? cp.corners.length : cp.faced, nFlats = cp.corners.length - nFaced;
    log('corners: ' + nFaced + ' faced, ' + (cp.round ? 'then ' + nFlats + ' narrower flats to make the stock round, ' : '') + passes + ' passes, roughing starts at R' + cp.startR.toFixed(2));
    return { corners: nFaced, flats: nFlats, round: !!cp.round, passes: passes, startR: cp.startR, skipped: cp.skipped };
  }

  var PART_SKIP = function (side) { return 'Parting can\u2019t cut the ' + side + ' end tenon: it\u2019s all in the keep-away from the ' + (side === 'chuck' ? 'jaws. Move the part further out (Part starts at X)' : 'tailstock. Make the stock longer') + ', or reduce the keep-away.'; };
  function genParting(post, job, p, log, warn) {
    var c = job.parting, pp = p.parting, step = job.angle_step_deg, nAng = Math.round(360 / step);
    var startR = job.stock_radius;
    pp.skipped.forEach(function (side) { warn(PART_SKIP(side)); });
    pp.ends.forEach(function (e) {
      if (!e.full) warn('Parting only cut part of the ' + e.side + ' end tenon: the rest is in the keep-away from the ' + (e.side === 'chuck' ? 'jaws. Move the part further out (Part starts at X)' : 'tailstock. Make the stock longer') + ', or reduce the keep-away.');
      var neckR = Math.max(0, e.r), turns = Math.max(1, Math.ceil((startR - neckR) / c.stepdown - 1e-9));
      e.cols.forEach(function (x) {
        var aBase = Math.ceil(post.a / 360 - 1e-9) * 360, pts = [];
        // never lower than the holder allows: a short stickout can't neck deep
        var hz = holdAt(p.hold && p.hold.parting, x), z0 = Math.max(startR, hz);
        if (hz > neckR) noteLimit(p, 'parting', x, hz - neckR, hz);
        post.retract();
        post.rapid(x, null, aBase);
        post.rapid(null, z0 + 0.5, null);
        post.feedTo(x, z0, aBase, c.plunge_feed);
        pts.push([x, z0, aBase]);
        // spiral in, then one full turn at the neck
        for (var s = 1; s <= (turns + 1) * nAng; s++) {
          var z = s >= turns * nAng ? neckR : startR - (startR - neckR) * s / (turns * nAng);
          z = Math.max(z, hz);
          var a = aBase + s * step;
          post.feedTo(x, z, a, c.feed);
          pts.push([x, z, a]);
        }
        post.retract();
        if (post.paths) collect(post.paths.parting, pts);
      });
    });
    log('parting: cut the ' + pp.ends.map(function (e) { return e.side + ' end tenon to D' + (2 * e.r).toFixed(2) + (e.single ? ' (one cut)' : ''); }).join(', then the '));
    return { ends: pp.ends.length };
  }

  function genIndexed(post, job, ip, log) {
    var aBase = Math.ceil(post.a / 360 - 1e-9) * 360, passes = 0, c = job.index;
    ip.angles.forEach(function (g) {
      var a = aBase + g.a;
      post.retract();
      post.rapid(null, null, a);
      g.passes.forEach(function (pts, i) {
        var p0 = pts[0];
        if (i === 0) { post.rapidY(p0[1]); post.rapid(p0[0], null, null); post.rapid(null, post.rl(g.zLocal), null); }
        else {
          // straight up out of the cut, across at the hop height, then down
          var hop = post.rl(Math.max(pts.hop !== undefined ? pts.hop : g.zLocal, post.z));
          post.rapid(null, hop, null);
          post.rapidXY(p0[0], p0[1]);
        }
        if (pts.approach !== undefined && pts.approach < post.z - 0.01) post.rapid(null, post.rl(pts.approach), null);
        post.feedLin(p0[0], p0[1], p0[2], c.plunge_feed);
        for (var k = 1; k < pts.length; k++) post.feedLin(pts[k][0], pts[k][1], pts[k][2], c.feed);
        if (post.paths) collect4(post.paths.index, pts.map(function (q) { return [q[0], q[1], q[2], a]; }));
        passes++;
      });
      post.rapid(null, post.rl(g.zLocal), null);
      post.retract();
    });
    post.rapidY(0);
    log('indexed: ' + ip.angles.length + ' angle(s), ' + passes + ' passes');
    return { angles: ip.angles.map(function (g) { return g.a; }), passes: passes, target: ip.target, removed: ip.removed, missed: ip.missed, holder: ip.holder || null };
  }

  function genRough(post, job, p, maps, log, warn) {
    var r = job.rough, stock = job.stock_radius, nAng = p.nAng, step = p.step;
    // with the corners off, roughing starts at what's left, unless the corners op
    // covered less of the part than roughing does
    var xg = p.roughX, nx = xg.length;
    // what's there before roughing, column by column: with the corners off where the corners
    // op faced them, full stock past that (the relief beside an end of the part, say)
    var stockCol = new Float64Array(nx).fill(stock);
    if (p.corners && job.rough.enabled && p.cornersDone) {
      var rr = r.tool_dia / 2, sm = 0, sR = (p.corners.done || p.corners).startR;
      for (var ci = 0; ci < nx; ci++) {
        // what Corners left under this column's cutter: the faced stock, or more where it
        // stayed up (for its holder beside the chuck or the tailstock, over a band's chamfer)
        // or didn't reach. Counted in whole stepdowns above the faced stock, so those columns
        // step down to it in layers like any others.
        var lf = cornersLeft(job, p.corners, xg[ci] - rr, xg[ci] + rr);
        if (lf > sR + 1e-6) lf = sR + Math.ceil((lf - sR) / r.stepdown - 1e-9) * r.stepdown;
        stockCol[ci] = Math.min(stock, Math.max(sR, lf));
        sm = Math.max(sm, stockCol[ci]);
      }
      stock = sm;
    }
    // rest: what the strategies above left (maps.left[j][i], how far it reaches from the axis)
    var left = r.mode === 'rest' && maps.left ? maps.left : null;
    if (left) { var lm = 0; left.forEach(function (row) { for (var q = 0; q < row.length; q++) if (row[q] > lm) lm = row[q]; }); stock = Math.min(stock, lm + 0.05); }
    var zr0 = fillNoContact(maps.roughZ, stock, 'rough', warn, function (i) { return p.roughX[i]; }, p);
    // max of each angle and its neighbours: A moves linearly between samples
    var floor = [], j, i;
    for (j = 0; j < nAng; j++) {
      var a0 = zr0[(j - 1 + nAng) % nAng], a1 = zr0[j], a2 = zr0[(j + 1) % nAng];
      var f = new Float64Array(nx);
      for (i = 0; i < nx; i++) {
        f[i] = Math.max(a0[i], a1[i], a2[i]) + r.leave;
        // the holder: never lower than its nut and spindle allow (where the tool would cut)
        var hz = holdAt(p.hold && p.hold.rough, xg[i]);
        if (hz > f[i]) { if (f[i] < stock - 0.01) noteLimit(p, 'rough', xg[i], hz - f[i], hz); f[i] = hz; }
      }
      floor.push(f);
    }
    var lowest = Infinity;
    for (j = 0; j < nAng; j++) for (i = 0; i < nx; i++) if (floor[j][i] < lowest) lowest = floor[j][i];
    // layers a stepdown apart from the top of the stock; where some columns start lower (the
    // corners faced, a relief past them still full), the higher ones step down to that height
    // and carry on from there with the rest, so the faced part gets the same layers as before
    var tops = Array.from(new Set(Array.from(stockCol).map(function (v) { return Math.round(Math.min(v, stock) * 1000) / 1000; }))).sort(function (a, b) { return b - a; });
    var layers = [];
    tops.forEach(function (t, k) {
      var under = k + 1 < tops.length ? tops[k + 1] : -Infinity;
      for (var rl = t - r.stepdown; rl > Math.max(lowest, under) + 1e-6; rl -= r.stepdown) layers.push(rl);
      if (under > lowest) layers.push(under);
    });
    layers.push(lowest);

    var prev = stock, passes = 0;
    var pad = Math.ceil(r.pitch / r.x_grid);
    layers.forEach(function (L) {
      var need = new Uint8Array(nx), any = false;
      for (i = 0; i < nx; i++) {
        for (j = 0; j < nAng; j++) {
          if (Math.max(L, floor[j][i]) < Math.min(left ? Math.min(prev, left[j][i]) : prev, stockCol[i]) - 0.05) { need[i] = 1; any = true; break; }
        }
      }
      if (!any) { prev = L; return; }
      var needP = new Uint8Array(nx);
      for (i = 0; i < nx; i++) if (need[i]) for (var q = Math.max(0, i - pad); q <= Math.min(nx - 1, i + pad); q++) needP[q] = 1;
      var ranges = [], start = -1;
      for (i = 0; i <= nx; i++) {
        if (i < nx && needP[i]) { if (start < 0) start = i; }
        else if (start >= 0) { ranges.push([start, i - 1]); start = -1; }
      }
      ranges.forEach(function (rg) {
        var xa = xg[rg[0]], xb = xg[rg[1]], span = xb - xa;
        var nrev = Math.max(1, Math.ceil(span / r.pitch));
        var pitch = span > 0 ? span / nrev : 0;
        var aBase = Math.ceil(post.a / 360) * 360;
        var total = (nrev + 2) * nAng + 1;
        var pts = [];
        for (var s = 0; s < total; s++) {
          var turn = s / nAng;
          var helix = Math.min(Math.max(turn - 1, 0), nrev);
          var x = xa + helix * pitch;
          var jj = s % nAng;
          var fi = (x - xg[0]) / r.x_grid;
          var i0 = Math.min(Math.max(Math.floor(fi), 0), nx - 1);
          var i1 = Math.min(i0 + 1, nx - 1);
          var zz = Math.max(L, Math.max(floor[jj][i0], floor[jj][i1]));
          if (zz < 0) noteBelow(p, 'rough', x, zz);
          pts.push([x, zz, aBase + s * step]);
        }
        // rest: only the stretches of the turn where something is left above the tool (a
        // little either side to come in and out through air); short gaps are cut through
        var runs = [[0, pts.length - 1]];
        if (left) {
          var keep = new Uint8Array(pts.length), padA = Math.max(1, Math.ceil(nAng / 24)), gapA = Math.ceil(nAng / 6), s2, q2;
          for (s2 = 0; s2 < pts.length; s2++) {
            var fq = (pts[s2][0] - xg[0]) / r.x_grid, q0 = Math.min(Math.max(Math.floor(fq), 0), nx - 1), q1 = Math.min(q0 + 1, nx - 1), jq = s2 % nAng;
            if (Math.max(left[jq][q0], left[jq][q1]) > pts[s2][1] + 0.05) keep[s2] = 1;
          }
          var wide = new Uint8Array(pts.length);
          for (s2 = 0; s2 < pts.length; s2++) if (keep[s2]) for (q2 = Math.max(0, s2 - padA); q2 <= Math.min(pts.length - 1, s2 + padA); q2++) wide[q2] = 1;
          runs = [];
          for (s2 = 0; s2 < pts.length; s2++) {
            if (!wide[s2]) continue;
            var e2 = s2; while (e2 + 1 < pts.length && wide[e2 + 1]) e2++;
            if (runs.length && s2 - runs[runs.length - 1][1] <= gapA) runs[runs.length - 1][1] = e2; else runs.push([s2, e2]);
            s2 = e2;
          }
        }
        runs.forEach(function (rn) {
          var seg = pts.slice(rn[0], rn[1] + 1);
          post.retract();
          post.rapid(seg[0][0], null, seg[0][2]);
          post.feedTo(seg[0][0], seg[0][1], seg[0][2], r.plunge_feed);
          for (var k = 1; k < seg.length; k++) post.feedTo(seg[k][0], seg[k][1], seg[k][2], r.feed);
          if (post.paths) collect(post.paths.rough, seg);
          passes++;
        });
      });
      log('rough layer R' + L.toFixed(3) + ': ' + ranges.length + ' range(s)');
      prev = L;
    });
    post.retract();
    log('rough: ' + layers.length + ' layers, ' + passes + ' spiral passes, leave ' + r.leave);
    return { layers: layers, passes: passes };
  }

  // ---- the finishing map's columns. Spiral: column c of angle j is where the helix is on its
  // c-th turn at that angle (the first and last are the rings at the two ends). Lines: an even
  // step along X (plan.finDx), the same at every angle.
  function finLines(job) { return !!(job.finish && job.finish.pattern === 'lines'); }
  function finColX(job, p, j, c) {
    var n = p.finNrev + 2;
    if (c <= 0) return p.finLo;
    if (c >= n - 1) return p.finHi;
    if (p.finDx) return p.finLo + c * p.finDx;
    return p.finLo + (c - 1) * job.finish.pitch + job.finish.pitch * (p.angles[j] / 360);
  }
  // the column nearest x at angle j
  function finColAt(job, p, j, x) {
    var n = p.finNrev + 2;
    if (x <= p.finLo) return 0;
    if (x >= p.finHi) return n - 1;
    if (p.finDx) return Math.min(n - 1, Math.max(0, Math.round((x - p.finLo) / p.finDx)));
    var pitch = job.finish.pitch;
    return Math.min(n - 2, Math.max(1, Math.round((x - p.finLo - pitch * p.angles[j] / 360) / pitch) + 1));
  }

  // ---- finishing along the part (lines): one pass along X at each angle, there and back,
  // A turning between them. The turn between two lines is the stepover on the surface where
  // the part is widest along them (stepover / that radius), so a wide part gets more lines
  // and a thin one fewer: the spacing on the surface is the stepover at the widest spot and
  // closer everywhere else, whatever the diameter.
  function lineAngles(job, p, maps) {
    var s = Math.max(0.01, Number(job.finish.pitch) || 0.5), nA = p.nAng, rm = new Float64Array(nA), j, c;
    for (j = 0; j < nA; j++) {
      var row = maps.finZ[j], m = 0;
      for (c = 0; c < row.length; c++) if (isFinite(row[c]) && row[c] > m) m = row[c];
      rm[j] = m;
    }
    // the widest of the calculated angles round about (the lines fall between them)
    var rAt = function (a) {
      var j0 = Math.floor(a / p.step + 1e-9) % nA, m2 = 0;
      for (var q = -1; q <= 2; q++) m2 = Math.max(m2, rm[(j0 + q + nA) % nA]);
      return m2;
    };
    var rMin = Math.max(1, s), maxStep = Math.max(p.step, 6), out = [], a = 0;
    while (a < 360 - 1e-9) { out.push(a); a += Math.min(maxStep, s / Math.max(rMin, rAt(a)) * 180 / Math.PI); }
    // close the round: the gap from the last line back to the first is like the others
    var k = 360 / a;
    return out.map(function (v) { return v * k; });
  }
  // [x, z, a] points for lines at angles angs (rows[i][c]: the tip at column c): there along
  // one, back along the next. At the end of a line the tool turns to the next no lower than
  // either line is there (up first, turn, then down).
  function linePoints(xs, angs, rows) {
    var pts = [], n = xs.length;
    for (var i = 0; i < angs.length; i++) {
      var fwd = i % 2 === 0, a = angs[i], row = rows[i];
      if (i > 0) {
        var e = fwd ? 0 : n - 1, zp = pts[pts.length - 1][1], zc = Math.max(zp, row[e]);
        if (zc > zp + 1e-9) pts.push([xs[e], zc, angs[i - 1]]);
        if (zc > row[e] + 1e-9) pts.push([xs[e], zc, a]);
      }
      for (var c = 0; c < n; c++) { var cc = fwd ? c : n - 1 - c; pts.push([xs[cc], row[cc], a]); }
    }
    return pts;
  }
  function finColumns(job, p) {
    var n = p.finNrev + 2, xs = new Float64Array(n);
    for (var c = 0; c < n; c++) xs[c] = finColX(job, p, 0, c);
    return xs;
  }
  // The lines' points. probe(groups) -> Promise of z arrays (as refineFinish's): the tool is
  // dropped along every line's own angle, which the calculated angles only bracket.
  function finishLines(job, p, maps, probe, warn) {
    var xs = finColumns(job, p), n = xs.length, angs = lineAngles(job, p, maps);
    return probe(angs.map(function (a) { return { a: a, xs: xs }; })).then(function (zs) {
      var bad = 0;
      var rows = zs.map(function (z, i) {
        var row = new Float64Array(n);
        for (var c = 0; c < n; c++) {
          var v = belowClamp(job, p, maps, angs[i], xs[c], z[c]);
          if (!isFinite(v)) { v = job.stock_radius; if (xs[c] > p.partLo + 1 && xs[c] < p.partHi - 1) bad++; }
          row[c] = v;
        }
        return row;
      });
      if (bad && warn) warn('finish: ' + bad + ' samples had no model under the tool; holding them at stock radius (no cut). Check the model covers the X range.');
      maps.finLines = angs.length;
      return linePoints(xs, angs, rows);
    });
  }
  // The finishing path before sharp features are checked: Promise of [x, z, a] points
  function finishPath(job, p, maps, probe, warn) {
    if (p.finDx && probe) return finishLines(job, p, maps, probe, warn);
    return Promise.resolve(finishPoints(job, p, maps, warn));
  }

  // Finish spiral as [x, z, a] points, A from 0: start ring, helix, end ring. (Lines without
  // their own drops: one along each calculated angle, as the map has them.)
  function finishPoints(job, p, maps, warn) {
    var fin = job.finish, nAng = p.nAng, step = p.step, nrev = p.finNrev;
    var z = fillNoContact(maps.finZ, job.stock_radius, 'finish', warn || function () {}, function (c) { return finColX(job, p, 0, c); }, p);
    if (p.finDx) { maps.finLines = nAng; return linePoints(finColumns(job, p), Array.from(p.angles), z); }
    var pts = [], j, k;
    for (j = 0; j < nAng; j++) pts.push([p.finLo, z[j][0], j * step]);
    for (k = 0; k < nrev; k++) {
      for (j = 0; j < nAng; j++) {
        var x = p.finLo + k * fin.pitch + fin.pitch * (p.angles[j] / 360);
        pts.push([x, z[j][k + 1], 360 * (k + 1) + j * step]);
      }
    }
    for (j = 0; j <= nAng; j++) {
      var jj = j % nAng;
      pts.push([p.finHi, z[jj][nrev + 1], 360 * (nrev + 1) + j * step]);
    }
    return pts;
  }

  // ---------------------------------------------------------------- below the axis
  // The rotary passes drop the tool at Y0, so past the axis it reaches what faces the axis:
  // the inside of a gap, a curl or a hole. The workers drop with no floor; this sets how deep
  // each sample may go. Most of it is reachable from the other side, 180 deg round (a point
  // d below the axis here is d above it there), so a sample goes past the axis only where
  // nothing else gets there, and only as deep as that takes. job.below_axis caps it.
  function belowCap(job) {
    var v = job.below_axis;
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return Infinity;
    return Math.max(0, Number(v));
  }
  // u: how far past the axis the tool can go here, v: the same 180 deg round (negative when it
  // stops short of the axis, Infinity when nothing stops it); R: the ball's radius (0: flat).
  // Along the line through the axis the ball's centre covers c >= R - u from here and
  // c <= v - R from the other side; with both limited to d it's R - min(u, d) and min(v, d) - R.
  // The least d that covers as much as no limit does:
  function belowNeed(u, v, R) {
    if (u + v >= 2 * R) {
      if (u >= R && v >= R) return R;
      return Math.max(0, u < R ? 2 * R - u : 2 * R - v);
    }
    return Math.max(0, u, v);
  }
  function depthOf(z) { return isFinite(z) ? -z : Infinity; }
  // clamps maps.roughZ / maps.finZ (raw from the workers) in place; returns what it did
  function applyBelowAxis(job, p, maps) {
    var cap = belowCap(job), half = Math.round(p.nAng / 2), nAng = p.nAng;
    var info = { cap: cap, rough: { depth: 0, x0: Infinity, x1: -Infinity }, finish: { depth: 0, x0: Infinity, x1: -Infinity } };
    var inPart = function (x) { return x >= p.partLo - 1e-6 && x <= p.partHi + 1e-6; };
    var note = function (o, d, x) { if (d > 0.01) { if (d > o.depth) o.depth = d; if (x < o.x0) o.x0 = x; if (x > o.x1) o.x1 = x; } };
    var put = function (z, d, x) { return isFinite(z) ? Math.max(z, -d) : (inPart(x) ? -d : z); };
    var j, i;
    if (maps.roughZ && maps.roughZ.length && p.roughX) {
      var rz = maps.roughZ, outR = [];
      for (j = 0; j < nAng; j++) {
        var row = new Float64Array(rz[j].length), jo = (j + half) % nAng;
        for (i = 0; i < row.length; i++) {
          var dR = Math.min(cap, belowNeed(depthOf(rz[j][i]), depthOf(rz[jo][i]), 0)), x = p.roughX[i];
          row[i] = put(rz[j][i], dR, x);
          if (row[i] < 0) note(info.rough, -row[i], x);
        }
        outR.push(row);
      }
      maps.roughZ = outR;
    }
    if (maps.finZ && maps.finZ.length && p.finNrev !== undefined) {
      var fz = maps.finZ, cfin = cutterOf(job, 'finish'), R = cfin.shape === 'flat' ? 0 : cfin.tipR, nrev = p.finNrev, pitch = job.finish.pitch, outF = [], floors = [];
      for (j = 0; j < nAng; j++) {
        var n = fz[j].length, rowF = new Float64Array(n), fl = new Float64Array(n), jf = (j + half) % nAng, later = jf > j;
        for (var c = 0; c < n; c++) {
          var v;
          if (c === 0 || c === n - 1 || p.finDx) v = depthOf(fz[jf][c]);    // lines: the same X, 180 deg round
          else {
            // 180 deg round the spiral is half a turn along: this X is between two of its columns.
            // The deeper of the two: at the end of a slot one of them can be on the end wall,
            // which says nothing about this line through the axis
            var ca = later ? c - 1 : c, cb = later ? c : c + 1;
            ca = Math.min(Math.max(ca, 1), n - 2); cb = Math.min(Math.max(cb, 1), n - 2);
            v = Math.max(depthOf(fz[jf][ca]), depthOf(fz[jf][cb]));
          }
          var d = Math.min(cap, belowNeed(depthOf(fz[j][c]), v, R));
          var xf = finColX(job, p, j, c);
          fl[c] = d;
          rowF[c] = put(fz[j][c], d, xf);
          if (rowF[c] < 0) note(info.finish, -rowF[c], xf);
        }
        outF.push(rowF); floors.push(fl);
      }
      maps.finZ = outF; maps.finFloor = floors;
    }
    maps.below = info;
    return info;
  }
  // a finishing probe at (a, x) clamped like its nearest sample (refineFinish)
  function belowClamp(job, p, maps, a, x, z) {
    var fl = maps.finFloor, d = 0;
    if (fl && fl.length) {
      var j = ((Math.round(a / p.step) % p.nAng) + p.nAng) % p.nAng, row = fl[j];
      d = row[finColAt(job, p, j, x)];
    }
    if (isFinite(z)) return Math.max(z, -d);
    return x >= p.partLo && x <= p.partHi ? -d : z;
  }

  // The machine moves A and Z in a straight line between points, so over a sharp
  // feature the tool can dip between two samples that are each correct. Check the
  // middle of every segment where the path bends, add the true point wherever the
  // straight move is off by more than the tolerance, and repeat on the halves.
  // probe(groups) -> Promise of z arrays; groups: [{ a, xs: [] }] (a in 0..360)
  // clamp(a, x, z), optional: what a raw probe becomes (belowClamp)
  function refineFinish(job, pts, probe, onRound, clamp) {
    var tol = Math.max(0.002, Number(job.finish.tolerance) || 0.01);
    var stock = job.stock_radius, maxRounds = 4, round = 0, added = 0, worst = 0;
    var cand = [], i;
    for (i = 0; i + 1 < pts.length; i++) {
      var d2a = i > 0 ? Math.abs(pts[i - 1][1] - 2 * pts[i][1] + pts[i + 1][1]) : 0;
      var d2b = i + 2 < pts.length ? Math.abs(pts[i][1] - 2 * pts[i + 1][1] + pts[i + 2][1]) : 0;
      if (Math.max(d2a, d2b) > 2 * tol) cand.push(i);
    }
    // A step the halving can't close is a wall: the surface jumps between two angles a hair
    // apart (the edge of a coil the tool reaches past the axis on one side and rides on top
    // of on the other). A straight move there lifts and turns at once and clips the wall's
    // corner, so split it: up a wall, lift first and then turn; down one, turn first and
    // then go down. Both corners are points the tool was dropped at, or straight above one.
    function walls() {
      if (!cand.length) return 0;
      var at = {}, out = [], n = 0;
      cand.forEach(function (seg) { at[seg] = true; });
      for (var k = 0; k < pts.length; k++) {
        out.push(pts[k]);
        if (!at[k] || k + 1 >= pts.length) continue;
        var p0 = pts[k], p1 = pts[k + 1];
        if (Math.abs(p1[1] - p0[1]) <= Math.max(10 * tol, 0.1)) continue;   // a curve, not a wall
        out.push(p1[1] > p0[1] ? [p0[0], p1[1], p0[2]] : [p1[0], p0[1], p1[2]]);
        n++;
      }
      pts = out;
      return n;
    }
    function step() {
      if (!cand.length || round >= maxRounds) { var w = walls(); return Promise.resolve({ pts: pts, added: added + w, walls: w, rounds: round, worst: worst }); }
      round++;
      var groups = {}, order = [];
      cand.forEach(function (seg) {
        var a = (pts[seg][2] + pts[seg + 1][2]) / 2, key = (((a % 360) + 360) % 360).toFixed(6);
        if (!groups[key]) { groups[key] = { a: Number(key), xs: [], segs: [] }; order.push(key); }
        groups[key].xs.push((pts[seg][0] + pts[seg + 1][0]) / 2);
        groups[key].segs.push(seg);
      });
      var list = order.map(function (k) { return groups[k]; });
      if (onRound) onRound(round, cand.length, list.length);
      return probe(list.map(function (g) { return { a: g.a, xs: g.xs }; })).then(function (zs) {
        var mids = {};
        list.forEach(function (g, gi) {
          g.segs.forEach(function (seg, q) {
            var zt = zs[gi][q], p0 = pts[seg], p1 = pts[seg + 1];
            if (clamp) zt = clamp(g.a, (p0[0] + p1[0]) / 2, zt);
            if (!isFinite(zt)) zt = stock;
            var dev = zt - (p0[1] + p1[1]) / 2;
            if (dev > worst) worst = dev;
            if (Math.abs(dev) > tol * 0.75) mids[seg] = [(p0[0] + p1[0]) / 2, zt, (p0[2] + p1[2]) / 2];
          });
        });
        var out = [], next = [];
        for (var k = 0; k < pts.length; k++) {
          out.push(pts[k]);
          if (mids[k]) { out.push(mids[k]); added++; next.push(out.length - 2, out.length - 1); }
        }
        pts = out; cand = next;
        return step();
      });
    }
    return step();
  }

  // What a finishing pass held up by its holder leaves ON the part. Each held point's cut is
  // compared along X with the passes within half an angle step of it: the lowest its cutter
  // reaches over each X (held, and as wanted), over the part's own length only. A ball held up
  // where it rolls off the end of the part onto the tenon leaves nothing on the part: the
  // passes over the part cut that edge anyway. pts: [x, z wanted, a]; hz: the floor at each.
  // { index: mm left on the part } for the held points
  function heldOnPart(job, op, p, pts, hz) {
    var c = cutterOf(job, op), R = c.maxR, lo = p.partLo, hi = p.partHi, out = {}, held = [], k;
    for (k = 0; k < pts.length; k++) if (hz[k] - pts[k][1] > 0.01) held.push(k);
    if (!held.length || !(R > 0)) return out;
    var w = Math.max(0.01, (Number(job.angle_step_deg) || 1) / 2), am = function (a) { a %= 360; return a < 0 ? a + 360 : a; };
    var B = {}, sorted = {};
    for (k = 0; k < pts.length; k++) { var b0 = Math.floor(am(pts[k][2])); (B[b0] || (B[b0] = [])).push(k); }
    var bucket = function (b) {
      b = ((b % 360) + 360) % 360;
      if (!sorted[b]) { sorted[b] = true; if (B[b]) B[b].sort(function (i, j) { return pts[i][0] - pts[j][0]; }); }
      return B[b] || [];
    };
    var step = Math.min(0.05, R / 8);
    held.forEach(function (h) {
      var xh = pts[h][0], a = am(pts[h][2]), xa = Math.max(lo, xh - R), xb = Math.min(hi, xh + R);
      if (!(xb >= xa)) { out[h] = 0; return; }        // its cutter doesn't reach over the part at all
      var nb = [];
      for (var b = Math.floor(a - w); b <= Math.floor(a + w); b++) {
        var L = bucket(b), i0 = 0, i1 = L.length;
        while (i0 < i1) { var m = (i0 + i1) >> 1; if (pts[L[m]][0] < xa - R) i0 = m + 1; else i1 = m; }
        for (var q = i0; q < L.length && pts[L[q]][0] <= xb + R; q++) {
          var da = Math.abs(am(pts[L[q]][2]) - a); da = Math.min(da, 360 - da);
          if (da <= w + 1e-9) nb.push(L[q]);
        }
      }
      var left = 0;
      for (var x = xa; x <= xb + 1e-9; x += step) {
        var ew = Infinity, eh = Infinity;
        for (var j = 0; j < nb.length; j++) {
          var pr = profileZ(c, Math.abs(x - pts[nb[j]][0]));
          if (pr === Infinity) continue;
          ew = Math.min(ew, pts[nb[j]][1] + pr); eh = Math.min(eh, Math.max(pts[nb[j]][1], hz[nb[j]]) + pr);
        }
        if (isFinite(eh) && eh - ew > left) left = eh - ew;
      }
      out[h] = left;
    });
    return out;
  }

  function genFinish(post, job, p, maps, log, warn) {
    var fin = job.finish, k;
    var base = maps.finPts || finishPoints(job, p, maps, warn);
    var aBase = post.a, hf = p.hold && p.hold.finish;
    var hzs = base.map(function (q) { return holdAt(hf, q[0]); }), onPart = heldOnPart(job, 'finish', p, base, hzs);
    var pts = base.map(function (q, i) {
      var z = q[1], hz = hzs[i];
      if (hz > z) { noteLimit(p, 'finish', q[0], onPart[i] || 0, hz, hz - z); z = hz; }
      if (z < 0) noteBelow(p, 'finish', q[0], z);
      return [q[0], z, aBase + q[2]];
    });
    post.retract();
    post.rapid(pts[0][0], null, pts[0][2]);
    post.feedTo(pts[0][0], pts[0][1], pts[0][2], fin.plunge_feed);
    for (k = 1; k < pts.length; k++) post.feedTo(pts[k][0], pts[k][1], pts[k][2], fin.feed);
    post.retract();
    if (post.paths) collect(post.paths.finish, pts);
    var nl = p.finDx ? maps.finLines || p.nAng : 0;
    log('finish: ' + pts.length + ' points, ' + (p.finDx ? nl + ' lines along the part' : p.finNrev + ' turns') + ', X ' + p.finLo.toFixed(2) + '..' + p.finHi.toFixed(2) + (maps.finRefined ? ', ' + maps.finRefined + ' points added on sharp features' : ''));
    return { points: pts.length, turns: p.finDx ? 0 : p.finNrev, lines: nl, refined: maps.finRefined || 0 };
  }

  // ---------------------------------------------------------------- rest finishing
  // A second tool on finishing's spiral (its own stepover per turn), cutting only where what
  // finishing left still stands at least min_left proud of what this tool reaches: rest
  // machining. A flat end mill gets into the square corners a tapered ball's cone keeps out
  // of; a smaller ball into creases. The samples, in spiral order: [x], [a] (degrees from the
  // start of the spiral, like finishPoints).
  function finish2Spiral(job, p) {
    var f = job.finish2, nAng = p.nAng, step = p.step, nrev = p.f2Nrev, x = [], a = [], j, k;
    for (j = 0; j < nAng; j++) { x.push(p.f2Lo); a.push(j * step); }
    for (k = 0; k < nrev; k++) for (j = 0; j < nAng; j++) { x.push(p.f2Lo + k * f.pitch + f.pitch * (p.angles[j] / 360)); a.push(360 * (k + 1) + j * step); }
    for (j = 0; j <= nAng; j++) { x.push(p.f2Hi); a.push(360 * (nrev + 1) + j * step); }
    return { x: x, a: a, n: x.length };
  }
  // an operation's tool as the simulation takes it (cam-sim's parseProgram gives the same)
  function simTool(job, op) {
    var c = cutterOf(job, op);
    return { name: op, dia: 2 * c.tipR, kind: c.shape === 'flat' ? 'flat' : 'ball', taper: c.shape === 'taper' ? c.taper : 0, shank: c.shape === 'taper' ? 2 * c.maxR : 0 };
  }
  // Plans the rest finishing.
  //   sim: the simulation played to the end of finishing (cam-sim's Sim): restNear(x, a, reach,
  //        thr) says if anything at least thr thick is left within reach of the tool's line at
  //        X x with A at a; wouldCut(x, 0, z, a, tool) how much the tool, its tip there, takes off
  //   probe(groups) -> Promise of z arrays: this tool dropped like finishing's probes, [{ a, xs }]
  //   onStep(text, fraction), optional
  // Resolves { runs: [{ pts: [[x, z, a], ...], layer }], samples, probed, need, deepest, x0, x1 }:
  // each run a stretch of the spiral; where a lot is left, layers over it (layer 1 first) come
  // before its last pass (layer 0)
  function planFinish2(job, p, maps, sim, probe, onStep) {
    var f = job.finish2, c = cutterOf(job, 'finish2'), sp = finish2Spiral(job, p), n = sp.n;
    var minLeft = Math.max(0.02, Number(f.min_left) || 0.2), sd = Math.max(0.05, Number(f.stepdown) || 1);
    var gap = 2 * Number(f.tool_dia), tool = simTool(job, 'finish2'), hf = p.hold && p.hold.finish2, stock = job.stock_radius;
    var z = new Float64Array(n).fill(NaN), cut = new Float64Array(n), got = new Uint8Array(n);
    var mod = function (a) { return ((a % 360) + 360) % 360; };
    var say = onStep || function () {};
    var clamp = function (a, x, zt) {
      zt = belowClamp(job, p, maps, a, x, zt);
      if (!isFinite(zt)) zt = stock;           // nothing of the part under it: it goes over
      var hz = holdAt(hf, x);
      return hz > zt ? hz : zt;
    };
    function drop(list) {
      if (!list.length) return Promise.resolve();
      var groups = {}, order = [];
      list.forEach(function (i) {
        var key = mod(sp.a[i]).toFixed(6);
        if (!groups[key]) { groups[key] = { a: Number(key), xs: [], idx: [] }; order.push(key); }
        groups[key].xs.push(sp.x[i]); groups[key].idx.push(i);
      });
      var gl = order.map(function (k) { return groups[k]; });
      return probe(gl.map(function (g) { return { a: g.a, xs: g.xs }; })).then(function (zs) {
        gl.forEach(function (g, gi) {
          g.idx.forEach(function (i, q) {
            var zt = clamp(g.a, sp.x[i], zs[gi][q]);
            z[i] = zt; got[i] = 1;
            cut[i] = zt < stock - 1e-6 ? sim.wouldCut(sp.x[i], 0, zt, g.a, tool) : 0;
          });
        });
      });
    }
    // path length from sample i to the next (where it isn't known yet, round the stock)
    function arc(i) {
      var r = Math.max(0.5, isFinite(z[i]) ? Math.abs(z[i]) : stock);
      return Math.hypot(sp.x[i + 1] - sp.x[i], r * (sp.a[i + 1] - sp.a[i]) * Math.PI / 180);
    }
    // the stretches it cuts: samples taking off at least minLeft, joined over gaps shorter than
    // `gap` along the path (it stays down, riding the surface: no stippling), a sample more each end
    function stretches() {
      var out = [], s = -1, e = -1;
      for (var i = 0; i < n; i++) {
        if (!(got[i] && cut[i] >= minLeft)) continue;
        if (s < 0) { s = e = i; continue; }
        var L = 0;
        for (var q = e; q < i && L <= gap; q++) L += arc(q);
        if (L <= gap) e = i; else { out.push([s, e]); s = e = i; }
      }
      if (s >= 0) out.push([s, e]);
      var merged = [];
      out.forEach(function (r) {
        var a = Math.max(0, r[0] - 1), b = Math.min(n - 1, r[1] + 1), last = merged[merged.length - 1];
        if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b); else merged.push([a, b]);
      });
      return merged;
    }
    say('finding what finishing left', 0);
    var want = [];
    for (var i = 0; i < n; i++) if (sim.restNear(sp.x[i], mod(sp.a[i]), c.maxR + 0.5, minLeft / 2)) want.push(i);
    var round = 0, runs = [];
    var more = function () {
      runs = stretches();
      var extra = [];
      runs.forEach(function (r) { for (var q = r[0]; q <= r[1]; q++) if (!got[q]) extra.push(q); });
      if (!extra.length || round++ >= 4) return Promise.resolve();
      say('filling in between (' + extra.length + ' spots)', 0.4);
      return drop(extra).then(more);
    };
    say('dropping the tool where something is left (' + want.length + ' spots)', 0.05);
    return drop(want).then(more).then(function () {
      runs = runs.map(function (r) { var o = []; for (var q = r[0]; q <= r[1]; q++) if (got[q]) o.push(q); return o; }).filter(function (o) { return o.length > 1; });
      var out = [], deepest = 0, need = 0, x0 = Infinity, x1 = -Infinity, k = 0;
      for (var q = 0; q < n; q++) if (got[q] && cut[q] >= minLeft) { need++; if (cut[q] > deepest) deepest = cut[q]; if (sp.x[q] < x0) x0 = sp.x[q]; if (sp.x[q] > x1) x1 = sp.x[q]; }
      var next = function () {
        if (k >= runs.length) return Promise.resolve();
        var idx = runs[k++], most = 0;
        idx.forEach(function (q) { if (cut[q] > most) most = cut[q]; });
        var pts = idx.map(function (q) { return [sp.x[q], z[q], sp.a[q]]; });
        say('sharp features', 0.6 + 0.4 * k / runs.length);
        return refineFinish(job, pts, probe, null, clamp).then(function (r) {
          // where a lot is left: layers a stepdown apart first, each the last pass (sharp
          // features and all) lifted by what's still over it there. Lifted by 0 or more at
          // every point, no straight move of a layer goes lower than the last pass's.
          var L = Math.ceil(most / sd - 1e-9), fp = r.pts;
          if (L > 1) {
            // what's left at each point of the last pass: between its samples, along the spiral
            var left = new Float64Array(fp.length), t = 0;
            for (var m = 0; m < fp.length; m++) {
              while (t + 1 < idx.length - 1 && sp.a[idx[t + 1]] <= fp[m][2]) t++;
              var qa = idx[t], qb = idx[Math.min(t + 1, idx.length - 1)], span = sp.a[qb] - sp.a[qa];
              var f = span > 1e-9 ? Math.max(0, Math.min(1, (fp[m][2] - sp.a[qa]) / span)) : 0;
              left[m] = cut[qa] + (cut[qb] - cut[qa]) * f;
            }
            var thick = function (m, l) { return m >= 0 && m < fp.length && left[m] - l * sd > 0.02; };
            for (var l = 1; l < L; l++) {
              var seg = [];
              for (m = 0; m < fp.length; m++) {
                if (thick(m, l) || thick(m - 1, l) || thick(m + 1, l)) seg.push([fp[m][0], fp[m][1] + Math.max(0, left[m] - l * sd), fp[m][2]]);
                else { if (seg.length > 1) out.push({ pts: seg, layer: l }); seg = []; }
              }
              if (seg.length > 1) out.push({ pts: seg, layer: l });
            }
          }
          out.push({ pts: fp, layer: 0 });
          return next();
        });
      };
      return next().then(function () {
        return { runs: out, samples: n, probed: got.reduce(function (s, v) { return s + v; }, 0), need: need, deepest: deepest, x0: x0, x1: x1, minLeft: minLeft };
      });
    });
  }

  function genFinish2(post, job, p, f2, log) {
    var fin = job.finish2, hf = p.hold && p.hold.finish2, count = 0;
    // what the holder keeps it off, on the part (all the stretches together: heldOnPart)
    var all = [].concat.apply([], f2.runs.map(function (run) { return run.pts; }));
    var hzs = all.map(function (q) { return holdAt(hf, q[0]); }), onPart = heldOnPart(job, 'finish2', p, all, hzs), o = 0;
    f2.runs.forEach(function (run) {
      // each stretch starts at the turn of A nearest where A is (whole turns are the same
      // angle), so going from one stretch to the next never spins A round and round
      var a0 = run.pts[0][2], start = a0 + 360 * Math.round((post.a - a0) / 360);
      var pts = run.pts.map(function (q) {
        var i = o++, z = q[1], hz = hzs[i];
        if (hz > z) { noteLimit(p, 'finish2', q[0], onPart[i] || 0, hz, hz - z); z = hz; }
        return [q[0], z, start + q[2] - a0];
      });
      post.retract();
      post.rapid(pts[0][0], null, pts[0][2]);
      post.feedTo(pts[0][0], pts[0][1], pts[0][2], fin.plunge_feed);
      for (var k = 1; k < pts.length; k++) post.feedTo(pts[k][0], pts[k][1], pts[k][2], fin.feed);
      if (post.paths) collect(post.paths.finish2, pts);
      count += pts.length;
    });
    post.retract();
    log('rest finishing: ' + f2.runs.length + ' stretches, ' + count + ' points');
    return { runs: f2.runs.length, layers: f2.runs.filter(function (r) { return r.layer > 0; }).length, points: count, need: f2.need, samples: f2.samples, deepest: f2.deepest, x0: f2.x0, x1: f2.x1 };
  }

  // paths for the 3D view: x, y, z, a per point; a NaN point separates passes
  function collect(list, pts) {
    if (list.length) list.push(NaN, NaN, NaN, NaN);
    for (var i = 0; i < pts.length; i++) list.push(pts[i][0], 0, pts[i][1], pts[i][2]);
  }
  function collect4(list, pts) {
    if (list.length) list.push(NaN, NaN, NaN, NaN);
    for (var i = 0; i < pts.length; i++) list.push(pts[i][0], pts[i][1], pts[i][2], pts[i][3]);
  }

  function buildProgram(job, p, maps, partName, log, warn, opts) {
    log = log || function () {}; warn = warn || function () {};
    if (!maps.below) applyBelowAxis(job, p, maps);   // raw drops from the workers: how far past the axis
    p.limits = {}; p.belowSeen = {};
    var post = new Post(job);
    post.travel = p.travel || {};
    post.midX = (p.partLo + p.partHi) / 2;
    post.tc = tcPlan(job, p);
    if (opts && opts.paths) post.paths = { corners: [], rough: [], finish: [], finish2: [], index: [], thread: [], parting: [] };
    post.header(partName);
    var first = true, info = {};
    if (p.corners) { post.tool('corners', first); first = false; info.corners = genCorners(post, job, p, log); p.cornersDone = true; }
    else p.cornersDone = false;
    if (job.rough.enabled) { post.tool('rough', first); first = false; info.rough = genRough(post, job, p, maps, log, warn); }
    if (job.finish.enabled) {
      ['lo', 'hi'].forEach(function (e) {
        if (p.finShort && p.finShort[e] > 0.05) warn('Finishing with the tapered ball stops ' + (job.units === 'in' ? (p.finShort[e] / 25.4).toFixed(3) + '″' : p.finShort[e].toFixed(2) + ' mm') + ' short of the ' + (e === 'lo' ? 'chuck' : 'tailstock') + ' end of the part: any closer and its cone would run into stock roughing didn\u2019t cut. A tenon at that end lets roughing clear further past it.');
      });
      post.tool('finish', first); first = false; info.finish = genFinish(post, job, p, maps, log, warn);
    }
    // stopping early: the program so far, for the simulation that plans what comes next
    var stopAt = opts && (opts.stopAfter || (opts.stopAfterFinish ? 'finish' : null));
    var stopHere = function () { post.footer(); return { gcode: post.lines.join('\n') + '\n', lines: post.lines.length, minutes: post.cutMin, info: info, limits: p.limits }; };
    if (stopAt === 'finish') return stopHere();
    if (finish2Active(job) && maps.finish2 && maps.finish2.runs.length) { post.tool('finish2', first); first = false; info.finish2 = genFinish2(post, job, p, maps.finish2, log); }
    else if (finish2Active(job) && maps.finish2) info.finish2 = { runs: 0, layers: 0, points: 0, need: 0, samples: maps.finish2.samples, deepest: 0 };
    if (stopAt === 'finish2') return stopHere();
    if (maps.indexed && maps.indexed.angles.length) { post.tool('index', first); first = false; info.index = genIndexed(post, job, maps.indexed, log); }
    else if (maps.indexed) info.index = { angles: [], passes: 0, target: maps.indexed.target, removed: 0, missed: maps.indexed.missed, holder: maps.indexed.holder || null };
    if (p.thread) { post.tool('thread', first); first = false; info.thread = genThread(post, job, p, log, warn); }
    if (p.parting && p.parting.ends.length) { post.tool('parting', first); first = false; info.parting = genParting(post, job, p, log, warn); }
    else if (p.parting) p.parting.skipped.forEach(function (side) { warn(PART_SKIP(side)); });
    post.footer();
    if (job.rough && job.rough.enabled) reliefNotes(job, p, warn); else jawNote(job, p, warn);
    holderWarnings(job, p, warn);
    belowWarnings(job, p, warn);
    zWarnings(job, p, post, warn);
    if (post.tc.on) {
      post.tc.notes.forEach(function (n) { warn(n); });
      if (post.tc.failed) warn(post.tc.failed + '. Its moves from here to the tool change position go straight.');
    }
    return {
      gcode: post.lines.join('\n') + '\n',
      limits: p.limits,
      toolChanges: post.tc && post.tc.on ? { paths: post.tc.paths || [], change: post.tc.info.change, setter: post.tc.info.setter, count: post.tc.count || 0 } : null,
      lines: post.lines.length,
      minutes: post.cutMin,
      limitedMoves: post.limited,
      maxA: post.a,
      info: info,
      paths: post.paths ? { corners: Float32Array.from(post.paths.corners), rough: Float32Array.from(post.paths.rough), finish: Float32Array.from(post.paths.finish), finish2: Float32Array.from(post.paths.finish2), index: Float32Array.from(post.paths.index), thread: Float32Array.from(post.paths.thread), parting: Float32Array.from(post.paths.parting) } : null
    };
  }

  // What keeping inside the Z travel cost. A leading '!!' marks one that could hit something.
  function zWarnings(job, p, post, warn) {
    var mm = function (v) { return job.units === 'in' ? (v / 25.4).toFixed(3) + '″' : v.toFixed(1) + ' mm'; };
    if (zNotOnAxis(job)) warn('Z travel not checked: ncSender\u2019s Z zero is at the top of the Z travel (or above it) right now, so it isn\u2019t on the rotary axis yet. Zero Z on the rotary centreline before you load and run this (Probe the chuck, or your usual way); generating again after that also keeps the program inside the travel.');
    var at = function (v) { return mm(Math.abs(v)) + (v < 0 ? ' below' : ' above') + ' the rotary axis'; };
    // A Z zero that isn't on the axis looks just like too little travel: said in full with the
    // first danger, pointed back to from the others
    var hinted = false, z0 = function () {
      if (hinted) return ' Check Z0 first, as the first Z travel message says. If it\u2019s right, ';
      hinted = true;
      return ' If the machine looks like it has the room, check Z0 first: it has to be on the rotary axis. With a tool setter, zeroing Z with a probe or a bit that was never measured on it leaves Z0 off by the difference in length once the next tool is measured. If Z0 is right, ';
    };
    Object.keys(post.zcap).forEach(function (op) {
      var c = post.zcap[op], t = job[op], who = (job._title || OPN[op]) + ' (T' + t.tool_number + ', ' + mm(num(t.stickout)) + ' stickout)';
      // what it can't do without: the tip clear of the stock, and the collet nut and spindle
      // clear of the rotary and what's still there (the retract height on top is a nicety)
      var hold = (p.holdNeed && p.holdNeed[op]) || -Infinity, need = Math.max(job.stock_radius + 1, hold);
      if (c.rapids || c.feeds) {
        if (c.top + 1e-6 < need || c.feeds) warn('!!' + who + ' can only rise ' + mm(c.top) + ' above the rotary axis before Z reaches the top of its travel, but it needs ' + mm(need) + ' to keep the ' + (hold > job.stock_radius + 1 ? 'collet nut and spindle off the rotary and the stock' : 'tool off the stock') + '. ' + (c.rapids + c.feeds) + ' move' + (c.rapids + c.feeds > 1 ? 's were' : ' was') + ' kept down at the top of Z instead: they may hit.' + z0() + 'use a shorter stickout, or smaller stock.');
        else warn('To stay inside the Z travel, ' + c.rapids + ' rapid' + (c.rapids > 1 ? 's' : '') + ' in ' + who + ' only rise to ' + mm(c.top) + ' above the rotary axis instead of ' + mm(c.want) + '. That still clears the stock (' + mm(job.stock_radius) + ' from the axis), with less to spare than the retract height asks for.');
      }
      if (c.low) warn('!!' + who + ' asks Z to go lower than the machine can: it cuts down to ' + at(c.lowest) + ', and with this tool Z is at the bottom of its travel ' + at(c.bottom) + '. ' + c.low + ' move' + (c.low > 1 ? 's' : '') + '. That\u2019s how far Z can travel, not something in the way, so the simulation looks fine.' + z0() + 'use a longer stickout or move the rotary up.');
    });
  }

  // Largest radius per X bin, for the side-profile preview before toolpaths exist
  function silhouette(mb, binW) {
    binW = binW || 0.5;
    var x0 = mb.min[0], n = Math.max(1, Math.ceil((mb.max[0] - x0) / binW) + 1);
    var r = new Float64Array(n), t = mb.tris;
    for (var i = 0; i < t.length; i += 3) {
      var b = Math.min(n - 1, Math.max(0, Math.round((t[i] - x0) / binW)));
      var rr = Math.hypot(t[i + 1], t[i + 2]);
      if (rr > r[b]) r[b] = rr;
    }
    // fill bins with no vertices (long flat spans) from their neighbours
    var last = 0;
    for (i = 0; i < n; i++) { if (r[i] > 0) last = r[i]; else r[i] = last; }
    return { x0: x0, binW: binW, r: r };
  }

  // Validate a job before running; returns list of problems (empty = ok)
  function check(job, mb, fmtLen) {
    fmtLen = fmtLen || function (v) { return v.toFixed(2) + ' mm'; };
    var probs = [], h = stockHalf(job);
    // in the words of the fields under Stock & rotary, so it's plain which one to change
    if (!h && mb.rmax > job.stock_radius + 0.005) probs.push('The part is ' + fmtLen(2 * mb.rmax) + ' across but the Stock diameter is only ' + fmtLen(2 * job.stock_radius) + (job.shape && job.shape.on ? ((job.shape.secs || []).some(function (o) { return o.kind === 'poly'; }) ? ' (flat sides are measured corner to corner here)' : '') + '. Make the stock thicker, or the shape slimmer.' : '. Make the stock thicker, or check the turning axis and centring.'));
    if (h) {
      var ny = Math.max(-mb.min[1], mb.max[1]), nz = Math.max(-mb.min[2], mb.max[2]);
      var sq = (job.stock || {}).shape === 'square';
      if (ny > h[0] + 1e-6 || nz > h[1] + 1e-6) probs.push('The part needs ' + fmtLen(2 * ny) + ' x ' + fmtLen(2 * nz) + ' (Y x Z at A0) but ' + (sq ? 'the Stock width is only ' + fmtLen(2 * h[0]) : 'the Width x Height is only ' + fmtLen(2 * h[0]) + ' x ' + fmtLen(2 * h[1])) + '. Make the stock thicker, or check the turn about the axis and centring.');
    }
    if (job.model && job.model.scale !== undefined && job.model.scale !== null && !(Number(job.model.scale) > 0)) probs.push('Scale must be more than 0%.');
    if (mb.min[0] < job.chuck_face_x) probs.push('The part reaches into the chuck (starts at X' + fmtLen(mb.min[0]) + ').');
    else {
      // the chuck end tenon or neck starts inside the keep-away: the tools can't cut it all
      var lead = chuckLead(job), ws = mb.min[0] - lead, keep = job.chuck_face_x + chuckKeep(job);
      if (lead > 0 && job.model && job.model.start_incl !== false && ws < keep - 1e-6) probs.push('Part starts at X is inside the keep-away from the jaws: the ' + (job.tenons && job.tenons.enabled && job.tenons.ends !== 'tailstock' ? 'chuck end tenon' : 'parting neck') + ' starts at X' + fmtLen(ws - job.chuck_face_x) + ', but the tools stay ' + fmtLen(chuckKeep(job)) + ' from the jaws' + (chuckKeep(job) > (Number(job.chuck_clearance) || 0) + 1e-9 ? ' (the work zero, X0, is ' + fmtLen(x0Ahead(job)) + ' in front of them, and no cut goes past it)' : '') + ', so they can’t cut all of it. Set Part starts at X to at least ' + fmtLen(chuckKeep(job)) + (chuckKeep(job) > (Number(job.chuck_clearance) || 0) + 1e-9 ? '.' : ', or reduce the keep-away.'));
    }
    if (mb.max[0] > job.tailstock_x) {
      var clampL = Number(job.stock && job.stock.clamp) || 0;
      probs.push('The Stock length is too short: it’s ' + fmtLen(Number(job.tailstock_x) - job.chuck_face_x + clampL) + ', and the part needs at least ' + fmtLen(minStock(job, mb).length + clampL) + ' (the part ends at X' + fmtLen(mb.max[0]) + ', past the live centre at X' + fmtLen(Number(job.tailstock_x)) + '). Make the stock longer, or move or scale the part.');
    }
    ['rough', 'finish'].forEach(function (op) {
      var t = job[op];
      if (!t.enabled) return;
      ['tool_dia', 'feed', 'plunge_feed', 'pitch'].forEach(function (k) {
        if (!(Number(t[k]) > 0)) probs.push((op === 'rough' ? 'Roughing' : 'Finishing') + ' ' + k.replace('_', ' ') + ' must be more than 0');
      });
    });
    if (job.rough.enabled && !(job.rough.stepdown > 0)) probs.push('Roughing stepdown must be more than 0');
    if (cornersActive(job)) ['tool_dia', 'feed', 'plunge_feed', 'stepdown', 'stepover'].forEach(function (k) {
      if (!(Number(job.corners[k]) > 0)) probs.push('Corners ' + k.replace('_', ' ') + ' must be more than 0');
    });
    if (job.parting && job.parting.enabled) {
      ['tool_dia', 'feed', 'plunge_feed', 'stepdown'].forEach(function (k) {
        if (!(Number(job.parting[k]) > 0)) probs.push('Parting ' + k.replace('_', ' ') + ' must be more than 0');
      });
      if (!tenonList(job, mb).length) probs.push('Parting cuts the tenons down to size, so it needs them: turn on Tenons (and give them a diameter).');
    }
    if (job.thread && job.thread.enabled) probs = probs.concat(threadProblems(job, mb, fmtLen));
    if (finish2Active(job)) {
      ['tool_dia', 'feed', 'plunge_feed', 'pitch', 'stepdown', 'min_left'].forEach(function (k) {
        if (!(Number(job.finish2[k]) > 0)) probs.push('Rest finishing ' + ({ pitch: 'stepover per turn', min_left: 'only where at least' }[k] || k.replace('_', ' ')) + ' must be more than 0');
      });
    }
    ['finish', 'finish2', 'index'].forEach(function (op) {
      var t = job[op];
      if (!t || !t.enabled || t.shape !== 'taper') return;
      var who = OPN[op];
      if (!(Number(t.taper_deg) > 0 && Number(t.taper_deg) < 45)) probs.push(who + ' taper must be between 0 and 45\u00b0 per side');
      if (!(Number(t.shank_dia) > Number(t.tool_dia))) probs.push(who + ' shank diameter must be bigger than the tip diameter');
    });
    if (indexActive(job)) {
      ['tool_dia', 'feed', 'plunge_feed', 'stepover', 'stepdown'].forEach(function (k) {
        if (!(Number(job.index[k]) > 0)) probs.push('Indexed ' + k.replace('_', ' ') + ' must be more than 0');
      });
      if (job.index.auto === false && !indexAngles(job).length) probs.push('Indexed: list at least one A angle, like 90, 270');
    }
    var T = job.tenons;
    if (T && T.enabled) {
      var sides = T.ends === 'chuck' ? ['chuck'] : T.ends === 'tailstock' ? ['tailstock'] : T.same ? ['chuck'] : ['chuck', 'tailstock'];
      sides.forEach(function (side) {
        var t = T[side] || {}, who = T.same && T.ends === 'both' ? 'Tenon' : (side === 'chuck' ? 'Chuck end' : 'Tailstock end') + ' tenon';
        if (!(Number(t.dia) > 0)) probs.push(who + ' diameter must be more than 0');
        if (!(Number(t.depth) >= 0)) probs.push(who + ' depth into the part can\u2019t be negative');
        if (t.len !== null && t.len !== undefined && t.len !== '' && !(Number(t.len) >= 0)) probs.push(who + ' length out of the part can\u2019t be negative');
      });
    }
    // the holder: every tool that runs needs a stickout, and the rotary and spindle sizes
    var on = { corners: cornersActive(job), rough: job.rough.enabled, finish: job.finish.enabled, finish2: finish2Active(job), index: indexActive(job), thread: !!(job.thread && job.thread.enabled), parting: !!(job.parting && job.parting.enabled) };
    Object.keys(on).forEach(function (op) {
      if (!on[op]) return;
      var t = job[op], so = Number(t.stickout);
      if (!(so > 0)) probs.push(OPN[op] + ' stickout must be more than 0 (how far the tool sticks out of the collet nut)');
      else if (so < Number(t.tool_length) - 1e-6) probs.push(OPN[op] + ' stickout (' + fmtLen(so) + ') is shorter than its flutes (' + fmtLen(Number(t.tool_length)) + '): the flutes would be inside the collet');
    });
    var g = rigOf(job);
    [['nut', 'dia', 'Collet nut diameter'], ['spindle', 'dia', 'Spindle diameter']].forEach(function (q) {
      if (!(Number(g[q[0]] && g[q[0]][q[1]]) >= 0)) probs.push(q[2] + ' can\u2019t be negative');
    });
    if (!(Number(g.clear) >= 0)) probs.push('Keep the holder clear by: can\u2019t be negative');
    // the tool has to get above the stock, with A turning, without leaving the Z travel
    // one tool number, one tool
    (job._noClash ? [] : toolClashes(job)).forEach(function (c) {
      var who = function (q) { var n = q.ops.map(function (op) { return OPN[op]; }); return n.length > 1 ? n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1] : n[0]; };
      var each = function (f) { return c.vals.map(function (q) { return f(q.v) + ' for ' + who(q); }).join(' but '); };
      if (c.key === 'kind') probs.push('T' + c.num + ' is ' + each(function (v) { return 'a ' + v + (/bit$/.test(v) ? '' : ' end mill'); }) + '. One tool number can\u2019t be two different tools: give one of them its own number.');
      else if (c.key === 'tool_dia') probs.push('T' + c.num + ' is ' + each(function (v) { return fmtLen(v) + ' across'; }) + '. One tool number can\u2019t be two different tools: give one of them its own number, or pick the same tool for both.');
      else if (c.key === 'stickout') probs.push('T' + c.num + ' sticks out ' + each(fmtLen) + '. One tool number is one tool in one holder, so it sticks out one length: which is it?');
      else probs.push('T' + c.num + '\u2019s flutes are ' + each(fmtLen) + ' long. One tool number is one tool: which is it?');
    });
    // (one message for them all: what's assumed, how far each tool may stick out, how to check)
    var zf = zFit(job);
    if (zf && opsInOrder(job).some(function (op) { var zr = zRoom(job, op); return zr && zr.top < zf.need; })) {
      var r = zf.ref, zl = [];
      var tl = function (op) { return OPN[op] + ' T' + job[op].tool_number + ' (' + fmtLen(num(job[op].stickout)) + ')'; };
      if (zf.soMax > 0) zl.push('Z travel: with Z at the top of its travel (machine Z0), a tool can stick out at most ' + fmtLen(zf.soMax) + ' and still clear the stock, which reaches ' + fmtLen(zf.R) + ' from the axis as A turns.');
      else zl.push('Z travel: with Z at the top of its travel (machine Z0), even the spindle nose is only ' + fmtLen(zf.nose) + ' above the rotary axis, and the stock reaches ' + fmtLen(zf.R) + ' from it as A turns: no tool could clear it.');
      if (zf.over.length && zf.soMax > 0) zl.push('Too long: ' + zf.over.map(function (o) { return tl(o.op) + ' by ' + fmtLen(o.by); }).join(', ') + '.');
      var first = opsInOrder(job)[0], ft = first ? 'T' + job[first].tool_number + ' (' + OPN[first] + ', ' + fmtLen(num(job[first].stickout)) + ')' : 'the first tool';
      if (zf.refOver && zf.soMax > 0 && !zf.over.length) zl.push('Every operation\u2019s tool fits now. What\u2019s left is the tool in the spindle: its tip only gets ' + fmtLen(zf.ztop) + ' above the axis, and ncSender checks the whole program against the tool that\u2019s in when it\u2019s loaded. Put in ' + ft + ', zero Z on the rotary axis with it (or measure it on the tool setter), then Generate again.');
      else if (zf.refOver && zf.soMax > 0) zl.push('The tool in the spindle when the program is loaded has to be short enough too (ncSender checks the whole program against it): once the stickouts fit, put in ' + ft + ', zero Z with it and Generate again.');
      var who = r.how === 'typed' ? 'the tool in the spindle with ' + fmtLen(r.so) + ' stickout (as typed under Tool changes)'
        : r.how === 'tool' ? 'T' + r.tool + ' in the spindle (ncSender says so) with ' + fmtLen(r.so) + ' stickout'
        : 'T' + r.tool + ' (' + OPN[r.op] + ', ' + fmtLen(r.so) + ' stickout' + (r.held ? ' when Z was read' : '') + '), taken to be the tool in the spindle because ncSender ' + (r.said ? 'says T' + r.said + ' is in but its stickout isn\u2019t known' : 'didn\u2019t say which tool is in');
      zl.push('Worked out from ' + who + ': ncSender\u2019s work offset (its tool length included) puts its tip ' + fmtLen(zf.ztop) + ' above the rotary axis with Z at the top, so the spindle nose is ' + fmtLen(zf.nose) + ' above it. Changing stickouts here doesn\u2019t move that: the tool in the spindle is what it is until you change it and zero Z again.' + (r.how === 'typed' ? '' : r.said && r.how === 'first' ? ' Set T' + r.said + '\u2019s stickout under Tool changes (\u201cStickout of the tool in the spindle\u201d) to work it out exactly.' : ' If a different tool is in, set \u201cStickout of the tool in the spindle\u201d under Tool changes.'));
      var gap = zf.ztop - zf.stockTop;
      zl.push('To check on the machine: jog Z all the way up. ncSender\u2019s Z should read about ' + fmtLen(zf.ztop) + ', and the tool tip should be about ' + (gap >= 0 ? fmtLen(gap) + ' above' : fmtLen(-gap) + ' below') + ' the top of the stock' + (stockHalf(job) ? ' (a flat face up)' : '') + '. If it isn\u2019t, Z isn\u2019t zeroed on the rotary axis for this tool: zero it again and Generate.');
      zl.push('Otherwise: shorter stickouts (zero Z again with the shorter tool in), or smaller stock.');
      probs.push(zl.join('\n'));
    }
    [['head', 'Headstock'], ['tail', 'Tailstock']].forEach(function (q) {
      ['front', 'back'].forEach(function (sd) { var v = g[q[0]] && g[q[0]][sd]; if (v !== undefined && v !== null && v !== '' && !(Number(v) >= 0)) probs.push(q[1] + ' reach ' + (sd === 'front' ? 'toward you' : 'away from you') + ' can\u2019t be negative'); });
    });
    if (!job.rough.enabled && !job.finish.enabled && !cornersActive(job) && !(job.parting && job.parting.enabled) && !(job.thread && job.thread.enabled)) probs.push('All the operations are turned off');
    if (!(job.angle_step_deg > 0 && job.angle_step_deg <= 10)) probs.push('Angle step must be between 0 and 10 degrees');
    return probs;
  }

  // Work zero from a corner: the offsets (axis point minus the corner, mm) and, from the
  // work offset now on the corner, where it goes. null when an offset isn't set.
  function cornerZero(job, cur) {
    var c = rigOf(job).corner || {}, n = function (v) { return v !== null && v !== undefined && v !== '' && isFinite(Number(v)) ? Number(v) : null; };
    var d = { x: n(c.dx), y: n(c.dy), z: n(c.dz) };
    if (d.x === null || d.y === null || d.z === null) return null;
    var out = { d: d };
    if (cur) out.to = { x: cur.x + d.x + x0Ahead(job), y: cur.y + d.y, z: cur.z + d.z };
    return out;
  }

  // The largest size the part can be scaled to: inside the stock with 1 mm to spare all
  // round, and its tailstock end far enough from the tailstock for the operations that
  // run past it. { scale, by: 'stock' | 'length' }
  function fitScale(job, raw) {
    var m = clone(job.model || {}); m.scale = 1;
    var mb = placeMesh(raw, m, chuckLead(job)), h = stockHalf(job), margin = 1.0, sR;
    if (h) {
      var ny = Math.max(-mb.min[1], mb.max[1]), nz = Math.max(-mb.min[2], mb.max[2]);
      sR = Math.min((h[0] - margin) / Math.max(1e-9, ny), (h[1] - margin) / Math.max(1e-9, nz));
    } else sR = (stockMaxRadius(job) - margin) / Math.max(1e-9, mb.rmax);
    var room = 0.5;
    if (cornersActive(job)) room = Math.max(room, job.corners.tool_dia + 0.5);
    if (job.rough && job.rough.enabled) room = Math.max(room, job.rough.tool_dia + 0.5);
    ['finish', 'finish2', 'index'].forEach(function (op) {
      if (job[op] && job[op].enabled) { var c = cutterOf(job, op); room = Math.max(room, 0.5 * c.tipR + c.maxR + 0.5); }
    });
    // each end leaves its tenon's length (or the tools' room) and the keep-away distance
    // (Part starts at X is where the chuck end tenon or neck starts: kept out of the keep-away)
    var Lt = tenonExt(job, 'tailstock'), lead = chuckLead(job);
    var limit = job.tailstock_x - job.tailstock_clearance - Math.max(room, Lt);
    var start = m.part_start_x, fixed = isFinite(start) && start !== null && start !== '', moved = false;
    if (fixed && lead > 0 && Number(start) < job.chuck_face_x + chuckKeep(job)) { start = job.chuck_face_x + chuckKeep(job); moved = true; }
    var sL = fixed ? (limit - Number(start) - lead) / Math.max(1e-9, mb.max[0] - mb.min[0]) : limit / Math.max(1e-9, mb.max[0]);
    var s = Math.max(0.001, Math.min(sR, sL));
    return { scale: Math.floor(s * 1000) / 1000, by: sR <= sL ? 'stock' : 'length', start: fixed ? Number(start) : null, startMoved: moved, end: limit, endBy: tenonLen(job, 'tailstock') > 0 && Lt > room ? 'tenon' : 'tools' };
  }

  // The smallest stock that would do for the placed part: across, 1 mm to spare all round
  // (as Fit the stock does), and long enough from the jaw face for the part, the room the
  // tools need past its tailstock end (or that end's tenon) and the keep-away from the centre.
  function minStock(job, mb) {
    var s = job.stock || { shape: 'round' }, ny = Math.max(-mb.min[1], mb.max[1]), nz = Math.max(-mb.min[2], mb.max[2]);
    var out = { shape: s.shape || 'round' };
    if (out.shape === 'square') out.width = 2 * Math.max(ny, nz) + 2;
    else if (out.shape === 'rect') { out.width = 2 * ny + 2; out.height = 2 * nz + 2; }
    // (a dowel that's the part's size already needs nothing to spare: it's only threaded)
    else out.dia = 2 * mb.rmax + (Math.abs(stockMaxRadius(job) - mb.rmax) < 0.005 && job.thread && job.thread.enabled ? 0 : 2);
    var room = 0.5;
    if (cornersActive(job)) room = Math.max(room, job.corners.tool_dia + 0.5);
    if (job.rough && job.rough.enabled) room = Math.max(room, job.rough.tool_dia + 0.5);
    ['finish', 'finish2', 'index'].forEach(function (op) { if (job[op] && job[op].enabled) { var c = cutterOf(job, op); room = Math.max(room, 0.5 * c.tipR + c.maxR + 0.5); } });
    out.length = mb.max[0] - job.chuck_face_x + Math.max(room, tenonExt(job, 'tailstock')) + Number(job.tailstock_clearance || 0);
    return out;
  }

  // Makes the stock long enough for the placed part (what minStock asks for, rounded up to
  // step in mm: 1, or 2.54 for a tenth of an inch); the clamping distance stays
  function fitStockLength(job, mb, step) {
    var clamp = Number(job.stock && job.stock.clamp) || 0, need = minStock(job, mb).length + clamp;
    step = step > 0 ? step : 1;
    job.tailstock_x = job.chuck_face_x + Math.ceil(need / step - 1e-9) * step - clamp;
    prepareJob(job);
    return job.tailstock_x;
  }

  // Fits the stock to the placed part (1 mm to spare all round), keeping its shape; sizes
  // round up to step in mm (1, or 2.54 for a tenth of an inch)
  function fitStock(job, mb, step) {
    var s = job.stock || (job.stock = { shape: 'round' });
    var ny = Math.max(-mb.min[1], mb.max[1]), nz = Math.max(-mb.min[2], mb.max[2]);
    step = step > 0 ? step : 1;
    var up = function (v) { return Math.round(Math.ceil((v - 1e-4) / step) * step * 1e6) / 1e6; };   // float noise in the mesh doesn't add a step
    if (s.shape === 'square') s.width = up(2 * Math.max(ny, nz) + 2);
    else if (s.shape === 'rect') { s.width = up(2 * ny + 2); s.height = up(2 * nz + 2); }
    else s.dia = up(2 * mb.rmax + 2);
    prepareJob(job);
    return s;
  }

  // Sizes the whole stock for the placed part: thick enough (fitStock) and long enough
  // (fitStockLength). The part, its scale and the clamping distance stay.
  function fitStockToPart(job, mb, step) {
    var s = fitStock(job, mb, step);
    fitStockLength(job, mb, step);
    var clamp = Number(job.stock.clamp) || 0;
    return { shape: s.shape || 'round', dia: s.dia, width: s.width, height: s.height, length: job.tailstock_x - job.chuck_face_x + clamp };
  }


  // ---------------------------------------------------------------- setups
  // A setup is one way of cutting the part: a list of strategies, run top to bottom. A part can
  // have several setups (a quick one, a detailed one) sharing everything else (the part, the
  // stock, the tenons, the machine). A strategy is one operation's settings (the same as
  // job.rough, job.finish... always had) plus { id, type, mode }: type corners | rough |
  // finish | index | thread | parting; mode 'full' cuts the whole part, 'rest' only what the
  // strategies above it left (roughing and finishing). The same type can come more than once:
  // a second finishing with a smaller tool, set to rest.
  // Each strategy runs in a context: the job with that strategy in its operation's slot, and
  // in the other slots the nearest strategy of that kind above it (else below it), so the
  // planning that looks at the other operations (a tapered tool's room past the part, the
  // finishing a rest pass follows) sees the ones around it.
  var STRATS = ['corners', 'rough', 'finish', 'index', 'thread', 'parting'];
  var REST_OK = { rough: true, finish: true };
  var SLOTS = ['corners', 'rough', 'finish', 'finish2', 'index', 'thread', 'parting'];
  function slotOf(s) { return s.type === 'finish' && s.mode === 'rest' ? 'finish2' : s.type; }
  var sid = 0;
  function stratId() { sid++; return 's' + Date.now().toString(36) + sid.toString(36); }
  // a new strategy of a type, with its defaults (a finishing one also carries rest's own)
  function newStrategy(type, over) {
    var s = clone(DEFAULTS[type]);
    if (type === 'finish') { s.min_left = DEFAULTS.finish2.min_left; s.stepdown = DEFAULTS.finish2.stepdown; }
    delete s.enabled;
    s.id = stratId(); s.type = type; s.mode = 'full';
    return Object.assign(s, over || {});
  }
  // a second of a kind, set to rest: a smaller tool of its own (the next free tool number), as
  // rest passes are for what the first tool couldn't reach
  function restTool(list, s) {
    var top = 0;
    list.forEach(function (x) { top = Math.max(top, Number(x.tool_number) || 0); });
    var d = DEFAULTS.finish2;
    return Object.assign(s, { tool_number: top + 1, tool_desc: d.tool_desc, tool_dia: d.tool_dia, tool_length: d.tool_length, stickout: d.stickout, shape: s.type === 'finish' ? 'flat' : s.shape, feed: d.feed, plunge_feed: d.plunge_feed, library_id: null, mode: 'rest' });
  }
  // a saved strategy, filled in with today's defaults
  function fillStrategy(s) {
    if (!s || STRATS.indexOf(s.type) < 0) return null;
    var base = clone(DEFAULTS[s.type]);
    if (s.type === 'finish') { base.min_left = DEFAULTS.finish2.min_left; base.stepdown = DEFAULTS.finish2.stepdown; }
    var out = deepMerge(base, s);
    delete out.enabled;
    if (!out.id) out.id = stratId();
    out.mode = REST_OK[out.type] && out.mode === 'rest' ? 'rest' : 'full';
    return out;
  }
  // Jobs saved before setups: one setup from the operations that were on, in their old order
  // (Rest finishing becomes a second finishing set to rest).
  function migrateSetups(job, saved) {
    var ss = saved && saved.setups;
    if (Array.isArray(ss) && ss.length) {
      job.setups = ss.map(function (u, i) {
        return { id: u.id || stratId(), name: String(u.name || 'Setup ' + (i + 1)), list: (Array.isArray(u.list) ? u.list : []).map(fillStrategy).filter(Boolean) };
      });
    } else {
      var list = [], pick = function (slot, type, mode) {
        var o = (saved && saved[slot]) || null, on = o && o.enabled !== undefined ? !!o.enabled : !!(DEFAULTS[slot] && DEFAULTS[slot].enabled);
        if (!on || (slot === 'corners' && !cornersActive(job))) return;
        var s = newStrategy(type, clone(job[slot]));
        delete s.enabled; s.type = type; s.mode = mode;
        if (type === 'finish' && mode === 'rest') { var f = clone(job.finish); delete f.enabled; s = Object.assign(f, clone(job.finish2), { type: 'finish', mode: 'rest', id: s.id }); delete s.enabled; }
        list.push(s);
      };
      pick('corners', 'corners', 'full'); pick('rough', 'rough', 'full'); pick('finish', 'finish', 'full');
      pick('finish2', 'finish', 'rest'); pick('index', 'index', 'full'); pick('thread', 'thread', 'full'); pick('parting', 'parting', 'full');
      job.setups = [{ id: stratId(), name: 'Setup 1', list: list }];
    }
    var n = Number(saved && saved.setup);
    job.setup = isFinite(n) && n >= 0 && n < job.setups.length ? Math.floor(n) : 0;
    return job;
  }
  function curSetup(job) {
    if (!job.setups || !job.setups.length) migrateSetups(job, null);
    return job.setups[Math.min(Math.max(0, job.setup | 0), job.setups.length - 1)];
  }
  // names as the list shows them: Finishing, Finishing 2...
  function stratTitles(list) {
    var seen = {}, count = {};
    list.forEach(function (s) { count[s.type] = (count[s.type] || 0) + 1; });
    return list.map(function (s) {
      var k = seen[s.type] = (seen[s.type] || 0) + 1;
      return OPN[s.type] + (count[s.type] > 1 ? ' ' + k : '');
    });
  }
  // the job strategy k of the list runs in (see above)
  function stepCtx(job, list, k) {
    var ctx = Object.assign({}, job), here = list[k], hs = slotOf(here);
    SLOTS.forEach(function (slot) {
      var pick = null, i;
      for (i = k - 1; i >= 0 && !pick; i--) if (slotOf(list[i]) === slot) pick = list[i];
      for (i = k + 1; i < list.length && !pick; i++) if (slotOf(list[i]) === slot) pick = list[i];
      if (slot === hs) pick = here;
      // a rest finishing follows the finishing above it: that's the one in the finish slot
      if (slot === 'finish' && hs === 'finish2') { pick = null; for (i = k - 1; i >= 0 && !pick; i--) if (slotOf(list[i]) === 'finish') pick = list[i]; }
      var base = clone(DEFAULTS[slot]);
      ctx[slot] = pick ? Object.assign(base, pick, { enabled: true }) : Object.assign(base, { enabled: false });
    });
    ctx._step = k; ctx._slot = hs;
    syncPct(ctx);
    return ctx;
  }
  // the strategies of the current setup, each with its context and title
  function setupSteps(job) {
    var list = curSetup(job).list, titles = stratTitles(list);
    return list.map(function (s, k) { return { s: s, k: k, slot: slotOf(s), title: titles[k], ctx: stepCtx(job, list, k) }; });
  }

  // The program for a list of steps ({ s, slot, ctx, p, maps, f2, indexed }), one after the
  // other with tool changes between. opts.upTo: stop before that step (the program so far, for
  // the simulation that plans the next); opts.paths: each step's toolpath for the 3D view.
  function buildSteps(job, steps, partName, log, warn, opts) {
    opts = opts || {}; log = log || function () {}; warn = warn || function () {};
    var upTo = opts.upTo === undefined ? steps.length : Math.min(opts.upTo, steps.length);
    var st0 = steps[0], post = new Post(st0 ? st0.ctx : job);
    post.midX = st0 ? (st0.p.partLo + st0.p.partHi) / 2 : 0;
    post.tc = tcPlan(job, st0 ? st0.p : {});
    post.firstOp = st0 ? st0.slot : null;
    post.header(partName);
    var first = true, cornersDone = false, cornersCut = null, info = [], paths = [], zcaps = [];
    for (var i = 0; i < upTo; i++) {
      var st = steps[i], ctx = st.ctx, p = st.p, maps = st.maps || {}, slot = st.slot, r = null;
      p.limits = {}; p.belowSeen = {};
      if ((maps.roughZ || maps.finZ) && !maps.below) applyBelowAxis(ctx, p, maps);
      post.job = ctx; post.m = ctx.machine; post.travel = p.travel || {}; post.zcap = {};
      post.stepNo = i + 1; post.stepTitle = st.title;
      if (opts.paths) post.paths = { corners: [], rough: [], finish: [], finish2: [], index: [], thread: [], parting: [] };
      if (slot === 'corners') {
        if (p.corners) { post.tool('corners', first); first = false; r = genCorners(post, ctx, p, log); cornersDone = true; cornersCut = p.corners.done; }
        else if (upTo === steps.length) warn(st.title + ' is skipped: it only works on square or rectangular stock.');
      } else if (slot === 'rough') {
        if (p.roughX && (maps.roughZ || []).length) {
          // (each step has its own plan: what the Corners step cut goes along to this one)
          p.cornersDone = cornersDone; if (p.corners) p.corners.done = cornersCut;
          post.tool('rough', first); first = false; r = genRough(post, ctx, p, maps, log, warn); }
      } else if (slot === 'finish') {
        ['lo', 'hi'].forEach(function (e) {
          if (p.finShort && p.finShort[e] > 0.05) warn(st.title + ' with the tapered ball stops ' + (job.units === 'in' ? (p.finShort[e] / 25.4).toFixed(3) + '″' : p.finShort[e].toFixed(2) + ' mm') + ' short of the ' + (e === 'lo' ? 'chuck' : 'tailstock') + ' end of the part: any closer and its cone would run into stock roughing didn’t cut. A tenon at that end lets roughing clear further past it.');
        });
        if ((maps.finZ || []).length || maps.finPts) { post.tool('finish', first); first = false; r = genFinish(post, ctx, p, maps, log, warn); }
      } else if (slot === 'finish2') {
        if (st.f2 && st.f2.runs.length) { post.tool('finish2', first); first = false; r = genFinish2(post, ctx, p, st.f2, log); }
        else if (st.f2) r = { runs: 0, layers: 0, points: 0, need: 0, samples: st.f2.samples, deepest: 0 };
      } else if (slot === 'index') {
        if (st.indexed && st.indexed.angles.length) { post.tool('index', first); first = false; r = genIndexed(post, ctx, st.indexed, log); }
        else if (st.indexed) r = { angles: [], passes: 0, target: st.indexed.target, removed: 0, missed: st.indexed.missed, holder: st.indexed.holder || null };
      } else if (slot === 'thread') {
        if (p.thread) { post.tool('thread', first); first = false; r = genThread(post, ctx, p, log, warn); }
      } else if (slot === 'parting') {
        if (p.parting && p.parting.ends.length) { post.tool('parting', first); first = false; r = genParting(post, ctx, p, log, warn); }
        else if (p.parting && upTo === steps.length) p.parting.skipped.forEach(function (side) { warn(PART_SKIP(side)); });
      }
      info.push(r);
      zcaps.push(post.zcap);
      if (opts.paths) paths.push({ id: st.s.id, slot: slot, type: st.s.type, title: st.title, data: Float32Array.from(post.paths[slot]) });
    }
    post.footer();
    var byOp = {};
    info.forEach(function (r, q) { var sl = steps[q].slot; if (r && !byOp[sl]) byOp[sl] = r; });
    var out = { gcode: post.lines.join('\n') + '\n', lines: post.lines.length, minutes: post.cutMin, info: byOp, stepInfo: info };
    if (upTo < steps.length) return out;
    var jawSaid = false;
    var warnJaw = function (m) {
      if (/^The cutter comes within /.test(m)) { if (jawSaid) return; jawSaid = true; }
      warn(m);
    };
    for (i = 0; i < steps.length; i++) {
      var s2 = steps[i], named = Object.assign({}, s2.ctx, { _title: s2.title });
      // (one word about the jaws, from whichever step comes closest)
      if (s2.slot === 'rough') reliefNotes(named, s2.p, warnJaw);
      else if (s2.slot === 'corners') jawNote(named, s2.p, warnJaw);
      holderWarnings(named, s2.p, warn);
      belowWarnings(named, s2.p, warn);
      zWarnings(named, s2.p, { zcap: zcaps[i] || {} }, warn);
    }
    if (post.tc.on) {
      post.tc.notes.forEach(function (n) { warn(n); });
      if (post.tc.failed) warn(post.tc.failed + '. Its moves from here to the tool change position go straight.');
    }
    out.toolChanges = post.tc && post.tc.on ? { paths: post.tc.paths || [], change: post.tc.info.change, setter: post.tc.info.setter, count: post.tc.count || 0 } : null;
    out.limitedMoves = post.limited;
    out.maxA = post.a;
    out.steps = steps.map(function (s3) { return { id: s3.s.id, slot: s3.slot, type: s3.s.type, title: s3.title }; });
    if (opts.paths) out.paths = paths;
    return out;
  }

  // What a rest roughing still has to take off: for each of its X grid columns and angles, how
  // far the stock left by the strategies above reaches from the axis anywhere the tool could
  // touch there (a little wider than the tool, so nothing is missed). sim: cam-sim's Sim played
  // to the start of this strategy.
  function restRoughLeft(job, p, sim) {
    var r = job.rough, R = r.tool_dia / 2, nx = p.roughX.length, out = [];
    for (var j = 0; j < p.nAng; j++) {
      var row = new Float64Array(nx), a = p.angles[j];
      for (var i = 0; i < nx; i++) {
        var x = p.roughX[i];
        row[i] = sim.maxRadius(x - R - 0.5, x + R + 0.5, a - p.step - 25, a + p.step + 25);
      }
      out.push(row);
    }
    return out;
  }

  // Works out every strategy of the current setup in turn and writes the program.
  //   wm: workMesh of the job; mesh: the placed part (for the simulation)
  //   deps: { maps(ctx, plan) -> Promise { roughZ, finZ } (the drop-cutter maps for what's on
  //           in ctx), probe(ctx, plan, groups, op, onFrac) -> Promise z arrays,
  //           drop(ctx, plan, groups, onFrac) -> Promise, Sim: cam-sim, play(sim, f) ->
  //           Promise (runs it to the end), mark(stepIndex, fraction, text), cancelled() }
  // Resolves { steps, program } (or null when cancelled).
  function runSetup(job, mesh, wm, partName, deps) {
    var steps = setupSteps(job), mapCache = {}, sim = null, Sm = deps.Sim;
    var mark = deps.mark || function () {};
    if (!steps.length) return Promise.reject(new Error('This setup has no strategies: add one under CAM setups.'));
    steps.forEach(function (st) {
      try { st.p = plan(st.ctx, wm); } catch (e) { throw new Error(st.title + ': ' + e.message); }
    });
    var stop = function () { if (deps.cancelled && deps.cancelled()) throw { cancelled: true }; };
    // the drop-cutter map for one operation (roughing or finishing), worked out once per tool
    // and grid: two strategies with the same tool and settings share it
    function mapsFor(st, slot) {
      var ctx = st.ctx, p = st.p, only = Object.assign({}, ctx);
      SLOTS.forEach(function (s) { if (s !== slot) only[s] = Object.assign({}, ctx[s], { enabled: false }); });
      var t = ctx[slot], key = JSON.stringify([slot, t.tool_dia, t.tool_length, t.shape, t.taper_deg, t.shank_dia, t.leave, t.x_grid, t.pitch, t.pattern,
        p.nAng, slot === 'rough' ? [p.roughX[0], p.roughX.length] : [p.finLo, p.finHi, p.finNrev, p.finDx], p.wallTri, p.loadBelow]);
      var w = slot === 'rough' ? t.tool_dia / 2 + t.leave : cutterOf(ctx, 'finish').maxR;
      if (!mapCache[key]) mapCache[key] = deps.maps(only, Object.assign({}, p, { halfW: w }), function (f) { mark(st.k, f * 0.8, st.title + ': working out the toolpath…'); });
      return mapCache[key].then(function (m) {
        if (!m) throw { cancelled: true };
        var out = {};
        if (slot === 'rough') out.roughZ = m.roughZ; else out.finZ = m.finZ;
        applyBelowAxis(only, p, out);
        return out;
      });
    }
    // the simulation played to the start of step k
    function simTo(k) {
      var pre = buildSteps(job, steps, partName, null, null, { upTo: k });
      var prog = Sm.parseProgram(pre.gcode, job);
      if (!sim) sim = new Sm.Sim(job, mesh, prog); else sim.continueWith(prog);
      return deps.play(sim, function (f) { mark(k, f * 0.3, steps[k].title + ': seeing what the strategies above left…'); }).then(function () { return sim; });
    }
    var chain = Promise.resolve();
    steps.forEach(function (st, k) {
      chain = chain.then(function () {
        stop();
        mark(k, 0, st.title + '…');
        var ctx = st.ctx, p = st.p, slot = st.slot;
        if (slot === 'rough') {
          return mapsFor(st, 'rough').then(function (m) {
            st.maps = m;
            if (st.s.mode !== 'rest' || k === 0 || !Sm) return;
            return simTo(k).then(function (sm) { st.maps.left = restRoughLeft(ctx, p, sm); });
          });
        }
        if (slot === 'finish') {
          return mapsFor(st, 'finish').then(function (m) {
            st.maps = m;
            var probe = function (groups) { return deps.probe(ctx, p, groups, 'finish'); };
            return finishPath(ctx, p, m, function (groups) { return deps.probe(ctx, p, groups, 'finish', function (f) { mark(k, 0.8 + 0.1 * f, st.title + ': lines along the part…'); }); })
              .then(function (pts0) { return refineFinish(ctx, pts0, probe, function (round) { mark(k, 0.9 + 0.02 * Math.min(4, round), st.title + ': checking sharp features…'); }, function (a, x, z) { return belowClamp(ctx, p, m, a, x, z); }); })
              .then(function (r) { m.finPts = r.pts; m.finRefined = r.added; });
          });
        }
        if (slot === 'finish2') {
          if (!Sm) return;
          // the finishing above it: its map says how far past the axis each spot may go
          var prev = null;
          for (var q = k - 1; q >= 0 && !prev; q--) if (steps[q].slot === 'finish') prev = steps[q];
          var m2 = prev && prev.maps ? prev.maps : {};
          return simTo(k).then(function (sm) {
            return planFinish2(ctx, p, m2, sm, function (groups) { return deps.probe(ctx, p, groups, 'finish2'); }, function (t, f) { mark(k, 0.3 + 0.7 * (f || 0), st.title + ': ' + t + '…'); });
          }).then(function (r) { st.f2 = r; st.maps = {}; });
        }
        if (slot === 'index') {
          if (!Sm) return;
          return simTo(k).then(function (sm) {
            var left = Sm.indexLeftover(sm, ctx, mesh), tn = 0;
            while (tn < left.n && left.target[tn]) tn++;
            st.left = { n: tn, x: left.x.slice(0, tn), y: left.y.slice(0, tn), z: left.z.slice(0, tn), s: left.s };
            return planIndexed(ctx, left, function (groups, onFrac) { return deps.drop(ctx, p, groups, onFrac); },
              function (x, y, a) { return sm.hullTop(x, y, a); }, function (t, f) { mark(k, 0.3 + 0.7 * (f || 0), st.title + ': ' + t); }, p.indexLimits);
          }).then(function (ix) { if (ix) delete ix.alive; st.indexed = ix; st.maps = {}; });
        }
        st.maps = {};
      }).then(function () { mark(k, 1, st.title); });
    });
    return chain.then(function () { return { steps: steps }; });
  }


  // one tool number is one tool, across every strategy of the setup: { num, key, vals: [{ v,
  // ops: [strategy id...] }] } like toolClashes
  function setupClashes(job) {
    var list = curSetup(job).list, by = {}, out = [];
    var kindOf = function (s) { var o = {}; o[slotOf(s)] = s; return toolKind(o, slotOf(s)); };
    list.forEach(function (s) { var n = Number(s.tool_number); if (n > 0) (by[n] = by[n] || []).push(s); });
    Object.keys(by).forEach(function (n) {
      var ss = by[n];
      if (ss.length < 2) return;
      var group = function (key, val, same) {
        var vals = [];
        ss.forEach(function (s) {
          var v = val(s);
          if (v === null || v === undefined || v === '' || (typeof v === 'number' && !(v > 0))) return;
          var hit = vals.filter(function (q) { return same(q.v, v); })[0];
          if (hit) hit.ops.push(s.id); else vals.push({ v: v, ops: [s.id] });
        });
        if (vals.length > 1) out.push({ num: Number(n), key: key, vals: vals });
        return vals.length > 1;
      };
      var near = function (a, b) { return Math.abs(a - b) < 0.005; };
      if (group('kind', kindOf, function (a, b) { return a === b; })) return;
      if (group('tool_dia', function (s) { return num(s.tool_dia); }, near)) return;
      group('stickout', function (s) { return num(s.stickout); }, near);
      group('tool_length', function (s) { return num(s.tool_length); }, near);
    });
    return out;
  }
  // check() for every strategy of the setup in its own context, each message once (a Z travel
  // message only the first time), then one tool number one tool across them all
  function checkSetup(job, mb, fmtLen) {
    var steps = setupSteps(job), out = [], seen = {}, names = {}, zt = false;
    if (!steps.length) return ['This setup has no strategies yet: add one under CAM setups.'];
    steps.forEach(function (st) { names[st.s.id] = st.title; });
    var add = function (m) {
      if (/^Z travel:/.test(m)) { if (zt) return; zt = true; }
      if (!seen[m]) { seen[m] = 1; out.push(m); }
    };
    steps.forEach(function (st) {
      var ctx = Object.assign({}, st.ctx, { _noClash: true }), own = OPN[st.slot];
      // what's said about this strategy uses its own name (Finishing 2)
      check(ctx, mb, fmtLen).forEach(function (m) { add(m.indexOf(own + ' ') === 0 && own !== st.title ? st.title + m.slice(own.length) : m); });
    });
    setupClashes(job).forEach(function (c) {
      var who = function (q) { var n = q.ops.map(function (id) { return names[id] || id; }); return n.length > 1 ? n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1] : n[0]; };
      var each = function (f) { return c.vals.map(function (q) { return f(q.v) + ' for ' + who(q); }).join(' but '); };
      if (c.key === 'kind') add('T' + c.num + ' is ' + each(function (v) { return 'a ' + v + (/bit$/.test(v) ? '' : ' end mill'); }) + '. One tool number can’t be two different tools: give one of them its own number.');
      else if (c.key === 'tool_dia') add('T' + c.num + ' is ' + each(function (v) { return fmtLen(v) + ' across'; }) + '. One tool number can’t be two different tools: give one of them its own number, or pick the same tool for both.');
      else if (c.key === 'stickout') add('T' + c.num + ' sticks out ' + each(fmtLen) + '. One tool number is one tool in one holder, so it sticks out one length: which is it?');
      else add('T' + c.num + '’s flutes are ' + each(fmtLen) + ' long. One tool number is one tool: which is it?');
    });
    return out;
  }
  // in plain words, where the order of the strategies looks wrong
  function orderNotes(job) {
    var list = curSetup(job).list, out = [], first = function (t) { for (var i = 0; i < list.length; i++) if (list[i].type === t) return i; return -1; };
    var iC = first('corners'), iR = first('rough'), iP = -1;
    for (var i = 0; i < list.length; i++) if (list[i].type === 'parting') iP = i;
    var iF = -1;
    for (var f = 0; f < list.length && iF < 0; f++) if (list[f].type === 'finish' && list[f].mode !== 'rest') iF = f;
    if (iF >= 0 && iR > iF) out.push('Finishing comes before Roughing, so the finishing tool would cut into the whole stock. Drag Roughing above it.');
    if (iC >= 0 && iR >= 0 && iC > iR) out.push('Corners comes after Roughing. Corners only helps on square stock before anything else cuts it, so drag it to the top.');
    if (iP >= 0 && iP < list.length - 1) out.push('Parting isn’t last. Once the tenons are cut thin the part can flex or break off under later cuts, so drag Parting to the bottom.');
    var iT = -1, late = -1;
    list.forEach(function (s, q) { if (s.type === 'thread' && iT < 0) iT = q; if (s.type === 'rough' || s.type === 'finish' || s.type === 'corners') late = q; });
    if (iT >= 0 && late > iT) out.push('Threads comes before ' + stratTitles(list)[late] + '. The rod has to be turned to size first, so drag Threads below it.');
    if (list.length && list[0].mode === 'rest') out.push(stratTitles(list)[0] + ' is set to Rest, but nothing runs before it, so it cuts the whole part.');
    if (list.some(function (s) { return s.type === 'rough'; }) && !list.some(function (s) { return s.type === 'finish' && s.mode !== 'rest'; })) out.push('There’s no full Finishing after roughing, so the part keeps roughing’s steps and what it left for finishing.');
    return out;
  }

  return {
    VERSION: VERSION, DEFAULTS: DEFAULTS, deepMerge: deepMerge,
    parseSTL: parseSTL, trisFromOcct: trisFromOcct, placeMesh: placeMesh, longestAxis: longestAxis, centreMode: centreMode,
    plan: plan, finishXs: finishXs, buildProgram: buildProgram, check: check, silhouette: silhouette,
    prepareJob: prepareJob, stockHalf: stockHalf, cornersActive: cornersActive, cornerPlan: cornerPlan, stockMaxRadius: stockMaxRadius, stockRadiusAt: stockRadiusAt, fitStock: fitStock, fitStockToPart: fitStockToPart, chuckLead: chuckLead, migrateStart: migrateStart, fitStockLength: fitStockLength,
    fitScale: fitScale, scaleOf: scaleOf, migrateRig: migrateRig, migrateIndex: migrateIndex, zRoom: zRoom, zFit: zFit, zRefInfo: zRefInfo, zRefLive: zRefLive, toolClashes: toolClashes, sameTool: sameTool, toolKind: toolKind, zNotOnAxis: zNotOnAxis, opsInOrder: opsInOrder, minStock: minStock, tenonLen: tenonLen, roughRange: roughRange, cornerZero: cornerZero,
    finishPoints: finishPoints, refineFinish: refineFinish, syncPct: syncPct, pctOf: pctOf, PCT_FIELDS: PCT_FIELDS, applyBelowAxis: applyBelowAxis, belowClamp: belowClamp, belowNeed: belowNeed, belowCap: belowCap,
    finLines: finLines, finColX: finColX, finColAt: finColAt, lineAngles: lineAngles, linePoints: linePoints, finishLines: finishLines, finishPath: finishPath,
    tenonList: tenonList, tenonExt: tenonExt, workMesh: workMesh, cylinderTris: cylinderTris,
    indexActive: indexActive, indexAngles: indexAngles, planIndexed: planIndexed,
    finish2Active: finish2Active, finish2Spiral: finish2Spiral, planFinish2: planFinish2, simTool: simTool,
    cutterOf: cutterOf, profileZ: profileZ, roughRange: roughRange,
    SHAPE_PRESETS: SHAPE_PRESETS, shapePreset: shapePreset, shapeFix: shapeFix, shapeHandles: shapeHandles, shapeCtrl: shapeCtrl, shapePoly: shapePoly, shapeTris: shapeTris, SEC_KINDS: SEC_KINDS, SEC_ENDS: SEC_ENDS, secEnds: secEnds, polyAt: polyAt, SEC_MIN: SEC_MIN, secFix: secFix, secScale: secScale, secFlip: secFlip, secFade: secFade, secTurn: secTurn, secR: secR, secLow: secLow, secAt: secAt, secReach: secReach, shapeRings: shapeRings, shapeSample: shapeSample, shapeReach: shapeReach, shapeFlip: shapeFlip, shapeFromModel: shapeFromModel,
    stackOf: stackOf, fixtures: fixtures, fixtureTop: fixtureTop, fixtureFloor: fixtureFloor, envelope: envelope, envelopeTop: envelopeTop,
    materialFloor: materialFloor, holderFloors: holderFloors, holdAt: holdAt, clearOf: clearOf,
    tcInfo: tcInfo, tcObstacles: tcObstacles, routeXY: routeXY, segHitsRect: segHitsRect, tcPlan: tcPlan,
    reliefBands: reliefBands, reliefWalls: reliefWalls, limitWhere: limitWhere, heldOnPart: heldOnPart, envelope: envelope, envWhat: envWhat, coneTris: coneTris, chuckLo: chuckLo, jawsOut: jawsOut, partingPlan: partingPlan, partingLifts: partingLifts, partingFixes: partingFixes, partingFixText: partingFixText, tailTipClear: tailTipClear, cornerFloor: cornerFloor, cornerHold: cornerHold, cornersLeft: cornersLeft, cornerPlan: cornerPlan, ROUND_TOL: ROUND_TOL, jawEdge: jawEdge,
    ZONE_IDS: ZONE_IDS, ZONE_GAP: ZONE_GAP, x0Ahead: x0Ahead, chuckKeep: chuckKeep, zoneBoxes: zoneBoxes, zonesFor: zonesFor, zoneRect: zoneRect, programZoneHits: programZoneHits,
    THREAD_FORMS: THREAD_FORMS, THREAD_KINDS: THREAD_KINDS, threadPreset: threadPreset, threadApply: threadApply, threadChanged: threadChanged, threadGeo: threadGeo, threadBit: threadBit, threadBitBad: threadBitBad, threadTrips: threadTrips,
    threadOn: threadOn, threadRadius: threadRadius, threadsOf: threadsOf, threadPlan: threadPlan, threadProblems: threadProblems, threadNotes: threadNotes, threadStock: threadStock, threadTris: threadTris, threadNutBore: threadNutBore, bandRadii: bandRadii, threadCutter: threadCutter, vBitAngle: vBitAngle, shapeBand: shapeBand,
    STRATS: STRATS, REST_OK: REST_OK, restTool: restTool, OPN: OPN, slotOf: slotOf, newStrategy: newStrategy, fillStrategy: fillStrategy, migrateSetups: migrateSetups, curSetup: curSetup,
    setupClashes: setupClashes, checkSetup: checkSetup, orderNotes: orderNotes, SLOTS: SLOTS,
    stratTitles: stratTitles, stepCtx: stepCtx, setupSteps: setupSteps, buildSteps: buildSteps, runSetup: runSetup, restRoughLeft: restRoughLeft
  };
});
