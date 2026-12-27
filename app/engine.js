/*
 * Ploughed-area engine: turns a stream of GPS fixes into worked area.
 *
 * land() is the ground actually covered, each spot counted once. Swaths are
 * painted on a 0.5 m grid, then gaps of a few metres between neighbouring passes
 * are closed, because phone GPS wanders by about that much and would otherwise
 * leave false stripes.
 *
 * Nobody types the implement width: it is read from the distance between
 * neighbouring passes. Until there are two passes, DEFAULT_WIDTH is assumed.
 */
(function (root) {
  "use strict";

  const CELL = 0.5; // metres
  const CHUNK = 64; // cells per chunk side
  const MAX_CELLS = 4e6; // above this a cluster is processed on a 1 m grid
  const MAX_ACCURACY = 20; // metres; worse fixes are dropped
  const MAX_SPEED = 6; // m/s (about 21 km/h): faster is road travel or a GPS jump
  const MAX_GAP_MS = 12000; // longer silence: the path in between is unknown
  const MIN_STEP = 3; // metres between recorded points
  const DEFAULT_WIDTH = 2.5; // metres, until the passes show the real one
  const MIN_WIDTH = 1.2;
  const MAX_WIDTH = 7; // passes further apart are taken as separate strips
  const HASH = 8; // metres; side of the squares used to look up nearby points

  function metresPerDegree(latDeg) {
    const f = (latDeg * Math.PI) / 180;
    return {
      lat: 111132.92 - 559.82 * Math.cos(2 * f) + 1.175 * Math.cos(4 * f),
      lon: 111412.84 * Math.cos(f) - 93.5 * Math.cos(3 * f),
    };
  }

  // Squared distance (in cells) from every cell to the nearest cell where src === target.
  function squaredDistance(src, target, w, h) {
    const INF = w + h;
    const g = new Int32Array(w * h);
    for (let x = 0; x < w; x++) {
      let d = INF;
      for (let y = 0, i = x; y < h; y++, i += w) {
        d = src[i] === target ? 0 : Math.min(INF, d + 1);
        g[i] = d;
      }
      d = INF;
      for (let y = h - 1, i = x + (h - 1) * w; y >= 0; y--, i -= w) {
        d = Math.min(g[i], d + 1);
        g[i] = d;
      }
    }
    const row = new Float64Array(w);
    const v = new Int32Array(w);
    const z = new Float64Array(w + 1);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) row[x] = g[o + x] * g[o + x];
      let k = 0;
      v[0] = 0;
      z[0] = -Infinity;
      z[1] = Infinity;
      for (let q = 1; q < w; q++) {
        let s = (row[q] + q * q - row[v[k]] - v[k] * v[k]) / (2 * (q - v[k]));
        while (s <= z[k]) {
          k--;
          s = (row[q] + q * q - row[v[k]] - v[k] * v[k]) / (2 * (q - v[k]));
        }
        k++;
        v[k] = q;
        z[k] = s;
        z[k + 1] = Infinity;
      }
      k = 0;
      for (let q = 0; q < w; q++) {
        while (z[k + 1] < q) k++;
        g[o + q] = (q - v[k]) * (q - v[k]) + row[v[k]];
      }
    }
    return g;
  }

  class PlowTracker {
    constructor(width = DEFAULT_WIDTH) {
      this.width = width;
      this.near = new Map(); // square -> recorded points in it
      this.points = [];
      this.origin = null; // {lat, lon}
      this.lines = []; // [[ [x, y], ... ], ...] in metres from origin
      this.distance = 0;
      this.gaps = 0; // times the GPS went silent while working
      this.speed = 0;
      this.position = null;
      this.chunks = new Map();
      this.breakLine();
    }

    /** Implement lifted, paused or signal lost: the next fix starts a new line. */
    breakLine() {
      if (this.anchor && this.position && this.line) {
        const d = Math.hypot(this.position.x - this.anchor.x, this.position.y - this.anchor.y);
        if (d > 1 && d < MIN_STEP * 2) this._push(this.position.x, this.position.y);
      }
      this.anchor = null;
      this.line = null;
      this.lastFix = null;
      this.fastCount = 0;
      this.speed = 0;
    }

    project(lat, lon) {
      const m = metresPerDegree(this.origin.lat);
      return { x: (lon - this.origin.lon) * m.lon, y: (lat - this.origin.lat) * m.lat };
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
      if (!this.anchor) {
        this._start(p, fix.time);
        return "start";
      }

      const d = Math.hypot(p.x - this.anchor.x, p.y - this.anchor.y);
      const dt = Math.max(0.2, (fix.time - this.anchor.time) / 1000);
      const reported = typeof fix.speed === "number" && fix.speed >= 0 ? fix.speed : null;

      if ((d > MIN_STEP * 2 && d / dt > MAX_SPEED) || (reported !== null && reported > MAX_SPEED)) {
        // One wild fix is ignored; several in a row mean the machine really moved there.
        this.lastFix = fix.time;
        if (++this.fastCount >= 3) {
          this.position = null;
          this.breakLine();
          this._start(p, fix.time);
        }
        this.speed = reported !== null ? reported : d / dt;
        return "fast";
      }
      this.fastCount = 0;
      this.lastFix = fix.time;

      // Standing still: GPS keeps drifting, do not count the drift.
      const still = reported !== null ? reported < 0.3 : d / dt < 0.3;
      if (still && d < Math.max(MIN_STEP, fix.accuracy)) {
        this.speed = 0;
        return "still";
      }
      this.position = p;
      if (d < MIN_STEP) {
        if (reported !== null) this.speed = reported;
        return "near";
      }
      this.speed = reported !== null ? reported : d / dt;
      this._push(p.x, p.y);
      this.anchor.time = fix.time;
      return "moved";
    }

    _start(p, time) {
      this.anchor = { x: p.x, y: p.y, time };
      this.position = p;
      this.lastFix = time;
      this.line = null;
    }

    _push(x, y) {
      if (!this.line) {
        this.line = [[round(this.anchor.x), round(this.anchor.y)]];
        this.lines.push(this.line);
      }
      const a = this.line[this.line.length - 1];
      const b = [round(x), round(y)];
      if (this.line.length > 1) this._paint(a, a); // round the joint on bends
      this._paint(a, b);
      this.line.push(b);
      const step = Math.hypot(b[0] - a[0], b[1] - a[1]);
      this._remember(a, b, step);
      this.distance += step;
      this.anchor.x = x;
      this.anchor.y = y;
    }

    // Marks cells whose centre is inside the swath a-b (or the disc at a, when a === b).
    _paint(a, b) {
      const r = this.width / 2;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      const x0 = Math.floor((Math.min(a[0], b[0]) - r) / CELL);
      const x1 = Math.floor((Math.max(a[0], b[0]) + r) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - r) / CELL);
      const y1 = Math.floor((Math.max(a[1], b[1]) + r) / CELL);
      for (let cy = y0; cy <= y1; cy++) {
        const py = (cy + 0.5) * CELL - a[1];
        for (let cx = x0; cx <= x1; cx++) {
          const px = (cx + 0.5) * CELL - a[0];
          if (len === 0) {
            if (px * px + py * py >= r * r) continue;
          } else {
            const along = (px * dx + py * dy) / len;
            const side = (px * dy - py * dx) / len;
            // Half-open, so a cell centre exactly on both edges is not counted twice.
            if (along < 0 || along > len || side >= r - 1e-9 || side < -r - 1e-9) continue;
          }
          const kx = Math.floor(cx / CHUNK);
          const ky = Math.floor(cy / CHUNK);
          const key = kx + "," + ky;
          let chunk = this.chunks.get(key);
          if (!chunk) {
            chunk = { kx, ky, cells: new Uint8Array(CHUNK * CHUNK) };
            this.chunks.set(key, chunk);
          }
          chunk.cells[(cy - ky * CHUNK) * CHUNK + (cx - kx * CHUNK)] = 1;
        }
      }
    }

    // Middle of each step with its direction, for finding the pass next to it.
    _remember(a, b, step) {
      if (step < 0.5) return;
      const p = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, ux: (b[0] - a[0]) / step, uy: (b[1] - a[1]) / step, at: this.distance, half: step / 2 };
      this.points.push(p);
      const key = Math.floor(p.x / HASH) + "," + Math.floor(p.y / HASH);
      const square = this.near.get(key);
      if (square) square.push(p);
      else this.near.set(key, [p]);
    }

    /** Median sideways distance to the nearest parallel pass, or null if too few passes. */
    _measureWidth() {
      const every = Math.max(1, Math.floor(this.points.length / 500));
      const found = [];
      for (let i = 0; i < this.points.length; i += every) {
        const p = this.points[i];
        const kx = Math.floor(p.x / HASH), ky = Math.floor(p.y / HASH);
        let left = Infinity, right = Infinity;
        for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
          for (const q of this.near.get(kx + ox + "," + (ky + oy)) || []) {
            if (Math.abs(q.at - p.at) < 20 || Math.abs(p.ux * q.ux + p.uy * q.uy) < 0.94) continue;
            const dx = q.x - p.x, dy = q.y - p.y;
            if (Math.abs(dx * p.ux + dy * p.uy) > p.half + q.half) continue;
            const side = dx * p.uy - dy * p.ux;
            if (side > 0.6) right = Math.min(right, side);
            else if (side < -0.6) left = Math.min(left, -side);
          }
        }
        if (left <= MAX_WIDTH) found.push(left);
        if (right <= MAX_WIDTH) found.push(right);
      }
      if (found.length < 12) return null;
      found.sort((a, b) => a - b);
      return Math.max(MIN_WIDTH, found[Math.floor(found.length / 2)]);
    }

    _updateWidth() {
      const width = this._measureWidth();
      if (width === null || Math.abs(width - this.width) < 0.2) return;
      this.width = Math.round(width * 10) / 10;
      this.chunks.clear();
      for (const line of this.lines) {
        for (let i = 1; i < line.length; i++) {
          if (i > 1) this._paint(line[i - 1], line[i - 1]);
          this._paint(line[i - 1], line[i]);
        }
      }
    }

    landArea() {
      return this.land().area;
    }

    /**
     * {area, rings, inside}: rings are [[lat, lon], ...], holes included (even-odd
     * fill); inside is the whole area within the outer edges, holes counted too.
     */
    land() {
      this._updateWidth();
      const radius = Math.min(3, Math.max(2, this.width * 0.75));
      const seen = new Set();
      let area = 0, inside = 0;
      const rings = [];
      for (const [key, first] of this.chunks) {
        if (seen.has(key)) continue;
        seen.add(key);
        const group = [first];
        for (let i = 0; i < group.length; i++) {
          for (let ox = -1; ox <= 1; ox++) {
            for (let oy = -1; oy <= 1; oy++) {
              const k = group[i].kx + ox + "," + (group[i].ky + oy);
              if (!seen.has(k) && this.chunks.has(k)) {
                seen.add(k);
                group.push(this.chunks.get(k));
              }
            }
          }
        }
        const part = closeGroup(group, radius);
        area += part.area;
        inside += part.inside;
        for (const ring of part.rings) rings.push(ring.map((p) => this.unproject(p[0], p[1])));
      }
      return { area, rings, inside };
    }

    toJSON() {
      return { width: this.width, origin: this.origin, lines: this.lines, gaps: this.gaps };
    }

    static fromJSON(data) {
      const t = new PlowTracker(data.width);
      t.origin = data.origin;
      t.gaps = data.gaps || 0;
      for (const line of data.lines) {
        t.anchor = { x: line[0][0], y: line[0][1], time: 0 };
        t.line = null;
        for (let i = 1; i < line.length; i++) t._push(line[i][0], line[i][1]);
      }
      t.position = null;
      t.breakLine();
      return t;
    }
  }

  function round(v) {
    return Math.round(v * 10) / 10;
  }

  // Walks the edges of the filled cells, keeping filled ground on the left.
  function traceRings(filled, w, h) {
    const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
    const out = new Map(); // corner -> bit mask of directions leaving it
    const W = w + 1;
    const add = (corner, dir) => out.set(corner, (out.get(corner) || 0) | (1 << dir));
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (!filled(i)) continue;
        if (!filled(i - w)) add(y * W + x, 0);
        if (!filled(i + 1)) add(y * W + x + 1, 1);
        if (!filled(i + w)) add((y + 1) * W + x + 1, 2);
        if (!filled(i - 1)) add((y + 1) * W + x, 3);
      }
    }
    const rings = [];
    for (const start of out.keys()) {
      while (out.get(start)) {
        const ring = [];
        let corner = start, dir = -1;
        do {
          const mask = out.get(corner);
          let next = -1;
          // Left turn first, so cells touching only at a corner stay separate.
          for (const turn of dir < 0 ? [0, 1, 2, 3] : [1, 0, 3]) {
            const d = dir < 0 ? turn : (dir + turn) % 4;
            if (mask & (1 << d)) { next = d; break; }
          }
          out.set(corner, mask & ~(1 << next));
          if (next !== dir) ring.push([corner % W, Math.floor(corner / W)]);
          dir = next;
          corner += DX[dir] + DY[dir] * W;
        } while (corner !== start);
        rings.push(ring);
      }
    }
    return rings;
  }

  // Douglas-Peucker on a closed ring: turns the cell staircase into straight sides.
  function simplifyRing(ring, tolerance) {
    let far = 0, best = -1;
    ring.forEach((p, i) => {
      const d = Math.hypot(p[0] - ring[0][0], p[1] - ring[0][1]);
      if (d > best) { best = d; far = i; }
    });
    const pts = [...ring, ring[0]];
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[far] = 1;
    const stack = [[0, far], [far, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      const dx = pts[b][0] - pts[a][0], dy = pts[b][1] - pts[a][1];
      const len = Math.hypot(dx, dy) || 1e-9;
      let max = tolerance, at = -1;
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs((pts[i][0] - pts[a][0]) * dy - (pts[i][1] - pts[a][1]) * dx) / len;
        if (d > max) { max = d; at = i; }
      }
      if (at > 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
    }
    return pts.slice(0, -1).filter((_, i) => keep[i]);
  }

  function closeGroup(group, radius) {
    let kx0 = Infinity, ky0 = Infinity, kx1 = -Infinity, ky1 = -Infinity;
    for (const c of group) {
      kx0 = Math.min(kx0, c.kx);
      kx1 = Math.max(kx1, c.kx);
      ky0 = Math.min(ky0, c.ky);
      ky1 = Math.max(ky1, c.ky);
    }
    const fullW = (kx1 - kx0 + 1) * CHUNK;
    const fullH = (ky1 - ky0 + 1) * CHUNK;
    const step = fullW * fullH > MAX_CELLS ? 2 : 1;
    const cell = CELL * step;
    const pad = Math.ceil(radius / cell) + 2;
    const w = fullW / step + pad * 2;
    const h = fullH / step + pad * 2;
    const grid = new Uint8Array(w * h);
    for (const c of group) {
      const bx = ((c.kx - kx0) * CHUNK) / step + pad;
      const by = ((c.ky - ky0) * CHUNK) / step + pad;
      for (let y = 0; y < CHUNK; y += step) {
        for (let x = 0; x < CHUNK; x += step) {
          if (c.cells[y * CHUNK + x]) grid[(by + y / step) * w + bx + x / step] = 1;
        }
      }
    }
    const r2 = (radius / cell) * (radius / cell);
    const near = squaredDistance(grid, 1, w, h);
    for (let i = 0; i < grid.length; i++) grid[i] = near[i] <= r2 ? 1 : 0;
    const inside = squaredDistance(grid, 0, w, h);
    let n = 0;
    for (let i = 0; i < grid.length; i++) if (inside[i] > r2) n++;
    let hollow = 0;
    const rings = traceRings((i) => inside[i] > r2, w, h)
      .map((ring) => simplifyRing(ring, 0.9))
      .filter((ring) => ring.length > 2)
      .map((ring) => ring.map((p) => [(p[0] - pad) * cell + kx0 * CHUNK * CELL, (p[1] - pad) * cell + ky0 * CHUNK * CELL]));
    for (const ring of rings) {
      let twice = 0;
      ring.forEach((p, i) => { const q = ring[(i + 1) % ring.length]; twice += p[0] * q[1] - q[0] * p[1]; });
      if (twice < 0) hollow -= twice / 2; // holes run the other way round
    }
    const area = n * cell * cell;
    return { area, rings, inside: area + hollow };
  }

  root.PlowTracker = PlowTracker;
  if (typeof module !== "undefined" && module.exports) module.exports = { PlowTracker, metresPerDegree };
})(typeof self !== "undefined" ? self : globalThis);
