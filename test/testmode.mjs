// End-to-end: the owner's "Try it as a new user" (test user) in the real app against the real Worker (local D1).
// The owner's closet lives in a fake GitHub repo (as in production). He switches to the test user, sees a new tester's
// first visit, adds a piece, starts over, exits; his repo and his phone's own state must come back untouched.
// Usage: node test/testmode.mjs <out-dir>     (needs playwright + miniflare@4)
import { chromium } from "playwright";
import { Miniflare } from "miniflare";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { webcrypto as crypto } from "node:crypto";

const [outDir = "/tmp/testmode"] = process.argv.slice(2);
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
async function phone(email, sub, name, preset, at = "") {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  if (preset) await ctx.addInitScript(c => { if (!localStorage.getItem("rail.cfg")) localStorage.setItem("rail.cfg", c); }, JSON.stringify(preset));
  await ctx.route("https://api.github.com/**", async r => { const q = r.request(); const res = await fakeGitHub(q.method(), q.url(), q.headers()["authorization"], q.method() === "PUT" ? Promise.resolve(q.postData()) : null);
    await r.fulfill({ status: res.status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: await res.text() }); });
  const cred = await gtoken({ sub, email, given_name: name });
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
  await ctx.route("https://api.open-meteo.com/**", r => r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time: [new Date().toLocaleDateString("en-CA")], temperature_2m_max: [52], temperature_2m_min: [34], precipitation_probability_max: [10], snowfall_sum: [0], wind_speed_10m_max: [8] } }) }));
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", e => /accounts\.google\.com/.test(e.stack || "") || errors.push(String(e)));
  await page.goto(base + at);
  return { ctx, page, errors };
}


const snapshot = page => page.evaluate(() => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith("rail.")) o[k] = localStorage.getItem(k); } return o; });
const repoBefore = JSON.stringify([...ghRepo]);

// The owner's phone: on the GitHub token, signs in (token handed to the Worker), sees his closet.
const P = await phone("owner@example.com", "o1", "Skyler", { owner: "Frostie4Life9", repo: "the-rail-data", branch: "main", token: "github_pat_good_0123456789abcdefghij" });
await P.page.waitForSelector("text=No looks yet today");
await P.page.click("[data-tab=settings] >> nth=0");
await P.page.waitForSelector("#fake-google"); await P.page.click("#fake-google");
await P.page.waitForSelector("text=now syncs through your account");
await P.page.evaluate(() => { localStorage.setItem("rail.style", JSON.stringify("casual")); localStorage.setItem("rail.a2hs", "1"); });
const repoMid = JSON.stringify([...ghRepo]);

// Settings shows the switch to the owner only
await P.page.click(".gear, [data-tab=settings]").catch(() => {});
await P.page.waitForSelector("[data-act=test-start][data-fresh='1']");
check(await P.page.isVisible("text=Try it as a new user"), "owner sees Try it as a new user");
await P.page.screenshot({ path: path.join(outDir, "1-owner-settings.png"), fullPage: true });

// Into test mode
const realBefore = await snapshot(P.page);
await P.page.click("[data-act=test-start][data-fresh='1']");
await P.page.waitForSelector("#testbar");
await P.page.waitForSelector(".setup >> text=Add a bunch");
check(true, "test user lands on the new-tester setup card");
check(await P.page.isVisible("text=Test user. Your closet is set aside."), "banner says test user");
check(!(await P.page.isVisible(".sx-bar")), "no owner apps bar in test mode");
const tc = await P.page.evaluate(() => cfg);
check(tc.test && tc.mode === "account" && !tc.token && !tc.me.owner && tc.me.test, "test cfg: test account, no GitHub token, not owner");
check(await P.page.evaluate(() => !!localStorage.getItem("railreal") && !localStorage.getItem("rail.style")), "owner's keys set aside, none left live");
const barBox = await P.page.locator("#testbar").boundingBox(), mastBox = await P.page.locator("#view .mast").first().boundingBox();
check(barBox && mastBox && mastBox.y >= barBox.y + barBox.height - 1, "banner doesn't cover the screen title");
await P.page.waitForTimeout(1500); await P.page.screenshot({ path: path.join(outDir, "2-test-today.png") });
await P.page.click("nav.tabs [data-tab=closet]"); await P.page.waitForTimeout(400);
check(!(await P.page.isVisible("text=Rugby")), "test closet doesn't have the owner's pieces");
await P.page.screenshot({ path: path.join(outDir, "3-test-closet.png") });

// A change in test mode stays in the test account
await P.page.evaluate(() => run("addItem", { item: { name: "Test tee", colour: "Navy", type: "tee", slot: "top" } }));
await P.page.waitForFunction(() => !queue.length, null, { timeout: 10000 });
const testTok = await P.page.evaluate(() => cfg.session);
let ex = await (await mf.dispatchFetch("https://rail.test/export", { headers: { authorization: "Bearer " + testTok } })).json();
check(ex.files["wardrobe.json"]?.items?.[0]?.name === "Test tee", "test piece saved to the test account");
check(JSON.stringify([...ghRepo]) === repoMid, "owner's GitHub repo untouched by test mode");

