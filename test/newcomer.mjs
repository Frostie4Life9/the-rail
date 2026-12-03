// A brand-new tester's first look, on a small (360px) iPhone: every tab with an empty closet, Add a piece, Suggest fits,
// the home-screen hint, and long screen titles (they must shrink to fit, never break mid-word). Saves screenshots.
// Usage: FONTS=<dir with DarkerGrotesque-800.woff2, HankenGrotesk-{400..700}.woff2> node test/newcomer.mjs <seed-data-dir> <out-dir>
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const [seedDir, outDir] = process.argv.slice(2);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
fs.mkdirSync(outDir, { recursive: true });
const seedItems = JSON.parse(fs.readFileSync(path.join(seedDir, "wardrobe.json"))).items.filter(i => !i.avoid);

const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".mjs": "text/javascript", ".wasm": "application/wasm" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;

const check = (c, m) => { if (!c) { console.error("FAIL:", m); process.exitCode = 1; } else console.log("ok:", m); };
const until = async (fn, ms = 8000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) return false; await new Promise(r => setTimeout(r, 100)); } return true; };
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});

async function friend(tag) {
  const files = new Map(); let n = 0;
  const me = { name: "Jordan Lee", email: "jordan@example.com", owner: false, storage: "account" };
  const ctx = await browser.newContext({ viewport: { width: 360, height: 760 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", serviceWorkers: "block" });
  await ctx.addInitScript(m => { if (!localStorage.getItem("rail.cfg")) localStorage.setItem("rail.cfg", JSON.stringify({ mode: "account", session: "sess", me: m, owner: "", repo: "", token: "", branch: "main" })); }, me);
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.on("console", m => m.type() === "error" && !/Failed to load resource|fonts\./.test(m.text()) && errors.push(m.text()));
  const FD = process.env.FONTS;
  await page.route("https://fonts.googleapis.com/**", r => { const face = (fam, f, w) => `@font-face{font-family:"${fam}";src:url(https://fonts.gstatic.com/${f});font-weight:${w}}`;
    r.fulfill({ status: 200, contentType: "text/css", body: face("Darker Grotesque", "DarkerGrotesque-800.woff2", 800) + [400,500,600,700].map(w => face("Hanken Grotesk", `HankenGrotesk-${w}.woff2`, w)).join("") }); });
  await page.route("https://fonts.gstatic.com/**", r => !FD ? r.abort() : r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(path.join(FD, new URL(r.request().url()).pathname.slice(1))) }));
  await page.route("https://api.open-meteo.com/**", r => r.abort());
  await page.route("https://rail-api.skyfro04.workers.dev/**", async route => {
    const req = route.request(), u = new URL(req.url()), json = (s, b) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
    if (u.pathname === "/me") return json(200, { token: "sess", me });
    if (u.pathname.startsWith("/files/")) {
      const p = decodeURIComponent(u.pathname.slice(7)), cur = files.get(p);
      if (req.method() === "GET") return cur ? json(200, { content: cur.b64, sha: cur.sha }) : json(404, { error: "Not found" });
      const b = JSON.parse(req.postData());
      if ((cur && b.sha !== cur.sha) || (!cur && b.sha)) return json(409, { error: "conflict" });
      files.set(p, { b64: b.content, sha: "s" + (++n) }); return json(200, { sha: "s" + n });
    }
    return json(404, { error: "?" });
  });
  const file = p => files.has(p) ? JSON.parse(Buffer.from(files.get(p).b64, "base64").toString()) : null;
  const add = async slot => {
    const it = seedItems.find(i => i.slot === slot && !add.used.has(i.code)); add.used.add(it.code);
    await page.evaluate(x => run("addItem", { item: { code: null, name: x.name, colour: x.colour, type: x.type, slot: x.slot, avoid: false, photo: x.photo, added: todayStr() } }), it);
  };
  add.used = new Set();
  await page.goto(base);
  return { page, errors, file, add, shot: n => page.screenshot({ path: path.join(outDir, tag + "-" + n + ".png"), fullPage: true }) };
}
const F = await friend("w");
const P = F.page;
await P.waitForTimeout(1500);
await F.shot("1-today");
check(await P.isVisible(".a2hs"), "iPhone visitor in Safari sees the home-screen hint");
for (const [t, n] of [["closet", "2-closet"], ["hamper", "3-hamper"], ["worn", "4-diary"]]) { await P.click(`nav.tabs [data-tab=${t}]`); await P.waitForTimeout(600); await F.shot(n); }
await P.click(".gear >> nth=0"); await P.waitForTimeout(600); await F.shot("5-settings");
await P.click("nav.tabs [data-tab=closet]"); await P.waitForTimeout(400);
await P.evaluate(() => addItemSheet()); await P.waitForTimeout(800); await F.shot("6-add");
await P.keyboard.press("Escape"); await P.waitForTimeout(400);
await P.click("nav.tabs [data-tab=today]"); await P.waitForTimeout(400);
await P.evaluate(() => suggestSheet()); await P.waitForTimeout(1200); await F.shot("7-suggest");
await P.evaluate(() => { tab = "worn"; document.querySelectorAll(".sheet, .scrim").forEach(e => e.remove()); render(); }); await P.waitForTimeout(300);
for (const m of ["september", "wednesday", "november"]) {
  const r = await P.evaluate(m => { const h = document.querySelector(".mast h1"); h.textContent = m; h.setAttribute("style", fitTitle(m, 92)); const b = h.getBoundingClientRect(); return {w: Math.round(b.width), h: Math.round(b.height), sw: h.scrollWidth, fs: getComputedStyle(h).fontSize}; }, m);
  check(r.h < 60 && r.sw <= r.w + 1, `${m} fits on one line (${r.fs})`);
}
await F.shot("8-diary-sept");

check(!F.errors.length, "no page errors " + F.errors.join(" | "));
await browser.close(); server.close();
