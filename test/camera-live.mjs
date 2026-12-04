// The live viewfinder guide, end to end with the real cut-out model and Chromium's fake camera: a black tee and a
// sheet of white paper on a green bed sheet under a slightly warm light. Checks that the piece and the paper get
// outlined, that it says "Ready", that the colour is fixed from the paper it found, and that the shot is cropped
// to the piece. Then a frame with no paper: it asks for paper and never says ready.
// Usage: node test/camera-live.mjs <seed-data-dir> <out-dir>
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const [seedDir, outDir = "/tmp/rail-camlive"] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

/* ---- fake camera clips: RGB scene -> limited-range BT.601 YUV 4:2:0 (what Chromium expects from a y4m) */
const VW = 480, VH = 640, CAST = [1.0, 0.95, 0.88], TEE = [30, 30, 33], SHEET = [150, 172, 140];
function scene(withPaper) {
  const rgb = new Float32Array(VW * VH * 3); let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 10;
  for (let y = 0; y < VH; y++) for (let x = 0; x < VW; x++) {
    const u = x / VW, v = y / VH, i = (y * VW + x) * 3;
    const body = u > 0.24 && u < 0.76 && v > 0.12 && v < 0.66, sleeves = v > 0.12 && v < 0.27 && Math.abs(u - 0.5) < 0.38 - (v - 0.12) * 0.4;
    let c = SHEET;
    if (body || sleeves) c = TEE;
    if (withPaper && u > 0.62 && u < 0.9 && v > 0.74 && v < 0.94) c = [246, 246, 246];
    for (let k = 0; k < 3; k++) rgb[i + k] = Math.max(0, Math.min(255, c[k] * CAST[k] + rnd()));
  }
  return rgb;
}
function y4m(file, rgb) {
  const Y = Buffer.alloc(VW * VH), U = Buffer.alloc(VW * VH / 4), V = Buffer.alloc(VW * VH / 4);
  for (let i = 0; i < VW * VH; i++) { const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2]; Y[i] = Math.round(16 + (65.481 * r + 128.553 * g + 24.966 * b) / 255); }
  for (let y = 0; y < VH / 2; y++) for (let x = 0; x < VW / 2; x++) {
    let r = 0, g = 0, b = 0; for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) { const i = ((2 * y + dy) * VW + 2 * x + dx) * 3; r += rgb[i] / 4; g += rgb[i + 1] / 4; b += rgb[i + 2] / 4; }
    U[y * VW / 2 + x] = Math.round(128 + (-37.797 * r - 74.203 * g + 112 * b) / 255); V[y * VW / 2 + x] = Math.round(128 + (112 * r - 93.786 * g - 18.214 * b) / 255);
  }
  const frame = Buffer.concat([Buffer.from("FRAME\n"), Y, U, V]), parts = [Buffer.from(`YUV4MPEG2 W${VW} H${VH} F15:1 Ip A1:1 C420\n`)];
  for (let n = 0; n < 15; n++) parts.push(frame);
  fs.writeFileSync(file, Buffer.concat(parts));
}

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".wasm": "application/wasm", ".onnx": "application/octet-stream" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname); if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" }); fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://localhost:${server.address().port}/`;

let fail = 0;
const check = (c, m) => { if (!c) { console.error("FAIL:", m); fail++; } else console.log("ok:", m); };

