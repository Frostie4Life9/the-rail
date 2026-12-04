// End-to-end: profiles and friends between two testers, against the real Worker on a local D1 (Miniflare).
// Ana fills in her profile, pins a piece and posts a fit; Ben opens her friend link with an invite code, she accepts,
// and he sees her profile (photo, style line, styles, colour strip, favourite, the shared fit with its photos) and
// nothing else; then he removes her. Screenshots on a 360px phone, light and dark.
// Usage: node test/friends.mjs <out-dir> [wardrobe.json]   (needs playwright + miniflare@4; the wardrobe defaults to a
// small made-up closet of tile photos)
import { chromium } from "playwright";
import { Miniflare } from "miniflare";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { webcrypto as crypto } from "node:crypto";

const [outDir = "/tmp/friends", wardrobeArg] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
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

const browser = await chromium.launch();
async function phone(email, sub, name, preset, at = "", { dark = false, picture } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, serviceWorkers: "block", colorScheme: dark ? "dark" : "light" });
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
  await ctx.route("**/fonts.googleapis.com/**", r => r.abort());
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
const code = (await api("POST", "/codes", OT, { label: "friends test", max: 10 })).code;

// Ana's closet: a real wardrobe if given, else a few tile pieces; plus one photo of her own and one worn fit
const wardrobe = wardrobeArg ? JSON.parse(fs.readFileSync(wardrobeArg, "utf8")) : { next_code: 9001, items: [
  { code: "6031", name: "Camp shirt", colour: "cream", type: "collared", slot: "top", photo: "tiles/6031.jpg" },
  { code: "6039", name: "Rugby", colour: "charcoal", type: "collared", slot: "top", photo: "tiles/6039.jpg" },
  { code: "6043", name: "Straight jeans", colour: "indigo", type: "trousers", slot: "bottom", photo: "tiles/6043.jpg" },
  { code: "6059", name: "Low-tops", colour: "black", type: "shoes", slot: "shoes", photo: "tiles/6059.jpg" }] };
wardrobe.items.push({ code: "9001", name: "Olive overshirt", colour: "olive", hex: "#5b6b3a", type: "outerwear", slot: "layer", photo: "photos/items/9001.cut.webp" });
const fitCodes = ["9001", ...["top", "bottom", "shoes"].map(s => wardrobe.items.find(i => i.slot === s && i.photo?.startsWith("tiles/"))?.code).filter(Boolean)];
const today = new Date().toLocaleDateString("en-CA");


