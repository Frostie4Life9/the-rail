// Staple a piece: Suggest fits with one piece locked in. Usage: node test/staple.mjs <seed-dir> <out-dir>
import { chromium } from "playwright";
import http from "node:http"; import fs from "node:fs"; import path from "node:path";
const [seedDir, outDir] = process.argv.slice(2);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
fs.mkdirSync(outDir, { recursive: true });
const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg" };
const server = http.createServer((req, res) => { let p = decodeURIComponent(new URL(req.url, "http://x").pathname); if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p); if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" }); fs.createReadStream(f).pipe(res); }).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;
const repo = new Map(); let n = 0; const put = (p, b) => repo.set(p, { buf: b, sha: "s" + (++n) });
for (const f of ["wardrobe.json", "fit-log.json", "laundry.json"]) put(f, fs.readFileSync(path.join(seedDir, f)));
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
// iPhone SE: 320 x 568
const ctx = await browser.newContext({ viewport: { width: 320, height: 568 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, serviceWorkers: "block" });
const page = await ctx.newPage(); const errors = [];
page.on("pageerror", e => /accounts\.google\.com/.test(e.stack || "") || errors.push(e.message));
await page.route("https://fonts.googleapis.com/**", r => r.fulfill({ status: 200, body: "", contentType: "text/css" }));
await page.route("https://api.open-meteo.com/**", r => r.abort());
await page.route("https://api.github.com/**", async route => {
  const req = route.request(), p = decodeURIComponent(new URL(req.url()).pathname.split("/contents/")[1]);
  if (req.method() === "GET") { const f = repo.get(p); if (!f) return route.fulfill({ status: 404, body: "{}" });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sha: f.sha, content: f.buf.toString("base64") }) }); }
  const body = JSON.parse(req.postData()); put(p, Buffer.from(body.content, "base64"));
  return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ content: { sha: repo.get(p).sha } }) }); });
const check = (c, m) => { if (!c) { console.error("FAIL:", m); process.exitCode = 1; } else console.log("ok:", m); };
const W = JSON.parse(repo.get("wardrobe.json").buf).items, by = c => W.find(i => i.code === c);
await page.goto(base + "#owner");
await page.click("details.gh summary"); await page.fill("#s-token", "test-token"); await page.click("[data-act=save-cfg]");
await page.waitForSelector("[data-act=suggest]");
await page.click("[data-act=suggest] >> nth=0");
await page.waitForSelector("#sheet.on"); await page.waitForTimeout(1500); await page.screenshot({ path: path.join(outDir, "0.png") });
await page.waitForSelector("#sheet.on .fit", {timeout: 5000});
const codes = () => page.$$eval("#sheet .fit", els => els.map(e => [...e.querySelectorAll(".piece")].map(p => p.dataset.sxKey)));
check(await page.locator("[data-s=staple]").count() === 1, "staple chip offered");
await page.screenshot({ path: path.join(outDir, "1-before.png") });
await page.click("[data-s=staple]"); await page.waitForSelector("#sheet [data-pf]");
await page.click('#sheet [data-pf=bottom]');
const target = await page.$eval("#sheet [data-pick]", b => b.dataset.pick);
await page.screenshot({ path: path.join(outDir, "2-picker.png") });
await page.click(`#sheet [data-pick="${target}"]`); await page.waitForSelector("#sheet .fit"); await page.waitForTimeout(300);
let c = await codes();
check(c.length && c.every(x => x.includes(target)), `every fit has stapled ${by(target).name}`);
check(await page.locator("[data-s=unstaple]").count() === 1, "stapled chip shown");
await page.screenshot({ path: path.join(outDir, "3-stapled.png") });
await page.click("[data-s=again]"); await page.waitForTimeout(300);
c = await codes(); check(!c.length || c.every(x => x.includes(target)), "Show others keeps the staple");
await page.click("[data-s=unstaple]"); await page.waitForTimeout(300);
check(await page.locator("[data-s=staple]").count() === 1, "remove staple works");
// any category: a cap and shoes
for (const slot of ["shoes", "layer"]) {
  await page.click("[data-s=staple]"); await page.click(`#sheet [data-pf=${slot}]`);
  const t = await page.$eval("#sheet [data-pick]:not(.dirty)", b => b.dataset.pick);
  await page.click(`#sheet [data-pick="${t}"]`); await page.waitForTimeout(300);
  c = await codes(); check(c.every(x => x.includes(t)), `${slot} staple holds in every fit`);
  await page.click("[data-s=unstaple]"); await page.waitForTimeout(200);
}
// horizontal overflow on a 320px screen
check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no sideways overflow at 320px");
check(!errors.length, "no page errors " + errors.join("|"));
await browser.close(); server.close();
