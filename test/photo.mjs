// Unit tests for photo.js colour correction. Builds synthetic flat lays under coloured light and checks the fix.
// Run: node test/photo.mjs
import { createRequire } from "node:module";
const P = createRequire(import.meta.url)("../photo.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  FAIL", m); } };

// A 300x400 "photo": grey floor, a garment in the middle, white paper in the paper box, all under a light cast.
function scene({ cast = [1, 1, 1], paper = true, garment = [70, 110, 90], floor = [120, 120, 118], noise = 0 }) {
  const W = 300, H = 400, data = new Uint8ClampedArray(W * H * 4), F = P.FRAME;
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = x / W, v = y / H; let c = floor;
    if (u > 0.3 && u < 0.7 && v > 0.2 && v < 0.65) c = garment;
    if (paper && u > F.paper.x - 0.02 && v > F.paper.y - 0.02) c = [245, 245, 245];
    const i = (y * W + x) * 4;
    for (let k = 0; k < 3; k++) data[i + k] = c[k] * cast[k] + noise * rnd();
    data[i + 3] = 255;
  }
  return { data, width: W, height: H };
}
const at = (img, u, v) => { const i = (Math.floor(v * img.height) * img.width + Math.floor(u * img.width)) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2]]; };
const near = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
const ratio = c => Math.max(...c) / Math.min(...c);

// 1. Warm indoor light (tungsten-ish): paper reads orange. Fix should bring the garment back to its true colour.
const truth = [70, 110, 90];
let img = scene({ cast: [1.0, 0.86, 0.66], noise: 6 });
let r = P.correct(img, P.FRAME.paper);
ok(r.how === "paper", "warm light: paper found");
const paperAfter = at(r.img, 0.82, 0.9);
ok(ratio(paperAfter) < 1.03, `warm light: paper comes out neutral ${paperAfter}`);
const g = at(r.img, 0.5, 0.4), scaled = truth.map((v, i) => v * P.TARGET[i] / 245);
ok(near(g, scaled, 8), `warm light: garment back to true colour ${g} vs ${scaled.map(Math.round)}`);

// 2. Cool shade (bluish) and dim
img = scene({ cast: [0.62, 0.7, 0.82], noise: 4 });
r = P.correct(img, P.FRAME.paper);
ok(r.how === "paper" && ratio(at(r.img, 0.82, 0.9)) < 1.03, `cool dim light: corrected from paper (${r.how} ${r.why || ""})`);
ok(near(at(r.img, 0.5, 0.4), scaled, 9), "cool dim light: garment back to true colour");

// 3. No paper in the box: falls back gently and says so
img = scene({ cast: [1.0, 0.86, 0.66], paper: false });
r = P.correct(img, P.FRAME.paper);
ok(r.how === "auto" && r.why, `no paper: falls back (${r.why})`);
ok(r.gains.every(k => k > 0.75 && k < 1.4), "no paper: fallback stays gentle");

// 4. Something coloured in the box (a red sock) is not treated as paper
img = scene({});
for (let y = 340; y < 400; y++) for (let x = 205; x < 300; x++) { const i = (y * 300 + x) * 4; img.data[i] = 200; img.data[i + 1] = 40; img.data[i + 2] = 40; }
r = P.correct(img, P.FRAME.paper);
ok(r.how === "auto" && !!r.why, `red thing in the box is not paper (${r.how} ${r.why || ""})`);

// 5. Highlights roll off instead of clipping
img = scene({ cast: [1, 1, 1], garment: [235, 235, 235] });
r = P.correct(img, P.FRAME.paper);
const hi = at(r.img, 0.5, 0.4);
ok(hi.every(v => v < 255 && v > 225), `white tee keeps detail, no clipping ${hi}`);

// 6. Very dark paper patch can't blow the picture out
img = scene({ cast: [0.33, 0.3, 0.27] });
r = P.correct(img, P.FRAME.paper);
ok(Math.max(...r.gains) <= 2.4 + 1e-9, "gain capped in the dark");

// 7. Tap-to-fix rect stays inside a square-ish area
const t = P.tapRect(0.5, 0.5, { width: 300, height: 400 });
ok(t.w > 0 && t.h > 0 && Math.abs(t.w * 300 - t.h * 400) < 1, "tap rect is square on screen");

// 8. Paper only half in the box, the rest a green sheet (a real first try): still read as paper, and no green cast.
img = scene({ floor: [150, 172, 140], cast: [1, 0.97, 0.95] });
for (let y = 0; y < 400; y++) for (let x = 0; x < 300; x++) {
  const u = x / 300, v = y / 400, i = (y * 300 + x) * 4;
  if (u > P.FRAME.paper.x - 0.02 && v > P.FRAME.paper.y - 0.02 && u < 0.82) { img.data[i] = 150; img.data[i + 1] = 167; img.data[i + 2] = 133; }
}
r = P.correct(img, P.FRAME.paper);
ok(r.how === "paper", `half paper on a green sheet: paper found (${r.why || ""})`);
ok(ratio(r.gains) < 1.08, `half paper: gains stay near neutral ${r.gains.map(v => v.toFixed(2))}`);

