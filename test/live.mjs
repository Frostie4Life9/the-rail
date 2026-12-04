// Unit tests for live.js (the live viewfinder guide): finding white paper, the piece, its outline, and the verdict.
// Run: node test/live.mjs   (the camera end to end, with the real model, is in test/camera.mjs)
import { createRequire } from "node:module";
const L = createRequire(import.meta.url)("../live.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  FAIL", m); } };

const W = 90, H = 120;
// a frame: floor colour, a tee shape, optional paper rectangle (x0,y0,x1,y1 in cells), light noise
function frame({ floor = [150, 172, 140], tee = [36, 37, 40], paper = [62, 92, 84, 116], paperRGB = [238, 232, 228], noise = 8 } = {}) {
  const data = new Uint8ClampedArray(W * H * 4); let seed = 3; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * noise;
  const truth = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, inTee = (x >= 20 && x < 70 && y >= 12 && y < 82) || (x >= 8 && x < 82 && y >= 12 && y < 30);
    let c = floor;
    if (inTee) { c = tee; truth[i] = 1; }
    if (paper && x >= paper[0] && x < paper[2] && y >= paper[1] && y < paper[3]) c = paperRGB;
    data.set([c[0] + rnd(), c[1] + rnd(), c[2] + rnd(), 255], i * 4);
  }
  return { img: { data, width: W, height: H }, truth };
}
// a "model" mask at 320x320 from a truth grid (optionally including the paper, as saliency often does)
function maskOf(truth, extra) {
  const S = 320, m = new Float32Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const gx = Math.floor(x * W / S), gy = Math.floor(y * H / S);
    m[y * S + x] = truth[gy * W + gx] || (extra && extra(gx, gy)) ? 0.95 : 0.03;
  }
  return m;
}

// 1. paper beside a black tee on a green sheet
let f = frame();
let p = L.findPaper(f.img);
ok(p && p.area > 0.04 && p.area < 0.07, `paper found ${p && p.area.toFixed(3)}`);
ok(p && p.rect.x > 62 / W && p.rect.x + p.rect.w < 84 / W && p.rect.y > 92 / H, "paper read-box sits inside the sheet");
// 2. no paper
f = frame({ paper: null });
ok(!L.findPaper(f.img), "no paper: none found");
// 3. a white tee and no paper: the tee is not paper
f = frame({ paper: null, tee: [236, 236, 232] });
const whiteMask = Uint8Array.from(f.truth);
ok(!L.findPaper(f.img, whiteMask), "white tee is not taken for paper");
// 4. a white tee AND paper: the paper is still found (and not the tee)
f = frame({ tee: [236, 236, 232], paper: [62, 92, 84, 116] });
p = L.findPaper(f.img, f.truth);
ok(p && p.quad.every(([x, y]) => x > 0.6 && y > 0.7), "white tee + paper: finds the paper");
// 5. paper half off the edge of the frame still counts
f = frame({ paper: [74, 94, 96, 118] });
p = L.findPaper(f.img);
ok(p && p.area > 0.025, "paper partly off the frame is still found");
// 6. a light-coloured floor (light grey carpet) isn't paper
f = frame({ floor: [200, 200, 196], paper: null });
ok(!L.findPaper(f.img), "light carpet is not paper");

// 7. the piece: model mask that also lights up the paper -> paper is taken out, piece kept
f = frame();
p = L.findPaper(f.img);
let pc = L.piece(maskOf(f.truth, (x, y) => x >= 62 && x < 84 && y >= 92 && y < 116), 320, W, H, p);
ok(pc && Math.abs(pc.area - f.truth.reduce((a, b) => a + b, 0) / (W * H)) < 0.02, `piece area matches the tee ${pc && pc.area.toFixed(3)}`);
ok(pc && pc.box[3] < 0.72, "paper not part of the piece");
ok(pc && pc.edges === 0, "tee inside the frame touches no edge");
// 8. outline: a closed path around the tee, few points, follows the sleeves
const path = L.outline(pc), n = (path.match(/L/g) || []).length;
ok(path.startsWith("M") && path.endsWith("Z") && n > 12 && n < 200, `outline is a tidy closed path (${n} points)`);
const pts = L.simplify(L.trace(pc.grid, W, H), 0.9 / H);
const xs = pts.map(q => q[0]);
ok(Math.min(...xs) < 0.11 && Math.max(...xs) > 0.89, "outline reaches the sleeve tips");
ok(pts.length >= 8 && pts.length <= 20, `tee simplifies to its corners (${pts.length})`);

