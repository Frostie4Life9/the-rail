// Full-page Google sign-in (the iPhone home-screen app's way in), against the real Worker on a local D1 (Miniflare).
// Google itself is faked: its sign-in page answers straight away with a test-signed ID token in the address fragment,
// exactly where Google puts it (OpenID Connect, response_type=id_token). Covers:
//   1. home-screen app (navigator.standalone): own button, no popup script; the round trip signs the owner in
//   2. a stranger with an invite code: the code survives the trip to Google
//   3. iOS brings Google's answer back in a separate browser (own storage): that page parks the token, the app claims it
//   4. cancelled at Google, and an answer this phone didn't ask for (wrong state / wrong nonce) don't sign anyone in
//   5. a normal browser still gets Google's popup button, plus the "Sign in on a full page" fallback
// Usage: node test/signin-redirect.mjs <out-dir>     (needs playwright + miniflare@4)
import { chromium } from "playwright";
import { Miniflare } from "miniflare";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { webcrypto as crypto } from "node:crypto";

const [outDir = "/tmp/signin-redirect"] = process.argv.slice(2);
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
  modules: true, script: fs.readFileSync(path.join(root, "worker/rail-api.js"), "utf8"), compatibilityDate: "2026-08-01", d1Databases: ["DB"],
  bindings: { GOOGLE_CLIENT_ID: CID, OWNER_EMAIL: "owner@example.com", SECRET: "s", ALLOW_ORIGINS: "http://127.0.0.1", __TEST_JWKS: [jwk] }
});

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
/* who: the Google account the fake Google signs in. google: "answer" (redirect back with a token), "hold" (the app's page
   stays put, like iOS opening Google in a sheet over it), "cancel", or "wrong-nonce". */
async function phone({ who, standalone = true, google = "answer", at = "", flag = true }) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 667 }, deviceScaleFactor: 1, serviceWorkers: "block", hasTouch: true, isMobile: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148" });
  if (flag) await ctx.addInitScript(() => localStorage.setItem("rail.gfull", "1"));
  if (standalone) await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, "standalone", { get: () => true }));
  const seen = { gsi: 0, auth: [] };
  await ctx.route("https://accounts.google.com/gsi/client", r => { seen.gsi++; r.fulfill({ contentType: "text/javascript", body: `
    window.google = { accounts: { id: { initialize(o) {}, disableAutoSelect() {}, renderButton(el) { el.innerHTML = '<button id="fake-google" type="button">Sign in with Google</button>'; } } } };` }); });
  await ctx.route("https://accounts.google.com/o/oauth2/v2/auth**", async r => {
    const q = new URL(r.request().url()).searchParams; seen.auth.push(Object.fromEntries(q));
    if (google === "hold") return r.fulfill({ status: 204 });
    const back = q.get("redirect_uri");
    const frag = google === "cancel" ? new URLSearchParams({ state: q.get("state"), error: "access_denied" })
      : new URLSearchParams({ state: q.get("state"), id_token: await gtoken({ sub: who.sub, email: who.email, given_name: who.name, nonce: google === "wrong-nonce" ? "nope" : q.get("nonce") }), authuser: "0", prompt: "consent" });
    r.fulfill({ status: 302, headers: { location: back + "#" + frag } });
  });
  await ctx.route("https://rail-api.skyfro04.workers.dev/**", async r => {
    const q = r.request(), u = new URL(q.url());
    const res = await mf.dispatchFetch("https://rail.test" + u.pathname + u.search, { method: q.method(), headers: { ...q.headers(), origin: "http://127.0.0.1" }, body: q.postDataBuffer() || undefined });
    const headers = {}; res.headers.forEach((v, k) => headers[k] = v); headers["access-control-allow-origin"] = "*";
    await r.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) });
  });
  await ctx.route("**/fonts.googleapis.com/**", r => r.abort());
  await ctx.route("https://api.open-meteo.com/**", r => r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time: [new Date().toLocaleDateString("en-CA")], temperature_2m_max: [52], temperature_2m_min: [34], precipitation_probability_max: [10], snowfall_sum: [0], wind_speed_10m_max: [8] } }) }));
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", e => errors.push(String(e)));
  await page.goto(base + at);
  return { ctx, page, seen, errors };
}
const cfgOf = page => page.evaluate(() => JSON.parse(localStorage.getItem("rail.cfg") || "{}"));
// signed in = a session saved and the app drawn for it (the class alone isn't enough: a fresh page has no class yet), sign-in form gone
const signedIn = page => page.waitForFunction(() => { try { return !!JSON.parse(localStorage.getItem("rail.cfg")).session && !!document.querySelector("nav.tabs") && !document.querySelector("#inv-code") && !document.documentElement.classList.contains("signed-out"); } catch { return false; } }, null, { timeout: 15000 }).then(() => true, () => false);

