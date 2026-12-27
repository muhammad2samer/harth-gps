/*
 * Boundary engine: turns a stream of GPS fixes into one plot outline and its area.
 *
 * The machine drives along the edge of the plot; its path is the outline. The
 * result is the outer edge of everything the path encloses, so driving past the
 * starting point, a second lap, or work inside the plot does not change the area.
 */
(function (root) {
  "use strict";

  const MAX_ACCURACY = 20; // metres; worse fixes are dropped
  const MAX_SPEED = 14; // m/s (about 50 km/h): faster is a GPS jump
  const MAX_GAP_MS = 12000; // a longer silence is reported; the path is joined straight
  const MIN_STEP = 3; // metres between recorded points
  const CLOSE = 8; // metres: coming back this near to the path closes the outline
  const MIN_LAP = 40; // metres of driving before it can close
  const MIN_LOOP = 100; // m2
  // 4*pi*area / length^2 of a loop. Rows driven side by side score far lower than a plot.
  const MIN_ROUND = 0.1;

  function metresPerDegree(latDeg) {
    const f = (latDeg * Math.PI) / 180;
    return {
      lat: 111132.92 - 559.82 * Math.cos(2 * f) + 1.175 * Math.cos(4 * f),
      lon: 111412.84 * Math.cos(f) - 93.5 * Math.cos(3 * f),
    };
  }

  const cross = (a, b) => a[0] * b[1] - b[0] * a[1];
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function ringArea(ring) {
    let twice = 0;
    for (let i = 0; i < ring.length; i++) twice += cross(ring[i], ring[(i + 1) % ring.length]);
    return Math.abs(twice) / 2;
  }

  /** The largest loop the path makes by coming back near itself: [i, j] or null. */
  function findLoop(pts) {
    const at = [0], sum = [0];
    for (let i = 1; i < pts.length; i++) {
      at.push(at[i - 1] + dist(pts[i - 1], pts[i]));
      sum.push(sum[i - 1] + cross(pts[i - 1], pts[i]));
    }
    const squares = new Map();
    const loops = [];
    let largest = 0;
    for (let j = 0; j < pts.length; j++) {
      const kx = Math.floor(pts[j][0] / CLOSE), ky = Math.floor(pts[j][1] / CLOSE);
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
        for (const i of squares.get(kx + ox + "," + (ky + oy)) || []) {
          if (at[j] - at[i] < MIN_LAP) continue;
          const gap = dist(pts[i], pts[j]);
          if (gap > CLOSE) continue;
          const area = Math.abs(sum[j] - sum[i] + cross(pts[j], pts[i])) / 2;
          const length = at[j] - at[i] + gap;
          if (area < MIN_LOOP || (4 * Math.PI * area) / (length * length) < MIN_ROUND) continue;
          largest = Math.max(largest, area);
          loops.push({ i, j, gap, area });
        }
      }
      const key = kx + "," + ky;
      if (squares.has(key)) squares.get(key).push(j);
      else squares.set(key, [j]);
    }
    // Among near-equal loops take the one that closes tightest.
    let best = null;
    for (const l of loops) if (l.area > largest * 0.97 && (!best || l.gap < best.gap)) best = l;
    return best && [best.i, best.j];
  }

  /** Outer edge of the area enclosed by the given segments [[a, b], ...] of points. */
  function outerEdge(points, segments) {
    // Shifts of under a centimetre: no two segments then overlap or touch exactly.
    const nodes = points.map((p, i) => [p[0] + 0.004 * Math.sin(i * 12.9898), p[1] + 0.004 * Math.sin(i * 78.233)]);
    const cuts = segments.map(([a, b]) => [[0, a], [1, b]]);
    const squares = new Map();
    const SIDE = 12;
    segments.forEach(([a, b], n) => {
      const p = nodes[a], q = nodes[b];
      const x0 = Math.floor(Math.min(p[0], q[0]) / SIDE), x1 = Math.floor(Math.max(p[0], q[0]) / SIDE);
      const y0 = Math.floor(Math.min(p[1], q[1]) / SIDE), y1 = Math.floor(Math.max(p[1], q[1]) / SIDE);
      const tested = new Set();
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        // Skip squares the segment does not come near (long straight joins).
        const cx = (x + 0.5) * SIDE - p[0], cy = (y + 0.5) * SIDE - p[1];
        const dx = q[0] - p[0], dy = q[1] - p[1];
        if (Math.abs(cx * dy - cy * dx) > Math.hypot(dx, dy) * SIDE) continue;
        const key = x + "," + y;
        const list = squares.get(key);
        if (!list) { squares.set(key, [n]); continue; }
        for (const m of list) {
          if (tested.has(m)) continue;
          tested.add(m);
          const [c, d] = segments[m];
          if (a === c || a === d || b === c || b === d) continue;
          const r = nodes[c], s = nodes[d];
          const ex = s[0] - r[0], ey = s[1] - r[1];
          const det = dx * ey - dy * ex;
          if (det === 0) continue;
          const t = ((r[0] - p[0]) * ey - (r[1] - p[1]) * ex) / det;
          const u = ((r[0] - p[0]) * dy - (r[1] - p[1]) * dx) / det;
          if (t <= 0 || t >= 1 || u <= 0 || u >= 1) continue;
          const id = nodes.push([p[0] + t * dx, p[1] + t * dy]) - 1;
          cuts[n].push([t, id]);
          cuts[m].push([u, id]);
        }
        list.push(n);
      }
    });
    const next = new Map(); // node -> neighbouring nodes
    const join = (a, b) => { if (next.has(a)) next.get(a).add(b); else next.set(a, new Set([b])); };
    let edges = 0;
    for (const cut of cuts) {
      cut.sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < cut.length; i++) {
        join(cut[i - 1][1], cut[i][1]);
        join(cut[i][1], cut[i - 1][1]);
        edges++;
      }
    }
    // Walk round the outside with the outside on the right, from the lowest point.
    let start = -1;
    for (const n of next.keys()) if (start < 0 || nodes[n][1] < nodes[start][1]) start = n;
    if (start < 0) return [];
    const angle = (a, b) => Math.atan2(nodes[b][1] - nodes[a][1], nodes[b][0] - nodes[a][0]);
    const turn = (from, back) => {
      let best = -1, least = Infinity;
      for (const n of next.get(from)) {
        let d = angle(from, n) - back;
        while (d <= 1e-12) d += 2 * Math.PI; // straight back is the last choice
        if (d < least) { least = d; best = n; }
      }
      return best;
    };
    const first = turn(start, -Math.PI / 2);
    const ring = [];
    let a = start, b = first;
    for (let i = 0; i <= edges * 2; i++) {
      // Going out and back along a loose end adds nothing: drop it.
      if (ring.length > 1 && ring[ring.length - 2] === b) ring.pop();
      else ring.push(a);
      const c = turn(b, angle(b, a));
      a = b;
      b = c;
      if (a === start && b === first) break;
    }
    while (ring.length > 2 && ring[1] === ring[ring.length - 1]) { ring.shift(); ring.pop(); }
    return ring.map((n) => nodes[n]);
  }

  class FieldTracker {
    constructor() {
      this.origin = null; // {lat, lon}
      this.points = []; // [[x, y], ...] in metres from origin
      this.distance = 0;
      this.gaps = 0; // times the GPS went silent while driving
      this.speed = 0;
      this.position = null;
      this.breakLine();
    }

    /** Paused or signal lost: the next fix is joined to the last one by a straight line. */
    breakLine() {
      this.lastFix = null;
      this.lastTime = null;
      this.fastCount = 0;
      this.speed = 0;
    }

    /** Adds the last few metres, too short for a recorded step of their own. */
    finish() {
      const last = this.points[this.points.length - 1];
      if (last && this.position && dist(last, this.position) > 0.5) this._push(this.position);
    }

    project(lat, lon) {
      const m = metresPerDegree(this.origin.lat);
      return [(lon - this.origin.lon) * m.lon, (lat - this.origin.lat) * m.lat];
    }

    unproject(x, y) {
      const m = metresPerDegree(this.origin.lat);
      return [this.origin.lat + y / m.lat, this.origin.lon + x / m.lon];
    }

    /** fix: {lat, lon, accuracy, speed|null, time(ms)}. Returns what was done with it. */
    addFix(fix) {
      if (!(fix.accuracy <= MAX_ACCURACY)) return "weak";
      if (!this.origin) this.origin = { lat: fix.lat, lon: fix.lon };
      const p = this.project(fix.lat, fix.lon);
      if (this.lastFix !== null && fix.time - this.lastFix > MAX_GAP_MS) {
        this.breakLine();
        this.gaps++;
      }
      const resumed = this.lastFix === null;
      this.lastFix = fix.time;
      const last = this.points[this.points.length - 1];
      if (!last) {
        this._push(p);
        this.lastTime = fix.time;
        return "start";
      }

      const d = dist(p, last);
      const dt = resumed ? Infinity : Math.max(0.2, (fix.time - this.lastTime) / 1000);
      const reported = typeof fix.speed === "number" && fix.speed >= 0 ? fix.speed : null;
      if (d > MIN_STEP * 2 && d / dt > MAX_SPEED) {
        // One wild fix is ignored; several in a row mean the machine really is there.
        if (++this.fastCount < 4) return "fast";
      }
      this.fastCount = 0;
      if (resumed) this.lastTime = fix.time;

      // Standing still: GPS keeps drifting, do not draw the drift.
      const still = !resumed && (reported !== null ? reported < 0.3 : d / dt < 0.3);
      if (still && d < Math.max(MIN_STEP, fix.accuracy)) {
        this.speed = 0;
        return "still";
      }
      this.position = p;
      if (reported !== null) this.speed = reported;
      if (d < MIN_STEP) return "near";
      if (reported === null) this.speed = d / dt;
      this._push(p);
      this.lastTime = fix.time;
      return "moved";
    }

    _push(p) {
      const q = [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100];
      const last = this.points[this.points.length - 1];
      if (last) this.distance += dist(last, q);
      this.points.push(q);
      this.position = q;
    }

    /**
     * {area, ring, closed}: ring is [[lat, lon], ...]. Until the path comes back near
     * itself, closed is false and the last point is joined straight to the first.
     */
    field() {
      const pts = this.points;
      if (pts.length < 3) return { area: 0, ring: [], closed: false };
      const segments = [];
      for (let i = 1; i < pts.length; i++) segments.push([i - 1, i]);
      const loop = findLoop(pts);
      const joint = loop || [0, pts.length - 1];
      if (joint[1] - joint[0] > 1) segments.push([joint[1], joint[0]]);
      const ring = outerEdge(pts, segments);
      return { area: ringArea(ring), ring: ring.map((p) => this.unproject(p[0], p[1])), closed: !!loop };
    }

    toJSON() {
      return { origin: this.origin, points: this.points, gaps: this.gaps };
    }

    static fromJSON(data) {
      const t = new FieldTracker();
      t.origin = data.origin;
      t.gaps = data.gaps || 0;
      // Version 1.1 and older kept the path in separate lines.
      for (const p of data.points || (data.lines || []).flat()) t._push(p);
      t.breakLine();
      return t;
    }
  }

  root.FieldTracker = FieldTracker;
  if (typeof module !== "undefined" && module.exports) module.exports = { FieldTracker, metresPerDegree };
})(typeof self !== "undefined" ? self : globalThis);
