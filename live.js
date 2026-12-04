/* live.js — the live viewfinder guide. While the camera is open, the app finds the piece and the white paper in the
   frame and outlines them, then says when both are in well enough to take the photo.

   - The piece: the same U²-Net-p model as the cut-out (cutout.js) runs on a small copy of the frame whenever the last
     run has finished (about once a second on a phone). Its mask is thresholded, the paper is taken out of it, and the
     biggest piece left is traced into an outline.
   - The paper: no model needed. A bright, near-colourless patch that is roughly a rectangle, found on a tiny copy of
     the frame several times a second.
   - The verdict: piece found, not cut off at an edge, big enough, paper found, and the outline steady between two
     model runs. Until then, a short line says what to change.

   Pure functions on {data, width, height} (RGBA, like ImageData) and plain arrays, so node tests run them as-is.
   Coordinates out are 0-1 of the 3:4 frame. */
(function (root) {
  "use strict";
  const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  /* 4-connected components of a 0/1 grid. Returns {lab (Int32Array), sizes[], boxes[]} (index 0 unused). */
  function components(on, W, H) {
    const lab = new Int32Array(W * H), sizes = [0], boxes = [null], stack = [];
    let n = 0;
    for (let s = 0; s < W * H; s++) {
      if (!on[s] || lab[s]) continue;
      n++; let size = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
      lab[s] = n; stack.push(s);
      while (stack.length) {
        const i = stack.pop(), x = i % W, y = (i - x) / W; size++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && on[i - 1] && !lab[i - 1]) { lab[i - 1] = n; stack.push(i - 1); }
        if (x < W - 1 && on[i + 1] && !lab[i + 1]) { lab[i + 1] = n; stack.push(i + 1); }
        if (y > 0 && on[i - W] && !lab[i - W]) { lab[i - W] = n; stack.push(i - W); }
        if (y < H - 1 && on[i + W] && !lab[i + W]) { lab[i + W] = n; stack.push(i + W); }
      }
      sizes.push(size); boxes.push([x0, y0, x1, y1]);
    }
    return { lab, sizes, boxes };
  }

  const shoelace = q => Math.abs(q.reduce((a, p, i) => { const r = q[(i + 1) % q.length]; return a + p[0] * r[1] - r[0] * p[1]; }, 0)) / 2;

  /* Corners of a blob: the extremes along the two diagonals (works for a sheet that's square-on or tilted a little). */
  function quadOf(lab, id, W, H) {
    let tl = null, br = null, tr = null, bl = null;
    for (let i = 0; i < W * H; i++) {
      if (lab[i] !== id) continue;
      const x = i % W, y = (i - x) / W, s = x + y, d = x - y;
      if (!tl || s < tl[2]) tl = [x, y, s]; if (!br || s > br[2]) br = [x, y, s];
      if (!tr || d > tr[2]) tr = [x, y, d]; if (!bl || d < bl[2]) bl = [x, y, d];
    }
    return [tl, tr, br, bl].map(p => [p[0] + 0.5, p[1] + 0.5]);
  }

  /* Find white paper in a small frame. `mask` (optional) is the piece mask on the same grid (0/1): a bright blob that is
     most of the piece is the piece itself (a white tee), not paper. Returns null or
     {quad: [[x,y]x4] in 0-1, area: fraction of the frame, rect: {x,y,w,h} inner box to read the colour from}. */
  function findPaper(img, mask) {
    const { width: W, height: H, data } = img, N = W * H, L = new Float32Array(N), neutral = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2], hi = Math.max(r, g, b), lo = Math.min(r, g, b);
      L[i] = luma(r, g, b); neutral[i] = hi > 0 && (hi - lo) / hi < 0.2 ? 1 : 0;
    }
    const sorted = Array.from(L).sort((a, b) => a - b), med = sorted[N >> 1], p99 = sorted[Math.floor(N * 0.99)];
    let maskArea = 0; if (mask) for (let i = 0; i < N; i++) maskArea += mask[i];
    // Paper is the brightest thing, but a light bed sheet can be only ~10% darker: at a loose threshold the two merge
    // into one big blob. So try a few thresholds, tightest first, and keep the most paper-like blob any of them gives.
    let best = null;
    for (const k of [0.94, 0.9, 0.86, 0.8]) {
      const thr = Math.max(105, p99 * k, med * 1.06), on = new Uint8Array(N);
      for (let i = 0; i < N; i++) if (L[i] >= thr && neutral[i]) on[i] = 1;
      const C = components(on, W, H);
      for (let id = 1; id < C.sizes.length; id++) {
        const size = C.sizes[id], area = size / N;
        if (area < 0.006 || area > 0.3) continue;
        const q = quadOf(C.lab, id, W, H), [x0, y0, x1, y1] = C.boxes[id];
        const fill = Math.max(size / Math.max(1, shoelace(q)), size / ((x1 - x0 + 1) * (y1 - y0 + 1)));
        if (fill < 0.72) continue;                            // not a rectangle: a white garment, a lamp, a reflection
        if (mask && maskArea) {                               // most of the piece is this blob: it's the piece
          let inMask = 0; for (let i = 0; i < N; i++) if (C.lab[i] === id && mask[i]) inMask++;
          if (inMask > maskArea * 0.5) continue;
        }
        const score = size * fill * fill;
        if (!best || score > best.score) best = { id, lab: C.lab, score, q, box: C.boxes[id], area, fill };
      }
    }
    if (!best) return null;
    // where to read the colour: a square in the middle of the paper's own pixels, well clear of its edges, like a tap
    // on the paper but bigger. (Reading the middle of its bounding box picked up bed sheet when the paper was tilted.)
    let cx = 0, cy = 0, n = 0;
    for (let i = 0; i < N; i++) if (best.lab[i] === best.id) { const x = i % W; cx += x; cy += (i - x) / W; n++; }
    cx = cx / n + 0.5; cy = cy / n + 0.5;
    const half = Math.max(1, Math.sqrt(n) * 0.3);
    return {
      quad: best.q.map(([x, y]) => [x / W, y / H]), area: best.area, fill: best.fill,
      rect: { x: (cx - half) / W, y: (cy - half) / H, w: 2 * half / W, h: 2 * half / H },
      grid: { lab: best.lab, id: best.id, W, H },
    };
  }

  const inQuad = (q, x, y) => {   // convex, any winding
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
      if (c !== 0) { const s = c > 0 ? 1 : -1; if (sign && s !== sign) return false; sign = s; }
    }
    return true;
  };
  const grow = (q, k) => { const cx = q.reduce((a, p) => a + p[0], 0) / 4, cy = q.reduce((a, p) => a + p[1], 0) / 4; return q.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]); };

  /* Model mask (S*S, 0..1, the 3:4 frame stretched square) -> the piece on a W x H grid, paper taken out.
     Returns null or {grid (0/1), W, H, area, box: [x0,y0,x1,y1] in 0-1, edges: how many frame edges it touches}. */
  function piece(m, S, W, H, paper) {
    const on = new Uint8Array(W * H), pq = paper ? grow(paper.quad, 1.15) : null;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const v = m[Math.min(S - 1, Math.floor((y + 0.5) * S / H)) * S + Math.min(S - 1, Math.floor((x + 0.5) * S / W))];
      if (v < 0.5) continue;
      if (pq && inQuad(pq, (x + 0.5) / W, (y + 0.5) / H)) continue;
      on[y * W + x] = 1;
    }
    const C = components(on, W, H);
    let id = 0; for (let k = 1; k < C.sizes.length; k++) if (!id || C.sizes[k] > C.sizes[id]) id = k;
    if (!id || C.sizes[id] / (W * H) < 0.02) return null;
    const grid = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) grid[i] = C.lab[i] === id ? 1 : 0;
    const [x0, y0, x1, y1] = C.boxes[id];
    const edges = (x0 <= 0) + (y0 <= 0) + (x1 >= W - 1) + (y1 >= H - 1);
    return { grid, W, H, area: C.sizes[id] / (W * H), box: [x0 / W, y0 / H, (x1 + 1) / W, (y1 + 1) / H], edges };
  }

  /* Outer boundary of the one blob in a 0/1 grid (Moore-neighbour tracing), as points in 0-1. */
  function trace(grid, W, H) {
    let s = -1; for (let i = 0; i < W * H; i++) if (grid[i]) { s = i; break; }
    if (s < 0) return [];
    const D = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
    const at = (x, y) => x >= 0 && y >= 0 && x < W && y < H && grid[y * W + x];
    const sx = s % W, sy = (s - sx) / W, pts = [[sx, sy]];
    let x = sx, y = sy, b = 4, first = null;
    for (let guard = 0; guard < 4 * W * H; guard++) {
      let moved = false;
      for (let k = 1; k <= 8; k++) {
        const d = (b + k) % 8, nx = x + D[d][0], ny = y + D[d][1];
        if (!at(nx, ny)) continue;
        const pd = (b + k - 1) % 8, bx = x + D[pd][0], by = y + D[pd][1];   // last empty cell checked becomes the backtrack
        b = D.findIndex(v => v[0] === bx - nx && v[1] === by - ny);
        if (x === sx && y === sy) { if (first && first[0] === nx && first[1] === ny) return pts.slice(0, -1).map(([u, v]) => [(u + 0.5) / W, (v + 0.5) / H]); if (!first) first = [nx, ny]; }
        x = nx; y = ny; pts.push([x, y]); moved = true; break;
      }
      if (!moved) break;   // a single cell
    }
    return pts.map(([u, v]) => [(u + 0.5) / W, (v + 0.5) / H]);
  }

  /* Ramer-Douglas-Peucker on a closed loop, then Chaikin smoothing: a clean outline from a pixel staircase. */
  function simplify(pts, eps) {
    if (pts.length < 4) return pts.slice();
    // split the loop at the point farthest from the start, so both halves are open curves
    let far = 0, fd = 0; for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]); if (d > fd) { fd = d; far = i; } }
    const loop = pts.concat([pts[0]]), keep = [];
    const go = (a, z) => {
      let dm = 0, im = -1; const [x1, y1] = loop[a], [x2, y2] = loop[z], dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1e-9;
      for (let i = a + 1; i < z; i++) { const d = Math.abs(dy * loop[i][0] - dx * loop[i][1] + x2 * y1 - y2 * x1) / len; if (d > dm) { dm = d; im = i; } }
      if (dm > eps) { go(a, im); keep.push(im); go(im, z); }
    };
    keep.push(0); go(0, far); keep.push(far); go(far, pts.length);
    return keep.map(i => loop[i]);
  }
  function smooth(pts, rounds = 2) {
    let p = pts;
    for (let r = 0; r < rounds && p.length > 2; r++) {
      const q = [];
      for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; q.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]); }
      p = q;
    }
    return p;
  }
  /* points in 0-1 -> SVG path in the 300x400 overlay */
  const pathOf = pts => pts.length < 3 ? "" : "M" + pts.map(([x, y]) => `${(x * 300).toFixed(1)} ${(y * 400).toFixed(1)}`).join(" L") + " Z";
  function outline(p) { return p ? pathOf(smooth(simplify(trace(p.grid, p.W, p.H), 0.9 / Math.max(p.W, p.H)), 1)) : ""; }

  const iou = (a, b) => {
    const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    const u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - ix * iy;
    return u > 0 ? ix * iy / u : 0;
  };

  /* Is the shot ready? `prev` is the piece from the model run before, to know the phone is steady. */
  function verdict(pc, paper, prev) {
    if (!pc) return { ready: false, say: "Point the camera at the piece, laid flat." };
    if (pc.edges >= 1) return { ready: false, say: "Move back a little. Part of the piece is cut off at the edge." };
    if (pc.area < 0.14) return { ready: false, say: "Move closer so the piece fills more of the frame." };
    if (!paper) return { ready: false, say: "Add something plain white beside it, like printer paper, a receipt or a napkin. It keeps the colours true." };
    if (paper.area < 0.012) return { ready: false, say: "The white is too small to read. Move it closer to the piece." };
    if (prev && iou(pc.box, prev.box) < 0.85) return { ready: false, say: "Hold still…" };
    if (!prev) return { ready: false, say: "Hold still…" };
    return { ready: true, say: "Ready. Take the photo." };
  }

  /* Where to crop a shot: the piece's box plus a little room, kept inside the frame. */
  function cropOf(pc, pad = 0.05) {
    const [x0, y0, x1, y1] = pc.box, w = x1 - x0, h = y1 - y0, p = Math.max(w, h) * pad;
    const a = Math.max(0, x0 - p), b = Math.max(0, y0 - p), c = Math.min(1, x1 + p), d = Math.min(1, y1 + p);
    return { x: a, y: b, w: c - a, h: d - b };
  }

  /* The piece's average colour on the small grid (for telling a new piece from the one just shot). */
  function sigOf(img, pc) {
    if (!img || !pc || img.width !== pc.W || img.height !== pc.H) return null;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < pc.W * pc.H; i++) if (pc.grid[i]) { r += img.data[i * 4]; g += img.data[i * 4 + 1]; b += img.data[i * 4 + 2]; n++; }
    return n ? [r / n, g / n, b / n] : null;
  }

  /* "Add a bunch" auto-shutter. Called on every draw with the verdict; fires once the shot has been ready and steady
     for `hold` ms. After a shot it waits for the next piece: the frame goes empty, or what's there has a different
     shape or colour. `run` counts the model's runs: the piece outline only changes when the model has looked again,
     so after re-arming it waits for two fresh looks (a stale outline of the piece just taken away must not fire).
     `s` is the caller's state object ({} to start). Returns {fire, progress 0-1, waiting}. */
  function autoShutter(s, v, pc, sig, now, run = 0, hold = 900) {
    if (s.armed === undefined) { s.armed = true; s.armRun = -2; }
    if (!s.armed) {
      const L = s.last, moved = !pc || !L || iou(pc.box, L.box) < 0.7 || (sig && L.sig && Math.hypot(sig[0] - L.sig[0], sig[1] - L.sig[1], sig[2] - L.sig[2]) > 36);
      if (moved) { s.armed = true; s.since = 0; s.armRun = run; }
      else return { fire: false, progress: 0, waiting: true };
    }
    if (!v.ready || !pc || run < (s.armRun || 0) + 2) { s.since = 0; return { fire: false, progress: 0 }; }
    if (!s.since) s.since = now;
    const progress = Math.min(1, (now - s.since) / hold);
    if (progress < 1) return { fire: false, progress };
    shotTaken(s, pc, sig);
    return { fire: true, progress: 1 };
  }
  /* A shot was taken (by the auto-shutter or by hand): wait for the next piece before firing again. */
  function shotTaken(s, pc, sig) { s.armed = false; s.since = 0; s.last = pc ? { box: pc.box, sig } : null; }

  const api = { components, findPaper, piece, trace, simplify, smooth, pathOf, outline, verdict, cropOf, iou, inQuad, sigOf, autoShutter, shotTaken };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.RailLive = api;
})(typeof self !== "undefined" ? self : this);