// 1. Ana signs up with the code; her closet is put in place behind the app's back, then she reloads
const A = await phone("ana@example.com", "a1", "Ana", null, "?code=" + code, { picture: "https://lh3.googleusercontent.com/a/ana-photo=s96-c" });
await A.page.waitForSelector("#fake-google"); await A.page.click("#fake-google");
await A.page.waitForFunction(() => cfg.session && S.wardrobe);
const AT = await A.page.evaluate(() => cfg.session);
const enc = o => Buffer.from(JSON.stringify(o)).toString("base64");
await api("PUT", "/files/photos/items/9001.cut.webp", AT, { content: fs.readFileSync(path.join(root, "cut/6036.webp")).toString("base64") });
await api("PUT", "/files/photos/items/9002.jpg", AT, { content: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==" });
const cur = await api("GET", "/files/wardrobe.json", AT);
await api("PUT", "/files/wardrobe.json", AT, { content: enc(wardrobe), ...(cur.sha ? { sha: cur.sha } : {}) });
const lg = await api("GET", "/files/fit-log.json", AT);
await api("PUT", "/files/fit-log.json", AT, { content: enc({ planned: [], worn: [{ date: today, name: "Olive and indigo", items: fitCodes, logged_at: new Date().toISOString(), source: "app" }] }), ...(lg.sha ? { sha: lg.sha } : {}) });
await A.page.reload(); await A.page.waitForSelector(".hbtn.ppl");
check(true, "the people button shows beside the gear for a signed-in tester");

// 2. her profile, made from Google
await A.page.click(".hbtn.ppl");
await A.page.waitForSelector(".prof .pn");
check((await A.page.textContent(".prof .pn")) === "Ana" && (await A.page.textContent(".prof .who .k")) === "@ana", "profile starts with her Google first name and a handle");
check(await A.page.evaluate(() => !!document.querySelector(".prof .av img")?.src.includes("googleusercontent")), "…and her Google photo");
check(!(await A.page.content()).includes("ana@example.com"), "her email isn't on the page");
await A.page.waitForFunction(() => document.querySelectorAll(".cbar.pal span").length >= 3);
check(true, "her colour strip is there, from her closet");
check(await A.page.isVisible(".tags >> text=Casual"), "and her style");
await A.page.screenshot({ path: path.join(outDir, "1-ana-profile-new.png"), fullPage: true });

// 3. edit: handle, style line, pin a piece
await A.page.click("[data-act=so-edit]");
await A.page.waitForSelector("#ed-handle");
await A.page.fill("#ed-handle", "@Ana.Wears"); await A.page.fill("#ed-bio", "thrifted denim, earth tones");
await A.page.click("[data-e=fav-pick]"); await A.page.click(".grid.pick [data-code='9001']");
await A.page.screenshot({ path: path.join(outDir, "2-ana-edit.png") });
await A.page.click("[data-e=save]");
await A.page.waitForSelector("text=Profile saved");
await A.page.waitForSelector(".favp >> text=Olive overshirt");
check((await A.page.textContent(".prof .who .k")) === "@ana.wears" && await A.page.isVisible("text=thrifted denim, earth tones"), "handle and style line saved");
check(await A.page.evaluate(() => S.wardrobe.fav === "9001"), "pinned piece saved in her closet file");
// a taken handle is explained
await api("PUT", "/profile", OT, { handle: "skyler" });
await A.page.click("[data-act=so-edit]"); await A.page.fill("#ed-handle", "skyler"); await A.page.click("[data-e=save]");
await A.page.waitForSelector("#ed-msg:not([hidden])");
check((await A.page.textContent("#ed-msg")).includes("@skyler is taken"), "a taken handle says so");
await A.page.click("[data-e=close]"); await A.page.waitForTimeout(400);

// 4. post a fit from the Diary's share button
await A.page.click("nav.tabs [data-tab=worn]");
await A.page.click("[data-act=share-worn]");
await A.page.waitForSelector("[data-sh=post]");
await A.page.click("[data-sh=post]");
await A.page.waitForSelector("text=On your profile");
check(true, "Post to my profile from the share sheet");
await A.page.click("[data-sh=close]"); await A.page.waitForTimeout(400);
await A.page.click(".hbtn.ppl");
await A.page.waitForSelector(".sgrid .scard");
check((await A.page.textContent(".sgrid .scard .nm")) === "Olive and indigo", "the fit shows under her shared fits");
await A.page.waitForTimeout(800);
await A.page.screenshot({ path: path.join(outDir, "3-ana-profile.png"), fullPage: true });
const link = await A.page.evaluate(() => SO.link);

// 5. Ben opens her friend link (with the invite code too) and signs up: the request goes on its own
const B = await phone("ben@example.com", "b1", "Ben", null, `?code=${code}&friend=${link}`);
await B.page.waitForSelector("#fake-google");
check(!B.page.url().includes("friend="), "address bar tidied");
await B.page.click("#fake-google");
await B.page.waitForSelector("text=Friend request sent to @ana.wears");
check(true, "signing up from a friend link sends the request");
await B.page.click(".hbtn.ppl"); await B.page.waitForSelector("text=Waiting for them to accept");
check(!(await B.page.evaluate(() => document.querySelector(".ppl").textContent.includes("Ana"))), "before she accepts, Ben sees only her handle");
r = await api("GET", "/u/ana.wears", await B.page.evaluate(() => cfg.session));
check(r.error === "not found", "and the Worker won't show him her profile");
await B.page.screenshot({ path: path.join(outDir, "4-ben-waiting.png"), fullPage: true });

// 6. Ana sees the request (badge), accepts
await A.page.evaluate(() => { SO.at = 0; document.dispatchEvent(new Event("visibilitychange")); });
await A.page.waitForSelector(".hbtn.ppl .bdg");
check((await A.page.textContent(".hbtn.ppl .bdg")) === "1", "a badge on the people button");
await A.page.waitForSelector("[data-act=so-accept]");
await A.page.screenshot({ path: path.join(outDir, "5-ana-request.png"), fullPage: true });
await A.page.click("[data-act=so-accept]");
await A.page.waitForSelector("text=You and Ben are friends now");
check(!(await A.page.isVisible(".hbtn.ppl .bdg")), "badge gone");

// 7. Ben sees Ana: profile, favourite, the shared fit with its photos; nothing else of her closet
await B.page.evaluate(() => loadSocial());
await B.page.waitForSelector(".ppl [data-act=so-open]");
await B.page.click(".ppl [data-act=so-open]");
await B.page.waitForSelector(".mast h1 >> text=Ana");
await B.page.waitForSelector(".sgrid .scard");
check(await B.page.isVisible("text=thrifted denim, earth tones") && await B.page.isVisible(".favp >> text=Olive overshirt"), "Ben sees her style line and favourite piece");
await B.page.waitForFunction(() => [...document.querySelectorAll(".favp img, .scard img")].some(i => i.src.startsWith("blob:") && i.naturalWidth > 0), null, { timeout: 8000 });
check(true, "her own photo loads for him through her profile");
check(!(await B.page.content()).includes("ana@example.com"), "no email on her profile");
await B.page.waitForTimeout(600);
await B.page.screenshot({ path: path.join(outDir, "6-ben-sees-ana.png"), fullPage: true });
await B.page.click(".sgrid .scard");
await B.page.waitForSelector(".sheet .fit .lay.mini");
await B.page.waitForTimeout(500);
await B.page.screenshot({ path: path.join(outDir, "7-ben-fit-sheet.png") });
check(!(await B.page.isVisible("[data-f=down]")), "he can't take her fit down");
await B.page.click("[data-f=close]"); await B.page.waitForTimeout(400);
const BT = await B.page.evaluate(() => cfg.session);
r = await mf.dispatchFetch("https://rail.test/u/ana.wears/photo?p=" + encodeURIComponent("photos/items/9002.jpg"), { headers: { authorization: "Bearer " + BT } });
check(r.status === 404, "a photo she didn't share stays private");
const cached = await B.page.evaluate(async () => { const c = await caches.open("rail-private"); return (await c.keys()).map(k => k.url).filter(u => u.includes("u:")).length; });
check(cached === 0, "her photos aren't saved on his phone");

// 8. dark mode, then remove
const B2 = await phone("ben@example.com", "b1", "Ben", null, "", { dark: true });
await B2.page.waitForSelector("#fake-google"); await B2.page.click("#fake-google");
await B2.page.waitForSelector(".hbtn.ppl"); await B2.page.click(".hbtn.ppl");
await B2.page.waitForSelector(".ppl [data-act=so-open]"); await B2.page.click(".ppl [data-act=so-open]");
await B2.page.waitForSelector(".sgrid .scard"); await B2.page.waitForTimeout(900);
await B2.page.screenshot({ path: path.join(outDir, "8-dark-ana.png"), fullPage: true });
await B.page.click("[data-act=so-remove]");
await B.page.waitForSelector("text=Removed Ana");
check(await B.page.evaluate(() => tab === "me" && !SO.lists.friends.length), "remove is one tap, back to friends");
r = await api("GET", "/u/ana.wears", BT);
check(r.error === "not found", "and her profile is closed to him again");

// 9. block from a profile: Ana re-adds Ben by handle; he accepts; she blocks and reports
await A.page.fill("#so-handle", "@ben"); await A.page.click("[data-act=so-request]");
await A.page.waitForSelector("text=Sent. You'll be connected once @ben accepts.");
await api("POST", "/friends/accept", BT, { handle: "ana.wears" });
await A.page.evaluate(() => loadSocial()); await A.page.click(".ppl [data-act=so-open]");
await A.page.waitForSelector("[data-act=so-block]"); await A.page.click("[data-act=so-block]");
await A.page.waitForSelector("#bl-rep"); await A.page.check("#bl-rep"); await A.page.fill("#bl-why", "test report");
await A.page.screenshot({ path: path.join(outDir, "9-block.png") });
await A.page.click("[data-b=go]");
await A.page.waitForSelector("text=Blocked and reported Ben");
await A.page.waitForSelector("details.blocked");
check(true, "blocked, and listed under Blocked");
const reps = await api("GET", "/reports", OT);
check(reps.reports.some(x => x.text.includes("@ben") && x.text.includes("test report")), "the owner gets the report");

// 10. the item sheet can pin; the owner's apps are untouched
await A.page.click("nav.tabs [data-tab=closet]");
await A.page.click(`.grid .hit[data-code="${wardrobe.items[0].code}"]`);
await A.page.waitForSelector("[data-i=pin]");
check((await A.page.textContent("[data-i=pin]")).includes("Pin to my profile"), "Pin to my profile on a piece");

for (const x of [A, B, B2]) check(!x.errors.length, "no page errors " + x.errors.join(" | "));
await browser.close(); server.close(); await mf.dispose();
console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
