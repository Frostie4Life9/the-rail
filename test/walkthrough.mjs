// A new tester's whole first session on a small iPhone (375x667, Safari), against the real Worker (Miniflare) and the
// real cut-out model with a fake camera: sign up with an invite link, add five pieces with Add a bunch, add shoes and
// socks from photos, pick casual + business, suggest business and casual fits, wear one, share it to the profile, set
// up the profile, get a friend request and accept it, and use the closet tools. Screenshots of every step.
import { chromium } from "playwright";
import { Miniflare } from "miniflare";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { webcrypto as crypto } from "node:crypto";
import { SHAPES, inPoly } from "./fixtures/shapes.mjs";

const [outDir = "/tmp/walkthrough"] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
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


const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CID = "211568421361-rfta90ubrdr19dki5k170i4ocrimt8l6.apps.googleusercontent.com";

const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
const b64u = b => Buffer.from(b).toString("base64url");
async function gtoken(claims) {
  const h = b64u(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const p = b64u(JSON.stringify({ iss: "https://accounts.google.com", aud: CID, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims }));
  return h + "." + p + "." + b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(h + "." + p)));
}

const mf = new Miniflare({
  modules: true, scriptPath: "worker/rail-api.js", script: fs.readFileSync(path.join(root, "worker/rail-api.js"), "utf8"),
  compatibilityDate: "2026-08-01", d1Databases: ["DB"],
  bindings: { GOOGLE_CLIENT_ID: CID, OWNER_EMAIL: "owner@example.com", SECRET: "s", ALLOW_ORIGINS: "http://127.0.0.1", OWNER_REPO: "Frostie4Life9/the-rail-data", __TEST_JWKS: [jwk] },
  outboundService: req => fakeGitHub(req.method, req.url, req.headers.get("authorization"), req.method === "PUT" ? req.text() : null)
});
// One fake GitHub repo, reached by the app directly (token mode) and by the Worker (after the hand-over).
const ghRepo = new Map([["wardrobe.json", { text: JSON.stringify({ next_code: 9001, items: [{ code: "6039", name: "Rugby", colour: "charcoal", type: "collared", slot: "top" }] }), sha: "g0" }],
  ["fit-log.json", { text: JSON.stringify({ planned: [], worn: [] }), sha: "g1" }], ["laundry.json", { text: JSON.stringify({ wash_after: {}, washed: {}, dirtied: {} }), sha: "g2" }]]);
let ghN = 2;
async function fakeGitHub(method, url, auth, bodyP) {
  const u = new URL(url);
  if (u.hostname !== "api.github.com") return new Response("no", { status: 599 });
  if (!String(auth).includes("github_pat_good")) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, headers: { "content-type": "application/json" } });
  const p = decodeURIComponent(u.pathname.split("/contents/")[1] || "");
  if (method === "GET") { const f = ghRepo.get(p); return f ? Response.json({ content: Buffer.from(f.text).toString("base64"), sha: f.sha }) : Response.json({ message: "Not Found" }, { status: 404 }); }
  const b = JSON.parse(await bodyP), cur = ghRepo.get(p);
  if (cur && b.sha !== cur.sha) return Response.json({ message: "conflict" }, { status: 409 });
  const sha = "g" + (++ghN); ghRepo.set(p, { text: Buffer.from(b.content, "base64").toString(), sha });
  return Response.json({ content: { sha } });
}

const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".mjs": "text/javascript", ".wasm": "application/wasm" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname); if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" }); fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;

let fail = 0;
const check = (c, m) => { if (!c) { console.error("FAIL:", m); fail++; } else console.log("ok:", m); };

