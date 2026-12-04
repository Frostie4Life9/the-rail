// Type guessing from a cut-out's shape (guess.js), checked leave-one-out on the owner's own 67 cut-outs
// (test/fixtures/closet-masks.json, made from cut/): each piece is guessed from the other 66.
// Prints exact-type, right-slot (top/bottom/shoes…) and "in the offered options" accuracy, and fails below a floor.
// Usage: node test/guess.mjs            (check)
//        node test/guess.mjs --write    (also writes the packed closet into guess.js)
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { SHAPES, inPoly } from "./fixtures/shapes.mjs";
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const R = require(path.join(root, "guess.js"));

const SLOT = { tee: "top", collared: "top", crewneck: "top", hoodie: "top", knit: "top", outerwear: "layer", trousers: "bottom", joggers: "bottom", shorts: "bottom", shoes: "shoes", socks: "socks", cap: "cap" };
const masks = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/closet-masks.json")));
const toImg = m => {
  const bits = Buffer.from(m.bits, "base64"), data = new Uint8ClampedArray(m.w * m.h * 4);
  for (let i = 0; i < m.w * m.h; i++) data[i * 4 + 3] = bits[i >> 3] >> (i & 7) & 1 ? 255 : 0;
  return { data, width: m.w, height: m.h };
};
const rows = masks.map(m => ({ type: m.type, name: m.name, img: toImg(m) })).map(r => ({ ...r, v: R.vec(R.features(r.img)) }));

let exact = 0, slot = 0, offered = 0; const miss = [];
const conf = {};
for (let i = 0; i < rows.length; i++) {
  const train = rows.filter((_, j) => j !== i), g = R.guess(rows[i].img, train), t = rows[i].type;
  if (g.type === t) exact++; if (SLOT[g.type] === SLOT[t]) slot++;
  if (g.options.includes(t)) offered++; else miss.push(`${rows[i].name} (${t}) -> ${g.options.join("/")}`);
  conf[t] = conf[t] || {}; conf[t][g.type] = (conf[t][g.type] || 0) + 1;
}
const pct = n => Math.round(n / rows.length * 100);
console.log(`leave-one-out on ${rows.length} cut-outs: exact type ${pct(exact)}%, right slot ${pct(slot)}%, in the offered options ${pct(offered)}%`);
for (const [t, c] of Object.entries(conf)) console.log(`  ${t.padEnd(9)} -> ${Object.entries(c).map(([k, n]) => `${k} ${n}`).join(", ")}`);
if (miss.length) console.log("not offered:\n  " + miss.join("\n  "));

// drawn flat-lays (not from the closet) read as the right kind of piece
for (const [k, want] of [["tee", "tee"], ["pants", "trousers"], ["sweat", "crewneck"]]) {
  const W = 300, H = 400, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inPoly(SHAPES[k], x + 0.5, y + 0.5)) data[(y * W + x) * 4 + 3] = 255;
  const g = R.guess({ data, width: W, height: H });
  if (g.type !== want) { console.log(`FAIL: drawn ${k} guessed ${g.type}`); process.exitCode = 1; } else console.log(`ok: drawn ${k} -> ${g.type}`);
}
console.log("names:", R.nameFor("Navy / white", "crewneck"), "|", R.nameFor("", "tee"));
if (R.nameFor("Navy / white", "crewneck") !== "Navy and white crewneck" || R.nameFor("", "tee") !== "Tee") { console.log("FAIL: names"); process.exitCode = 1; }

if (pct(slot) < 85 || pct(offered) < 80) { console.log("FAIL: guessing got worse"); process.exitCode = 1; }
else console.log("ok: guessing");

if (process.argv.includes("--write")) {
  const by = {};
  for (const r of rows) (by[r.type] = by[r.type] || []).push(r.v.map(x => +x.toFixed(3)).join(","));
  const packed = JSON.stringify(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.join(";")])));
  const f = path.join(root, "guess.js"), src = fs.readFileSync(f, "utf8");
  fs.writeFileSync(f, src.replace(/\/\*CLOSET\*\/[\s\S]*?\/\*\/CLOSET\*\//, `/*CLOSET*/${packed}/*/CLOSET*/`));
  console.log(`wrote ${rows.length} shapes (${packed.length} bytes) into guess.js`);
}