// 9. A black tee stays black: not lifted, not tinted, with paper and in the fallback.
const blackTee = [34, 35, 38];
for (const paper of [true, false]) {
  img = scene({ garment: blackTee, floor: [150, 172, 140], paper, cast: [0.95, 0.95, 1] });
  r = P.correct(img, P.FRAME.paper);
  const t = at(r.img, 0.5, 0.4), was = at(img, 0.5, 0.4);
  ok(Math.max(...t) <= Math.max(...was) + 4, `black tee not lifted (${paper ? "paper" : "auto"}) ${was} -> ${t}`);
  ok(t[2] - Math.min(t[0], t[1]) <= was[2] - Math.min(was[0], was[1]) + 3, `black tee not turned blue (${paper ? "paper" : "auto"}) ${t}`);
}

// 10. Half paper on a LIGHT green sheet (only ~10% darker than the paper): the sheet must not leak into the reading
img = scene({ floor: [205, 212, 192], cast: [1, 0.97, 0.95] });
for (let y = 0; y < 400; y++) for (let x = 0; x < 300; x++) {
  const u = x / 300, v = y / 400, i = (y * 300 + x) * 4;
  if (u > P.FRAME.paper.x - 0.02 && v > P.FRAME.paper.y - 0.02 && u < 0.82) { img.data[i] = 205; img.data[i + 1] = 206; img.data[i + 2] = 182; }
}
r = P.correct(img, P.FRAME.paper);
const want = P.gainsFrom([245, 245 * 0.97, 245 * 0.95]);
ok(r.how === "paper" && r.gains.every((g, i) => Math.abs(g - want[i]) < 0.03), `light sheet + half paper: same fix as reading the paper alone ${r.gains.map(v => v.toFixed(3))} vs ${want.map(v => v.toFixed(3))}`);

// 11. Colour names: CIEDE2000 matches the published reference pair, and common garment colours get clothing names
ok(Math.abs(P.de2000([50, 2.6772, -79.7751], [50, 0, -82.7485]) - 2.0425) < 1e-3, "CIEDE2000 matches Sharma's reference pair");
for (const [rgb, want] of [[[28, 26, 29], "Black"], [[46, 47, 51], "Black"], [[31, 40, 64], "Navy"], [[150, 152, 154], "Grey"], [[163, 165, 166], "Heather grey"],
  [[214, 202, 180], "Oatmeal"], [[86, 96, 58], "Olive"], [[244, 244, 241], "White"], [[110, 30, 50], "Burgundy"], [[144, 24, 36], "Red"],
  [[184, 138, 85], "Camel"], [[156, 176, 154], "Sage"], [[74, 51, 37], "Chocolate"], [[47, 91, 63], "Forest"]])
  ok(P.nameColour(rgb).name === want, `${rgb} is ${want} (got ${P.nameColour(rgb).name})`);
ok(/^(Light|Dark) /.test(P.nameColour([30, 60, 35]).name), `a much darker green gets a Dark modifier (${P.nameColour([30, 60, 35]).name})`);

// 12. The piece's colour from a cut-out: folds and a small logo don't change it; a big second colour is named too
function piece(fill, opts = {}) {
  const W = 120, H = 140, data = new Uint8ClampedArray(W * H * 4);
  let seed = 9; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, inside = x > 10 && x < 110 && y > 10 && y < 130;
    let c = fill(x, y); const shade = 1 + 0.18 * Math.sin(x / 9) * Math.cos(y / 13);   // folds
    data.set([c[0] * shade + rnd() * 6, c[1] * shade + rnd() * 6, c[2] * shade + rnd() * 6, inside ? 255 : 0], i);
  }
  return { data, width: W, height: H };
}
let pc = P.pieceColour(piece((x, y) => x > 70 && x < 90 && y > 30 && y < 45 ? [240, 240, 240] : [31, 40, 64]));
ok(pc && pc.name === "Navy" && pc.share > 0.8, `navy tee with a small white logo: ${pc && pc.name} (${pc && pc.share})`);
pc = P.pieceColour(piece((x, y) => Math.floor(y / 12) % 2 ? [240, 238, 232] : [31, 40, 64]));
ok(pc && /^(Off-white|White|Ivory) \/ navy$|^Navy \/ (off-white|white|ivory)$/.test(pc.name), `stripes name both colours: ${pc && pc.name}`);
pc = P.pieceColour(piece(() => [86, 96, 58]));
ok(pc && pc.name === "Olive" && /^#[0-9A-F]{6}$/.test(pc.hex), `olive chinos with folds stay Olive ${pc && pc.hex}`);
ok(P.pieceColour({ data: new Uint8ClampedArray(400), width: 10, height: 10 }) === null, "an empty cut-out gives no colour");

console.log(`photo: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
