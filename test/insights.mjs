// Closet insights (insights.js) and the engine on sample closets that aren't Skyler's.
// Usage: node test/insights.mjs [the-rail-data]   (with the data folder it also runs everything on the real closet)
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const E = require("../engine.js"), I = require("../insights.js");
const C = await import("./closets/closets.mjs");

let fails = 0;
const ok = (cond, msg) => { if (!cond) { fails++; console.log("FAIL", msg); } else console.log("ok  ", msg); };
const today = "2026-12-04";
const W = I.WEATHER_PRESETS;
const tailored = it => it.type === "blazer" || /blazer|sport ?coat|suit jacket/i.test(it.name);

for (const c of C.all) {
  const data = C.dataOf(c), by = code => data.wardrobe.items.find(i => i.code === code), name = code => by(code)?.name;
  console.log(`\n== ${c.id}: ${c.who}`);

  // the engine on this closet, every style, three kinds of weather
  for (const style of c.styles) for (const [hi, lo] of [[38, 25], [64, 48], [88, 66]]) {
    const r = E.suggest(data, {today, weather: {hi, lo}, occasion: {kind: "class", phase: "day"}, n: 3, style, rules: {cap: c.rules.cap}});
    const tag = `${style} ${hi}°F`;
    ok(r.fits.length >= 1, `${tag}: fits come back (${r.fits.length})`);
    r.fits.forEach(f => {
      const p = f.items.map(by), slot = s => p.find(x => x.slot === s), layer = slot("layer"), bottom = slot("bottom"), shoes = slot("shoes");
      if (style === "business") ok(layer && tailored(layer), `${tag}: business wears a tailored jacket, not a coat (${f.name})`);
      const suitJ = layer && /\bsuit\b/i.test(layer.name), suitT = /\bsuit\b/i.test(bottom.name);
      ok(!suitJ === !suitT, `${tag}: suit jacket and suit trousers go together (${p.map(x => x.name).join(", ")})`);
      if (style !== "casual") ok(!slot("cap") || !(E.attrs(shoes).level >= 4 || (layer && tailored(layer))), `${tag}: no cap with loafers, dress shoes or a blazer`);
      ok(!(bottom.type === "shorts" && /boot|chelsea|chukka/i.test(shoes.name)), `${tag}: no boots with shorts`);
      if (style === "casual" && hi < 80) ok(!p.some(x => E.attrs(x).level >= 4.75), `${tag}: casual leaves suits and dress shoes at home (${f.name})`);
    });
  }
  if (c.styles.includes("bizcas")) {
    const shoes = new Set();
    for (const s of [1, 2, 3, 4]) E.suggest(data, {today, weather: {hi: 64, lo: 48}, n: 3, salt: s, style: "bizcas", rules: {cap: "never"}}).fits.forEach(f => f.items.forEach(x => by(x).slot === "shoes" && shoes.add(by(x).type)));
    ok(shoes.has("dressshoes"), `business casual can wear oxfords and wingtips (${[...shoes].join(", ")})`);
  }

  // next best buy
  const nb = I.nextBuy(data, {styles: c.styles, rules: c.rules});
  ok(nb.picks.every(p => p.adds > 0), "next buy: every pick adds fits");
  ok(nb.picks.every(p => !data.wardrobe.items.some(i => i.name.toLowerCase() === p.name.toLowerCase())), "next buy: never something they already own by name");
  ok(new Set(nb.picks.map(p => p.type)).size === nb.picks.length, "next buy: one of each kind of piece");
  ok(nb.picks.every(p => p.styles.every(s => c.styles.includes(s))), "next buy: only for their own styles");
  for (let i = 1; i < nb.picks.length; i++) if (nb.picks[i].score > nb.picks[i - 1].score) ok(false, "next buy: sorted best first");
  console.log("     ", nb.picks.map(p => `${p.name} +${p.adds}`).join(", ") || "(none)", nb.essentials.length ? "| essentials: " + nb.essentials.map(e => e.slot).join(", ") : "");
  // adding the best pick really does add that many fits (for single-style closets the count is exact)
  if (nb.picks[0] && c.styles.length === 1 && nb.picks[0].slot !== "layer" && nb.picks[0].type !== "suit") {
    const p = nb.picks[0], before = I.looks(data, {style: c.styles[0]}).good;
    const d2 = C.dataOf(c); d2.wardrobe.items.push({code: "new1", type: p.type, slot: p.slot, name: p.name, colour: p.colour});
    ok(I.looks(d2, {style: c.styles[0]}).good - before === p.adds, `next buy: buying the ${p.name} really adds ${p.adds} fits`);
    ok(!I.nextBuy(d2, {styles: c.styles}).picks.some(x => x.name === p.name), "next buy: once bought it drops off the list");
  }

  // trip packing
  for (const style of c.styles) for (const [w, days, rain] of [["cool", 5, 0], ["warm", 3, 0], ["cold", 7, 80], ["mild", 1, 0]]) {
    const r = I.pack(data, {days, weather: Object.assign({}, W[w], {rain}), style, rules: c.rules});
    const tag = `pack ${style} ${w} ${days}d`;
    const q = I.quotas(days, W[w], style), p = r.pieces.map(by), cnt = s => p.filter(x => x.slot === s).length;
    ok(r.plan.length === days, `${tag}: a fit for every day (${r.pieces.length} pieces, ${r.fits} fits)`);
    ok(cnt("top") <= q.top && cnt("bottom") <= q.bottom + 1 && cnt("shoes") <= q.shoes + 1, `${tag}: within the packing quotas`);
    ok(r.plan.every(d => d.items.every(x => r.pieces.includes(x))), `${tag}: every day's fit is from the packed pieces`);
    ok(new Set(r.pieces).size === r.pieces.length, `${tag}: nothing packed twice`);
    if (style === "business") ok(p.some(x => x.slot === "tie") && p.some(x => x.slot === "belt") && p.some(x => x.slot === "layer" && tailored(x)), `${tag}: ties, a belt and a jacket`);
    if (w === "warm") ok(!p.some(x => x.slot === "bottom" && x.type === "shorts") || style === "casual" || style === "smart", `${tag}: shorts only in casual styles`);
    if (w === "cold") ok(!p.some(x => x.type === "shorts"), `${tag}: no shorts in the cold`);
    const tops = r.plan.map(d => d.items.filter(x => by(x).slot === "top").sort().join("+"));
    const distinct = new Set(tops).size, packedTops = cnt("top");
    ok(distinct >= Math.min(packedTops, days) - 1, `${tag}: the plan rotates the packed tops (${distinct} of ${packedTops})`);
  }

  // forgotten pieces need 30 days of log; a fresh closet has none
  ok(I.forgotten(data, {today}).length === 0, "forgotten: nothing on a closet with no log");
  // cost per wear
  const d3 = C.dataOf(c), first = d3.wardrobe.items[0];
  first.price = 60; d3.log.worn = [{date: "2026-12-01", items: [first.code]}, {date: "2026-12-02", items: [first.code]}, {date: "2026-12-03", items: [first.code]}];
  const cp = I.costPerWear(d3);
  ok(cp.length === 1 && cp[0].cpw === 20 && cp[0].wears === 3, "cost per wear: $60 over 3 wears is $20");

  // style a piece: every fit the engine builds around it has it
  const core = data.wardrobe.items.filter(i => ["top", "bottom", "shoes", "layer"].includes(i.slot));
  for (const it of [core[0], core[Math.floor(core.length / 2)], core[core.length - 1]]) {
    const st = c.styles.find(s => I.inStyle(it, s)) || c.styles[0];
    const r = E.suggest(data, {today, weather: {hi: 55, lo: 40}, n: 3, must: it.code, style: st, rules: {cap: c.rules.cap}});
    ok(r.fits.length && r.fits.every(f => f.items.includes(it.code)), `style it: every fit has the ${it.name} (${st}, ${r.fits.length} fits)`);
    const pf = I.pieceFits(data, it.code, {style: st});
    ok(pf && pf.good >= 0, `style it: the ${it.name} makes ${pf && pf.good} good fits`);
  }

  // today's challenge: what comes back can be met, and the fits shown meet it
  const seen = new Set();
  for (let d = 1; d <= 10; d++) {
    const day = `2026-12-${String(d).padStart(2, "0")}`;
    const ch = I.challenge(data, {today: day, weather: {hi: 50, lo: 35}, style: c.styles[0], rules: {cap: c.rules.cap}});
    if (!ch) { ok(data.wardrobe.items.length < 6, `challenge ${day}: none only for a bare closet`); continue; }
    seen.add(ch.id);
    ok(ch.fits.length && ch.fits.every(f => I.meets(data, ch.id, f.items, {must: ch.must, usual: ch.usual})), `challenge ${day}: "${ch.text}" fits meet it`);
    const again = I.challenge(data, {today: day, weather: {hi: 50, lo: 35}, style: c.styles[0], rules: {cap: c.rules.cap}, skip: [ch.id]});
    ok(!again || again.id !== ch.id, `challenge ${day}: Another one gives a different one`);
  }
  console.log("      challenges seen:", [...seen].join(", "));
}