// 9. verdicts
ok(!L.verdict(null, p, null).ready, "no piece: not ready");
ok(/paper/.test(L.verdict(pc, null, pc).say), "no paper: asks for paper");
ok(/Hold still/.test(L.verdict(pc, p, null).say), "first sighting: hold still");
ok(L.verdict(pc, p, pc).ready, "piece + paper, steady: ready");
const edge = { ...pc, edges: 1 };
ok(/back/.test(L.verdict(edge, p, pc).say), "cut off at the edge: move back");
const tiny = { ...pc, area: 0.05 };
ok(/closer/.test(L.verdict(tiny, p, pc).say), "too small: move closer");
const moved = { ...pc, box: [pc.box[0] + 0.15, pc.box[1], pc.box[2] + 0.15, pc.box[3]] };
ok(/Hold still/.test(L.verdict(moved, p, pc).say), "moving: hold still");
// 10. crop stays in the frame and covers the piece
const c = L.cropOf(pc);
ok(c.x >= 0 && c.y >= 0 && c.x + c.w <= 1 && c.y + c.h <= 1 && c.x <= pc.box[0] && c.y + c.h >= pc.box[3], "crop covers the piece, inside the frame");

// 11. tilted paper on a LIGHT green sheet (Skyler's bed): the read-box is all paper, and the sheet isn't paper
{
  const data = new Uint8ClampedArray(W * H * 4), isPaper = new Uint8Array(W * H); let seed = 5;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 8, cxp = 66, cyp = 100, a = 0.5;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, u = (x - cxp) * Math.cos(a) + (y - cyp) * Math.sin(a), v = -(x - cxp) * Math.sin(a) + (y - cyp) * Math.cos(a);
    const tee = x >= 20 && x < 70 && y >= 12 && y < 72, pap = Math.abs(u) < 13 && Math.abs(v) < 9;
    const c = pap ? [240, 230, 228] : tee ? [40, 40, 44] : [205, 212, 192];
    isPaper[i] = pap ? 1 : 0; data.set([c[0] + rnd(), c[1] + rnd(), c[2] + rnd(), 255], i * 4);
  }
  const pp = L.findPaper({ data, width: W, height: H });
  ok(pp, "tilted paper on a light sheet: found");
  if (pp) {
    let inside = 0, all = 0;
    for (let y = Math.ceil(pp.rect.y * H); y < Math.floor((pp.rect.y + pp.rect.h) * H); y++) for (let x = Math.ceil(pp.rect.x * W); x < Math.floor((pp.rect.x + pp.rect.w) * W); x++) { all++; inside += isPaper[y * W + x]; }
    ok(all > 0 && inside === all, `read-box is all paper (${inside}/${all})`);
    ok(pp.area < 0.05, `the light sheet isn't counted as paper (area ${pp.area.toFixed(3)})`);
  }
}

// 12. "Add a bunch" auto-shutter: fires once after being ready for the hold, then waits for the next piece
{
  const s = {}, rdy = { ready: true }, no = { ready: false }, sig = [40, 40, 44];
  ok(!L.autoShutter(s, no, pc, sig, 0, 5).fire, "auto: not ready, no shot");
  ok(!L.autoShutter(s, rdy, pc, sig, 100, 5).fire, "auto: ready starts the hold");
  const mid = L.autoShutter(s, rdy, pc, sig, 600, 5);
  ok(!mid.fire && mid.progress > 0.4 && mid.progress < 0.7, `auto: progress fills (${mid.progress.toFixed(2)})`);
  ok(L.autoShutter(s, rdy, pc, sig, 1000, 5).fire, "auto: fires after the hold");
  ok(L.autoShutter(s, rdy, pc, sig, 3000, 6).waiting && !L.autoShutter(s, rdy, pc, sig, 5000, 7).fire, "auto: same piece still there, no second shot");
  ok(!L.autoShutter(s, rdy, pc, [200, 60, 60], 5100, 8).waiting, "auto: a different colour re-arms");
  ok(!L.autoShutter(s, rdy, pc, [200, 60, 60], 7000, 8).fire && !L.autoShutter(s, rdy, pc, [200, 60, 60], 8000, 9).fire, "auto: waits for two fresh looks before firing");
  ok(L.autoShutter(s, rdy, pc, [200, 60, 60], 8100, 10).progress === 0 && L.autoShutter(s, rdy, pc, [200, 60, 60], 9100, 10).fire, "auto: then fires");
  L.shotTaken(s, pc, sig);
  ok(L.autoShutter(s, rdy, pc, sig, 10000, 11).waiting, "auto: shot by hand, waits too");
  L.autoShutter(s, no, null, null, 10100, 12);
  ok(!L.autoShutter(s, rdy, pc, sig, 10200, 13).fire, "auto: piece taken away re-arms, next piece not yet looked at twice");
  L.autoShutter(s, rdy, pc, sig, 10300, 14);
  ok(L.autoShutter(s, rdy, pc, sig, 11300, 14).fire, "auto: next piece fires");
  const t = { data: new Uint8ClampedArray(pc.W * pc.H * 4).fill(100), width: pc.W, height: pc.H };
  ok(L.sigOf(t, pc)[0] === 100, "colour signature reads the piece");
}

console.log(`live: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
