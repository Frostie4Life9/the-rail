/* The Rail closet insights: free, deterministic, no AI and no network. Built on the fit engine (engine.js).
 *
 *   looks(data, {style, weights})            how well pieces go together, ignoring weather and history
 *   pieceFits(data, code, opts)              how many good fits one piece makes (Style a piece)
 *   nextBuy(data, {styles, weights})         the one missing piece that unlocks the most new fits, plus essentials
 *   forgotten(data, {today, days})           pieces not worn in 30+ days (only once there are 30 days of log to go on)
 *   pack(data, {days, weather, style, rules}) the fewest pieces that make the most fits for a trip, and a day-by-day plan
 *   costPerWear(data)                         price / wears for every piece with a price
 *   challenge(data, opts)                     today's small styling challenge, with fits from the closet that meet it
 *
 * A "fit" here is a top, bottom and shoes (a layer optional): the same thing Suggest fits builds. It's good when its
 * look score (colour, contrast, statement pieces, dressiness, and the style's rules; no weather, no rotation) clears
 * GOOD, which sits near the middle of Skyler's own closet and below most fits he's actually worn.
 *
 * Works in the browser (window.RailInsights, after engine.js) and in Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./engine.js"));
  else root.RailInsights = factory(root.RailEngine);
})(typeof self !== "undefined" ? self : this, function (E) {
  "use strict";

  // Features that describe how pieces look together. Weather, rotation and history are left out on purpose:
  // a fit is "good" whatever day it is; the trip packer adds the weather back in.
  const LOOK = ["quiet", "pop", "clash", "twoHues", "crowded", "matchy", "contrastHi", "contrastLow", "contrastTB", "navyBlack", "earth",
    "allDark", "allLight", "shoeBottomContrast", "loudNone", "loudOne", "loudTwo", "loudMany", "shoePopQuiet", "shoePopBusy",
    "formGap", "shirtOverHoodie", "styleUnder", "styleOver", "styleGap", "noJacket", "suitSplit", "tooFormal", "bootsShorts"];
  const WEATHER = ["warmDef", "overdressed", "topTooWarm", "warmOK", "layerHot", "shortsCold", "openToeCold", "openToeOut",
    "wetSuede", "wetLight", "wetBeater", "wetLightBottom", "linenCold", "layered", "bootsHot"];
  const GOOD = 0.5;
  const NEUTRAL_WX = {hi: 62, lo: 46, rain: 0, snow: false, wind: 0};
  const CORE = ["top", "bottom", "shoes"];

  const dayNum = s => Math.floor(Date.parse(String(s).slice(0, 10) + "T12:00:00Z") / 864e5);
  const hash = s => [...String(s)].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
  const lower = s => String(s || "").toLowerCase();
  const styleOf = k => (k && E.STYLES[k] && E.STYLES[k].lo != null) ? E.STYLES[k] : null;
  const live = data => ((data.wardrobe && data.wardrobe.items) || []).filter(i => !i.retired && !i.avoid);
  const empty = data => ({wardrobe: data.wardrobe, log: {worn: [], planned: []}, laundry: {}});

  /** Can this piece be part of a fit in this style? Same rule as the engine (a layer may sit one level lower). */
  function inStyle(it, style) {
    const sty = styleOf(style); if (!sty) return true;
    if (sty.no.includes(it.type)) return false;
    const L = E.attrs(it).level;
    return L <= sty.hi && L >= sty.lo - (it.slot === "layer" ? 1 : 0);
  }

  /* ------------------------------------------------------------------ scoring one look */
  function scorer(data, {style, weights, weather, keys = LOOK} = {}) {
    const ctx = E.prepare(empty(data), {today: "2026-01-01"}), w = weights || E.W, sty = styleOf(style) ? style : undefined;
    const o = {kind: "class", phase: "day", style: sty}, wx = Object.assign({}, NEUTRAL_WX, weather || {});
    const memo = new Map();
    return out => {
      const k = [out.layer && out.layer.code, out.top.code, out.bottom.code, out.shoes.code].join("|");
      if (memo.has(k)) return memo.get(k);
      const F = E.outfitFeats(ctx, o, wx, out);
      let s = 0; if (F) for (const f of keys) s += (w[f] || 0) * (F[f] || 0);
      memo.set(k, s); return s;
    };
  }

  /** Every top/bottom/shoes combo in a style, each with its best look (no layer, or the layer that suits it best).
   *  pool: {top, bottom, shoes, layer} lists to use (defaults to the whole closet in that style). */
  function grid(score, pool, {needTop} = {}) {
    const out = [];
    for (const top of pool.top) for (const bottom of pool.bottom) for (const shoes of pool.shoes) {
      if (needTop && !needTop(top)) continue;
      let best = score({top, bottom, shoes}), layer = null;
      for (const l of pool.layer) { const v = score({top, layer: l, bottom, shoes}); if (v > best) { best = v; layer = l; } }
      out.push({top, bottom, shoes, layer, s: best});
    }
    return out;
  }
  const poolOf = (items, style) => {
    const p = {top: [], bottom: [], shoes: [], layer: []};
    items.forEach(i => { if (p[i.slot] && inStyle(i, style)) p[i.slot].push(i); });
    return p;
  };

  /** How many good fits each piece makes, in one style. */
  function looks(data, {style, weights} = {}) {
    const items = live(data), score = scorer(data, {style, weights}), pool = poolOf(items, style);
    const g = grid(score, pool).filter(f => f.s >= GOOD);
    const per = {};
    g.forEach(f => [f.top, f.bottom, f.shoes, f.layer].forEach(it => { if (it) per[it.code] = (per[it.code] || 0) + 1; }));
    return {good: g.length, total: pool.top.length * pool.bottom.length * pool.shoes.length, per, pool};
  }

  /** The good fits one piece makes (Style a piece): counts and the pieces it goes with most. */
  function pieceFits(data, code, {style, weights} = {}) {
    const it = ((data.wardrobe && data.wardrobe.items) || []).find(i => i.code === code);
    if (!it) return null;
    const items = live(data).filter(i => i.code !== code).concat([it]);
    const score = scorer(data, {style, weights}), pool = poolOf(items, style);
    CORE.concat(["layer"]).forEach(s => { if (s === it.slot && !pool[s].includes(it)) pool[s].push(it); });
    if (!CORE.concat(["layer"]).includes(it.slot)) return {code, slot: it.slot, good: null, partners: []};
    let g;
    if (it.slot === "layer") {
      g = [];
      for (const top of pool.top) for (const bottom of pool.bottom) for (const shoes of pool.shoes) {
        const s = score({top, layer: it, bottom, shoes}); if (s >= GOOD) g.push({top, bottom, shoes, layer: it, s});
      }
    } else {
      const sub = Object.assign({}, pool, {[it.slot]: [it]});
      g = grid(score, sub).filter(f => f.s >= GOOD);
    }
    const with_ = {};
    g.forEach(f => [f.top, f.bottom, f.shoes, f.layer].forEach(p => { if (p && p !== it) with_[p.code] = (with_[p.code] || 0) + 1; }));
    const partners = Object.keys(with_).sort((a, b) => with_[b] - with_[a]);
    return {code, slot: it.slot, good: g.length, partners, inStyle: inStyle(it, style)};
  }

  /* ------------------------------------------------------------------ next best buy */
  // Plain, findable pieces per style. Names are written so the engine's dressiness guess (level()) reads them right.
  const CATALOG = [
    // casual
    ["tee", "Plain white tee", "white", "casual"], ["tee", "Plain black tee", "black", "casual"], ["tee", "Heather grey tee", "heather grey", "casual"],
    ["tee", "Plain navy tee", "navy", "casual"], ["tee", "Plain olive tee", "olive", "casual"],
    ["crewneck", "Navy crewneck sweatshirt", "navy", "casual"], ["crewneck", "Heather grey crewneck", "heather grey", "casual"],
    ["hoodie", "Plain grey hoodie", "heather grey", "casual"], ["hoodie", "Plain black hoodie", "black", "casual"],
    ["knit", "Cream knit sweater", "cream", "casual smart"], ["knit", "Navy merino sweater", "navy", "smart bizcas"],
    ["knit", "Charcoal merino quarter-zip", "charcoal", "smart bizcas"], ["knit", "Forest green knit sweater", "forest green", "casual smart"],
    ["collared", "White oxford button-up", "white", "casual smart bizcas"], ["collared", "Light blue oxford button-up", "light blue", "casual smart bizcas"],
    ["collared", "Olive overshirt", "olive", "casual smart"], ["collared", "Navy flannel shirt", "navy", "casual"],
    ["polo", "Navy polo", "navy", "smart"], ["polo", "White polo", "white", "smart"], ["polo", "Black knit polo", "black", "smart bizcas"],
    ["dressshirt", "White dress shirt", "white", "bizcas business"], ["dressshirt", "Light blue dress shirt", "light blue", "bizcas business"],
    ["dressshirt", "White and blue stripe dress shirt", "white / light blue", "bizcas business"],
    ["outerwear", "Denim jacket", "denim", "casual"], ["outerwear", "Olive field jacket", "olive", "casual smart"],
    ["outerwear", "Black puffer jacket", "black", "casual"], ["outerwear", "Navy wool overcoat", "navy", "smart bizcas business"],
    ["outerwear", "Camel wool overcoat", "camel", "smart bizcas business"],
    ["blazer", "Navy blazer", "navy", "smart bizcas"], ["blazer", "Grey wool blazer", "grey", "smart bizcas"],
    ["suit", "Navy suit", "navy", "business"], ["suit", "Charcoal suit", "charcoal", "business"], ["suit", "Mid-grey suit", "grey", "business"],
    ["trousers", "Dark wash jeans", "navy", "casual smart"], ["trousers", "Light wash jeans", "light denim", "casual"],
    ["trousers", "Black jeans", "black", "casual smart"], ["joggers", "Grey joggers", "heather grey", "casual"],
    ["chinos", "Khaki chinos", "khaki", "casual smart bizcas"], ["chinos", "Navy chinos", "navy", "smart bizcas"],
    ["chinos", "Olive chinos", "olive", "casual smart"], ["chinos", "Grey chinos", "grey", "smart bizcas"],
    ["slacks", "Grey wool slacks", "grey", "bizcas business"], ["slacks", "Navy dress pants", "navy", "bizcas business"],
    ["shorts", "Khaki shorts", "khaki", "casual"],
    ["shoes", "White leather sneakers", "white", "casual smart"], ["shoes", "Black canvas sneakers", "black", "casual"],
    ["shoes", "Brown leather boots", "brown", "casual smart"], ["shoes", "Brown suede chukka boots", "brown", "smart bizcas"],
    ["loafers", "Brown penny loafers", "brown", "smart bizcas"], ["loafers", "Black loafers", "black", "bizcas business"],
    ["dressshoes", "Black cap-toe oxfords", "black", "business"], ["dressshoes", "Brown oxford dress shoes", "dark brown", "business"],
  ].map(([type, name, colour, styles]) => type === "suit"
    // a suit is two pieces bought together: the jacket and its trousers
    ? {type: "blazer", slot: "layer", name: name + " jacket", colour, styles: styles.split(" "), label: name,
      pair: {type: "slacks", slot: "bottom", name: name + " trousers", colour}}
    : ({type, slot: ({tee: "top", crewneck: "top", hoodie: "top", knit: "top", collared: "top", polo: "top", dressshirt: "top",
    outerwear: "layer", blazer: "layer", trousers: "bottom", joggers: "bottom", chinos: "bottom", slacks: "bottom", shorts: "bottom",
    shoes: "shoes", loafers: "shoes", dressshoes: "shoes"})[type], name, colour, styles: styles.split(" ")}));

  const famOf = it => E.attrs(it).fam;
  const tailored = it => it.type === "blazer" || /blazer|sport ?coat|suit jacket/i.test(it.name || "");
  const isSuit = it => /\bsuit\b/i.test(it.name || "");
  const suitMate = (it, pool) => !isSuit(it) ? null : (it.slot === "layer" ? pool.bottom : it.slot === "bottom" ? pool.layer : [])
    .find(x => isSuit(x) && famOf(x) === famOf(it)) || null;
  // Already own something like it: the same kind of piece (type, or slot at about the same dressiness) in the same colour family.
  function owned(items, c) {
    const cf = famOf(c), cl = E.attrs(c).level;
    return items.some(i => i.slot === c.slot && famOf(i) === cf && !E.attrs(i).loud === !E.attrs(c).loud && (i.type === c.type || Math.abs(E.attrs(i).level - cl) <= .5));
  }
  const SLOT_WORD = {top: "top", bottom: "pair of pants", shoes: "pair of shoes", layer: "jacket"};

  /** The pieces that would unlock the most new good fits, best first, plus essentials the closet is missing outright.
   *  Returns {picks: [{name, type, slot, colour, styles, adds, revives: [codes], partners: [codes], score}], essentials: [...]}.
   *  adds = new good fits across the person's styles; revives = pieces that have no good fit today and would get one. */
  function nextBuy(data, {styles = ["casual"], weights, rules, n = 5} = {}) {
    styles = styles.length ? styles : ["casual"];
    const items = live(data), essentials = [];
    const has = slot => items.some(i => i.slot === slot);
    const dressy = styles.some(s => styleOf(s));
    // essentials: a whole slot missing, or something every fit in a style needs
    [["top", "a few tops"], ["bottom", "a pair of pants"], ["shoes", "a pair of shoes"], ["socks", "socks"]].forEach(([slot, what]) => {
      if (!has(slot)) essentials.push({slot, text: `Add ${what}. Fits need at least one.`});
    });
    if (rules && rules.cap === "always" && !has("cap") && !styles.some(s => styleOf(s) && E.STYLES[s].cap === "never")) essentials.push({slot: "cap", text: "Add a cap. Your rules put one on every fit."});
    if (styles.includes("business") && !items.some(i => i.slot === "tie")) essentials.push({slot: "tie", text: "A plain navy or burgundy tie. Every business fit wears one."});
    if (styles.includes("business") && !items.some(i => i.slot === "layer" && E.attrs(i).level >= 4)) essentials.push({slot: "layer", text: "A navy or charcoal suit jacket. Business fits need a jacket."});
    if (dressy && !items.some(i => i.slot === "belt")) {
      const shoes = items.filter(i => i.slot === "shoes"), brown = shoes.filter(s => /brown|tan|camel/.test(lower(s.colour))).length;
      essentials.push({slot: "belt", text: `A ${brown >= shoes.length - brown ? "brown" : "black"} leather belt to match your shoes. Dressier fits wear one.`});
    }
    if (!items.some(i => i.slot === "layer")) essentials.push({slot: "layer", text: "A jacket for cold days. Nothing in your closet layers over a fit yet."});

    const res = new Map();
    for (const st of styles) {
      const score = scorer(data, {style: st, weights}), pool = poolOf(items, st);
      const base = grid(score, pool);
      const goodBefore = new Set(base.filter(f => f.s >= GOOD).map(f => f.top.code + "|" + f.bottom.code + "|" + f.shoes.code));
      const perBefore = {};
      base.filter(f => f.s >= GOOD).forEach(f => [f.top, f.bottom, f.shoes, f.layer].forEach(it => { if (it) perBefore[it.code] = 1; }));
      const cands = CATALOG.filter(c => c.styles.includes(st) && !owned(items, c) && inStyle(c, st));
      cands.forEach((c, i) => {
        const x = Object.assign({code: "cand-" + st + "-" + i}, c);
        let g;
        if (c.pair) {
          // a suit: every good fit that wears the new jacket or the new trousers
          const y = Object.assign({code: "cand-" + st + "-" + i + "b"}, c.pair);
          g = grid(score, Object.assign({}, pool, {layer: pool.layer.concat([x]), bottom: pool.bottom.concat([y])}))
            .filter(f => f.s >= GOOD && (f.layer === x || f.bottom === y));
          g.forEach(f => { if (f.bottom === y) f.bottom = x; });   // count the suit once in its partners
        } else if (c.slot === "layer") {
          // A layer doesn't make new outfits, it finishes ones that weren't quite there: count the combos it turns from
          // clearly not good into clearly good. (Layers you need for the cold are an essential, above.)
          g = grid(score, Object.assign({}, pool, {layer: pool.layer.concat([x])}))
            .filter(f => f.s >= GOOD + .3 && f.layer === x && !goodBefore.has(f.top.code + "|" + f.bottom.code + "|" + f.shoes.code)
              && score({top: f.top, bottom: f.bottom, shoes: f.shoes}) < GOOD - .3);
        } else g = grid(score, Object.assign({}, pool, {[c.slot]: [x]})).filter(f => f.s >= GOOD);
        const partners = {}, revive = new Set();
        g.forEach(f => [f.top, f.bottom, f.shoes, f.layer].forEach(p => {
          if (!p || p === x) return;
          partners[p.code] = (partners[p.code] || 0) + 1;
          if (!perBefore[p.code] && (styleOf(st) || E.attrs(p).level < 4.75)) revive.add(p.code);
        }));
        const key = c.label || c.name, r = res.get(key) || {name: key, type: c.pair ? "suit" : c.type, slot: c.slot, colour: c.colour, styles: [], adds: 0, revives: new Set(), partners: {}};
        r.styles.push(st); r.adds += g.length; revive.forEach(v => r.revives.add(v));
        Object.keys(partners).forEach(k => r.partners[k] = (r.partners[k] || 0) + partners[k]);
        res.set(key, r);
      });
    }
    const picks = [...res.values()].filter(r => r.adds > 0).map(r => {
      // what it goes with: tops, pants and shoes first (a jacket goes with nearly everything, so it says least)
      const isLayer = c => { const it = items.find(i => i.code === c); return it && it.slot === "layer" ? 1 : 0; };
      const partners = Object.keys(r.partners).sort((a, b) => isLayer(a) - isLayer(b) || r.partners[b] - r.partners[a]);
      return {name: r.name, type: r.type, slot: r.slot, colour: r.colour, styles: r.styles, adds: r.adds, revives: [...r.revives], partners,
        score: r.adds + 3 * r.revives.size, word: r.type === "suit" ? "suit" : SLOT_WORD[r.slot]};
    }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    // one per kind of piece in the top few, so the list isn't five tees
    const seen = {}, out = [];
    for (const p of picks) { const k = p.type; if ((seen[k] || 0) >= 1 && out.length < n) continue; seen[k] = (seen[k] || 0) + 1; out.push(p); if (out.length >= n) break; }
    return {picks: out, essentials};
  }

  /* ------------------------------------------------------------------ forgotten pieces */
  /** Pieces not worn in `days` days. Nothing until the worn log goes back that far (a new closet isn't "forgotten").
   *  New pieces (added within `days`) are left out; socks too. Oldest first. [{code, days (since last wear) | null (never), item}] */
  function forgotten(data, {today, days = 30} = {}) {
    const worn = (data.log && data.log.worn) || [];
    if (!worn.length || !today) return [];
    const t = dayNum(today), first = Math.min(...worn.map(x => dayNum(x.date)));
    if (t - first < days) return [];
    const last = {};
    worn.forEach(x => { const d = dayNum(x.date); if (d > t) return; (x.items || []).forEach(c => { if (last[c] == null || d > last[c]) last[c] = d; }); });
    return live(data).filter(i => i.slot !== "socks" && !(i.added && t - dayNum(i.added) < days))
      .map(i => ({code: i.code, item: i, days: last[i.code] == null ? null : t - last[i.code], since: t - first}))
      .filter(x => x.days == null || x.days >= days)
      .sort((a, b) => (b.days == null ? 1e6 : b.days) - (a.days == null ? 1e6 : a.days) || (a.item.name < b.item.name ? -1 : 1));
  }

  /* ------------------------------------------------------------------ cost per wear */
  /** Every piece with a price: wears from the log and price per wear. Pooled pieces (qty) count wears across the pairs.
   *  [{code, price, wears, cpw}] best value first; unworn ones last. */
  function costPerWear(data) {
    const worn = (data.log && data.log.worn) || [], n = {};
    worn.forEach(x => (x.items || []).forEach(c => n[c] = (n[c] || 0) + 1));
    return ((data.wardrobe && data.wardrobe.items) || []).filter(i => !i.retired && +i.price > 0)
      .map(i => ({code: i.code, price: +i.price, wears: n[i.code] || 0, cpw: n[i.code] ? +i.price / n[i.code] : null}))
      .sort((a, b) => (a.cpw == null) - (b.cpw == null) || (a.cpw - b.cpw) || b.price - a.price);
  }

  /* ------------------------------------------------------------------ trip packing */
  const WEATHER_PRESETS = {cold: {hi: 38, lo: 25}, cool: {hi: 54, lo: 40}, mild: {hi: 68, lo: 50}, warm: {hi: 82, lo: 62}, hot: {hi: 95, lo: 72}};
  // How many of each the trip gets: tops get re-worn on longer trips, two pairs of pants cover most trips, a second
  // pair of shoes from four days on, a layer when it's cool (a jacket always, in a style that needs one), and room for
  // a pair that can take the rain.
  function quotas(days, wx, style) {
    const d = Math.max(1, Math.min(21, Math.round(days)));
    const cold = wx.lo < 55 || wx.hi < 66, wet = (wx.rain || 0) >= 50 || wx.snow, sty = styleOf(style);
    const layer = sty && sty.jacket ? (d >= 4 ? 2 : 1) : cold ? (d >= 5 || wet ? 2 : 1) : wet ? 1 : 0;
    return {top: d <= 3 ? d : Math.min(8, Math.ceil(d * .7)), bottom: d <= 2 ? 1 : d <= 6 ? 2 : 3, shoes: d <= 3 && !wet ? 1 : 2, layer, days: d};
  }

  /** Pack for a trip: the fewest pieces that make the most good fits for that weather, and a fit for each day.
   *  A fit counts when it looks good (the same bar as everywhere else) and suits the weather about as well as the best
   *  the closet can do for it (so a hot week doesn't rule out every long-sleeved shirt, but shorts in the snow are out).
   *  opts = {days, weather: {hi, lo, rain, snow, wind}, style, rules, weights, isDirty}
   *  Returns {pieces: [codes], fits, days, plan: [{day, items, name}], socks: {code, pairs}, dirty: [codes], short: [slots], missing}. */
  function pack(data, opts = {}) {
    const wx = Object.assign({}, NEUTRAL_WX, opts.weather || {}), style = styleOf(opts.style) ? opts.style : undefined;
    const q = quotas(opts.days || 3, wx, style), sty = styleOf(style);
    const items = live(data), pool = poolOf(items, style);
    // a style that wears a jacket all day packs tailored jackets as the layer; a coat goes on top for the cold (below)
    if (sty && sty.jacket) pool.layer = pool.layer.filter(tailored);
    // a slot with nothing in the style's range falls back to its dressiest pieces, like Suggest fits does
    const short = [];
    for (const s of CORE) if (!pool[s].length) {
      const all = items.filter(i => i.slot === s); if (!all.length) continue;
      const best = Math.max(...all.map(i => E.attrs(i).level)); pool[s] = all.filter(i => E.attrs(i).level >= best - .5); short.push(s);
    }
    const missing = CORE.filter(s => !pool[s].length);
    if (missing.length) return {pieces: [], fits: 0, days: q.days, plan: [], short, missing, socks: null, dirty: []};
    const look = scorer(data, {style, weights: opts.weights}), feel = scorer(data, {style, weights: opts.weights, weather: wx, keys: WEATHER});
    // what can go over what: jackets over anything, and a hoodie, crewneck or sweater over a tee (like Suggest fits)
    const overs = S => S.filter(i => i.slot === "top" && E.attrs(i).over);
    const variants = S => {
      const out = [], L = S.filter(i => i.slot === "layer"), O = overs(S);
      for (const top of S) if (top.slot === "top") for (const bottom of S) if (bottom.slot === "bottom") for (const shoes of S) if (shoes.slot === "shoes")
        for (const layer of [null].concat(L, top.type === "tee" ? O : [])) {
          const o = layer ? {top, layer, bottom, shoes} : {top, bottom, shoes};
          out.push({top, bottom, shoes, layer, s: look(o), w: feel(o)});
        }
      return out;
    };
    // the best the whole closet can do for this weather; a fit within reach of it is weather-ready
    let wBest = -1e9;
    variants(pool.top.concat(pool.bottom, pool.shoes, pool.layer)).forEach(f => { if (f.w > wBest) wBest = f.w; });
    const ok = f => f.s >= GOOD && f.w >= wBest - 1.2;
    const countOf = S => { let n = 0, sum = 0; variants(S).forEach(f => { if (ok(f)) { n++; sum += f.s + f.w; } }); return {n, sum}; };
    // seed: the pants and shoes that go with the most tops
    let seed = null, seedV = -1e9;
    for (const b of pool.bottom) for (const sh of pool.shoes) {
      const v = variants(pool.top.concat(pool.layer, [b, sh])).reduce((a, f) => a + (ok(f) ? 1 + (f.s + f.w) * .05 : (f.s + f.w) * .01), 0);
      if (v > seedV) { seedV = v; seed = [b, sh]; }
    }
    const S = seed.slice(), used = {top: 0, bottom: 1, shoes: 1, layer: 0};
    const want = {top: Math.min(q.top, pool.top.length), bottom: Math.min(q.bottom, pool.bottom.length), shoes: Math.min(q.shoes, pool.shoes.length), layer: Math.min(q.layer, pool.layer.length)};
    // greedy: add the piece that adds the most good fits; near-ties go to a colour or kind of piece not packed yet,
    // so it isn't four hoodies
    for (let guard = 0; guard < 40; guard++) {
      const open = ["top", "layer", "bottom", "shoes"].filter(s => used[s] < want[s]);
      if (!open.length) break;
      const cur = countOf(S);
      let best = null, bv = -1e9;
      for (const s of open) for (const it of pool[s]) {
        if (S.includes(it)) continue;
        // a suit jacket travels with its trousers (and the other way round)
        const mate = suitMate(it, pool), add = mate && !S.includes(mate) ? [it, mate] : [it];
        const c = countOf(S.concat(add)), same = S.filter(x => x.slot === s);
        if (c.n <= cur.n && used[s]) continue;     // fewest pieces: nothing comes along that adds no fit
        const v = (c.n - cur.n) * 10 + (c.sum - cur.sum) * .1 + (same.some(x => famOf(x) === famOf(it)) ? 0 : 3)
          - 4 * same.filter(x => x.type === it.type).length + (s === "top" && !used.top ? 100 : 0);
        if (v > bv) { bv = v; best = add; }
      }
      if (!best) break;
      best.forEach(it => { S.push(it); used[it.slot]++; });
    }
    // a pair that can take the wet when it rains, if the packed shoes can't
    const wet = (wx.rain || 0) >= 50 || wx.snow;
    if (wet && !S.some(i => i.slot === "shoes" && !E.attrs(i).suede && !E.attrs(i).lightShoe)) {
      const alt = pool.shoes.filter(i => !E.attrs(i).suede && !E.attrs(i).lightShoe && !S.includes(i))
        .sort((a, b) => (E.attrs(b).beater ? 1 : 0) - (E.attrs(a).beater ? 1 : 0))[0];
      if (alt) S.push(alt);
    }
    const every = variants(S), all = every.filter(ok);
    // the plan: one fit a day. Each top gets a turn before any repeats, the same pants or shoes two days running costs
    // a little, and a day never copies another. With too few good fits it falls back on the next best.
    const plan = [], useT = {}, useB = {}, useL = {};
    const src = (all.length >= Math.min(q.days, 3) ? all : every).slice().sort((a, b) => b.s + b.w - a.s - a.w);
    for (let d = 0; d < q.days && src.length; d++) {
      let best = null, bv = -1e9;
      const prev = plan[d - 1];
      for (const f of src) {
        const v = Math.min(f.s, GOOD + 1.5) + Math.min(0, f.w - wBest) * .5 - 3 * (useT[f.top.code] || 0) - .8 * (useB[f.bottom.code] || 0)
          - (f.layer ? .6 * (useL[f.layer.code] || 0) : 0)
          - (prev && prev.f.bottom === f.bottom ? .6 : 0) - (prev && prev.f.shoes === f.shoes ? .3 : 0)
          - 4 * plan.filter(p => p.f === f).length - (ok(f) ? 0 : 2);
        if (v > bv) { bv = v; best = f; }
      }
      useT[best.top.code] = (useT[best.top.code] || 0) + 1; useB[best.bottom.code] = (useB[best.bottom.code] || 0) + 1;
      if (best.layer) (best.layer.slot === "top" ? useT : useL)[best.layer.code] = ((best.layer.slot === "top" ? useT : useL)[best.layer.code] || 0) + 1;
      plan.push({f: best, day: d + 1});
    }
    // socks, cap, belts and ties to go with what's packed
    const bySlot = slot => items.filter(i => i.slot === slot);
    const socksPick = bySlot("socks").filter(i => !sty || sty.tgt < 3.5 || E.attrs(i).level >= 3);
    const socks = (socksPick.length ? socksPick : bySlot("socks")).sort((a, b) => (+b.qty || 1) - (+a.qty || 1))[0] || null;
    const capRule = sty ? "never" : ((opts.rules && opts.rules.cap) || "optional");
    let cap = null;
    if (capRule === "always" && bySlot("cap").length) {
      const fams = S.map(famOf);
      cap = bySlot("cap").sort((a, b) => (fams.includes(famOf(b)) ? 1 : 0) - (fams.includes(famOf(a)) ? 1 : 0))[0];
    }
    // one belt per shoe colour packed (brown with brown, black with black)
    const belts = [];
    if (sty && sty.belt && S.some(i => i.slot === "bottom" && !["joggers", "shorts"].includes(i.type))) {
      const brown = f => ["brown", "tan", "camel", "rust"].includes(f), tone = f => brown(f) ? "brown" : f === "black" || f === "charcoal" ? "black" : f;
      const tones = [...new Set(S.filter(i => i.slot === "shoes").map(i => tone(famOf(i))))];
      tones.forEach(t => { const b = bySlot("belt").find(x => tone(famOf(x)) === t && !belts.includes(x)); if (b) belts.push(b); });
      if (!belts.length && bySlot("belt").length) belts.push(bySlot("belt")[0]);
    }
    const ties = sty && sty.tie ? bySlot("tie").slice(0, Math.min(3, Math.max(1, Math.ceil(q.days / 2)))) : [];
    // a coat for getting there, when the fits wear a jacket all day and it's cold out
    let coat = null;
    if (sty && sty.jacket && (wx.lo < 50 || wx.hi < 60)) coat = items.filter(i => i.slot === "layer" && !tailored(i)).sort((a, b) => E.attrs(b).level - E.attrs(a).level || E.attrs(b).warmth - E.attrs(a).warmth)[0] || null;
    const pieces = S.concat(coat ? [coat] : [], cap ? [cap] : [], belts, ties);
    const dirty = (opts.isDirty ? pieces.concat(socks ? [socks] : []).filter(i => opts.isDirty(i.code)) : []).map(i => i.code);
    return {
      pieces: pieces.map(i => i.code), fits: all.length, days: q.days, weather: wx, short, missing,
      plan: plan.map(p => ({day: p.day, items: [p.f.layer, p.f.top, p.f.bottom, p.f.shoes].filter(Boolean).map(i => i.code),
        name: E.fitName ? E.fitName(p.f.top, p.f.layer, p.f.bottom) : p.f.top.name + " & " + lower(p.f.bottom.name), good: ok(p.f)})),
      socks: socks ? {code: socks.code, pairs: Math.min(q.days, +socks.qty > 1 ? +socks.qty : q.days)} : null, dirty, coat: coat ? coat.code : null,
    };
  }

  /* ------------------------------------------------------------------ daily challenge */
  const TEXTURE = [[/knit|sweater|cable|merino|cashmere|wool|quarter.?zip/, "knit"], [/cord|corduroy/, "cord"], [/suede/, "suede"],
    [/leather/, "leather"], [/denim|jean/, "denim"], [/fleece|sherpa/, "fleece"], [/linen/, "linen"], [/flannel/, "flannel"], [/canvas/, "canvas"], [/nylon|puffer|shell/, "nylon"]];
  const textureOf = it => { const s = lower(it.name + " " + it.colour); const m = TEXTURE.find(([re]) => re.test(s)); return m ? m[1] : null; };
  const NEUTRALS = new Set(["white", "cream", "black", "charcoal", "grey", "navy", "denim", "brown", "tan", "camel"]);
  const parts = (data, codes) => E.split(data, codes);
  const coreOf = o => [o.layer, o.top, o.bottom, o.shoes].filter(Boolean);
  // Each challenge: when the closet can do it, the words, and the test a fit has to pass. `must` builds around a piece.
  const CHALLENGES = [
    {id: "forgotten", text: p => `Lead with the ${lower(p.name)}`, sub: d => d == null ? "You haven't logged it yet. Build the fit around it." : `It hasn't been out in ${d} days. Build the fit around it.`},
    {id: "textures", text: () => "Wear two textures", sub: () => "Knit with denim, suede with cord: two different surfaces in one fit.",
      test: o => new Set(coreOf(o).map(textureOf).filter(Boolean)).size >= 2},
    {id: "onepop", text: () => "One colour, the rest neutral", sub: () => "A single colour piece, with whites, greys, navy, black or browns around it.",
      test: o => { const f = coreOf(o).map(famOf).filter(Boolean); return f.filter(x => !NEUTRALS.has(x)).length === 1; }},
    {id: "tonal", text: () => "Go tonal", sub: () => "Three or more pieces in shades of one colour family.",
      test: o => { const f = coreOf(o).map(famOf); const grp = x => ["brown", "tan", "camel", "cream", "rust"].includes(x) ? "earth" : ["navy", "blue", "denim", "teal"].includes(x) ? "blue"
        : ["black", "charcoal", "grey"].includes(x) ? "grey" : ["olive", "green", "sage"].includes(x) ? "green" : x; const c = {}; f.forEach(x => { if (x) c[grp(x)] = (c[grp(x)] || 0) + 1; }); return Math.max(0, ...Object.values(c)) >= 3; }},
    {id: "lightdark", text: () => "Light on top, dark below", sub: () => "A light top over dark pants. The easiest way to look put together.",
      test: o => { const t = E.attrs(o.layer || o.top).light, b = E.attrs(o.bottom).light; return t - b >= .4; }},
    {id: "darklight", text: () => "Flip it: dark on top, light below", sub: () => "A dark top with light pants. Less common, which is the point.",
      test: o => { const t = E.attrs(o.layer || o.top).light, b = E.attrs(o.bottom).light; return b - t >= .35; }},
    {id: "socks", text: () => "Let your socks echo the top", sub: () => "Pick socks that repeat a colour from your top or layer.",
      test: o => { if (!o.socks) return false; const s = famOf(o.socks); return !!s && !NEUTRALS.has(s) && [o.top, o.layer].some(p => p && E.attrs(p).colours.some(c => c.family === s)); }},
    {id: "shoepop", text: () => "Let the shoes do the talking", sub: () => "A quiet fit with your loudest pair of shoes.",
      test: o => (E.attrs(o.shoes).loud >= 2 || !NEUTRALS.has(famOf(o.shoes))) && coreOf(o).filter(p => p !== o.shoes).every(p => NEUTRALS.has(famOf(p)) && !E.attrs(p).loud)},
    {id: "openshirt", text: () => "Wear a shirt open, over a tee", sub: () => "A button-up or overshirt as the layer, unbuttoned.",
      test: o => !!o.layer && o.layer.type === "collared" && o.top.type === "tee"},
    {id: "dressup", text: () => "Dress it up one notch", sub: () => "One level dressier than your usual. Swap sneakers for leather, or a tee for a collar.",
      test: (o, ctx) => { const L = coreOf(o).reduce((a, p) => a + E.attrs(p).level, 0) / coreOf(o).length; return L >= ctx.usual + .5; }},
    {id: "newest", text: p => `Get the ${lower(p.name)} out`, sub: () => "Your newest piece. Wear it before it becomes a forgotten one."},
    {id: "costly", text: p => `Bring down the ${lower(p.name)}'s cost per wear`, sub: (d, c) => `It's at $${c.toFixed(2)} a wear. Every wear brings it down.`},
  ];

  /** Today's challenge: the first one (in an order fixed by the date) that the closet can actually meet right now.
   *  opts = {today, weather, style, rules, weights, skip: [ids], isDirty}
   *  Returns {id, text, sub, must?, fits: [engine fits]} or null. A worn fit for today that meets it → done: true. */
  function challenge(data, opts = {}) {
    const today = opts.today, skip = new Set(opts.skip || []);
    const items = live(data), worn = (data.log && data.log.worn) || [];
    if (items.length < 4) return null;
    const usualFits = worn.slice(0, 20).map(x => coreOf(parts(data, x.items))).filter(p => p.length >= 3);
    const usual = usualFits.length ? usualFits.reduce((a, p) => a + p.reduce((s, it) => s + E.attrs(it).level, 0) / p.length, 0) / usualFits.length : 2;
    const ctx = {usual};
    const base = {today, weather: opts.weather, occasion: {kind: "class", phase: "day"}, rules: opts.rules, weights: opts.weights, style: opts.style};
    const order = CHALLENGES.slice().sort((a, b) => hash(today + a.id) - hash(today + b.id));
    const clean = it => !(opts.isDirty && opts.isDirty(it.code));
    const todays = worn.filter(x => x.date === today);
    for (const c of order) {
      if (skip.has(c.id)) continue;
      let must = null, d = null, cpw = null;
      if (c.id === "forgotten") {
        const f = forgotten(data, {today}).filter(x => clean(x.item) && ["top", "bottom", "shoes", "layer"].includes(x.item.slot) && (!opts.style || inStyle(x.item, opts.style)));
        if (!f.length) continue;
        const x = f[hash(today) % Math.min(3, f.length)]; must = x.item; d = x.days;
      } else if (c.id === "newest") {
        const t = dayNum(today);
        const n = items.filter(i => i.added && t - dayNum(i.added) <= 21 && ["top", "bottom", "shoes", "layer"].includes(i.slot) && clean(i) && (!opts.style || inStyle(i, opts.style))
          && !worn.some(x => x.items.includes(i.code))).sort((a, b) => (a.added < b.added ? 1 : -1));
        if (!n.length) continue; must = n[0];
      } else if (c.id === "costly") {
        const cp = costPerWear(data).filter(x => x.cpw != null && x.cpw >= 5).map(x => Object.assign(x, {item: items.find(i => i.code === x.code)}))
          .filter(x => x.item && clean(x.item) && ["top", "bottom", "shoes", "layer"].includes(x.item.slot)).sort((a, b) => b.cpw - a.cpw);
        if (!cp.length) continue; must = cp[0].item; cpw = cp[0].cpw;
      } else if (c.id === "dressup" && styleOf(opts.style) && E.STYLES[opts.style].tgt >= 3.8) continue;   // already dressed up
      const test = c.test ? (o => c.test(o, ctx)) : (o => coreOf(o).includes(must) || o.socks === must);
      const r = E.suggest(data, Object.assign({}, base, {n: c.test ? 24 : 3, must: must ? must.code : undefined}));
      const fits = r.fits.filter(f => test(parts(data, f.items))).slice(0, 3);
      if (!fits.length) continue;
      const done = todays.some(x => { const o = parts(data, x.items); return o.top && o.bottom && o.shoes && test(o); });
      return {id: c.id, text: c.text(must || {}), sub: c.sub(d, cpw), must: must ? must.code : null, fits, done, usual};
    }
    return null;
  }
  /** Does a fit (codes) meet a challenge? For checking a logged fit after the fact. */
  function meets(data, id, codes, {must, usual = 2} = {}) {
    const c = CHALLENGES.find(x => x.id === id); if (!c) return false;
    const o = parts(data, codes); if (!o.top || !o.bottom || !o.shoes) return false;
    return c.test ? c.test(o, {usual}) : codes.includes(must);
  }

  return {looks, pieceFits, nextBuy, forgotten, costPerWear, pack, quotas, challenge, meets, inStyle, CATALOG, CHALLENGES, LOOK, WEATHER, GOOD, WEATHER_PRESETS, textureOf};
});