// a challenge already met today says so
{
  const data = C.dataOf(C.youngPro);
  const ch = I.challenge(data, {today, weather: {hi: 50, lo: 35}, style: "casual", rules: {cap: "optional"}});
  data.log.worn = [{date: today, name: "x", items: ch.fits[0].items}];
  const again = I.challenge(data, {today, weather: {hi: 50, lo: 35}, style: "casual", rules: {cap: "optional"}});
  ok(again && again.id === ch.id && again.done, `challenge: logging a fit that meets "${ch.text}" marks it done`);
}

// next buy: taste and the weeks ahead
{
  const cold = Array.from({length: 30}, (_, i) => ({hi: 30 + (i % 5) * 3, lo: 15 + (i % 5) * 2, rain: i % 7 ? 10 : 70, snow: i % 7 === 0, wind: 8}));
  const hot = Array.from({length: 30}, (_, i) => ({hi: 86 + (i % 4) * 2, lo: 60, rain: 0, snow: false, wind: 5}));
  for (const c of C.all) {
    const data = C.dataOf(c), opts = {styles: c.styles, rules: c.rules, n: 8};
    const plain = I.nextBuy(data, opts), inCold = I.nextBuy(data, Object.assign({days: cold}, opts)), inHeat = I.nextBuy(data, Object.assign({days: hot}, opts));
    ok(plain.season === null && inCold.season && inCold.season.reduce((a, k) => a + k.days, 0) === 30, `${c.id}: the weeks ahead are grouped into kinds of day (${inCold.season.map(k => k.days + " " + k.word).join(", ")})`);
    ok(plain.picks.every(p => p.likely <= p.adds), `${c.id}: fits you'd likely wear never outnumber the new fits`);
    if (!data.log.worn.length) ok(plain.taste === 0 && plain.picks.every(p => p.likely === p.adds), `${c.id}: no worn log, so every new fit counts`);
    const rank = (r, test) => { const i = r.picks.findIndex(test); return i < 0 ? 99 : i; };
    const warmLayer = p => p.slot === "layer" || /sweater|knit|crewneck|hoodie|quarter-zip/i.test(p.name);
    ok(rank(inCold, warmLayer) <= rank(inHeat, warmLayer), `${c.id}: a warm piece ranks at least as high before a cold month as before a hot one (${rank(inCold, warmLayer)} vs ${rank(inHeat, warmLayer)})`);
    ok(!inHeat.picks.some(p => p.soon && p.slot === "layer" && !p.pair), `${c.id}: no jacket is called ready for a hot month`);
  }
}