async function open(clip) {
  const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${clip}`] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: "block", permissions: ["camera"] });
  const repo = new Map(); let shaN = 0; const put = (p, buf) => repo.set(p, { buf, sha: "s" + (++shaN) });
  for (const f of ["wardrobe.json", "fit-log.json", "laundry.json"]) put(f, fs.readFileSync(path.join(seedDir, f)));
  await ctx.addInitScript(() => { if (!localStorage.getItem("rail.cfg")) localStorage.setItem("rail.cfg", JSON.stringify({ owner: "Frostie4Life9", repo: "the-rail-data", branch: "main", token: "t" })); });
  await ctx.route("https://api.github.com/**", async r => {
    const q = r.request(), p = decodeURIComponent(new URL(q.url()).pathname.split("/contents/")[1] || ""), H = { "content-type": "application/json", "access-control-allow-origin": "*" };
    if (q.method() === "GET") { const f = repo.get(p); return f ? r.fulfill({ status: 200, headers: H, body: JSON.stringify({ content: f.buf.toString("base64"), sha: f.sha }) }) : r.fulfill({ status: 404, headers: H, body: "{}" }); }
    const b = JSON.parse(q.postData()); put(p, Buffer.from(b.content, "base64")); return r.fulfill({ status: 200, headers: H, body: JSON.stringify({ content: { sha: repo.get(p).sha } }) });
  });
  await ctx.route("**/fonts.googleapis.com/**", r => r.abort());
  await ctx.route("https://api.open-meteo.com/**", r => r.abort());
  const page = await ctx.newPage(), errors = []; page.on("pageerror", e => /accounts\.google\.com/.test(e.stack || "") || errors.push(String(e)));
  await page.goto(base + "#owner");
  await page.waitForFunction(() => typeof S !== "undefined" && S.wardrobe);
  await page.evaluate(() => addItemSheet());
  await page.selectOption("#a-type", "tee");
  await page.click("[data-a=camera]");
  await page.waitForFunction(() => { const v = document.querySelector(".cam video"); return v && v.videoWidth > 0 && !v.hidden; });
  return { browser, page, errors };
}

/* 1. tee + paper */
y4m(path.join(outDir, "tee-paper.y4m"), scene(true));
let { browser, page, errors } = await open(path.join(outDir, "tee-paper.y4m"));
const t0 = Date.now();
await page.waitForSelector(".cam .dyn", { timeout: 60000 });
console.log(`  first outline after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
check(await page.isVisible(".cam .dpaper"), "paper outlined");
check(!(await page.isVisible(".cam .sil")), "fixed outline gone once the live one is up");
await page.waitForSelector(".cam-shut.ready", { timeout: 30000 });
const readyS = (Date.now() - t0) / 1000;
check(readyS < 12, `says ready within a few seconds (${readyS.toFixed(1)}s; the model runs in a worker, so the page stays responsive)`);
check((await page.textContent(".cam-badge")) === "Ready", "badge says Ready");
check(await page.isVisible(".cam .dyn.ok"), "outline turns green when ready");
const box = await page.evaluate(() => { const r = document.querySelector(".cam .dyn").getBBox(); return [r.x / 300, r.y / 400, (r.x + r.width) / 300, (r.y + r.height) / 400]; });
check(box[0] > 0.06 && box[0] < 0.18 && box[2] > 0.82 && box[2] < 0.94 && box[1] > 0.08 && box[1] < 0.16 && box[3] > 0.6 && box[3] < 0.72, `outline hugs the tee ${box.map(v => v.toFixed(2))}`);
await page.screenshot({ path: path.join(outDir, "1-live-ready.png") });
await page.click(".cam-shut");
await page.waitForSelector(".cam-badge:not([hidden])");
await page.waitForFunction(() => document.querySelector(".cam-stage.review"));
const badge = await page.textContent(".cam-badge");
check(/paper/.test(badge) && !/approximate/.test(badge), `colour fixed from the paper it found: ${badge}`);
const tee = await page.evaluate(() => { const c = document.querySelector(".cam canvas"), d = c.getContext("2d").getImageData(Math.floor(c.width * 0.5), Math.floor(c.height * 0.45), 1, 1).data; return [d[0], d[1], d[2]]; });
check(Math.max(...tee) < 48 && Math.max(...tee) - Math.min(...tee) < 10, `black tee stays black and neutral ${tee}`);
await page.screenshot({ path: path.join(outDir, "2-live-review.png") });
await page.click(".cam-use");
await page.waitForSelector(".photo-pick img");
await page.waitForFunction(() => !document.querySelector(".cutbar") || !/Cutting|ready/.test(document.querySelector(".cutbar").textContent), null, { timeout: 60000 });
check(await page.inputValue("#a-colour") === "Black", `colour filled in as Black: "${await page.inputValue("#a-colour")}"`);
if (await page.isVisible("[data-a=cut-off]")) await page.click("[data-a=cut-off]");
const dims = await page.evaluate(() => new Promise(ok => { const i = document.querySelector(".photo-pick img"); const f = () => ok([i.naturalWidth, i.naturalHeight]); i.complete ? f() : i.onload = f; }));
// tee spans about 0.12-0.88 wide and 0.12-0.66 tall of a 3:4 frame -> roughly 0.76*3 : 0.54*4 = 1.06 (plus padding)
check(dims[0] / dims[1] > 0.9 && dims[0] / dims[1] < 1.25, `cropped to the piece, not the fixed frame ${dims}`);
check(!errors.length, "no page errors " + errors.join(" | "));
await browser.close();

/* 2. tee, no paper: asks for paper, never ready */
y4m(path.join(outDir, "tee-only.y4m"), scene(false));
({ browser, page, errors } = await open(path.join(outDir, "tee-only.y4m")));
await page.waitForSelector(".cam .dyn", { timeout: 60000 });
await page.waitForTimeout(4000);
check(!(await page.isVisible(".cam .dpaper")), "no paper outlined when there is none");
check(/paper/.test(await page.textContent(".cam-hint")), `asks for paper: ${await page.textContent(".cam-hint")}`);
check(!(await page.isVisible(".cam-shut.ready")), "never says ready without paper");
await page.screenshot({ path: path.join(outDir, "3-live-no-paper.png") });
check(!errors.length, "no page errors " + errors.join(" | "));
await browser.close(); server.close();
console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
