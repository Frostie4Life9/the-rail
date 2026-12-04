/* photo.js — colour correction and framing for new closet photos. Pure functions on {data, width, height}
   (RGBA, like ImageData), so they run the same in the browser and in node tests.

   How the colour fix works: every camera shot has its own white balance (the phone decides per photo), so one
   reference photo can't fix a batch. Instead each shot carries its own reference — a corner of plain white paper in
   the box marked on the viewfinder. We read that patch, and scale R, G and B so the paper comes out neutral and
   bright, then roll highlights off softly so nothing clips. If there's no usable paper (too dark, too coloured, or
   not even), we fall back to a gentle gray-world nudge (±4%) and say the colour is approximate. The person can
   also tap anything white in the photo to use that as the reference instead.

   Paper caveat: bright office paper has optical brighteners and reads slightly blue under daylight, so it can
   push colours a touch warm. Small; the target below is a hair warm of pure white to offset it. */
(function (root) {
  "use strict";
  const TARGET = [241, 240, 237];          // what "white paper" should land on (slightly warm; offsets brighteners)
  const MAX_GAIN = 2.4, KNEE = 222;
  const TOE = [14, 80];                    // luma range over which the fix fades in: near-blacks keep their own value

  const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  /* Colour of a rectangle {x, y, w, h} in 0-1 coordinates (inset by `inset` on each side), plus how even it is.
     Paper often covers only part of the box (the rest is sheet or floor), so we read the brightest cluster in it:
     the pixels within 5% of the box's 95th-percentile brightness (a light bed sheet can be only ~10% darker than paper). `fill` is how much of the box that cluster covers.
     Mixing paper with a green sheet in a plain median is what tinted early photos. */
  function sample(img, rect, inset = 0.15) {
    const { width: W, height: H, data } = img;
    const x0 = Math.max(0, Math.floor((rect.x + rect.w * inset) * W)), x1 = Math.min(W, Math.ceil((rect.x + rect.w * (1 - inset)) * W));
    const y0 = Math.max(0, Math.floor((rect.y + rect.h * inset) * H)), y1 = Math.min(H, Math.ceil((rect.y + rect.h * (1 - inset)) * H));
    const n = Math.max(1, (x1 - x0) * (y1 - y0)), step = Math.max(1, Math.floor(Math.sqrt(n / 20000)));
    const px = [];
    for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
      const i = (y * W + x) * 4; px.push([data[i], data[i + 1], data[i + 2], luma(data[i], data[i + 1], data[i + 2])]);
    }
    if (!px.length) return null;
    const med = a => { const s = a.slice().sort((p, q) => p - q); return s[s.length >> 1]; };
    const Ls = px.map(p => p[3]).sort((a, b) => a - b), p95 = Ls[Math.floor((Ls.length - 1) * 0.95)];
    const top = px.filter(p => p[3] >= p95 * 0.95), L = top.map(p => p[3]);
    const mean = L.reduce((a, b) => a + b, 0) / L.length;
    const sd = Math.sqrt(L.reduce((a, b) => a + (b - mean) * (b - mean), 0) / L.length);
    return { rgb: [0, 1, 2].map(k => med(top.map(p => p[k]))), luma: med(L), cv: mean ? sd / mean : 1, n: px.length, fill: top.length / px.length,
      all: med(Ls) };
  }

  /* Is this patch plausibly white paper under some coloured light? */
  /* `scene` is the median brightness of the whole shot: paper has to stand out from the floor it's lying on
     (or be properly bright, e.g. paper on a white sheet), so a grey carpet in the box isn't mistaken for it. */
  function paperLike(s, scene) {
    if (!s) return { ok: false, why: "nothing there" };
    const [r, g, b] = s.rgb, hi = Math.max(r, g, b), lo = Math.max(1, Math.min(r, g, b));
    if (s.luma < 70) return { ok: false, why: "too dark" };
    if (s.fill < 0.12) return { ok: false, why: "paper barely in the box" };
    if (hi / lo > 1.75) return { ok: false, why: "too coloured" };
    if (scene != null && s.luma < scene * 1.25 && s.luma < 170) return { ok: false, why: "no paper" };
    if (s.cv > 0.16) return { ok: false, why: "not even" };
    return { ok: true };
  }

  /* Per-channel gains that turn `ref` into TARGET, capped so a shadowy patch can't blow the photo out. */
  function gainsFrom(ref) {
    let g = ref.map((v, i) => TARGET[i] / Math.max(1, v));
    const top = Math.max(...g);
    if (top > MAX_GAIN) g = g.map(v => v * MAX_GAIN / top);
    return g;
  }
  /* Gentle fallback: nudge the picture's average toward neutral (±4%) and its brightness toward mid (-10%..+15%).
     Kept small on purpose: a green sheet or a red rug under the piece would otherwise tint the piece the other way. */
  function grayWorldGains(img) {
    const { data } = img; let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < data.length; i += 16) { r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    r /= n; g /= n; b /= n;
    const L = luma(r, g, b) || 1, clamp = (v, a, z) => Math.min(z, Math.max(a, v));
    const exp = clamp(128 / L, 0.9, 1.15);
    return [r, g, b].map(c => clamp(L / Math.max(1, c), 0.96, 1.04) * exp);
  }

  /* Apply gains with a soft shoulder above KNEE so highlights roll off instead of clipping, and a toe at the bottom:
     a pixel's gains fade toward 1 as it gets near black (by its own brightness), so a black tee stays black instead of
     being lifted and tinted along with the paper. Returns a new image. */
  function applyGains(img, g) {
    const out = new Uint8ClampedArray(img.data.length), d = img.data, span = 255 - KNEE;
    const roll = x => x <= KNEE ? x : KNEE + span * (1 - Math.exp(-(x - KNEE) / span));
    const W = new Float32Array(256);
    for (let v = 0; v < 256; v++) { const t = Math.min(1, Math.max(0, (v - TOE[0]) / (TOE[1] - TOE[0]))); W[v] = t * t * (3 - 2 * t); }
    for (let i = 0; i < d.length; i += 4) {
      const w = W[Math.round(luma(d[i], d[i + 1], d[i + 2]))];
      for (let k = 0; k < 3; k++) out[i + k] = roll(d[i + k] * (1 + (g[k] - 1) * w));
      out[i + 3] = d[i + 3];
    }
    return { data: out, width: img.width, height: img.height };
  }

  /* The whole fix. `ref` is where the white reference is ({x,y,w,h} in 0-1), or null for the fallback.
     Returns {img, how: 'paper' | 'auto', why?, gains}. */
  function correct(img, ref) {
    if (ref) {
      const s = sample(img, ref), whole = sample(img, { x: 0, y: 0, w: 1, h: 1 }, 0), p = paperLike(s, whole && whole.all);
      if (p.ok) { const gains = gainsFrom(s.rgb); return { img: applyGains(img, gains), how: "paper", gains }; }
      const gains = grayWorldGains(img);
      return { img: applyGains(img, gains), how: "auto", why: p.why, gains };
    }
    const gains = grayWorldGains(img);
    return { img: applyGains(img, gains), how: "auto", gains };
  }


  /* ---- the piece's colour: measured from the photo, named in plain clothing words ----
     Everything is compared in CIELAB with CIEDE2000, which tracks how different two colours look to people.
     The names are a clothing vocabulary (what a shop would call it), not paint-chip names. The darks sit a little
     lighter than paint values because phone cameras lift blacks: a black tee photographs around L 15-20. */
  const NAMES = [
    ["Black", "#262627"], ["Charcoal", "#414245"], ["Dark grey", "#56575A"], ["Grey", "#8A8D90"], ["Heather grey", "#A3A5A6"],
    ["Light grey", "#C9CACB"], ["White", "#F4F4F1"], ["Off-white", "#ECEAE2"], ["Ivory", "#F1ECDC"], ["Cream", "#E9E1CF"],
    ["Ecru", "#DDD3BC"], ["Oatmeal", "#D6C9B1"], ["Stone", "#BDB3A3"], ["Sand", "#D2C1A0"], ["Beige", "#CDBB9A"],
    ["Khaki", "#B9A57E"], ["Taupe", "#8B7D6B"], ["Tan", "#C29A6B"], ["Camel", "#B88A55"], ["Mocha", "#7A5C48"],
    ["Brown", "#6B4A33"], ["Chocolate", "#4A3325"], ["Navy", "#1F2A44"], ["Slate blue", "#5B6F8C"], ["Denim", "#7C93B0"],
    ["Light denim", "#A7B8CC"], ["Light blue", "#A9C4DE"], ["Sky blue", "#7FB0DD"], ["Cobalt", "#2C4DA0"], ["Blue", "#3B5C9A"],
    ["Teal", "#4F8C88"], ["Petrol", "#2E5560"], ["Forest", "#2F5B3F"], ["Green", "#3F7A4A"], ["Olive", "#56603A"],
    ["Army green", "#4B5320"], ["Moss", "#6B7445"], ["Sage", "#9CB09A"], ["Mint", "#A8D5C2"], ["Red", "#A82A30"],
    ["Burgundy", "#6E2233"], ["Rust", "#9A4A2A"], ["Terracotta", "#C0643F"], ["Orange", "#E07A2E"], ["Coral", "#E5806A"],
    ["Pink", "#E3A5B8"], ["Dusty pink", "#C9989E"], ["Mustard", "#C99A2E"], ["Yellow", "#E8C547"], ["Lilac", "#B9A6E0"],
    ["Purple", "#6B4E9A"], ["Plum", "#5B2D4E"],
  ];
  const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const rgbHex = c => "#" + c.map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("").toUpperCase();
  function lab([r, g, b]) {
    const f = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const R = f(r), G = f(g), B = f(b);
    const x = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047, y = 0.2126 * R + 0.7152 * G + 0.0722 * B, z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
    const t = v => v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116;
    return [116 * t(y) - 16, 500 * (t(x) - t(y)), 200 * (t(y) - t(z))];
  }
  function de2000([L1, a1, b1], [L2, a2, b2]) {
    const rad = Math.PI / 180, C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cm = (C1 + C2) / 2;
    const G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7))), A1 = a1 * (1 + G), A2 = a2 * (1 + G);
    const c1 = Math.hypot(A1, b1), c2 = Math.hypot(A2, b2);
    const h = (bb, aa) => { if (!bb && !aa) return 0; const v = Math.atan2(bb, aa) / rad; return v < 0 ? v + 360 : v; };
    const h1 = h(b1, A1), h2 = h(b2, A2), dL = L2 - L1, dC = c2 - c1;
    let dh = c1 * c2 === 0 ? 0 : h2 - h1; if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
    const dH = 2 * Math.sqrt(c1 * c2) * Math.sin(dh * rad / 2), Lm = (L1 + L2) / 2, cm = (c1 + c2) / 2;
    let hm = h1 + h2; if (c1 * c2 !== 0) { hm = Math.abs(h1 - h2) > 180 ? (h1 + h2 + (h1 + h2 < 360 ? 360 : -360)) / 2 : (h1 + h2) / 2; }
    const T = 1 - 0.17 * Math.cos((hm - 30) * rad) + 0.24 * Math.cos(2 * hm * rad) + 0.32 * Math.cos((3 * hm + 6) * rad) - 0.2 * Math.cos((4 * hm - 63) * rad);
    const SL = 1 + 0.015 * (Lm - 50) ** 2 / Math.sqrt(20 + (Lm - 50) ** 2), SC = 1 + 0.045 * cm, SH = 1 + 0.015 * cm * T;
    const RT = -2 * Math.sqrt(cm ** 7 / (cm ** 7 + 25 ** 7)) * Math.sin(60 * Math.exp(-(((hm - 275) / 25) ** 2)) * rad);
    return Math.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH));
  }
  const NAME_LAB = NAMES.map(([n, h]) => [n, lab(hexRgb(h))]);
  /* The closest clothing name for an [r,g,b]. A colour clearly lighter or darker than its nearest name gets "Light" /
     "Dark" in front (e.g. "Dark olive"), unless the name already has one. */
  function nameColour(rgb) {
    const L = lab(rgb); let best = null, bd = 1e9;
    for (const [n, l] of NAME_LAB) { const d = de2000(L, l); if (d < bd) { bd = d; best = [n, l]; } }
    let name = best[0];
    const chromaLab = Math.hypot(L[1], L[2]), dL = L[0] - best[1][0];
    if (!/^(light|dark|off|sky|heather)/i.test(name) && chromaLab > 8 && Math.abs(dL) > 11) name = (dL > 0 ? "Light " : "Dark ") + name.toLowerCase();
    return { name, de: bd };
  }
  /* The piece's main colour from a cut-out (alpha > 200) or, with `rect`, from that part of a plain photo.
     k-means in Lab finds the base colour (folds and shadows fall in with it; a logo or print is a smaller cluster).
     A second colour that covers at least a quarter of the piece and looks clearly different is named too: "White / navy". */
  function pieceColour(img, rect) {
    const { width: W, height: H, data } = img, pts = [];
    const x0 = rect ? Math.floor(rect.x * W) : 0, y0 = rect ? Math.floor(rect.y * H) : 0, x1 = rect ? Math.ceil((rect.x + rect.w) * W) : W, y1 = rect ? Math.ceil((rect.y + rect.h) * H) : H;
    const step = Math.max(1, Math.floor(Math.sqrt((x1 - x0) * (y1 - y0) / 12000)));
    for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
      const i = (y * W + x) * 4; if (data[i + 3] < 200) continue;
      pts.push([data[i], data[i + 1], data[i + 2]]);
    }
    if (pts.length < 30) return null;
    const P = pts.map(lab), K = Math.min(4, P.length);
    const byL = P.map((p, i) => [p[0], i]).sort((a, b) => a[0] - b[0]);
    let C = Array.from({ length: K }, (_, k) => P[byL[Math.floor((k + 0.5) * byL.length / K)][1]].slice());
    let asg = new Int32Array(P.length);
    for (let it = 0; it < 10; it++) {
      for (let i = 0; i < P.length; i++) { let bk = 0, bd = 1e9; for (let k = 0; k < K; k++) { const d = (P[i][0] - C[k][0]) ** 2 + (P[i][1] - C[k][1]) ** 2 + (P[i][2] - C[k][2]) ** 2; if (d < bd) { bd = d; bk = k; } } asg[i] = bk; }
      const S = C.map(() => [0, 0, 0, 0]);
      for (let i = 0; i < P.length; i++) { const s = S[asg[i]]; s[0] += P[i][0]; s[1] += P[i][1]; s[2] += P[i][2]; s[3]++; }
      C = S.map((s, k) => s[3] ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : C[k]);
    }
    // per cluster: share and the median RGB (median keeps one stray highlight from shifting it)
    const groups = C.map((c, k) => ({ k, lab: c, rgb: null, n: 0 }));
    for (let i = 0; i < P.length; i++) groups[asg[i]].n++;
    groups.forEach(g => {
      const mine = pts.filter((_, i) => asg[i] === g.k), med = ch => { const a = mine.map(p => p[ch]).sort((p, q) => p - q); return a[a.length >> 1] || 0; };
      g.rgb = [med(0), med(1), med(2)]; g.share = g.n / P.length;
    });
    // merge clusters that look alike (shading of one colour), then rank by size
    const merged = [];
    for (const g of groups.filter(g => g.n).sort((a, b) => b.n - a.n)) {
      const m = merged.find(x => de2000(x.lab, g.lab) < 12);
      if (m) m.share += g.share; else merged.push({ ...g });
    }
    merged.sort((a, b) => b.share - a.share);
    const main = merged[0], second = merged.find(g => g !== main && g.share >= 0.25 && de2000(g.lab, main.lab) > 30);
    const a = nameColour(main.rgb).name;
    const name = second ? `${a} / ${nameColour(second.rgb).name.toLowerCase()}` : a;
    return { name, hex: rgbHex(main.rgb), share: +main.share.toFixed(2), second: second ? rgbHex(second.rgb) : null };
  }

  /* A small square around a tapped point (0-1 coords), for "tap something white". */
  const tapRect = (x, y, img) => { const r = 0.03, ar = img.width / img.height; return { x: x - r, y: y - r * ar, w: 2 * r, h: 2 * r * ar }; };

  /* Viewfinder geometry, in 0-1 of a 3:4 portrait frame: where the garment goes and where the paper goes. */
  const FRAME = { aspect: 3 / 4, garment: { x: 0.06, y: 0.05, w: 0.88, h: 0.76 }, paper: { x: 0.7, y: 0.82, w: 0.24, h: 0.15 } };

  const api = { sample, paperLike, gainsFrom, grayWorldGains, applyGains, correct, tapRect, FRAME, TARGET, NAMES, lab, de2000, nameColour, pieceColour };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.RailPhoto = api;
})(typeof self !== "undefined" ? self : this);
