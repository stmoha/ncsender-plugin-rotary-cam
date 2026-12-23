/*
 * Rotary CAM: the part as a STEP file, to carry on with in a CAD program.
 * Copyright (C) 2026 the Rotary CAM authors. GPL-3.0-or-later.
 *
 * shape(core, pts, secs, name): a shape drawn here, as a solid with real surfaces: cylinders,
 *   cones, flats, turned curves, and smooth (B-spline) surfaces for flutes, twists and the like.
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
    pt: function (p) { return this.add("CARTESIAN_POINT('',(" + p.map(num).join() + '))'); },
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
      var at = this.place([0, 0, 0], [0, 0, 1], [1, 0, 0]), body;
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

  function shape(core, pts, secs, name) {
    var P = core.shapeFix(pts), len = P[P.length - 1].x, fix = core.secEnds(core.secFix(secs, len), len, core.polyAt(core.shapePoly(P)));
    var w = new Writer(name), faces = [], cuts = [], st = [], i;
    fix.forEach(function (o) {
      var x1 = o.x1 === null ? len : o.x1, f = o.ends && o.ends !== 'ease' ? 0 : Math.min(o.fade || 0, (x1 - o.x0) / 2);
      cuts.push(o.x0, x1);
      if (o.ends === 'round') { if (o.x0 > 1e-6) cuts.push(o.x0 + o.el[0]); if (x1 < len - 1e-6) cuts.push(x1 - o.el[1]); }
      else if (f > 1e-6) cuts.push(o.x0 + f, x1 - f);
    });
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
      return { s: s, end: end, x: x, R: R, b: b, r: function (th) { return radius(s, x, R, th); }, none: R < 1e-6 };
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
        var key = S.end + ':' + j, g = S.s.grid[j];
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
      var row = function (g, E, a, b) {
        if (g.apex || b - a < 1e-7) return [];
        var k0 = find(g, a), k1 = find(g, b), out = [], k = k0;
        do { out.push(g[E][k]); k = (k + 1) % g.br.length; } while (k !== k1);
        return out;
      };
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

  return { shape: shape, mesh: mesh, MAX_FACES: MAX_FACES };
});
