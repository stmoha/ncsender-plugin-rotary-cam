/*
 * Rotary CAM: the part as a STEP file, to carry on with in a CAD program.
 * Copyright (C) 2026 the Rotary CAM authors. GPL-3.0-or-later.
 *
 * shape(core, pts, secs, name, threads): a shape drawn here, as a solid with real surfaces: cylinders,
 *   cones, flats, turned curves, and smooth (B-spline) surfaces for flutes, twists and the like.
 *   With threads (core.threadsOf, x from the part's chuck end), those are cut in it: helical faces.
 * mesh(tris, name): a part that came from a mesh, as a solid of flat faces.
 * Both return { text, faces, closed }. Runs in the browser and in Node. Millimetres.
 *
 * How a drawn shape is built: it's cut along the part into stretches, each on one piece of the
 * outline and with one cross-section, and each stretch round the axis into strips that are smooth
 * inside (an edge, like the rim of a flute, is always between two strips). A strip is a face. Where
 * two stretches meet, their two outlines (seen from the end) are compared angle by angle: where
 * they're the same the faces share an edge, where they aren't there's a flat shoulder between them.
 */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(); else root.RotaryCamStep = make();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var TAU = 2 * Math.PI, SAME = 1e-5;      // mm: closer than this is the same place

  // ---------------------------------------------------------------- the file
  function Writer(name) {
    this.lines = []; this.name = String(name || 'part').replace(/[^\x20-\x7e]/g, '_').replace(/['\\]/g, '_');
    this.dirs = {};
  }
  function num(v) {
    if (Math.abs(v) < 1e-12) return '0.';
    var s = String(Math.round(v * 1e10) / 1e10);
    if (/e/.test(s)) return s.replace(/^(-?\d+)e/, '$1.e').replace('e', 'E');
    return s.indexOf('.') < 0 ? s + '.' : s;
  }
  Writer.prototype = {
    add: function (s) { this.lines.push(s); return '#' + this.lines.length; },
    // (at: how far along X the whole part is moved)
    pt: function (p) { if (this.at) p = [p[0] + this.at, p[1], p[2]]; return this.add("CARTESIAN_POINT('',(" + p.map(num).join() + '))'); },
    dir: function (d) { var k = d.map(num).join(); return this.dirs[k] || (this.dirs[k] = this.add("DIRECTION('',(" + k + '))')); },
    place: function (p, z, x) { return this.add("AXIS2_PLACEMENT_3D(''," + this.pt(p) + ',' + this.dir(z) + ',' + this.dir(x) + ')'); },
    vertex: function (p) { return { id: this.add("VERTEX_POINT(''," + this.pt(p) + ')'), p: p }; },
    line: function (a, b) {
      var d = sub(b, a), l = Math.hypot(d[0], d[1], d[2]);
      return this.add("LINE(''," + this.pt(a) + ',' + this.add("VECTOR(''," + this.dir([d[0] / l, d[1] / l, d[2] / l]) + ',1.)') + ')');
    },
    edge: function (a, b, curve) { return this.add("EDGE_CURVE(''," + a.id + ',' + b.id + ',' + curve + ',.T.)'); },
    // a loop of [edge, forwards?]
    loop: function (es) {
      var w = this;
      return this.add("EDGE_LOOP('',(" + es.map(function (e) { return w.add("ORIENTED_EDGE('',*,*," + e[0] + ',' + (e[1] ? '.T.' : '.F.') + ')'); }).join() + '))');
    },
    face: function (surface, loops) {
      var w = this;
      return this.add("ADVANCED_FACE('',(" + loops.map(function (l, i) { return w.add((i ? 'FACE_BOUND' : 'FACE_OUTER_BOUND') + "(''," + w.loop(l) + ',.T.)'); }).join() + '),' + surface + ',.T.)');
    },
    plane: function (p, n) {
      var x = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], d = dot(x, n), v = [x[0] - d * n[0], x[1] - d * n[1], x[2] - d * n[2]], l = Math.hypot(v[0], v[1], v[2]);
      return this.add("PLANE(''," + this.place(p, n, [v[0] / l, v[1] / l, v[2] / l]) + ')');
    },
    // the whole file round its shells: one closed shell a solid, or open ones as surfaces
    text: function (shells, closed) {
      var n = "'" + this.name + "'", A = this.add.bind(this);
      var app = A("APPLICATION_CONTEXT('core data for automotive mechanical design processes')");
      A("APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000," + app + ')');
      var prod = A('PRODUCT(' + n + ',' + n + ",'',(" + A("PRODUCT_CONTEXT(''," + app + ",'mechanical')") + '))');
      A("PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(" + prod + '))');
      var def = A("PRODUCT_DEFINITION('design',''," + A("PRODUCT_DEFINITION_FORMATION('',''," + prod + ')') + ',' + A("PRODUCT_DEFINITION_CONTEXT('part definition'," + app + ",'design')") + ')');
      var mm = A('(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))'), rad = A('(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))'), sr = A('(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())');
      var tol = A('UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-4),' + mm + ",'distance_accuracy_value','')");
      var ctx = A('(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((' + tol + '))GLOBAL_UNIT_ASSIGNED_CONTEXT((' + mm + ',' + rad + ',' + sr + "))REPRESENTATION_CONTEXT('',''))");
      this.at = 0; var at = this.place([0, 0, 0], [0, 0, 1], [1, 0, 0]), body;
      if (closed) body = shells.map(function (s) { return A('MANIFOLD_SOLID_BREP(' + n + ',' + A("CLOSED_SHELL('',(" + s.join() + '))') + ')'); });
      else body = [A('SHELL_BASED_SURFACE_MODEL(' + n + ',(' + shells.map(function (s) { return A("OPEN_SHELL('',(" + s.join() + '))'); }).join() + '))')];
      var rep = A((closed ? 'ADVANCED_BREP_SHAPE_REPRESENTATION(' : 'MANIFOLD_SURFACE_SHAPE_REPRESENTATION(') + n + ',(' + [at].concat(body).join() + '),' + ctx + ')');
      A('SHAPE_DEFINITION_REPRESENTATION(' + A("PRODUCT_DEFINITION_SHAPE('',''," + def + ')') + ',' + rep + ')');
      return "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('A part from Rotary CAM'),'2;1');\nFILE_NAME('" + this.name + ".step','" + new Date().toISOString().slice(0, 19) +
        "',(''),(''),'Rotary CAM','Rotary CAM','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));\nENDSEC;\nDATA;\n" +
        this.lines.map(function (l, i) { return '#' + (i + 1) + '=' + l + ';\n'; }).join('') + 'ENDSEC;\nEND-ISO-10303-21;\n';
    }
  };
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }

  // ---------------------------------------------------------------- smooth curves through points
  // A cubic B-spline through values given at even steps: the knots, and how to get its control
  // points from the values. The same for every row of a surface, so the edge of one surface is
  // exactly the edge of the one beside it.
  var splines = {};
  function spline(n) {
    if (splines[n]) return splines[n];
    var p = Math.min(3, n - 1), t = [], U = [], i, j, k, M = [];
    for (i = 0; i < n; i++) t.push(i / (n - 1));
    for (i = 0; i <= p; i++) U.push(0);
    for (j = 1; j < n - p; j++) { var s = 0; for (i = j; i < j + p; i++) s += t[i]; U.push(s / p); }
    for (i = 0; i <= p; i++) U.push(1);
    for (i = 0; i < n; i++) {
      var row = new Float64Array(2 * n), sp = p;
      if (i === n - 1) row[n - 1] = 1;
      else {
        while (sp < n - 1 && t[i] >= U[sp + 1]) sp++;
        var N = [1], L = [], R = [];
        for (j = 1; j <= p; j++) {
          L[j] = t[i] - U[sp + 1 - j]; R[j] = U[sp + j] - t[i];
          var sv = 0;
          for (k = 0; k < j; k++) { var q = N[k] / (R[k + 1] + L[j - k]); N[k] = sv + R[k + 1] * q; sv = L[j - k] * q; }
          N[j] = sv;
        }
        for (j = 0; j <= p; j++) row[sp - p + j] = N[j];
      }
      row[n + i] = 1; M.push(row);
    }
    for (i = 0; i < n; i++) {                              // turned inside out
      var b = i;
      for (j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[b][i])) b = j;
      var tmp = M[i]; M[i] = M[b]; M[b] = tmp;
      var d = M[i][i];
      for (k = i; k < 2 * n; k++) M[i][k] /= d;
      for (j = 0; j < n; j++) if (j !== i && M[j][i]) { var f = M[j][i]; for (k = i; k < 2 * n; k++) M[j][k] -= f * M[i][k]; }
    }
    var ku = [], km = [];
    U.forEach(function (u) { if (ku.length && Math.abs(ku[ku.length - 1] - u) < 1e-12) km[km.length - 1]++; else { ku.push(u); km.push(1); } });
    return (splines[n] = { p: p, n: n, ctrl: function (pts) {
      return M.map(function (row) { var o = [0, 0, 0]; for (var i = 0; i < n; i++) { var w = row[n + i]; o[0] += w * pts[i][0]; o[1] += w * pts[i][1]; o[2] += w * pts[i][2]; } return o; });
    }, knots: '(' + km.join() + '),(' + ku.map(num).join() + ')', mult: '(' + km.join() + ')', at: '(' + ku.map(num).join() + ')' });
  }
  function straight(pts) {
    var a = pts[0], d = sub(pts[pts.length - 1], a), l = Math.hypot(d[0], d[1], d[2]);
    if (l < SAME) return false;
    return pts.every(function (p) { var c = cross(sub(p, a), d); return Math.hypot(c[0], c[1], c[2]) / l < 1e-7; });
  }
  function curveOf(w, pts) {
    if (straight(pts)) return w.line(pts[0], pts[pts.length - 1]);
    var s = spline(pts.length);
    return w.add("B_SPLINE_CURVE_WITH_KNOTS(''," + s.p + ',(' + s.ctrl(pts).map(function (c) { return w.pt(c); }).join() + '),.UNSPECIFIED.,.F.,.F.,' + s.knots + ',.UNSPECIFIED.)');
  }
  // the surface through a grid: g[along the part][round it]. Its outside is the outside.
  function surfaceOf(w, g) {
    var nu = g.length, nv = g[0].length, all = [].concat.apply([], g), a = g[0][0], n = null, i;
    // flat?
    [[g[0][nv - 1], g[nu - 1][nv - 1]], [g[0][nv - 1], g[nu - 1][0]], [g[nu - 1][nv - 1], g[nu - 1][0]]].forEach(function (q) { var c = cross(sub(q[0], a), sub(q[1], a)), l = Math.hypot(c[0], c[1], c[2]); if (!n && l > 1e-6) n = [c[0] / l, c[1] / l, c[2] / l]; });
    if (n && all.every(function (p) { return Math.abs(dot(sub(p, a), n)) < 1e-7; })) return w.plane(a, n);
    var su = spline(nu), sv = spline(nv), rows = g.map(function (r) { return sv.ctrl(r); }), net = [];
    for (i = 0; i < nv; i++) net.push(su.ctrl(rows.map(function (r) { return r[i]; })));
    return w.add("B_SPLINE_SURFACE_WITH_KNOTS(''," + sv.p + ',' + su.p + ',(' + net.map(function (r) { return '(' + r.map(function (c) { return w.pt(c); }).join() + ')'; }).join() + '),.UNSPECIFIED.,.F.,.F.,.F.,' + sv.mult + ',' + su.mult + ',' + sv.at + ',' + su.at + ',.UNSPECIFIED.)');
  }

  // ---------------------------------------------------------------- a shape drawn in Rotary CAM
  function bez(c, t) { var u = 1 - t, a = u * u * u, b = 3 * u * u * t, d = 3 * u * t * t, e = t * t * t; return [a * c[0][0] + b * c[1][0] + d * c[2][0] + e * c[3][0], a * c[0][1] + b * c[1][1] + d * c[2][1] + e * c[3][1]]; }
  function cutBez(c, t0, t1) {
    var mix = function (a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; };
    var split = function (c, t) { var a = mix(c[0], c[1], t), b = mix(c[1], c[2], t), d = mix(c[2], c[3], t), e = mix(a, b, t), f = mix(b, d, t), g = mix(e, f, t); return [[c[0], a, e, g], [g, f, d, c[3]]]; };
    var r = t1 < 1 ? split(c, t1)[0] : c;
    return t0 > 0 ? split(r, t0 / t1)[1] : r;
  }
  function tAt(c, x) {
    var lo = 0, hi = 1;
    if (x <= c[0][0] + 1e-9) return 0;
    if (x >= c[3][0] - 1e-9) return 1;
    for (var i = 0; i < 60; i++) { var m = (lo + hi) / 2; if (bez(c, m)[0] < x) lo = m; else hi = m; }
    return (lo + hi) / 2;
  }
  function on(x, r, th) { return [x, -r * Math.sin(th), r * Math.cos(th)]; }        // th: round from the top (+Z), towards −Y, as the cross-sections count it

  // ---------------------------------------------------------------- threads
  // The rod with a thread cut in it. Over (angle, x) the thread's depth is made of flat pieces (the
  // crest, the groove's sides and bottom, a chamfer, each going up as an end fades out), so at any
  // angle the outline is straight lines between places that move steadily as the angle grows,
  // until two of them meet. It's split at those angles into columns, each with the same pieces from end
  // to end; pieces that carry on into the next column are then put together again as one face. th is
  // counted as on() has it, the other way round from threadRadius.
  function threadStretch(o, x0, x1, part) {
    // an end a hair off the end of the rod is at it (a mesh's length is rounded): the sliver between them
    // would be a step no CAD program reads the same way
    var d0 = Math.abs(o.x0 - x0) < 1e-3 ? x0 - o.x0 : 0, d1 = Math.abs(o.x1 - x1) < 1e-3 ? x1 - o.x1 : 0;
    if (d0 || d1) o = Object.assign({}, o, { x0: o.x0 + d0, cLo: o.cLo + d0, x1: o.x1 + d1, cHi: o.cHi + d1 });
    var g = o.g, D = g.D, r0 = Math.max(0, g.root) / 2, hand = -g.hand, base = Math.max(0, g.R - part), TINY = 1e-7;
    if (r0 < 1e-5) r0 = 0;
    // what there is to be the deepest at an angle: [name, x, depth] of its corners, left to right
    function shapes(th) {
      var out = [], groove = function (nm, c, d, f) {
        if (d <= base + 1e-12) return;
        var e = r0 + (d - base) * g.tn, q = [[c - e, base], [c - r0, d]];
        if (r0) q.push([c + r0, d]);
        q.push([c + e, base]);
        out.push({ at: q, tag: r0 ? [nm + '<' + f, f ? nm + '_' + f : 'D', nm + '>' + f] : [nm + '<' + f, nm + '>' + f] });
      };
      var s0 = o.x0 - hand * g.lead * th / TAU, n0 = Math.floor((x0 - g.w - s0) / g.p) - 1, n1 = Math.ceil((x1 + g.w - s0) / g.p) + 1, h = g.lead / 2;
      for (var n = n0; n <= n1; n++) {
        var c = s0 + n * g.p;
        if (c < o.cLo || c > o.cHi) continue;
        var a = o.ends[0] === 'fade' ? 1 - (c - o.x0) / h : 0, b = o.ends[1] === 'fade' ? 1 - (o.x1 - c) / h : 0, l = Math.max(0, a, b);
        groove('g' + n, c, D * (1 - Math.min(1, l)), l > 0 ? (a > b ? 'a' : 'b') : '');
      }
      if (o.ends[0] === 'groove') groove('ra', o.cLo, D, '');
      if (o.ends[1] === 'groove') groove('rb', o.cHi, D, '');
      var full = D - (o.m - 1) * D / o.m, run = (full - base) * o.m;
      if (o.ends[0] === 'chamfer' && run > 0) out.push({ at: [[o.x0, full], [o.x0 + run, base]], tag: ['ca'] });
      if (o.ends[1] === 'chamfer' && run > 0) out.push({ at: [[o.x1 - run, base], [o.x1, full]], tag: ['cb'] });
      return out;
    }
    // the outline at an angle: { p: [[x, depth]…], tag: [what's between each two] }
    function outline(th) {
      var S = shapes(th), segs = [], xs = [x0, x1], i, j;
      S.forEach(function (s) { for (i = 0; i + 1 < s.at.length; i++) segs.push({ a: s.at[i], b: s.at[i + 1], tag: s.tag[i], k: (s.at[i + 1][1] - s.at[i][1]) / (s.at[i + 1][0] - s.at[i][0]) }); s.at.forEach(function (q) { xs.push(q[0]); }); });
      segs.sort(function (p, q) { return p.a[0] - q.a[0]; });
      for (i = 0; i < segs.length; i++) for (j = i + 1; j < segs.length && segs[j].a[0] < segs[i].b[0]; j++) {
        var u = segs[i], v = segs[j], dk = u.k - v.k;
        if (Math.abs(dk) < 1e-9) continue;
        var x = (v.a[1] - v.k * v.a[0] - u.a[1] + u.k * u.a[0]) / dk;
        if (x > Math.max(u.a[0], v.a[0]) && x < Math.min(u.b[0], v.b[0])) xs.push(x);
      }
      xs = xs.filter(function (x) { return x >= x0 && x <= x1; }).sort(function (a, b) { return a - b; });
      var p = [], tag = [], at = 0, last = xs[0], val = function (s, x) { return s.a[1] + s.k * (x - s.a[0]); };
      for (i = 1; i < xs.length; i++) {
        if (xs[i] - last < TINY) continue;
        var m = (last + xs[i]) / 2, best = null, d = base;
        while (at < segs.length && segs[at].b[0] < last && segs[at].a[0] < last - 2 * g.w - g.p) at++;
        for (j = at; j < segs.length && segs[j].a[0] <= m; j++) if (segs[j].b[0] >= m) { var w = val(segs[j], m); if (w > d + 1e-9) { d = w; best = segs[j]; } }
        var t = best ? best.tag : 'base', y0 = best ? val(best, last) : base, y1 = best ? val(best, xs[i]) : base;
        if (tag.length && tag[tag.length - 1] === t) p[p.length - 1] = [xs[i], y1];
        else { if (!p.length) p.push([last, y0]); tag.push(t); p.push([xs[i], y1]); }
        last = xs[i];
      }
      p[p.length - 1][0] = x1;
      return { p: p, tag: tag, sig: tag.join() };
    }
    // ---- the columns
    var cuts = [0, Math.PI], N = 1440, prev = outline(1e-9), i, k;
    function find(a, sa, b, sb, deep) {
      if (sa === sb) return;
      if (b - a < 1e-11 || deep > 60) { cuts.push((a + b) / 2); return; }
      var m = (a + b) / 2, sm = outline(m).sig;
      find(a, sa, m, sm, deep + 1); find(m, sm, b, sb, deep + 1);
    }
    for (i = 1; i <= N; i++) { var b = i === N ? TAU - 1e-9 : TAU * i / N, q = outline(b); find(i === 1 ? 1e-9 : TAU * (i - 1) / N, prev.sig, b, q.sig, 0); prev = q; }
    // things that happen at the same angle, found a hair apart, are one (an end that fades out over half a
    // turn does it right on a cut)
    var A = [0, Math.PI], CLOSE = 5e-6;
    cuts.sort(function (a, b) { return a - b; }).forEach(function (c) { if (c < TAU - CLOSE && !A.some(function (z) { return Math.abs(z - c) < CLOSE; })) A.push(c); });
    A.sort(function (a, b) { return a - b; });
    var cols = A.map(function (a, k) {
      var b = k + 1 < A.length ? A[k + 1] : TAU, u = outline(a + (b - a) / 4), v = outline(b - (b - a) / 4), m = outline((a + b) / 2);
      if (u.sig !== v.sig || u.sig !== m.sig) throw new Error('the thread’s ends are too close together');
      var ln = u.p.map(function (q, i) {
        var z = v.p[i], sl = [(z[0] - q[0]) / ((b - a) / 2), (z[1] - q[1]) / ((b - a) / 2)], th = a + (b - a) / 4;
        if (Math.abs((q[0] + z[0]) / 2 - m.p[i][0]) > 1e-6) throw new Error('the thread doesn’t run evenly');
        if (Math.abs(sl[0]) < 1e-7) sl[0] = 0; if (Math.abs(sl[1]) < 1e-7) sl[1] = 0;
        return { x: q[0] - sl[0] * th, d: q[1] - sl[1] * th, kx: sl[0], kd: sl[1] };       // x and depth as the angle grows
      });
      return { a: a, b: b, ln: ln, tag: u.tag };
    });
    function pos(l, th) { return [l.x + l.kx * th, l.d + l.kd * th]; }
    // ---- the places where they meet, along each cut
    var V = [], cells = [], edges = [];
    cols.forEach(function (c, k) {
      var before = cols[(k + cols.length - 1) % cols.length], xs = [];
      before.ln.forEach(function (l) { xs.push(pos(l, before.b)); }); c.ln.forEach(function (l) { xs.push(pos(l, c.a)); });
      xs.sort(function (a, b) { return a[0] - b[0]; });
      var row = []; xs.forEach(function (q) { if (!row.length || q[0] - row[row.length - 1].x > 2e-5) row.push({ x: q[0], d: q[1], th: c.a, col: k, e: [] }); });
      row[0].x = x0; row[0].end = 0; row[row.length - 1].x = x1; row[row.length - 1].end = 1;
      V.push(row);
    });
    function near(row, x) { var b = 0; for (var i = 1; i < row.length; i++) if (Math.abs(row[i].x - x) < Math.abs(row[b].x - x)) b = i; return b; }
    cols.forEach(function (c, k) {
      c.cell = c.tag.map(function (t, i) { var id = cells.length; cells.push({ tag: t, col: k, i: i, up: id }); return id; });
    });
    var root = function (i) { while (cells[i].up !== i) i = cells[i].up; return i; };
    // the lines along the angle: left of one is the cell above it, right the one below
    cols.forEach(function (c, k) {
      var k1 = (k + 1) % cols.length;
      c.ln.forEach(function (l, i) {
        edges.push({ v0: V[k][near(V[k], pos(l, c.a)[0])], v1: V[k1][near(V[k1], pos(l, c.b)[0])], l: i < c.cell.length ? c.cell[i] : -1, r: i > 0 ? c.cell[i - 1] : -1, ln: l, a: c.a, b: c.b, end: i === 0 ? 0 : i === c.ln.length - 1 ? 1 : -1 });
      });
    });
    // and across it, at each cut: left is the column before
    cols.forEach(function (c, k) {
      var before = cols[(k + cols.length - 1) % cols.length];
      var cell = function (col, th, x) { for (var i = 0; i < col.cell.length; i++) if (x < pos(col.ln[i + 1], th)[0]) return col.cell[i]; return col.cell[col.cell.length - 1]; };
      for (var i = 0; i + 1 < V[k].length; i++) {
        var p = V[k][i], q = V[k][i + 1], m = (p.x + q.x) / 2, l = cell(before, before.b, m), r = cell(c, c.a, m);
        if (c.a !== 0 && c.a !== Math.PI && cells[l].tag === cells[r].tag) { cells[root(l)].up = root(r); continue; }
        edges.push({ v0: p, v1: q, l: l, r: r, across: true });
      }
    });
    edges.forEach(function (e) { e.l = e.l < 0 ? -1 : root(e.l); e.r = e.r < 0 ? -1 : root(e.r); });
    edges = edges.filter(function (e) { return e.l !== e.r && e.v0 !== e.v1; });
    // two pieces of one line with nothing else meeting them are one
    edges.forEach(function (e) { e.v0.e.push(e); e.v1.e.push(e); });
    V.forEach(function (row) { row.forEach(function (v) {
      if (v.e.length !== 2 || v.th === 0 || v.th === Math.PI) return;
      var a = v.e[0].v1 === v ? v.e[0] : v.e[1], b = a === v.e[0] ? v.e[1] : v.e[0];
      if (a.v1 !== v || b.v0 !== v || a.across || b.across || a.l !== b.l || a.r !== b.r || Math.abs(a.ln.kx - b.ln.kx) > 1e-6 || Math.abs(a.ln.kd - b.ln.kd) > 1e-6) return;
      a.v1 = b.v1; a.b = b.b; b.gone = true; v.e = [];
      a.v1.e[a.v1.e.indexOf(b)] = a;
    }); });
    edges = edges.filter(function (e) { return !e.gone; });
    // the angles its two ends have an edge between
    var ends = [0, 1].map(function (en) { return edges.filter(function (e) { return e.end === en; }).sort(function (a, b) { return a.a - b.a; }); });
    return {
      x0: x0, x1: x1, thr: true, o: { kind: 'thread' }, R0: part, R1: part, edges: edges, ends: ends, gR: g.R, cells: cells, root: root, cols: cols, base: base, slope: -hand * g.lead / TAU,
      b: ends.map(function (l) { return l.map(function (e) { return e.a; }).concat(TAU); }),
      r: function (end, th) {
        th = ((th % TAU) + TAU) % TAU;
        var l = ends[end], i = l.length - 1; while (i > 0 && l[i].a > th) i--;
        return g.R - pos(l[i].ln, th)[1];
      },
      pos: pos
    };
  }
  // a line of a thread as an edge's curve: round (a circle), or a helix or spiral
  function threadCurve(w, s, l, a, b) {
    if (!l.kx && !l.kd) return w.add("CIRCLE(''," + w.place([l.x, 0, 0], [1, 0, 0], [0, 0, 1]) + ',' + num(s.gR - l.d) + ')');
    var n = Math.max(6, Math.ceil((b - a) / (Math.PI / 72))), pts = [];
    for (var i = 0; i <= n; i++) { var th = a + (b - a) * i / n, q = s.pos(l, th); pts.push(on(q[0], s.gR - q[1], th)); }
    return curveOf(w, pts);
  }
  // its faces, between the rings g0 and g1 the ends of the shape beside it made
  function threadFaces(w, s, g0, g1, vert, row, faces) {
    var by = {}, cyl = {};
    var vx = function (v) { return v.end === 0 ? vert(g0, 'VB', v.th) : v.end === 1 ? vert(g1, 'VA', v.th) : v.id || (v.id = w.vertex(on(v.x, s.gR - v.d, v.th))); };
    s.edges.forEach(function (e) {
      if (e.end === 0) e.use = row(g0, 'EB', e.a, e.b); else if (e.end === 1) e.use = row(g1, 'EA', e.a, e.b);
      else { var a = vx(e.v0), b = vx(e.v1); e.use = [w.edge(a, b, e.across ? w.line(a.p, b.p) : threadCurve(w, s, e.ln, e.a, e.b))]; }
      // which way it leaves and arrives, over (angle, x)
      if (e.l >= 0) (by[e.l] = by[e.l] || []).push({ e: e, f: true, from: e.v0, to: e.v1 });
      if (e.r >= 0) (by[e.r] = by[e.r] || []).push({ e: e, f: false, from: e.v1, to: e.v0 });
    });
    var dir = function (h, back) {          // the way it goes at its start, or back along it from its end
      var e = h.e, sg = (h.f ? 1 : -1) * (back ? -1 : 1);
      return e.across ? [0, sg] : [sg, sg * e.ln.kx];
    };
    Object.keys(by).forEach(function (id) {
      var H = by[id], loops = [], tag = s.cells[id].tag;
      H.forEach(function (h) {
        if (h.done) return;
        var lp = [], c = h;
        do {
          c.done = true; lp.push(c);
          var nx = H.filter(function (n) { return n.from === c.to && (!n.done || n === h); });
          if (!nx.length) throw new Error('the thread’s faces don’t join up');
          if (nx.length > 1) {
            var u = dir(c, true), ua = Math.atan2(u[1], u[0]);
            nx.sort(function (p, q) { var t = [p, q].map(function (n) { var d = dir(n), z = ua - Math.atan2(d[1], d[0]); while (z <= 1e-9) z += TAU; return z; }); return t[0] - t[1]; });
          }
          c = nx[0];
        } while (c !== h);
        loops.push(lp);
      });
      // the angles it covers. A cell of its column gives the depth over it: d = d0 + kt·angle + ku·(x − k·angle)
      var a = Infinity, b = -Infinity, u0 = Infinity, u1 = -Infinity, cell = s.cells[id], col = s.cols[cell.col], L = col.ln[cell.i], U = col.ln[cell.i + 1], sf;
      H.forEach(function (h) { if (h.e.across) { var t = h.e.v0.th; if (!t && h.f) t = TAU; a = Math.min(a, t); b = Math.max(b, t); } else { a = Math.min(a, h.e.a); b = Math.max(b, h.e.b); } });
      var m = (col.a + col.b) / 2, p = s.pos(L, m), q = s.pos(U, m), ku = (q[1] - p[1]) / (q[0] - p[0]);
      if (Math.abs(ku) < 1e-9) ku = 0;
      var kt = L.kd - ku * L.kx;                       // how it changes with the angle, staying at one x
      if (Math.abs(kt) < 1e-7) kt = 0;
      if (tag === 'base' || (!ku && !kt)) {
        var R = s.gR - (tag === 'base' ? s.base : p[1]), key = num(R);
        sf = cyl[key] || (cyl[key] = w.add("CYLINDRICAL_SURFACE(''," + w.place([s.x0, 0, 0], [1, 0, 0], [0, 0, 1]) + ',' + key + ')'));
      } else if (!kt) {
        var up = ku < 0, Q = up ? q : p;                 // a chamfer, or the side of a groove straight round: a cone, given at its wide end
        sf = w.add("CONICAL_SURFACE(''," + w.place([Q[0], 0, 0], [up ? 1 : -1, 0, 0], [0, 0, 1]) + ',' + num(s.gR - Q[1]) + ',' + num(Math.atan(Math.abs(ku))) + ')');
      } else {
        // along it (k), the depth stays the same; the bottom of a groove going up follows the groove
        var k = ku ? -kt / ku : s.slope, grid = [[], []], n = Math.max(6, Math.ceil((b - a) / (Math.PI / 72)));
        H.forEach(function (h) {
          if (h.e.across) { var t = !h.e.v0.th && h.f ? TAU : h.e.v0.th; [h.e.v0.x, h.e.v1.x].forEach(function (x) { u0 = Math.min(u0, x - k * t); u1 = Math.max(u1, x - k * t); }); }
          else [h.e.a, h.e.b].forEach(function (t) { var x = s.pos(h.e.ln, t)[0]; u0 = Math.min(u0, x - k * t); u1 = Math.max(u1, x - k * t); });
        });
        var c0 = p[1] - ku * p[0] - kt * m;
        for (var i = 0; i <= n; i++) {
          var th = a + (b - a) * i / n;
          [u0, u1].forEach(function (u, z) { var x = u + k * th; grid[z].push(on(x, s.gR - (c0 + ku * x + kt * th), th)); });
        }
        sf = surfaceOf(w, grid);
      }
      var area = function (lp) { var t = 0; lp.forEach(function (h) { var e = h.e, sg = h.f ? 1 : -1; if (!e.across) t -= sg * (e.b - e.a) * (s.pos(e.ln, e.a)[0] + s.pos(e.ln, e.b)[0]) / 2; }); return t; };
      loops.sort(function (p, q) { return area(q) - area(p); });
      faces.push(w.face(sf, loops.map(function (lp) {
        var out = []; lp.forEach(function (h) { (h.f ? h.e.use : h.e.use.slice().reverse()).forEach(function (e) { out.push([e, h.f]); }); });
        return out;
      })));
    });
  }

  // the body that cuts a nut (core.threadCutter), where the thread is on the part
  function cutter(core, o, name) {
    var l = o.x1 - o.x0;
    return shape(core, [{ x: 0, r: o.g.R, s: false }, { x: l, r: o.g.R, s: false }], [], name, [Object.assign({}, o, { x0: 0, x1: l })], o.x0);
  }
  function shape(core, pts, secs, name, threads, at) {
    var P = core.shapeFix(pts), len = P[P.length - 1].x, fix = core.secEnds(core.secFix(secs, len), len, core.polyAt(core.shapePoly(P)));
    var w = new Writer(name), faces = [], cuts = [], st = [], i;
    w.at = at || 0;
    fix.forEach(function (o) {
      var x1 = o.x1 === null ? len : o.x1, f = o.ends && o.ends !== 'ease' ? 0 : Math.min(o.fade || 0, (x1 - o.x0) / 2);
      cuts.push(o.x0, x1);
      if (o.ends === 'round') { if (o.x0 > 1e-6) cuts.push(o.x0 + o.el[0]); if (x1 < len - 1e-6) cuts.push(x1 - o.el[1]); }
      else if (f > 1e-6) cuts.push(o.x0 + f, x1 - f);
    });
    // each thread goes on the plain rod it's in, and takes what its groove needs past its ends there
    var thr = (threads || []).map(function (o) {
      var rod = null, lo, hi;
      for (var k = 0; k < P.length - 1; k++) {
        var a = P[k], b = P[k + 1], c = core.shapeCtrl(P, k), same = Math.abs(a.r - b.r) < 1e-3 && (!(a.s || b.s || a.h || b.h) || (Math.abs(c[0][1] - a.r) < 1e-3 && Math.abs(c[1][1] - a.r) < 1e-3));
        if (!(b.x - a.x > 1e-6)) { if (Math.abs(a.r - b.r) > 1e-3) { if (rod && rod.x1 >= o.x1 - 1e-3) break; rod = null; } continue; }
        if (!same || (rod && Math.abs(rod.r - a.r) > 1e-3)) { if (rod && rod.x1 >= o.x1 - 1e-3) break; rod = null; }
        if (same) { if (rod) rod.x1 = b.x; else if (a.x <= o.x0 + 1e-3) rod = { x0: a.x, x1: b.x, r: a.r }; }
      }
      var bad = function () { var e = new Error('the thread isn’t on a plain round rod'); e.rod = true; return e; };
      if (!rod || rod.x0 > o.x0 + 1e-3 || rod.x1 < o.x1 - 1e-3) throw bad();
      fix.forEach(function (q) { var z = q.x1 === null ? len : q.x1; if (z > o.x0 + 1e-3 && q.x0 < o.x1 - 1e-3) throw bad(); if (z <= o.x0 + 1e-3) rod.x0 = Math.max(rod.x0, z); else rod.x1 = Math.min(rod.x1, q.x0); });
      lo = Math.max(0, o.x0); hi = Math.min(len, o.x1);
      if (rod.r < o.g.R + 1e-3) {
        var more = Math.max(o.g.root / 2, o.g.w - o.g.lead / 2, 0) + 0.01;
        if (o.ends[0] === 'fade') lo = Math.max(rod.x0, lo - more);
        if (o.ends[1] === 'fade') hi = Math.min(rod.x1, hi + more);
      }
      return { o: o, x0: lo, x1: hi, r: rod.r };
    }).sort(function (a, b) { return a.x0 - b.x0; });
    thr.forEach(function (q, k) {
      if (k && thr[k - 1].x1 > q.x0 - 1e-3) { if (thr[k - 1].o.x1 > q.o.x0 + 1e-3) throw new Error('two threads are in the same place'); thr[k - 1].x1 = q.x0 = (thr[k - 1].o.x1 + q.o.x0) / 2; }
    });
    thr.forEach(function (q) { [0, len].forEach(function (e) { if (Math.abs(q.x0 - e) < 1e-3) q.x0 = e; if (Math.abs(q.x1 - e) < 1e-3) q.x1 = e; }); cuts.push(q.x0, q.x1); });
    cuts.sort(function (a, b) { return a - b; });
    for (i = 0; i < P.length - 1; i++) {
      var a = P[i], b = P[i + 1], curved = a.s || b.s || a.h || b.h, c = core.shapeCtrl(P, i);
      if (!(b.x - a.x > 1e-6)) continue;                 // a square shoulder: made where the stretches either side of it meet
      c = curved ? [[a.x, a.r], c[0], c[1], [b.x, b.r]] : [[a.x, a.r], [a.x + (b.x - a.x) / 3, a.r + (b.r - a.r) / 3], [a.x + 2 * (b.x - a.x) / 3, a.r + 2 * (b.r - a.r) / 3], [b.x, b.r]];
      // (a curve that is a straight line is one)
      if (curved && straight(c.map(function (q) { return [q[0], q[1], 0]; }))) curved = false;
      var stops = [a.x]; cuts.forEach(function (x) { if (x > stops[stops.length - 1] + 1e-5 && x < b.x - 1e-5) stops.push(x); }); stops.push(b.x);
      for (var k = 0; k < stops.length - 1; k++) st.push(stretch(c, curved, stops[k], stops[k + 1]));
    }
    thr.forEach(function (q) {
      var k0 = -1, n = 0;
      st.forEach(function (s, k) { var m = (s.x0 + s.x1) / 2; if (m > q.x0 && m < q.x1) { if (k0 < 0) k0 = k; n++; } });
      st.splice(k0, n, threadStretch(q.o, st[k0].x0, st[k0 + n - 1].x1, q.r));
    });
    function stretch(c, curved, x0, x1) {
      var mid = (x0 + x1) / 2, o = core.secAt(fix, mid, len), t0 = tAt(c, x0), t1 = tAt(c, x1), s = { x0: x0, x1: x1, o: o, curved: curved, c: cutBez(c, t0, t1) }, i, n;
      s.c[0][0] = x0; s.c[3][0] = x1;
      for (i = 1; i < 32; i++) if (!(bez(s.c, i / 32)[1] > 1e-3)) throw new Error('the shape comes to the axis part way along');
      s.R0 = Math.max(0, s.c[0][1]); s.R1 = Math.max(0, s.c[3][1]);
      if (!o) return s;
      // where it's sampled along the part: [x, R]
      var X1 = o.x1 === null ? len : o.x1, tw = Math.abs(o.turns) * (x1 - x0) / (X1 - o.x0), e = -1;
      if (o.ends === 'round' && o.x0 > 1e-6 && x1 <= o.x0 + o.el[0] + 1e-4) e = 0;
      if (o.ends === 'round' && X1 < len - 1e-6 && x0 >= X1 - o.el[1] - 1e-4) e = 1;
      s.at = [];
      if (e >= 0) {
        // the round end of a flute: evenly round it (from the tip, or toward it)
        var tip = e ? X1 : o.x0, l = o.el[e], g = function (x) { return Math.acos(Math.max(-1, Math.min(1, 1 - Math.abs(x - tip) / l))); }, ga = g(x0), gb = g(x1);
        n = 12;
        for (i = 0; i <= n; i++) { var x = i === 0 ? x0 : i === n ? x1 : tip + (e ? -1 : 1) * l * (1 - Math.cos(ga + (gb - ga) * i / n)); s.at.push([x, bez(s.c, tAt(s.c, x))[1]]); }
      } else {
        var still = Math.abs(core.secFade(o, x0, len) - 1) < 1e-9 && Math.abs(core.secFade(o, mid, len) - 1) < 1e-9 && Math.abs(core.secFade(o, x1, len) - 1) < 1e-9;
        n = Math.max(curved ? 14 : still ? (Math.abs(s.R0 - s.R1) < 1e-9 ? 1 : 6) : 12, Math.ceil(48 * tw));
        if (tw > 0) n = Math.max(n, 6);
        for (i = 0; i <= n; i++) s.at.push(i === 0 ? [x0, s.R0] : i === n ? [x1, s.R1] : bez(s.c, i / n));
      }
      s.at[0][1] = s.R0; s.at[s.at.length - 1][1] = s.R1;
      return s;
    }
    // the edges between a stretch's strips, at a place along it: angles from the top, in order
    // round. `cols` strips to each repeat; ones with no width are left out everywhere
    function bounds(s, x, R) {
      if (!s.o) return [0, Math.PI, TAU];
      var o = s.o, t = core.secTurn(o, x, len), m = TAU / (o.n || 1), out = [], j, h, wd;
      if (o.kind === 'oval') return [0, 0.25, 0.5, 0.75, 1].map(function (q) { return t + q * TAU; });
      for (j = 0; j < o.n; j++) {
        if (o.kind === 'flute') {
          wd = o.width / 100 * (o.ends === 'round' ? Math.sqrt(core.secFade(o, x, len)) : 1); h = wd * m / 2;
          out.push(t + (j + 0.5) * m - h); if (o.width < 100 - 1e-6) out.push(t + (j + 0.5) * m + h);
          else if (o.ends === 'round' && !s.wide) s.wide = 1;
        } else if (o.kind === 'poly' && o.round > 1e-6) {
          if (o.round >= Math.min(s.R0, s.R1) - 1e-3) throw new Error('corners as round as the shape');
          h = Math.atan((R - o.round) / R * Math.tan(m / 2));
          out.push(t + j * m - h, t + j * m + h);
        } else out.push(t + (j - 0.5) * m);
      }
      if (o.kind === 'flute' && o.width >= 100 - 1e-6 && o.ends === 'round') { out = []; for (j = 0; j < o.n; j++) { h = Math.sqrt(core.secFade(o, x, len)) * m / 2; out.push(t + (j + 0.5) * m - h, t + (j + 0.5) * m + h); } }
      out.push(out[0] + TAU);
      return out;
    }
    function radius(s, x, R, th) { return s.o ? core.secR(s.o, R, th - core.secTurn(s.o, x, len), core.secFade(s.o, x, len)) : R; }
    // the angles a strip is sampled at
    function across(s, x, R, b, j) {
      var A = b[j], B = b[j + 1], n = 16, out = [], o = s.o, i, q, m = o && o.n ? TAU / o.n : 0;
      var flat = o && o.kind === 'poly' && B - A > 0 && (!(o.round > 1e-6) || j % 2 === 0), deep = o && o.kind === 'flute' && o.ends === 'round' && (o.width >= 100 - 1e-6 || j % 2 === 0) && Math.min(o.depth, 0.8 * R) >= R * m / 2 * o.width / 100 * 0.8;
      for (i = 0; i <= n; i++) {
        q = i / n;
        if (flat) q = 0.5 + Math.atan((2 * q - 1) * Math.tan((B - A) / 2)) / (B - A);     // even steps along the flat
        else if (deep) q = 0.5 - Math.cos(Math.PI * q) / 2;                                 // closer together at a steep rim
        out.push(i === 0 ? A : i === n ? B : A + (B - A) * q);
      }
      return out;
    }
    st.forEach(function (s, si) {
      if (s.thr) return;
      var at = s.o ? s.at : [[s.x0, s.R0], [s.x1, s.R1]];
      s.b = at.map(function (q) { return bounds(s, q[0], q[1]); });
      s.n = s.b[0].length - 1;
      if (!s.o) return;
      s.grid = [];
      for (var j = 0; j < s.n; j++) s.grid.push(at.map(function (q, k) { return across(s, q[0], q[1], s.b[k], j).map(function (th) { return on(q[0], radius(s, q[0], q[1], th), th); }); }));
    });

    // ---- where one stretch ends and the next starts: rings[k] is before st[k], the last after them all
    var rings = [];
    for (i = 0; i <= st.length; i++) rings.push(ring(st[i - 1], st[i]));
    function side(s, end) {
      if (!s) return null;
      var x = end ? s.x1 : s.x0, R = end ? s.R1 : s.R0, b = s.b[end ? s.b.length - 1 : 0];
      return { s: s, end: end, x: x, R: R, b: b, r: s.thr ? function (th) { return s.r(end, th); } : function (th) { return radius(s, x, R, th); }, none: R < 1e-6 };
    }
    function ring(ls, rs) {
      var A = side(ls, 1), B = side(rs, 0), x = A ? A.x : B.x, br = [], out = { x: x };
      if (A && A.none) { if (B) throw new Error('the shape comes to the axis part way along'); A = null; }
      if (B && B.none) { if (ls) throw new Error('the shape comes to the axis part way along'); B = null; }
      if (!A && !B) { out.apex = w.vertex([x, 0, 0]); return out; }
      var rA = A ? A.r : function () { return 0; }, rB = B ? B.r : function () { return 0; };
      var put = function (th) { th = ((th % TAU) + TAU) % TAU; if (TAU - th < 1e-7) th = 0; if (!br.some(function (q) { return Math.abs(q - th) < 1e-7; })) br.push(th); };
      [A, B].forEach(function (S) { if (!S) return; for (var j = 0; j < S.b.length - 1; j++) { put(S.b[j]); if (S.s.o && A && B && S.b[j + 1] - S.b[j] > 1e-7) put((S.b[j] + S.b[j + 1]) / 2); } });
      br.sort(function (a, b) { return a - b; });
      var D = function (th) { return rA(th) - rB(th); };
      if (A && B) {
        // where one outline crosses the other
        br.slice().forEach(function (a, k, all) {
          var b = k < all.length - 1 ? all[k + 1] : all[0] + TAU, N = 24, pv = null, pt = 0;
          for (var q = 0; q <= N; q++) {
            var th = a + (b - a) * q / N, d = D(th);
            if (Math.abs(d) < SAME) continue;
            if (pv !== null && (d > 0) !== (pv > 0)) {
              var lo = pt, hi = th;
              for (var z = 0; z < 60; z++) { var m = (lo + hi) / 2; if ((D(m) > 0) === (pv > 0)) lo = m; else hi = m; }
              put((lo + hi) / 2);
            }
            pv = d; pt = th;
          }
        });
        br.sort(function (a, b) { return a - b; });
      }
      var n = br.length, k;
      out.br = br; out.VA = []; out.VB = []; out.EA = []; out.EB = []; out.same = [];
      for (k = 0; k < n; k++) {
        var va = A && w.vertex(on(x, rA(br[k]), br[k])), join = A && B && Math.abs(D(br[k])) < SAME;
        out.VA.push(va || null); out.VB.push(join ? va : B ? w.vertex(on(x, rB(br[k]), br[k])) : null);
      }
      // the curve an outline follows from one of those places to the next
      var curves = {}, curve = function (S, a, b) {
        if (!S.s.o) { var ck = 'c' + S.end; return curves[ck] || (curves[ck] = w.add("CIRCLE(''," + w.place([x, 0, 0], [1, 0, 0], [0, 0, 1]) + ',' + num(S.R) + ')')); }
        var m = (a + b) / 2, j;
        for (j = 0; j < S.b.length - 1; j++) { var u = m; while (u < S.b[j]) u += TAU; while (u >= S.b[j] + TAU) u -= TAU; if (u < S.b[j + 1]) break; }
        var key = S.end + ':' + j;
        if (S.s.thr) { var te = S.s.ends[S.end][j]; return curves[key] || (curves[key] = threadCurve(w, S.s, te.ln, te.a, te.b)); }
        var g = S.s.grid[j];
        return curves[key] || (curves[key] = curveOf(w, g[S.end ? g.length - 1 : 0]));
      };
      for (k = 0; k < n; k++) {
        var a = br[k], b = k < n - 1 ? br[k + 1] : br[0] + TAU, k1 = (k + 1) % n, same = false;
        if (A && B) { same = out.VA[k] === out.VB[k] && out.VA[k1] === out.VB[k1]; for (var q = 1; q < 8 && same; q++) same = Math.abs(D(a + (b - a) * q / 8)) < SAME; }
        out.same.push(same);
        out.EA.push(A ? w.edge(out.VA[k], out.VA[k1], curve(same && !B.s.o ? B : A, a, b)) : null);
        out.EB.push(same ? out.EA[k] : B ? w.edge(out.VB[k], out.VB[k1], curve(B, a, b)) : null);
      }
      // the flat shoulders where they differ (or the flat end of the part)
      var flat = function (plus) { return w.plane([x, 0, 0], [plus ? 1 : -1, 0, 0]); };
      var fwd = function (E, ks) { return ks.map(function (k) { return [E[k], true]; }); }, bwd = function (E, ks) { return ks.slice().reverse().map(function (k) { return [E[k], false]; }); };
      var all = br.map(function (_, k) { return k; });
      if (!B) faces.push(w.face(flat(true), [fwd(out.EA, all)]));
      else if (!A) faces.push(w.face(flat(false), [bwd(out.EB, all)]));
      else {
        var first = all.filter(function (k) { return out.VA[k] === out.VB[k]; })[0];
        if (first === undefined) { var o = D(br[0]) > 0; faces.push(w.face(flat(o), o ? [fwd(out.EA, all), bwd(out.EB, all)] : [bwd(out.EB, all), fwd(out.EA, all)])); }
        else {
          var run = [];
          for (var z = 0; z < n; z++) {
            k = (first + z) % n;
            if (!out.same[k]) run.push(k);
            if (run.length && out.VA[(k + 1) % n] === out.VB[(k + 1) % n]) {
              var ka = br[run[0]], kb = run[0] < n - 1 ? br[run[0] + 1] : br[0] + TAU, big = 0;
              for (var y = 1; y < 8; y++) { var dd = D(ka + (kb - ka) * y / 8); if (Math.abs(dd) > Math.abs(big)) big = dd; }
              faces.push(w.face(flat(big > 0), [big > 0 ? fwd(out.EA, run).concat(bwd(out.EB, run)) : bwd(out.EB, run).concat(fwd(out.EA, run))]));
              run = [];
            }
          }
        }
      }
      return out;
    }

    // ---- the faces between
    st.forEach(function (s, si) {
      var g0 = rings[si], g1 = rings[si + 1], n = s.n, long = [], j;
      var find = function (g, th) { th = ((th % TAU) + TAU) % TAU; for (var k = 0; k < g.br.length; k++) { var d = Math.abs(g.br[k] - th); if (Math.min(d, TAU - d) < 2e-7) return k; } throw new Error('an edge has no end'); };
      var vert = function (g, V, th) { return g.apex || g[V][find(g, th)]; };
      var row = function (g, E, a, b) {
        if (g.apex || b - a < 1e-7) return [];
        var k0 = find(g, a), k1 = find(g, b), out = [], k = k0;
        do { out.push(g[E][k]); k = (k + 1) % g.br.length; } while (k !== k1);
        return out;
      };
      if (s.thr) { threadFaces(w, s, g0, g1, vert, row, faces); return; }
      var last = s.b.length - 1;
      for (j = 0; j < n; j++) {
        var va = vert(g0, 'VB', s.b[0][j]), vb = vert(g1, 'VA', s.b[last][j]), cv;
        if (s.o) cv = curveOf(w, s.grid[j].map(function (r) { return r[0]; }));
        else {
          var th = s.b[0][j], P3 = s.c.map(function (q) { return on(q[0], q[1], th); });
          cv = s.curved ? w.add("B_SPLINE_CURVE_WITH_KNOTS('',3,(" + P3.map(function (q) { return w.pt(q); }).join() + '),.UNSPECIFIED.,.F.,.F.,(4,4),(0.,1.),.UNSPECIFIED.)') : w.line(P3[0], P3[3]);
        }
        long.push(w.edge(va, vb, cv));
      }
      var turned = null;
      if (!s.o) {
        var dr = s.R1 - s.R0, dx = s.x1 - s.x0;
        if (s.curved) turned = w.add("SURFACE_OF_REVOLUTION(''," + w.add("B_SPLINE_CURVE_WITH_KNOTS('',3,(" + s.c.map(function (q) { return w.pt(on(q[0], q[1], 0)); }).join() + '),.UNSPECIFIED.,.F.,.F.,(4,4),(0.,1.),.UNSPECIFIED.)') + ',' + w.add("AXIS1_PLACEMENT(''," + w.pt([0, 0, 0]) + ',' + w.dir([1, 0, 0]) + ')') + ')');
        else if (Math.abs(dr) < 1e-7) turned = w.add("CYLINDRICAL_SURFACE(''," + w.place([s.x0, 0, 0], [1, 0, 0], [0, 0, 1]) + ',' + num(s.R0) + ')');
        else { var up = dr > 0; turned = w.add("CONICAL_SURFACE(''," + w.place([up ? s.x1 : s.x0, 0, 0], [up ? 1 : -1, 0, 0], [0, 0, 1]) + ',' + num(Math.max(s.R0, s.R1)) + ',' + num(Math.atan(Math.abs(dr) / dx)) + ')'); }
      }
      for (j = 0; j < n; j++) {
        var lp = row(g0, 'EB', s.b[0][j], s.b[0][j + 1]).map(function (e) { return [e, true]; });
        lp.push([long[(j + 1) % n], true]);
        row(g1, 'EA', s.b[last][j], s.b[last][j + 1]).reverse().forEach(function (e) { lp.push([e, false]); });
        lp.push([long[j], false]);
        faces.push(w.face(turned || surfaceOf(w, s.grid[j]), [lp]));
      }
    });
    return { text: w.text([faces], true), faces: faces.length, closed: true };
  }

  // ---------------------------------------------------------------- a mesh
  // Triangles that lie flat together become one face. An open mesh can't be a solid: it's saved as
  // surfaces.
  var MAX_FACES = 40000;
  function mesh(tris, name) {
    var pts = [], ids = {}, T = [], i, k;
    for (i = 0; i + 8 < tris.length; i += 9) {
      var t = [];
      for (k = 0; k < 9; k += 3) {
        var p = [tris[i + k], tris[i + k + 1], tris[i + k + 2]], key = p.map(function (v) { return Math.round(v * 1e4); }).join();
        if (ids[key] === undefined) { ids[key] = pts.length; pts.push(p); }
        t.push(ids[key]);
      }
      if (t[0] === t[1] || t[1] === t[2] || t[0] === t[2]) continue;
      var c = cross(sub(pts[t[1]], pts[t[0]]), sub(pts[t[2]], pts[t[0]])), l = Math.hypot(c[0], c[1], c[2]);
      T.push({ v: t, n: l > 1e-10 ? [c[0] / l, c[1] / l, c[2] / l] : null, a: l / 2, f: -1 });
    }
    if (!T.length) throw new Error('there’s nothing in it');
    var E = {}, ek = function (a, b) { return a < b ? a + '_' + b : b + '_' + a; };
    T.forEach(function (t, i) { for (var k = 0; k < 3; k++) { var a = t.v[k], b = t.v[(k + 1) % 3], q = ek(a, b); (E[q] = E[q] || []).push([i, a]); } });
    var closed = Object.keys(E).every(function (q) { var u = E[q]; return u.length === 2 && u[0][1] !== u[1][1]; });
    // flat areas, grown from the biggest triangles
    var nf = 0, order = T.map(function (_, i) { return i; }).sort(function (a, b) { return T[b].a - T[a].a; }), group = [];
    order.forEach(function (s) {
      if (T[s].f >= 0) return;
      var id = nf++, n = T[s].n, o = pts[T[s].v[0]], q = [s], g = [];
      T[s].f = id;
      while (q.length) {
        var i = q.pop(), t = T[i]; g.push(i);
        if (!n) break;
        for (var k = 0; k < 3; k++) {
          var u = E[ek(t.v[k], t.v[(k + 1) % 3])];
          if (u.length !== 2) continue;
          var j = u[0][0] === i ? u[1][0] : u[0][0], y = T[j];
          if (y.f >= 0 || (y.n && dot(y.n, n) < 0.99999) || !y.v.every(function (v) { return Math.abs(dot(sub(pts[v], o), n)) < 1e-4; })) continue;
          y.f = id; q.push(j);
        }
      }
      group.push({ n: n, t: g });
    });
    if (nf > MAX_FACES) { var e = new Error('too many faces'); e.faces = nf; throw e; }
    var w = new Writer(name), V = {}, C = {}, faces = [], shellOf = [];
    var vert = function (v) { return V[v] || (V[v] = w.vertex(pts[v])); };
    var edge = function (a, b) { var q = ek(a, b), lo = Math.min(a, b), hi = Math.max(a, b); return [C[q] || (C[q] = w.edge(vert(lo), vert(hi), w.line(pts[lo], pts[hi]))), a === lo]; };
    group.forEach(function (g, id) {
      // its outline: the edges with something else on the other side, end to end
      var next = {}, loops = [], cnt = 0;
      if (!g.n) throw new Error('it has a triangle with no width');
      g.t.forEach(function (i) { for (var k = 0; k < 3; k++) { var a = T[i].v[k], b = T[i].v[(k + 1) % 3], u = E[ek(a, b)]; if (u.length === 2 && T[u[0][0]].f === T[u[1][0]].f) continue; (next[a] = next[a] || []).push(b); cnt++; } });
      while (cnt) {
        var a0 = Object.keys(next).filter(function (a) { return next[a].length; })[0], a = Number(a0), lp = [];
        do { var b = next[a] && next[a].pop(); if (b === undefined) throw new Error('its mesh doesn’t join up'); cnt--; lp.push([a, b]); a = b; } while (a !== Number(a0));
        loops.push(lp);
      }
      var area = function (lp) { var s = [0, 0, 0]; lp.forEach(function (e) { var c = cross(pts[e[0]], pts[e[1]]); s[0] += c[0]; s[1] += c[1]; s[2] += c[2]; }); return dot(s, g.n); };
      loops.sort(function (p, q) { return area(q) - area(p); });
      faces.push(w.face(w.plane(pts[loops[0][0][0]], g.n), loops.map(function (lp) { return lp.map(function (e) { return edge(e[0], e[1]); }); })));
    });
    // separate bodies
    var up = faces.map(function (_, i) { return i; }), root = function (i) { while (up[i] !== i) i = up[i] = up[up[i]]; return i; };
    Object.keys(E).forEach(function (q) { var u = E[q]; for (var k = 1; k < u.length; k++) up[root(T[u[0][0]].f)] = root(T[u[k][0]].f); });
    faces.forEach(function (f, i) { var r = root(i); (shellOf[r] = shellOf[r] || []).push(f); });
    return { text: w.text(shellOf.filter(Boolean), closed), faces: faces.length, closed: closed };
  }

  return { shape: shape, cutter: cutter, mesh: mesh, MAX_FACES: MAX_FACES };
});