const file = path.join(outDir, "five.y4m");
const SWEAT = [46, 92, 60], TEE2 = [120, 30, 40], PANTS2 = [58, 58, 62];
clip(file, [[null, null, 3], ["tee", TEE, 20], [null, null, 5], ["pants", PANTS, 20], [null, null, 5], ["sweat", SWEAT, 20], [null, null, 5], ["tee", TEE2, 20], [null, null, 5], ["pants", PANTS2, 20], [null, null, 30]]);
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${file}`] });
async function phone(email, sub, name, preset, at = "", { dark = false, picture } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ["camera"], userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", serviceWorkers: "block", colorScheme: dark ? "dark" : "light" });
  if (preset) await ctx.addInitScript(c => { if (!localStorage.getItem("rail.cfg")) localStorage.setItem("rail.cfg", c); }, JSON.stringify(preset));
  await ctx.route("https://api.github.com/**", async r => { const q = r.request(); const res = await fakeGitHub(q.method(), q.url(), q.headers()["authorization"], q.method() === "PUT" ? Promise.resolve(q.postData()) : null);
    await r.fulfill({ status: res.status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: await res.text() }); });
  const cred = await gtoken({ sub, email, given_name: name, ...(picture ? { picture } : {}) });
  // Google's script, stubbed: a button that hands the app a (test-signed) credential.
  await ctx.route("https://accounts.google.com/gsi/client", r => r.fulfill({ contentType: "text/javascript", body: `
    window.google = { accounts: { id: { initialize(o) { window.__gcb = o.callback; }, disableAutoSelect() {},
      renderButton(el) { el.innerHTML = '<button id="fake-google" type="button">Sign in with Google</button>'; el.firstChild.onclick = () => window.__gcb({ credential: ${JSON.stringify(cred)} }); } } } };` }));
  await ctx.route("https://rail-api.skyfro04.workers.dev/**", async r => {
    const q = r.request(), u = new URL(q.url());
    const res = await mf.dispatchFetch("https://rail.test" + u.pathname + u.search, { method: q.method(), headers: { ...q.headers(), origin: "http://127.0.0.1" }, body: q.postDataBuffer() || undefined });
    const buf = Buffer.from(await res.arrayBuffer()), headers = {};
    res.headers.forEach((v, k) => headers[k] = v);
    headers["access-control-allow-origin"] = "*";
    await r.fulfill({ status: res.status, headers, body: buf });
  });
  const fontDir = process.env.FONTS;
  await ctx.route("https://fonts.googleapis.com/**", r => {
    const face = (fam, f, wt) => fontDir && fs.existsSync(path.join(fontDir, f)) ? `@font-face{font-family:"${fam}";src:url(https://fonts.gstatic.com/${f});font-weight:${wt}}` : "";
    r.fulfill({ status: 200, contentType: "text/css", body: face("Darker Grotesque", "DarkerGrotesque-800.woff2", 800) + [400, 500, 600, 700].map(w => face("Hanken Grotesk", `HankenGrotesk-${w}.woff2`, w)).join("") });
  });
  await ctx.route("https://fonts.gstatic.com/**", r => { const f = fontDir && path.join(fontDir, path.basename(new URL(r.request().url()).pathname)); return f && fs.existsSync(f) ? r.fulfill({ body: fs.readFileSync(f), contentType: "font/woff2" }) : r.abort(); });
  await ctx.route("https://lh3.googleusercontent.com/**", r => r.fulfill({ contentType: "image/webp", body: fs.readFileSync(path.join(root, "cut/6031.webp")) }));
  await ctx.route("https://api.open-meteo.com/**", r => r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time: [new Date().toLocaleDateString("en-CA")], temperature_2m_max: [52], temperature_2m_min: [34], precipitation_probability_max: [10], snowfall_sum: [0], wind_speed_10m_max: [8] } }) }));
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", e => /accounts\.google\.com/.test(e.stack || "") || errors.push(String(e)));
  await page.goto(base + at);
  return { ctx, page, errors };
}



const api = async (method, p, tok, body) => { const r = await mf.dispatchFetch("https://rail.test" + p, { method, headers: { authorization: "Bearer " + tok, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }); return r.headers.get("content-type")?.includes("json") ? r.json() : r; };
let r = await mf.dispatchFetch("https://rail.test/auth/google", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: await gtoken({ sub: "o1", email: "owner@example.com", given_name: "Skyler" }) }) });
const OT = (await r.json()).token;
const code = (await api("POST", "/codes", OT, { label: "walkthrough", max: 10 })).code;

// A new tester on a small iPhone in Safari: every step a stranger takes in their first session. Each step is
// tried on its own so one break doesn't hide the rest; screenshots land in <out-dir> numbered in order.
// Usage: [FONTS=<dir>] node test/walkthrough.mjs <out-dir>   (needs playwright + miniflare@4; real cut-out model)
let n = 0;
async function step(name, fn) {
  const t = Date.now();
  try { await fn(); console.log(`ok: ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`); }
  catch (e) { fail++; console.error(`FAIL: ${name}: ${String(e.message || e).split("\n")[0]}`); await shot("FAILED-" + name.replace(/\W+/g, "-")).catch(() => {}); }
}
let P;
const shot = (nm, full = false) => P.page.screenshot({ path: path.join(outDir, `${String(++n).padStart(2, "0")}-${nm}.png`), fullPage: full });
const settle = (ms = 500) => P.page.waitForTimeout(ms);

