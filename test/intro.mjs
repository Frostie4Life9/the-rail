// Open animation (#intro): cold start only, never in the way.
// Usage: node test/intro.mjs   (serves the app itself)
import { chromium } from "playwright";
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const types = { ".html":"text/html", ".js":"text/javascript", ".json":"application/json", ".png":"image/png", ".webmanifest":"application/manifest+json", ".webp":"image/webp", ".onnx":"application/octet-stream", ".wasm":"application/wasm" };
const srv = http.createServer((q, r) => {
  let f = path.join(root, decodeURIComponent(new URL(q.url, "http://x").pathname)); if (f.endsWith("/")) f += "index.html";
  fs.readFile(f, (e, b) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" }); r.end(b); } });
}).listen(0);
const base = `http://localhost:${srv.address().port}/`;
let fails = 0; const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fails++; };
const b = await chromium.launch();
// A real phone has no navigator.webdriver: pretend so the cold-start rules are what's tested.
const human = () => Object.defineProperty(Navigator.prototype, "webdriver", { get: () => false });
const shown = p => p.evaluate(() => { const e = document.getElementById("intro"); return !!e && !e.hidden && getComputedStyle(e).display !== "none"; });
async function ctx(opts = {}) { const c = await b.newContext({ viewport: { width: 375, height: 667 }, ...opts }); await c.addInitScript(human); return c; }

// Home-screen app (navigator.standalone): cold start only.
{ const c = await ctx(), p = await c.newPage(); const errs = []; p.on("pageerror", e => errs.push(String(e)));
  await c.addInitScript(() => Object.defineProperty(Navigator.prototype, "standalone", { get: () => true }));
  await p.goto(base); ok(await shown(p), "app cold start: shows");
  ok(await p.evaluate(() => !!document.querySelector("#view") && document.querySelector("#view").children.length > 0), "app renders underneath while it plays");
  ok(await p.evaluate(() => [...document.styleSheets].some(s => { try { return [...s.cssRules].some(r => r.name === "in-badge"); } catch (e) { return false; } })), "fly path worked out");
  await p.waitForTimeout(2900); ok(!(await p.$("#intro")), "gone by 2.9 s");
  await p.reload(); ok(!(await p.$("#intro")), "app reload: skipped");
  await p.goto(base); ok(!(await p.$("#intro")), "app, same session, new navigation: skipped");
  ok(!errs.some(e => /intro/i.test(e)), "no intro errors"); await c.close(); }

// Browser (PC or phone): every page load.
{ const c = await ctx({ viewport: { width: 1440, height: 900 } }), p = await c.newPage();
  await p.goto(base); ok(await shown(p), "PC browser: shows");
  const box = await p.evaluate(() => { const r = document.querySelector("#intro .stage").getBoundingClientRect(); return [r.width, r.top]; });
  ok(box[0] > 300 && box[0] <= 440 && box[1] > 0, "PC: stage sized and on screen");
  await p.waitForTimeout(2900); await p.reload(); ok(await shown(p), "PC browser reload: shows again");
  await c.close(); }

{ const c = await ctx(), p = await c.newPage(); await p.goto(base + "?v=123"); ok(!(await p.$("#intro")), "update-bar reload (?v=): skipped"); await c.close(); }
{ const c = await ctx(), p = await c.newPage(); await p.goto(base + "#id_token=x&state=y"); ok(!(await p.$("#intro")), "Google sign-in return: skipped"); await c.close(); }
{ const c = await ctx({ reducedMotion: "reduce" }), p = await c.newPage(); await p.goto(base + "?intro"); ok(!(await shown(p)), "reduced motion: skipped, even with ?intro"); await c.close(); }
{ const c = await b.newContext(), p = await c.newPage(); await p.goto(base); ok(!(await p.$("#intro")), "automated browser: skipped (other tests unaffected)"); await c.close(); }

{ const c = await ctx({ hasTouch: true, isMobile: true, deviceScaleFactor: 2 }), p = await c.newPage(); await p.goto(base);
  await p.waitForTimeout(150); const t0 = Date.now(); await p.tap("#intro", { force: true });
  await p.waitForFunction(() => !document.getElementById("intro"), null, { timeout: 1000 }).catch(() => {});
  ok(!(await p.$("#intro")) && Date.now() - t0 < 600, "tap skips at once");
  await c.close(); }

await b.close(); srv.close();
console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0);
