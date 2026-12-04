// Style focus (casual, smart casual, business casual, business): formality levels and the engine staying in range.
// Usage: node test/styles.mjs [the-rail-data]   (with the data folder it also checks casual fits are unchanged by style)
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const E = require("../engine.js");

let fails = 0;
const ok = (cond, msg) => { if (!cond) { fails++; console.log("FAIL", msg); } else console.log("ok  ", msg); };

let n = 9000;
const it = (type, slot, name, colour, extra = {}) => ({code: String(++n), type, slot, name, colour, ...extra});
const items = [
  it("blazer", "layer", "Navy blazer", "navy"), it("blazer", "layer", "Charcoal suit jacket", "charcoal"),
  it("outerwear", "layer", "Puffer jacket", "black"),
  it("dressshirt", "top", "Dress shirt", "white"), it("dressshirt", "top", "Oxford dress shirt", "light blue"),
  it("polo", "top", "Pique polo", "navy"), it("knit", "top", "Merino sweater", "grey"),
  it("tee", "top", "Graphic tee", "black / multi"), it("hoodie", "top", "Hoodie", "grey"), it("tee", "top", "Plain tee", "white"),
  it("slacks", "bottom", "Wool slacks", "charcoal"), it("chinos", "bottom", "Chinos", "khaki"), it("trousers", "bottom", "Dark jeans", "navy"),
  it("joggers", "bottom", "Joggers", "black"),
  it("loafers", "shoes", "Penny loafers", "brown"), it("dressshoes", "shoes", "Oxfords", "black"), it("shoes", "shoes", "Running sneakers", "white"),
  it("belt", "belt", "Leather belt", "brown"), it("belt", "belt", "Dress belt", "black"),
  it("tie", "tie", "Silk tie", "navy"), it("tie", "tie", "Silk tie", "burgundy"),
  it("socks", "socks", "Dress socks", "black"), it("socks", "socks", "Athletic socks", "white"),
  it("cap", "cap", "Ball cap", "black"),
];
const data = {wardrobe: {items}, log: {worn: [], planned: []}, laundry: {wash_after: {}, washed: {}, dirtied: {}}};
const by = c => items.find(i => i.code === c);
const base = {today: "2026-12-04", weather: {hi: 55, lo: 40}, occasion: {kind: "class", phase: "day"}, n: 3, rules: {cap: "optional"}};
const lvl = i => E.attrs(i).level;

// levels follow the rubric
ok(lvl(items[7]) === 1, "graphic tee is level 1");
ok(lvl(items[9]) === 2, "plain tee is level 2");
ok(lvl(items[5]) >= 3 && lvl(items[5]) <= 3.5, "polo is level 3 (a little more in navy)");
ok(lvl(items[3]) === 4, "dress shirt is level 4");
ok(lvl(items[15]) === 5, "oxford dress shoes are level 5");
ok(lvl(it("tee", "top", "Graphic tee", "white", {formality: 4})) === 4, "a level the person set wins");

const run = style => E.suggest(data, Object.assign({}, base, {style}));
const parts = f => f.items.map(by);

// casual and no style are the same engine
ok(JSON.stringify(run("casual").fits) === JSON.stringify(run(undefined).fits), "casual = no style");

const biz = run("business");
ok(biz.fits.length === 3, "business: three fits");
biz.fits.forEach((f, i) => {
  const p = parts(f), top = p.find(x => x.slot === "top"), layer = p.find(x => x.slot === "layer"), shoes = p.find(x => x.slot === "shoes"),
    belt = p.find(x => x.slot === "belt"), bottom = p.find(x => x.slot === "bottom");
  ok(lvl(top) >= 4 && lvl(bottom) >= 4 && lvl(shoes) >= 4, `business ${i + 1}: top, bottom and shoes are level 4+ (${f.name})`);
  ok(p.some(x => x.slot === "tie"), `business ${i + 1}: has a tie`);
  ok(layer && layer.type === "blazer", `business ${i + 1}: has a blazer`);
  ok(belt && ((belt.colour === "brown") === (shoes.colour === "brown")), `business ${i + 1}: belt matches the shoes (${belt?.colour} / ${shoes.colour})`);
  ok(!p.some(x => x.slot === "cap"), `business ${i + 1}: no cap`);
  ok(!p.some(x => x.name === "Athletic socks"), `business ${i + 1}: no athletic socks`);
});

const bc = run("bizcas");
ok(bc.fits.length === 3, "business casual: three fits");
bc.fits.forEach((f, i) => {
  const p = parts(f);
  ok(!p.some(x => ["tee", "hoodie", "joggers"].includes(x.type) || x.name === "Running sneakers"), `business casual ${i + 1}: no tees, hoodies, joggers or sneakers (${f.name})`);
  ok(!p.some(x => x.slot === "tie" || x.slot === "cap"), `business casual ${i + 1}: no tie, no cap`);
  const belt = p.find(x => x.slot === "belt"), shoes = p.find(x => x.slot === "shoes");
  ok(!belt || (belt.colour === "brown") === (shoes.colour === "brown"), `business casual ${i + 1}: belt matches the shoes`);
});

const sm = run("smart");
ok(sm.fits.length === 3 && sm.fits.every(f => !parts(f).some(x => ["hoodie", "joggers"].includes(x.type) || lvl(x) < 2 && x.slot !== "cap")), "smart casual: no hoodies, joggers or loungewear");

// a closet with no dressy shoes still gets fits, and says which slot was short
const noDress = {...data, wardrobe: {items: items.filter(i => !["loafers", "dressshoes"].includes(i.type))}};
const g = E.suggest(noDress, Object.assign({}, base, {style: "business"}));
ok(g.fits.length > 0 && g.gaps.includes("shoes"), "business with only sneakers: fits still come, gaps names shoes");

// the owner's real closet: casual style changes nothing
const dir = process.argv[2];
if (dir) {
  const real = {wardrobe: JSON.parse(fs.readFileSync(path.join(dir, "wardrobe.json"))), log: JSON.parse(fs.readFileSync(path.join(dir, "fit-log.json"))),
    laundry: JSON.parse(fs.readFileSync(path.join(dir, "laundry.json")))};
  let same = true;
  for (const kind of ["class", "lab", "lounge", "out", "church"]) {
    const o = {today: "2026-12-03", weather: {hi: 40, lo: 25}, occasion: {kind, phase: "day"}, rules: {cap: "always", labShortSleeve: true}};
    if (JSON.stringify(E.suggest(real, o)) !== JSON.stringify(E.suggest(real, Object.assign({style: "casual"}, o)))) same = false;
  }
  ok(same, "real closet: casual style gives the same fits as before");
  const r = E.suggest(real, {today: "2026-12-03", weather: {hi: 40, lo: 25}, occasion: {kind: "class", phase: "day"}, rules: {cap: "always"}, style: "bizcas"});
  ok(r.fits.length > 0, `real closet, business casual: ${r.fits.map(f => f.name).join("; ")}${r.gaps.length ? ` (short on ${r.gaps.join(", ")})` : ""}`);
}
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