P = await phone("jess@example.com", "j1", "Jess", null, "?code=" + code);
const pg = P.page;
await step("sign in with an invite link", async () => {
  await pg.waitForSelector("#fake-google"); await shot("sign-in");
  check(await pg.inputValue("#inv-code") === code, "the code is filled in");
  await pg.click("#fake-google");
  await pg.waitForSelector(".setup"); await settle(800); await shot("first-look");
  check(await pg.isVisible(".a2hs"), "home-screen hint for Safari");
});
await step("add five pieces in one go", async () => {
  await pg.click(".setup [data-act=add-bunch]");
  await pg.waitForFunction(() => { const v = document.querySelector(".cam video"); return v && v.videoWidth > 0 && !v.hidden; });
  await settle(2500); await shot("bunch-camera");
  await pg.waitForFunction(() => BT.shots.length >= 5, null, { timeout: 240000 });
  await settle(1500); await shot("bunch-five-shot");
  await pg.click(".cam-done");
  await pg.waitForSelector(".bgrid .bcard");
  await pg.waitForFunction(() => !batchPending(), null, { timeout: 180000 }); await settle(400);
  await shot("bunch-review"); await shot("bunch-review-full", true);
  const got = await pg.evaluate(() => BT.shots.map(b => `${bName(b)} (${bType(b)})`));
  console.log("   guessed:", got.join(", "));
  await pg.click("[data-bb=save]");
  await pg.waitForFunction(() => !BT.shots.length && !queue.length && !syncing, null, { timeout: 60000 });
  check(await pg.evaluate(() => items().length) === 5, "five pieces saved");
});
async function addOne(tile, type) {
  await pg.click("nav.tabs [data-tab=closet]"); await settle(300);
  await pg.click("#view [data-act=add-item] >> nth=0");
  await pg.waitForSelector("#a-photo", { state: "attached" });
  await pg.setInputFiles("#a-photo", path.join(root, tile));
  await pg.waitForSelector(".cam-use"); await pg.click(".cam-use");
  await pg.waitForSelector(".photo-pick img");
  await pg.selectOption("#a-type", type);
  await pg.waitForFunction(() => !document.querySelector(".cutbar progress"), null, { timeout: 60000 }).catch(() => {});
  await pg.click("[data-a=save]");
  await pg.waitForFunction(() => !queue.length && !syncing, null, { timeout: 30000 });
}
await step("add shoes and socks one at a time from photos", async () => {
  await addOne("tiles/6059.jpg", "shoes");
  await addOne("tiles/9001.jpg", "socks");
  await settle(600); await shot("closet-seven");
  check(await pg.evaluate(() => items().length) === 7, "seven pieces");
});
await step("closet with a few pieces", async () => {
  await pg.evaluate(() => scrollTo(0, 0)); await settle(300); await shot("closet-top");
  await pg.evaluate(() => scrollTo(0, 9999)); await settle(500); await shot("closet-bottom");
});
await step("pick casual and business in the setup card", async () => {
  await pg.click("nav.tabs [data-tab=today]"); await settle(600); await shot("today-rules-step");
  const biz = pg.locator(".setup [data-k=business]").first();
  if (await biz.count()) await biz.click(); else { await pg.click(".gear >> nth=0"); await pg.click("[data-act=style-pick][data-k=business]"); await pg.click("nav.tabs [data-tab=today]"); }
  await settle(600);
  const ok = pg.locator(".setup button:has-text('These look right')");
  if (await ok.count()) await ok.click();
  await settle(600); await shot("today-after-rules");
  check(await pg.evaluate(() => myStyles().includes("business")), "business is one of their styles");
});
await step("suggest fits for a business day", async () => {
  const row = pg.locator("[data-act=day-style][data-k=business]");
  if (await row.count()) await row.click();
  await pg.click("#view [data-act=suggest] >> nth=0");
  await pg.waitForSelector("#sheet.on"); await settle(600);
  if (await pg.getAttribute("#sheet [data-s=style][data-k=business]", "aria-pressed") !== "true") await pg.click("#sheet [data-s=style][data-k=business]");
  await settle(900); await shot("suggest-business");
  check(await pg.getAttribute("#sheet [data-s=style][data-k=business]", "aria-pressed") === "true", "Business is picked in the sheet");
  const txt = await pg.textContent("#sheet");
  console.log("   business sheet says:", txt.replace(/\s+/g, " ").slice(0, 220));
  await pg.click("#sheet [data-s=close]").catch(() => pg.keyboard.press("Escape")); await settle(400);
});
await step("suggest casual fits and wear one", async () => {
  await pg.click("#view [data-act=suggest] >> nth=0");
  await pg.waitForSelector("#sheet.on");
  if (await pg.getAttribute("#sheet [data-s=style][data-k=casual]", "aria-pressed") !== "true") await pg.click("#sheet [data-s=style][data-k=casual]");
  await pg.waitForSelector("#sheet.on .fit"); await settle(800); await shot("suggest-casual");
  await pg.click("#sheet .fit [data-act=wear], #sheet .fit [data-s=wear] >> nth=0");
  await settle(800); await shot("wear-sheet");
  const save = pg.locator("#sheet [data-w=save]");
  if (await save.count()) await save.click();
  await settle(1200); await shot("today-after-wear");
  check(await pg.evaluate(() => (S.log.worn || []).length) === 1, "the fit is logged");
});
await step("share the fit and post it to the profile", async () => {
  await pg.click("nav.tabs [data-tab=worn]"); await settle(500); await shot("diary");
  await pg.click("[data-act=share-worn] >> nth=0");
  await pg.waitForSelector("#sheet.on [data-sh=post]"); await settle(800); await shot("share-sheet");
  await pg.click("[data-sh=post]"); await settle(1200); await shot("share-posted");
  await pg.click("[data-sh=close]"); await settle(400);
});
await step("set up the profile", async () => {
  await pg.click(".hbtn.ppl >> nth=0"); await settle(800); await shot("profile-new");
  await pg.click("[data-act=so-edit]"); await pg.waitForSelector("#ed-bio");
  await pg.fill("#ed-bio", "black, grey, the odd colour"); await shot("profile-edit");
  await pg.click("[data-e=save]"); await settle(1200); await shot("profile-done"); await shot("profile-done-full", true);
});
let Q;
await step("add a friend by handle", async () => {
  Q = await phone("max@example.com", "m1", "Max", null, "?code=" + code);
  await Q.page.waitForSelector("#fake-google"); await Q.page.click("#fake-google"); await Q.page.waitForSelector(".setup");
  const handle = await pg.evaluate(() => SO.me?.handle || SO.profile?.handle || "");
  await Q.page.click(".hbtn.ppl >> nth=0"); await Q.page.waitForSelector("#so-handle");
  await Q.page.fill("#so-handle", "@" + (handle || "jess")); await Q.page.click("[data-act=so-request]"); await Q.page.waitForTimeout(1200);
  await pg.evaluate(() => loadSocial()); await settle(1200); await shot("friend-request");
  await pg.click("[data-act=so-accept]"); await settle(1500); await shot("friend-accepted");
  await Q.page.evaluate(() => loadSocial()); await Q.page.waitForTimeout(1200);
  await Q.page.click(".ppl [data-act=so-open] >> nth=0"); await Q.page.waitForTimeout(1500);
  await Q.page.screenshot({ path: path.join(outDir, `${String(++n).padStart(2, "0")}-friend-sees-jess.png`) });
  check(await Q.page.isVisible(".sgrid .scard"), "Max sees Jess's shared fit");
});
await step("use the closet tools", async () => {
  await pg.click("nav.tabs [data-tab=closet]"); await settle(500); await shot("closet-tools");
  await pg.click("[data-act=next-buy]"); await pg.waitForSelector("#sheet.on"); await settle(800); await shot("next-best-buy");
  await pg.keyboard.press("Escape"); await settle(400);
  await pg.click("[data-act=trip]"); await pg.waitForSelector("#sheet.on"); await settle(800); await shot("pack-a-trip");
  await pg.keyboard.press("Escape"); await settle(400);
  await pg.click(".grid .hit >> nth=0"); await pg.waitForSelector("#sheet.on .item-hero"); await settle(500); await shot("piece-sheet");
  const st = pg.locator("#sheet [data-act=style-it], #sheet [data-i=style]");
  if (await st.count()) { await st.first().click(); await settle(1200); await shot("style-it");
    check(await pg.locator("#sheet .fit").count() > 0, "Style it shows fits, even for a piece in the hamper"); }
  await pg.keyboard.press("Escape"); await settle(400);
  await pg.click("nav.tabs [data-tab=today]"); await settle(600); await shot("today-end"); await shot("today-end-full", true);
});
for (const [who, p] of [["Jess", P], ["Max", Q]]) if (p) check(!p.errors.length, `${who}: no page errors ${p.errors.join(" | ")}`);
await browser.close(); server.close(); await mf.dispose();
console.log(fail ? `${fail} failed` : "all passed"); process.exit(fail ? 1 : 0);