// 1. Owner in the home-screen app: the round trip
const OWNER = { sub: "o1", email: "owner@example.com", name: "Skyler" };
let A = await phone({ who: OWNER });
await A.page.waitForSelector(".gbtn");
check(A.seen.gsi === 0 && !(await A.page.$("#fake-google")), "home-screen app: own Google button, Google's popup script never loads");
await A.page.screenshot({ path: path.join(outDir, "1-standalone-signin.png") });
await A.page.click(".gbtn");
check(await signedIn(A.page), "home-screen app: owner signed in after the round trip to Google");
const a0 = A.seen.auth[0] || {};
check(a0.client_id === CID && a0.response_type === "id_token" && a0.redirect_uri === base && a0.scope === "openid email profile" && a0.state?.length === 48 && a0.nonce?.length === 32 && a0.prompt === "select_account",
  "the request to Google: this app's client, id_token, redirect back to this page, fresh state + nonce");
check(!/id_token|state=/.test(A.page.url()), "the token is gone from the address bar");
check(!(await A.page.evaluate(() => history.length > 0 && /id_token/.test(location.href))), "and from this history entry");
let c = await cfgOf(A.page);
check(c.mode === "account" && c.session && c.me?.email === OWNER.email, "account session saved");
check(await A.page.evaluate(() => localStorage.getItem("rail.gsign")) === "null", "pending sign-in cleared");
await A.page.screenshot({ path: path.join(outDir, "2-standalone-signed-in.png") });
check(!A.errors.length, "no page errors: " + A.errors.join(" | "));
// owner makes an invite code for the stranger
const code = (await (await mf.dispatchFetch("https://rail.test/codes", { method: "POST", headers: { authorization: "Bearer " + c.session, "content-type": "application/json" }, body: JSON.stringify({ max: 3 }) })).json()).code;
await A.ctx.close();

// 2. A stranger with an invite link: the code rides along to Google and back
const SAM = { sub: "s1", email: "sam@example.com", name: "Sam" };
A = await phone({ who: SAM, at: "?code=" + code.replace("-", "") });
await A.page.waitForSelector(".gbtn");
check(await A.page.inputValue("#inv-code") === code, "invite link fills the code");
await A.page.click(".gbtn");
check(await signedIn(A.page), "stranger with an invite code signs up through the full-page sign-in");
c = await cfgOf(A.page);
check(c.me?.email === SAM.email && !c.code, "stranger's account made, code used up from the phone");
check(!A.errors.length, "no page errors: " + A.errors.join(" | "));
await A.ctx.close();

// 2b. No code, not invited: told why, nothing saved
A = await phone({ who: { sub: "s9", email: "nocode@example.com", name: "Nia" } });
await A.page.waitForSelector(".gbtn"); await A.page.click(".gbtn");
await A.page.waitForSelector("#acct-msg:not([hidden])");
check((await A.page.textContent("#acct-msg")).includes("invite code"), "uninvited person without a code is told to add the invite code");
await A.ctx.close();

// 3. iOS answers in a separate browser sheet with its own storage. The app's page stays where it was.
const BEN = { sub: "o1", email: "owner@example.com", name: "Skyler" };
A = await phone({ who: BEN, google: "hold" });
await A.page.waitForSelector(".gbtn"); await A.page.click(".gbtn");
await A.page.waitForTimeout(300);
const asked = A.seen.auth[0];
const sheet = await phone({ who: BEN, standalone: false, at: "#" + new URLSearchParams({ state: asked.state, id_token: await gtoken({ sub: BEN.sub, email: BEN.email, given_name: BEN.name, nonce: asked.nonce }) }) });
await sheet.page.waitForSelector(".handoff");
check((await sheet.page.textContent(".handoff")).includes("Done"), "the sheet says: tap Done to go back to the app");
check(!(await cfgOf(sheet.page)).session, "the sheet itself is not signed in");
check(!/id_token/.test(sheet.page.url()), "the sheet's address no longer has the token");
await sheet.page.screenshot({ path: path.join(outDir, "3-sheet-go-back.png") });
await sheet.ctx.close();
check(await signedIn(A.page), "the app picks the sign-in up from the Worker and is signed in");
check((await cfgOf(A.page)).me?.email === BEN.email, "as the right person");
let left = await (await mf.getD1Database("DB")).prepare("SELECT COUNT(*) AS n FROM handoffs").first();
check(left.n === 0, "nothing left parked at the Worker");
check(!A.errors.length, "no page errors: " + A.errors.join(" | "));
await A.ctx.close();