// Settings in test mode: no owner tools, no token form, no Google sign-in
await P.page.click(".gear, [data-tab=settings]").catch(() => {});
await P.page.waitForSelector("[data-act=signout]");
check(!(await P.page.isVisible("#inv-email")) && !(await P.page.isVisible("#s-token")) && !(await P.page.isVisible("[data-act=test-start]")), "test settings look like a tester's");
await P.page.screenshot({ path: path.join(outDir, "4-test-settings.png"), fullPage: true });

// Start over: asks once, then a blank test user again
await P.page.click("[data-tb=restart]");
check((await P.page.textContent("[data-tb=restart]")).includes("Wipe"), "Start over asks before wiping");
await P.page.click("[data-tb=restart]");
await P.page.waitForSelector(".setup >> text=Add a bunch");
const tok2 = await P.page.evaluate(() => cfg.session);
ex = await (await mf.dispatchFetch("https://rail.test/export", { headers: { authorization: "Bearer " + tok2 } })).json();
check(!ex.files["wardrobe.json"], "Start over wiped the test closet");
check(await P.page.evaluate(k => JSON.stringify(JSON.parse(localStorage.getItem("railreal")).keys) === k, JSON.stringify(realBefore)), "owner's set-aside keys intact after Start over");

// Exit: everything back as it was
await P.page.click("[data-tb=exit]");
await P.page.waitForSelector("text=No looks yet today");
check(!(await P.page.isVisible("#testbar")), "banner gone after exit");
check(await P.page.evaluate(() => !localStorage.getItem("railreal") && cfg.me.owner && !cfg.test && JSON.parse(localStorage.getItem("rail.style")) === "casual"), "owner's own settings back");
const after = await snapshot(P.page);
const noTok = c => { const o = JSON.parse(c); delete o.session; return JSON.stringify(o); };   // the session token is refreshed at every start
check(noTok(after["rail.cfg"]) === noTok(realBefore["rail.cfg"]), "rail.cfg restored");
check(JSON.stringify(JSON.parse(after["rail.state"]).wardrobe) === JSON.stringify(JSON.parse(realBefore["rail.state"]).wardrobe), "his closet state restored");
check(await P.page.isVisible(".sx-bar"), "owner apps bar back");
await P.page.click("nav.tabs [data-tab=closet]"); await P.page.waitForSelector("text=Rugby", { state: "attached" });
check(true, "his closet shows again");
check(JSON.stringify([...ghRepo]) === repoMid, "repo still untouched");
await P.page.screenshot({ path: path.join(outDir, "5-back-to-owner.png") });

// "Pick up the last test", then Sign out inside test mode = exit
await P.page.click(".gear, [data-tab=settings]").catch(() => {});
await P.page.click("[data-act=test-start]:not([data-fresh])");
await P.page.waitForSelector("#testbar");
await P.page.click(".gear, [data-tab=settings]").catch(() => {});
await P.page.waitForSelector("[data-act=signout]"); await P.page.click("[data-act=signout]");
await P.page.waitForSelector("text=No looks yet today");
check(await P.page.evaluate(() => cfg.me?.owner && !cfg.test && !localStorage.getItem("railreal")), "Sign out in test mode goes back to the owner");

// An interrupted switch (closet set aside, but not in test mode) puts itself back on the next load
await P.page.evaluate(() => { const o = {}; for (const k of Object.keys(localStorage)) if (k.startsWith("rail.")) { o[k] = localStorage.getItem(k); } localStorage.setItem("railreal", JSON.stringify({ at: 1, keys: o })); for (const k of Object.keys(o)) localStorage.removeItem(k); });
await P.page.reload(); await P.page.waitForSelector("text=No looks yet today");
check(await P.page.evaluate(() => cfg.me?.owner && !localStorage.getItem("railreal")), "interrupted switch recovered on reload");

// A tester never sees the switch
const F = await phone("owner2@example.com", "x1", "Pat");
await F.page.waitForSelector("#fake-google");
check(!(await F.page.isVisible("[data-act=test-start]")), "signed-out visitor has no test switch");
const tr = await mf.dispatchFetch("https://rail.test/owner/testuser", { method: "POST", headers: { authorization: "Bearer " + testTok, "content-type": "application/json" }, body: "{}" });
check(tr.status === 401 || tr.status === 403, "an old test token can't make test users");

check(P.errors.length === 0, "no page errors: " + P.errors.join(" | "));
await browser.close(); server.close(); await mf.dispose();
console.log(fail ? `testmode: ${fail} failed` : "testmode: all passed");
process.exit(fail ? 1 : 0);
