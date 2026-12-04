// "Add a bunch", end to end with the real cut-out model and Chromium's fake camera. The clip lays down a navy tee,
// takes it away, then lays down khaki pants, each with white paper beside it, on a green sheet under a warm light.
// Checks: the camera stays open and the auto-shutter shoots each piece once (no double while the tee stays put),
// the queue cuts both out, measures the colour, guesses tee / pants and names them; one-tap type fix and renaming work;
// Save all adds both pieces with their photos; a session left unsaved survives a reload and can be discarded.
// Usage: node test/bunch.mjs <seed-data-dir> <out-dir>
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { SHAPES, inPoly } from "./fixtures/shapes.mjs";

const [seedDir, outDir = "/tmp/rail-bunch"] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

/* ---- the clip: scenes over time, RGB -> limited-range BT.601 YUV 4:2:0 */
const VW = 360, VH = 480, FPS = 4, CAST = [1.0, 0.95, 0.88], SHEET = [150, 172, 140];
const TEE = [32, 40, 78], PANTS = [190, 165, 120];
function scene(shape, colour) {
  const rgb = new Float32Array(VW * VH * 3); let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 10;
  const P = shape && SHAPES[shape];
  for (let y = 0; y < VH; y++) for (let x = 0; x < VW; x++) {
    const u = x / VW, v = y / VH, i = (y * VW + x) * 3;
    let c = SHEET;
    if (P && inPoly(P, u * 300, v * 400)) c = colour;
    if (u > 0.68 && u < 0.92 && v > 0.82 && v < 0.96) c = [246, 246, 246];
    for (let k = 0; k < 3; k++) rgb[i + k] = Math.max(0, Math.min(255, c[k] * CAST[k] + rnd()));
  }
  return rgb;
}
function yuv(rgb) {
  const Y = Buffer.alloc(VW * VH), U = Buffer.alloc(VW * VH / 4), V = Buffer.alloc(VW * VH / 4);
  for (let i = 0; i < VW * VH; i++) { const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2]; Y[i] = Math.round(16 + (65.481 * r + 128.553 * g + 24.966 * b) / 255); }
  for (let y = 0; y < VH / 2; y++) for (let x = 0; x < VW / 2; x++) {
    let r = 0, g = 0, b = 0; for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) { const i = ((2 * y + dy) * VW + 2 * x + dx) * 3; r += rgb[i] / 4; g += rgb[i + 1] / 4; b += rgb[i + 2] / 4; }
    U[y * VW / 2 + x] = Math.round(128 + (-37.797 * r - 74.203 * g + 112 * b) / 255); V[y * VW / 2 + x] = Math.round(128 + (112 * r - 93.786 * g - 18.214 * b) / 255);
  }
  return Buffer.concat([Buffer.from("FRAME\n"), Y, U, V]);
}
function clip(file, parts) {
  const fd = fs.openSync(file, "w");
  fs.writeSync(fd, `YUV4MPEG2 W${VW} H${VH} F${FPS}:1 Ip A1:1 C420\n`);
  for (const [shape, colour, secs] of parts) { const f = yuv(scene(shape, colour)); for (let n = 0; n < secs * FPS; n++) fs.writeSync(fd, f); }
  fs.closeSync(fd);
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

const file = path.join(outDir, "bunch.y4m");
clip(file, [["tee", TEE, 22], [null, null, 4], ["pants", PANTS, 22], [null, null, 12]]);

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${file}`] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: "block", permissions: ["camera"] });
const repo = new Map(); let shaN = 0; const put = (p, buf) => repo.set(p, { buf, sha: "s" + (++shaN) });
for (const f of ["wardrobe.json", "fit-log.json", "laundry.json"]) put(f, fs.readFileSync(path.join(seedDir, f)));
const before = JSON.parse(repo.get("wardrobe.json").buf).items.length;
await ctx.addInitScript(() => { if (!localStorage.getItem("rail.cfg")) localStorage.setItem("rail.cfg", JSON.stringify({ owner: "Frostie4Life9", repo: "the-rail-data", branch: "main", token: "t" })); });
await ctx.route("https://api.github.com/**", async r => {
  const q = r.request(), p = decodeURIComponent(new URL(q.url()).pathname.split("/contents/")[1] || ""), H = { "content-type": "application/json", "access-control-allow-origin": "*" };
  if (q.method() === "GET") { const f = repo.get(p); return f ? r.fulfill({ status: 200, headers: H, body: JSON.stringify({ content: f.buf.toString("base64"), sha: f.sha }) }) : r.fulfill({ status: 404, headers: H, body: "{}" }); }
  const b = JSON.parse(q.postData()); put(p, Buffer.from(b.content, "base64")); return r.fulfill({ status: 200, headers: H, body: JSON.stringify({ content: { sha: repo.get(p).sha } }) });
});
await ctx.route("**/fonts.googleapis.com/**", r => r.abort());
await ctx.route("https://api.open-meteo.com/**", r => r.abort());
await ctx.route("https://accounts.google.com/**", r => r.abort());
const page = await ctx.newPage(), errors = []; page.on("pageerror", e => errors.push(String(e)));
await page.goto(base + "#owner");
await page.waitForFunction(() => typeof S !== "undefined" && S.wardrobe);

/* 1. from the add sheet, Add a bunch opens the camera with "Any piece" picked */
await page.evaluate(() => addItemSheet());
await page.waitForSelector("#sheet.on [data-a=bunch]"); await page.waitForTimeout(400);
await page.screenshot({ path: path.join(outDir, "0-add-sheet.png") });
await page.click("[data-a=bunch]");
await page.waitForFunction(() => { const v = document.querySelector(".cam video"); return v && v.videoWidth > 0 && !v.hidden; });
const t0 = Date.now();
check(await page.getAttribute(".cam [data-ct=auto]", "aria-pressed") === "true", "Any piece is picked");
check(await page.isVisible(".cam-done"), "Done button is there");

/* 2. the auto-shutter takes the tee once */
await page.waitForFunction(() => BT.shots.length >= 1, null, { timeout: 25000 });
const firstAt = (Date.now() - t0) / 1000;
console.log(`  first auto shot after ${firstAt.toFixed(1)}s`);
check(await page.isVisible(".cam-auto[aria-pressed=true]"), "auto-shoot is on");
await page.screenshot({ path: path.join(outDir, "1-shot-taken.png") });
await page.waitForTimeout(Math.max(0, Math.min(6000, (20 - firstAt) * 1000)));
const still = await page.evaluate(() => BT.shots.length);
check(still === 1, `the tee stayed put and was shot once (${still})`);
await page.waitForFunction(() => BT.shots.length >= 2, null, { timeout: 40000 });
await page.waitForTimeout(6000);
const n = await page.evaluate(() => BT.shots.length);
check(n === 2, `pants shot too, two shots in all (${n})`);
check(/Done, 2/.test(await page.textContent(".cam-done")), "Done shows the count");
await page.screenshot({ path: path.join(outDir, "2-camera.png") });

/* 3. review grid: both worked out in the background */
await page.click(".cam-done");
await page.waitForSelector(".bgrid .bcard");
await page.screenshot({ path: path.join(outDir, "3-review-working.png") });
await page.waitForFunction(() => !batchPending(), null, { timeout: 90000 });
await page.waitForTimeout(300);
const got = await page.evaluate(() => BT.shots.map(b => ({ ok: b.ok, type: bType(b), name: bName(b), colour: bColour(b), how: b.how, opts: b.guess && b.guess.options })));
console.log("  ", JSON.stringify(got));
check(got[0].ok && got[1].ok, "both cut out");
check(got[0].how === "paper" && got[1].how === "paper", "colour fixed from the paper for both");
check(got[0].type === "tee", `first guessed tee (${got[0].type})`);
check(["trousers", "chinos", "slacks", "joggers"].includes(got[1].type), `second guessed pants (${got[1].type})`);
check(/navy/i.test(got[0].colour), `tee measured navy (${got[0].colour})`);
check(/tee$/.test(got[0].name) && got[0].name.toLowerCase().startsWith(got[0].colour.toLowerCase()), `tee named from colour and type (${got[0].name})`);
check(!(await page.isDisabled("[data-bb=save]")), "Save all is ready");
check(/Save all 2/.test(await page.textContent("[data-bb=save]")), "Save all says 2");
await page.screenshot({ path: path.join(outDir, "4-review.png") });

/* 4. one tap fixes a type (and the name follows); rename the other */
const alt = await page.evaluate(() => [...document.querySelectorAll(".bcard")[0].querySelectorAll("[data-bb=type]")].map(b => b.dataset.k).find(k => k !== "tee"));
await page.click(`.bcard:nth-child(1) [data-bb=type][data-k=${alt}]`);
const fixed = await page.evaluate(() => ({ type: bType(BT.shots[0]), name: bName(BT.shots[0]) }));
check(fixed.type === alt, `one tap: type is now ${fixed.type}, name ${fixed.name}`);
await page.click(".bcard:nth-child(2) [data-bb=edit]");
await page.fill("#b-name", "Weekend khakis");
await page.screenshot({ path: path.join(outDir, "5-edit.png") });
await page.click("[data-bb=back]");
check(await page.textContent(".bcard:nth-child(2) .bn") === "Weekend khakis", "renamed in the grid");

/* 5. Save all */
await page.click("[data-bb=save]");
await page.waitForFunction(() => !BT.shots.length && !queue.length && !syncing, null, { timeout: 30000 });
const w = JSON.parse(repo.get("wardrobe.json").buf), added = w.items.slice(before);
check(added.length === 2, `two pieces added (${added.length})`);
check(added[0] && added[0].type === alt && added[0].slot === "top", `first saved as ${added[0] && added[0].type}`);
check(added[1] && added[1].name === "Weekend khakis" && added[1].slot === "bottom", `second saved as ${added[1] && added[1].name}`);
check(added.every(i => /\.cut\.(webp|png)$/.test(i.photo) && repo.has(i.photo) && repo.has(i.photo_full)), "cut-outs and originals uploaded");
check(added.every(i => i.hex && i.colour_ref === "paper"), "measured colour kept");
check(await page.evaluate(() => !BT.shots.length && !localStorage.getItem("rail.batch").includes("id")), "batch cleared after saving");
check(await page.evaluate(() => !JSON.stringify(localStorage.getItem("rail.queue") || "").includes("b64")), "no photo data in localStorage");

/* 6. an unsaved session survives a reload */
await page.evaluate(() => batchStart());
await page.waitForFunction(() => { const v = document.querySelector(".cam video"); return v && v.videoWidth > 0 && !v.hidden; });
await page.click(".cam-auto");   // auto off: shoot by hand
check(await page.getAttribute(".cam-auto", "aria-pressed") === "false", "auto-shoot turns off");
await page.click(".cam-shut");
await page.waitForFunction(() => BT.shots.length === 1);
await page.click(".cam-done");
await page.waitForFunction(() => !batchPending(), null, { timeout: 60000 });
await page.reload();
await page.waitForFunction(() => typeof S !== "undefined" && S.wardrobe);
await page.waitForSelector(".bwait");
check(/1 photo waiting/.test(await page.textContent(".bwait")), "Today shows the photo waiting");
await page.click("[data-act=batch-review]");
await page.waitForSelector(".bgrid .bcard img[src^='blob:']", { timeout: 10000 });
check(true, "its photo comes back after the reload");
await page.click("[data-bb=discard]");
await page.click("[data-bb=discard]");
await page.waitForFunction(() => !BT.shots.length && !document.querySelector(".bwait"));
check(true, "discarded");
check(await page.evaluate(() => ls("rail.autoshoot")) === false, "auto-shoot setting remembered");
await page.evaluate(() => ls("rail.autoshoot", true));

check(!errors.length, "no page errors " + errors.join(" | "));
await browser.close(); server.close();
console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
