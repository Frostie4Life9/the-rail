// Style focus in the app: Settings saves styles, Today and Suggest fits follow the day's style, pieces get a dressiness level.
// Usage: node test/styles-ui.mjs <seed-data-dir> <out-dir>
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const [seedDir, outDir] = process.argv.slice(2);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
fs.mkdirSync(outDir, { recursive: true });

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".jpg": "image/jpeg" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;

// in-memory repo
const repo = new Map(); let shaN = 0;
const put = (p, buf) => repo.set(p, { buf, sha: "s" + (++shaN) });
for (const f of ["wardrobe.json", "fit-log.json", "laundry.json"]) put(f, fs.readFileSync(path.join(seedDir, f)));
const today = new Date().toLocaleDateString("en-CA");
// a few dressier pieces next to the owner's closet (photos borrowed from existing tiles)
const W0 = JSON.parse(repo.get("wardrobe.json").buf), ph = W0.items.find(i => i.photo)?.photo;
const add = (code, type, slot, name, colour) => W0.items.push({ code, type, slot, name, colour, photo: ph, avoid: false });
add("9101", "blazer", "layer", "Navy blazer", "navy"); add("9102", "dressshirt", "top", "Oxford dress shirt", "light blue");
add("9103", "chinos", "bottom", "Chinos", "khaki"); add("9104", "loafers", "shoes", "Penny loafers", "brown");
add("9105", "belt", "belt", "Leather belt", "brown"); add("9106", "dressshirt", "top", "Dress shirt", "white");
put("wardrobe.json", Buffer.from(JSON.stringify(W0)));
const log = JSON.parse(repo.get("fit-log.json").buf); log.planned = (log.planned || []).filter(p => p.date !== today); put("fit-log.json", Buffer.from(JSON.stringify(log)));
let writes = [], conflictOnce = true, netDown = false;

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, serviceWorkers: "block" });
const page = await ctx.newPage();
const errors = []; page.on("pageerror", e => /accounts\.google\.com/.test(e.stack || "") || errors.push(e.message)); page.on("console", m => m.type() === "error" && !/Failed to load resource|fonts\./.test(m.text()) && errors.push(m.text()));
await page.route("https://fonts.googleapis.com/**", r => r.fulfill({ status: 200, body: "", contentType: "text/css" }));
await page.route("https://api.github.com/**", async route => {
  if (netDown) return route.abort("internetdisconnected");
  const req = route.request(), u = new URL(req.url());
  if (req.headers().authorization !== "Bearer test-token") return route.fulfill({ status: 401, body: JSON.stringify({ message: "Bad credentials" }) });
  const p = decodeURIComponent(u.pathname.split("/contents/")[1]);
  if (req.method() === "GET") {
    const f = repo.get(p); if (!f) return route.fulfill({ status: 404, body: JSON.stringify({ message: "Not Found" }) });
    if ((req.headers().accept || "").includes("raw")) return route.fulfill({ status: 200, body: f.buf, contentType: "image/jpeg" });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sha: f.sha, content: f.buf.toString("base64") }) });
  }
  const body = JSON.parse(req.postData()); const cur = repo.get(p);
  if (p === "fit-log.json" && conflictOnce) { conflictOnce = false; put(p, cur.buf); return route.fulfill({ status: 409, body: JSON.stringify({ message: "conflict" }) }); }
  if (cur && body.sha !== cur.sha) return route.fulfill({ status: 409, body: JSON.stringify({ message: "sha mismatch" }) });
  if (!cur && body.sha) return route.fulfill({ status: 409, body: "{}" });
  put(p, Buffer.from(body.content, "base64")); writes.push(p);
  return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ content: { sha: repo.get(p).sha } }) });
});

const shot = n => page.screenshot({ path: path.join(outDir, n + ".png"), fullPage: true });
const until = async (fn, ms = 8000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) return false; await new Promise(r => setTimeout(r, 100)); } return true; };
const wardJ = () => JSON.parse(repo.get("wardrobe.json").buf), logJ = () => JSON.parse(repo.get("fit-log.json").buf);
const check = (c, m) => { if (!c) { console.error("FAIL:", m); process.exitCode = 1; } else console.log("ok:", m); };
const by = c => W0.items.find(i => i.code === c);

await page.route("https://api.open-meteo.com/**", r => r.abort());
await page.goto(base + "#owner");
await page.click("details.gh summary"); await page.fill("#s-token", "test-token"); await page.click("[data-act=save-cfg]");
await page.waitForSelector("[data-act=suggest]");
check(!(await page.$(".day-style")), "one style (casual): no style row on Today");