// 3b. Same, but the app comes back to the front after the sheet: claimed on visibilitychange
A = await phone({ who: BEN, google: "hold" });
await A.page.waitForSelector(".gbtn"); await A.page.click(".gbtn");
await A.page.waitForTimeout(200);
const asked2 = A.seen.auth[0];
// a stale page reload of the app (iOS may reload it) still finds the pending sign-in
await A.page.goto(base);
await mf.dispatchFetch("https://rail.test/auth/handoff", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ k: asked2.state, credential: await gtoken({ sub: BEN.sub, email: BEN.email, nonce: asked2.nonce }) }) });
await A.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
check(await signedIn(A.page), "after a reload, the app still claims its sign-in");
await A.ctx.close();

// 4. Cancelled at Google; an answer with someone else's nonce; an answer nobody here asked for
A = await phone({ who: OWNER, google: "cancel" });
await A.page.waitForSelector(".gbtn"); await A.page.click(".gbtn");
await A.page.waitForSelector("#acct-msg:not([hidden])");
check((await A.page.textContent("#acct-msg")).includes("cancelled") && !(await cfgOf(A.page)).session, "cancel at Google: told so, not signed in");
await A.ctx.close();
A = await phone({ who: OWNER, google: "wrong-nonce" });
await A.page.waitForSelector(".gbtn"); await A.page.click(".gbtn");
await A.page.waitForSelector("#acct-msg:not([hidden])");
check((await A.page.textContent("#acct-msg")).includes("didn't match") && !(await cfgOf(A.page)).session, "a token with the wrong nonce is refused");
await A.ctx.close();
// someone sends a victim a link carrying the attacker's sign-in: the victim's app never asked, so it isn't signed in as them
A = await phone({ who: OWNER, at: "#" + new URLSearchParams({ state: "x".repeat(48), id_token: await gtoken({ sub: "evil", email: "owner@example.com" }) }) });
await A.page.waitForSelector(".handoff");
await A.page.waitForTimeout(500);
check(!(await cfgOf(A.page)).session, "an answer this phone never asked for signs nobody in here");
await A.ctx.close();

// 5. A normal browser keeps Google's popup button, with the full-page way as a fallback
A = await phone({ who: OWNER, standalone: false });
await A.page.waitForSelector("#fake-google");
check(A.seen.gsi === 1 && !(await A.page.$(".gbtn")), "browser: Google's own popup button");
check(await A.page.isVisible("#g-alt >> text=Sign in on a full page"), "browser: full-page fallback offered");
await A.page.screenshot({ path: path.join(outDir, "4-browser-signin.png") });
await A.page.click("#g-alt button");
check(await signedIn(A.page), "browser: full-page fallback signs in");
await A.ctx.close();

// 6. Until the redirect address is registered with Google (G_FULLPAGE off), nothing changes: popup button everywhere, no fallback link
A = await phone({ who: OWNER, flag: false });
await A.page.waitForSelector("#fake-google");
check(A.seen.gsi === 1 && !(await A.page.$(".gbtn")) && !(await A.page.$("#g-alt")), "switch off: home-screen app keeps Google's popup button, no full-page sign-in");
await A.ctx.close();
A = await phone({ who: OWNER, flag: false, standalone: false });
await A.page.waitForSelector("#fake-google");
check(!(await A.page.$("#g-alt")), "switch off: browser has no fallback link");
await A.ctx.close();

// dark mode look of the home-screen button
A = await phone({ who: OWNER });
await A.page.emulateMedia({ colorScheme: "dark" });
await A.page.waitForSelector(".gbtn");
await A.page.screenshot({ path: path.join(outDir, "5-standalone-dark.png") });
await A.ctx.close();

await browser.close(); server.close(); await mf.dispose();
console.log(fail ? `signin-redirect: ${fail} failed` : "signin-redirect: all passed");
process.exit(fail ? 1 : 0);
