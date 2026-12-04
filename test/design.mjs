// Design pass: walks every screen as a tester (no owner apps bar) on a small iPhone (375x667) and a big one (390x844),
// light and dark, for a full closet and for small ones, and saves screenshots to compare before/after.
// Usage: [FONTS=<dir>] [SIZES=375x667,390x844] node test/design.mjs <out-dir> <seed-dir>...   (each seed dir: wardrobe.json, fit-log.json, laundry.json)
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const [outDir, ...seeds] = process.argv.slice(2);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
fs.mkdirSync(outDir, { recursive: true });
const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".mjs": "text/javascript", ".wasm": "application/wasm" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname); if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" }); fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;
let fails = 0; const check = (ok, msg) => { console.log((ok ? "ok   " : "FAIL ") + msg); if (!ok) fails++; };

const browser = await chromium.launch();
const sizes = (process.env.SIZES || "375x667,390x844").split(",").map(s => s.split("x").map(Number));
for (const seedDir of seeds) {
  const seed = path.basename(seedDir);
  for (const [w, h] of sizes) for (const scheme of ["light", "dark"]) {
    const repo = new Map(); let shaN = 0;
    const put = (p, buf) => repo.set(p, { buf, sha: "s" + (++shaN) });
    for (const f of ["wardrobe.json", "fit-log.json", "laundry.json"]) put(f, fs.readFileSync(path.join(seedDir, f)));
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, serviceWorkers: "block", colorScheme: scheme, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = []; page.on("pageerror", e => errors.push(e.message));
    await page.route("https://accounts.google.com/**", r => r.abort());
    const fontDir = process.env.FONTS;   // DarkerGrotesque-800.woff2, HankenGrotesk-{400..700}.woff2 (from @fontsource)
    await page.route("https://fonts.googleapis.com/**", r => {
      const face = (fam, file, wt) => fontDir && fs.existsSync(path.join(fontDir, file)) ? `@font-face{font-family:"${fam}";src:url(https://fonts.gstatic.com/${file});font-weight:${wt}}` : "";
      r.fulfill({ status: 200, contentType: "text/css", body: face("Darker Grotesque", "DarkerGrotesque-800.woff2", 800) + [400, 500, 600, 700].map(wt => face("Hanken Grotesk", `HankenGrotesk-${wt}.woff2`, wt)).join("") });
    });
    await page.route("https://fonts.gstatic.com/**", r => {
      const f = fontDir && path.join(fontDir, path.basename(new URL(r.request().url()).pathname));
      return f && fs.existsSync(f) ? r.fulfill({ status: 200, body: fs.readFileSync(f), contentType: "font/woff2" }) : r.abort();
    });
    await page.route("https://api.open-meteo.com/**", r => r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time: [new Date().toLocaleDateString("en-CA")], temperature_2m_max: [52], temperature_2m_min: [34], precipitation_probability_max: [10], snowfall_sum: [0], wind_speed_10m_max: [8], weather_code: [2] } }) }));
    await page.route("https://api.github.com/**", async route => {
      const req = route.request(), u = new URL(req.url()), p = decodeURIComponent(u.pathname.split("/contents/")[1]);
      if (req.method() === "GET") {
        const f = repo.get(p); if (!f) return route.fulfill({ status: 404, body: JSON.stringify({ message: "Not Found" }) });
        if ((req.headers().accept || "").includes("raw")) return route.fulfill({ status: 200, body: f.buf, contentType: "image/jpeg" });
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sha: f.sha, content: f.buf.toString("base64") }) });
      }
      const body = JSON.parse(req.postData()); put(p, Buffer.from(body.content, "base64"));
      return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ content: { sha: repo.get(p).sha } }) });
    });
    const tag = `${seed}-${w}-${scheme}`;
    const shot = (n, full = false) => page.screenshot({ path: path.join(outDir, `${tag}-${n}.png`), fullPage: full });
    const asTester = () => page.evaluate(() => document.documentElement.classList.remove("rail-owner"));
    await page.goto(base + "#owner");
    await page.click("details.gh summary"); await page.fill("#s-token", "t"); await page.click("[data-act=save-cfg]");
    await page.waitForSelector(".mast h1"); await page.waitForTimeout(1200); await asTester();
    await shot("1-today");
    for (const t of ["closet", "hamper", "worn"]) {
      await page.click(`nav.tabs [data-tab=${t}]`); await page.waitForTimeout(700); await asTester();
      await shot(`2-${t}`);
      if (t === "closet") {
        await page.evaluate(() => scrollTo(0, 400)); await page.waitForTimeout(400); await shot("2-closet-scrolled");
        if (await page.evaluate(() => document.documentElement.scrollHeight > innerHeight + 200)) {
          check(await page.evaluate(() => document.querySelector("#minibar").classList.contains("on")), tag + ": slim title bar shows once the title scrolls away");
          const fw = await page.evaluate(() => document.querySelector(".fab").getBoundingClientRect().width);
          check(fw < 60, tag + ": Add a piece folds to a round button on scroll " + fw);
        }
        await page.evaluate(() => scrollTo(0, 0));
      }
    }
    await page.click(".gear"); await page.waitForTimeout(600); await asTester(); await shot("3-settings");
    await page.click("nav.tabs [data-tab=today]").catch(() => {}); await page.waitForTimeout(400);
    const sug = page.locator("[data-act=suggest]").first();
    if (await sug.count()) { await sug.click(); await page.waitForTimeout(1500); await shot("4-suggest"); }
    check(!errors.length, tag + ": no page errors " + errors.join(" | "));
    await ctx.close();
  }
}
await browser.close(); server.close();
console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0);
