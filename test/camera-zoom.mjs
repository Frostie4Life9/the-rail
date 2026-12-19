// 0.5x button on the camera: iPhone-style (separate ultra-wide device), Chrome-style (track zoom < 1), and no wide lens (no button).
// Usage: node test/camera-zoom.mjs
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname); if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p); if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": { ".html": "text/html", ".js": "text/javascript" }[path.extname(f)] || "application/octet-stream" }); fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://localhost:${server.address().port}/`;
let fail = 0; const check = (c, m) => { if (!c) { console.error("FAIL:", m); fail++; } else console.log("ok:", m); };
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
async function run(kind) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block", permissions: ["camera"] });
  await ctx.addInitScript(kind => {
    window.__gum = [];
    const md = navigator.mediaDevices, gum = md.getUserMedia.bind(md);
    md.getUserMedia = async c => { window.__gum.push(JSON.stringify(c.video)); return gum({ audio: false, video: true }); };
    if (kind === "dev") md.enumerateDevices = async () => [{ kind: "videoinput", label: "Back Camera", deviceId: "main" }, { kind: "videoinput", label: "Back Ultra Wide Camera", deviceId: "ultra" }, { kind: "videoinput", label: "Front Camera", deviceId: "front" }];
    if (kind === "none") md.enumerateDevices = async () => [{ kind: "videoinput", label: "Back Camera", deviceId: "main" }];
    if (kind === "zoom") {
      md.enumerateDevices = async () => [];
      const T = MediaStreamTrack.prototype; window.__zoom = [];
      T.getCapabilities = () => ({ zoom: { min: 0.5, max: 10, step: 0.1 } });
      T.applyConstraints = async c => { window.__zoom.push(c.advanced[0].zoom); };
    }
    localStorage.setItem("rail.cfg", JSON.stringify({ owner: "x", repo: "y", branch: "main", token: "t" }));
  }, kind);
  await ctx.route("**/*", r => /localhost/.test(r.request().url()) ? r.continue() : r.abort());
  const page = await ctx.newPage(); const errs = []; page.on("pageerror", e => errs.push(String(e)));
  await page.goto(base);
  await page.waitForFunction(() => typeof openCamera === "function");
  await page.evaluate(() => { window.__p = openCamera("tee"); });
  await page.waitForSelector(".cam-stage video");
  await page.waitForTimeout(800);
  const vis = () => page.evaluate(() => { const b = document.querySelector(".cam-zoom"); return !!b && !b.hidden && getComputedStyle(b).display !== "none"; });
  const pressed = () => page.evaluate(() => document.querySelector(".cam-zoom").getAttribute("aria-pressed"));
  if (kind === "none") check(!(await vis()), "no wide lens: no 0.5x button");
  else {
    check(await vis(), kind + ": 0.5x button shows");
    await page.click(".cam-zoom"); await page.waitForTimeout(600);
    check(await pressed() === "true", kind + ": pressed after tap");
    if (kind === "dev") check((await page.evaluate(() => window.__gum)).length === 2, "dev: a second camera was opened for the wide lens");
    else check((await page.evaluate(() => window.__zoom)).join() === "0.5", "zoom: constraint 0.5 applied");
    await page.click(".cam-zoom"); await page.waitForTimeout(600);
    check(await pressed() === "false", kind + ": back to normal on second tap");
    if (kind === "zoom") check((await page.evaluate(() => window.__zoom)).join() === "0.5,1", "zoom: then 1");
  }
  check(errs.length === 0, kind + ": no page errors " + errs.join(";"));
  await ctx.close();
}
for (const k of ["dev", "zoom", "none"]) await run(k);
await browser.close(); server.close();
console.log(fail ? "FAILED" : "all passed"); process.exit(fail ? 1 : 0);
