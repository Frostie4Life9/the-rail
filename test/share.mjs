// Share a fit: the card for a look on Today, in Suggest fits and in the Diary (the download fallback, since headless Chromium has no share menu).
// Saves the cards and screenshots to <out-dir>. Optional 3rd arg: a folder of .woff2 fonts (see studio.mjs) for the real type.
// Usage: node test/share.mjs <seed-data-dir> <out-dir> [fonts-dir]
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const [seedDir, outDir] = process.argv.slice(2);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
fs.mkdirSync(outDir, { recursive: true });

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

// in-memory repo
const repo = new Map(); let shaN = 0;
const put = (p, buf) => repo.set(p, { buf, sha: "s" + (++shaN) });
for (const f of ["wardrobe.json", "fit-log.json", "laundry.json"]) put(f, fs.readFileSync(path.join(seedDir, f)));
// the walk-through uses these pieces; un-hide them in the fake repo so the test doesn't depend on what's hidden in the real closet
{ const w = JSON.parse(repo.get("wardrobe.json").buf); w.items.forEach(i => { if (["6044", "6106", "6107", "8281", "6077", "6092", "8286", "8249", "6081", "8257", "6085", "8280", "8282"].includes(i.code)) i.avoid = false; });
  put("wardrobe.json", Buffer.from(JSON.stringify(w))); }
const today = new Date().toLocaleDateString("en-CA");
const log = JSON.parse(repo.get("fit-log.json").buf);
log.planned = [{ date: today, subtitle: "Provo: 62°F high / 40°F low · sunny · church or chill", fits: [
  { n: 1, name: "Sunday navy", when: "If church", note: "Tuck the button-up; black belt with the Rockports.", items: ["6044", "6106", "6107", "8281"] },
  { n: 2, name: "Olive errands", when: "No church", note: "Push the sleeves so the joggers' cuffs show.", items: ["6077", "6092", "8286", "8249"] },
  { n: 3, name: "Cord date", when: "No church · evening", note: "Jacket open so the brown tee reads.", items: ["6081", "8257", "6085", "8280"] }] }];
put("fit-log.json", Buffer.from(JSON.stringify(log)));
let writes = [], conflictOnce = true, netDown = false;

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: "block" });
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

const fontsDir = process.argv[4];
if (fontsDir) await page.route("https://fonts.googleapis.com/**", r => r.fulfill({ status: 200, contentType: "text/css", body:
  `@font-face{font-family:"Darker Grotesque";font-weight:800;src:url(data:font/woff2;base64,${fs.readFileSync(path.join(fontsDir, "DarkerGrotesque-800.woff2")).toString("base64")})}` +
  [400, 500, 600, 700].map(w => `@font-face{font-family:"Hanken Grotesk";font-weight:${w};src:url(data:font/woff2;base64,${fs.readFileSync(path.join(fontsDir, `HankenGrotesk-${w}.woff2`)).toString("base64")})}`).join("") }));
const shot = n => page.screenshot({ path: path.join(outDir, n + ".png") });
const check = (c, m) => { if (!c) { console.error("FAIL:", m); process.exitCode = 1; } else console.log("ok:", m); };
const card = async n => {
  await page.waitForSelector("#sheet.on .share-prev img", { timeout: 15000 });
  const btn = page.locator('#sheet [data-sh="go"]');
  check(!(await btn.isDisabled()) && (await btn.textContent()).trim() === "Save picture", `${n}: picture made, Save picture offered without a share menu`);
  const [dl] = await Promise.all([page.waitForEvent("download"), btn.click()]);
  const f = path.join(outDir, n + ".jpg"); await dl.saveAs(f);
  const b = fs.readFileSync(f);
  check(b[0] === 0xff && b[1] === 0xd8 && b.length > 40000, `${n}: a real JPEG (${Math.round(b.length / 1024)} KB), named ${dl.suggestedFilename()}`);
  const dims = await page.evaluate(async () => { const i = document.querySelector("#sheet .share-prev img"); await i.decode(); return [i.naturalWidth, i.naturalHeight]; });
  check(dims.join("x") === "1080x1920", `${n}: 1080x1920 (9:16)`);
  await shot(n + "-sheet");
  await page.click('#sheet [data-sh="close"]'); await page.waitForTimeout(350);
};

await page.goto(base + "#owner");
await page.click("details.gh summary");
await page.fill("#s-token", "test-token"); await page.click("[data-act=save-cfg]");
await page.waitForSelector(".fit"); await page.waitForTimeout(400);
check(await page.locator(".fit [data-act=share]").count() === 3, "every look on Today has a share button");
await shot("1-today");
await page.click(".fit:nth-of-type(2) [data-act=share]");
await card("today-look");

// Suggest fits
await page.click("[data-act=suggest]");
await page.waitForSelector('#sheet [data-s="share"]', { timeout: 15000 });
await page.click('#sheet [data-s="share"]');
await card("suggested");

// Diary: past fits from the real log
await page.click('nav.tabs [data-tab="worn"]'); await page.waitForTimeout(300);
const n = await page.locator(".entry [data-act=share-worn]").count();
if (n) { check(true, `diary shows share on ${n} fits`); await page.locator(".entry [data-act=share-worn]").first().click(); await card("diary"); }
else console.log("(no fits logged this month in the seed data; diary share not walked)");

// small phone: the look's buttons still fit on one row
await page.setViewportSize({ width: 360, height: 780 });
await page.click('nav.tabs [data-tab="today"]'); await page.waitForTimeout(400);
const fitsRow = await page.evaluate(() => { const r = document.querySelector(".fit .actions"); return r.scrollWidth <= r.clientWidth + 1; });
check(fitsRow, "360px: Wearing this + share + tweak fit on one row");
await shot("2-today-360");
check(!errors.length, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close(); server.close();