// the real closet
const dir = process.argv[2];
if (dir) {
  const rd = f => JSON.parse(fs.readFileSync(path.join(dir, f)));
  const data = {wardrobe: rd("wardrobe.json"), log: rd("fit-log.json"), laundry: rd("laundry.json")};
  console.log("\n== the real closet");
  let t = Date.now();
  const nb = I.nextBuy(data, {styles: ["casual"], rules: {cap: "always"}});
  ok(Date.now() - t < 2000, `next buy runs in ${Date.now() - t} ms`);
  ok(nb.picks.length >= 3, "next buy: " + nb.picks.map(p => `${p.name} +${p.adds}`).join(", "));
  ok(nb.taste >= 6 && nb.picks.every(p => p.likely <= p.adds) && nb.picks.some(p => p.likely < p.adds), `next buy uses his ${nb.taste} worn fits: ` + nb.picks.map(p => `${p.name} ${p.likely} of ${p.adds}`).join(", "));
  const dec = Array.from({length: 30}, (_, i) => ({hi: 30 + (i % 6) * 3, lo: 14 + (i % 6) * 2, rain: i % 5 ? 10 : 70, snow: i % 5 === 0, wind: 8}));
  t = Date.now();
  const nbDec = I.nextBuy(data, {styles: ["casual"], rules: {cap: "always"}, days: dec});
  ok(Date.now() - t < 3000 && nbDec.season, `next buy with a December month ahead runs in ${Date.now() - t} ms: ` + nbDec.picks.map(p => `${p.name}${p.soon ? ` (+${p.soon.adds} ${p.soon.word})` : ""}`).join(", "));
  t = Date.now();
  const pk = I.pack(data, {days: 5, weather: W.cool, rules: {cap: "always"}});
  ok(Date.now() - t < 2000 && pk.plan.length === 5, `pack 5 days cool: ${pk.pieces.length} pieces, ${pk.fits} fits in ${Date.now() - t} ms`);
  ok(pk.pieces.some(c => data.wardrobe.items.find(i => i.code === c).slot === "cap"), "pack: a cap, since his rules put one on every fit");
  const fg = I.forgotten(data, {today: "2026-12-04"});
  ok(fg.every(x => !x.item.avoid && x.item.slot !== "socks"), `forgotten: ${fg.length} pieces, none hidden, no socks`);
  t = Date.now();
  const ch = I.challenge(data, {today: "2026-12-04", weather: {hi: 40, lo: 25}, rules: {cap: "always", labShortSleeve: true}});
  ok(ch && ch.fits.length && Date.now() - t < 3000, `challenge: "${ch && ch.text}" in ${Date.now() - t} ms`);
}
console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exitCode = fails ? 1 : 0;