// Settings: casual is on by default; add business casual
await page.click(".gear >> nth=0"); await page.waitForSelector("text=Styles you dress for");
const on = async k => (await page.getAttribute(`[data-act=style-pick][data-k=${k}]`, "aria-pressed")) === "true";
check(await on("casual") && !(await on("bizcas")), "no saved styles = casual");
await page.click("[data-act=style-pick][data-k=bizcas]");
check(await until(() => JSON.stringify(wardJ().rules?.styles) === '["casual","bizcas"]'), "styles saved to wardrobe.json");
await shot("settings-styles");

// Today: pick business casual for the day
await page.evaluate(() => { tab = "today"; render(); });
await page.waitForSelector(".day-style");
check((await page.$$(".day-style .chip")).length === 2, "two styles: Today shows a style row");
await page.click(".day-style [data-k=bizcas]");
check(await page.getAttribute(".day-style [data-k=bizcas]", "aria-pressed") === "true", "picked business casual for today");
await shot("today-style");

// Suggest fits follows it
await page.click("[data-act=suggest] >> nth=0"); await page.waitForSelector("#sheet.on .fit"); await page.waitForTimeout(300);
check(await page.getAttribute("#sheet [data-s=style][data-k=bizcas]", "aria-pressed") === "true", "Suggest fits opens on today's style");
const occ = await page.$$eval("#sheet [aria-label=Occasion] .chip", els => els.map(e => e.textContent));
check(occ.includes("Work") && !occ.includes("Chill"), "work style: Work chip, no Chill " + occ);
const got = await page.$$eval("#sheet .fit", els => els.map(e => [...e.querySelectorAll(".piece")].map(p => p.dataset.sxKey)));
check(got.length && got.every(f => !f.some(c => ["tee", "hoodie", "joggers", "cap", "shorts"].includes(by(c)?.type))), "business casual fits: no tees, hoodies, joggers, shorts or caps");
check(got.some(f => f.includes("9105")), "a belt shows up");
await shot("suggest-bizcas");
await page.click("#sheet [data-s=style][data-k=casual]"); await page.waitForTimeout(300);
check(await page.evaluate(() => localStorage.getItem("rail.style")) === '"casual"', "switching in Suggest fits remembers the day's style");
await page.click("#sheet [data-s=style][data-k=bizcas]"); await page.waitForTimeout(300);
await page.click('[data-s=wear][data-i="0"]'); await page.waitForSelector("#w-name"); await page.click("[data-w=save]");
check(await until(() => logJ().worn.some(w => w.date === today && w.style === "bizcas")), "logged fit keeps its style for learning");

// a piece's dressiness: guessed, can be changed, and picking the guess clears it
await page.evaluate(() => { closeSheet(); itemSheet("9101"); }); await page.waitForSelector(".lvl");
check(await page.getAttribute(".lvl [data-v='4']", "aria-pressed") === "true", "blazer guessed at 4");
await shot("item-dressiness");
await page.click(".lvl [data-v='5']");
check(await until(() => wardJ().items.find(i => i.code === "9101").formality === 5), "set to 5");
await page.waitForTimeout(300); await page.click(".lvl [data-v='4']");
check(await until(() => wardJ().items.find(i => i.code === "9101").formality == null), "back to the guess clears it");

// add sheet leads with dressy types now
await page.evaluate(() => { closeSheet(); addItemSheet(); }); await page.waitForSelector("#a-type");
check(await page.$eval("#a-type option", o => o.value) === "blazer", "add sheet: Blazer first for a business casual closet");
await page.evaluate(() => closeSheet());

// down to business casual only: no row on Today; the last style can't be switched off
await page.click(".gear >> nth=0"); await page.waitForSelector("text=Styles you dress for");
await page.click("[data-act=style-pick][data-k=casual]");
check(await until(() => JSON.stringify(wardJ().rules?.styles) === '["bizcas"]'), "casual off");
await page.waitForTimeout(300); await page.click("[data-act=style-pick][data-k=bizcas]"); await page.waitForTimeout(500);
check(JSON.stringify(wardJ().rules?.styles) === '["bizcas"]', "can't switch off the last style");
await page.evaluate(() => { tab = "today"; render(); });
check(!(await page.$(".day-style")), "one style: row gone");
// the Google sign-in script can't load in the test sandbox; that error isn't the app's
const real = errors.filter(e => !/gis is not defined/.test(e));
check(!real.length, "no page errors " + real.join(" | "));
await browser.close(); server.close();
