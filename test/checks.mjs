// "Check this build" (owner only): gear dot, Settings list, the review panel (Show me, Works / Broken / Skip), answers
// sent to the Worker, and nothing at all for a tester. GitHub and the Worker are faked in the page.
// Usage: node test/checks.mjs <seed-data-dir> <out-dir>
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const [seedDir, outDir] = process.argv.slice(2);
if (!seedDir || !outDir) { console.error("usage: node test/checks.mjs <seed-data-dir> <out-dir>"); process.exit(2); }
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
fs.mkdirSync(outDir, { recursive: true });
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const VERSION = /const VERSION = "([^"]+)"/.exec(html)[1];
// this build's items: the newest CHANGES entry only (older builds' entries stay in the list until they're answered)
const changes = html.slice(html.indexOf("const CHANGES"), html.indexOf("const SLOTS")), next = changes.indexOf("{v: ", changes.indexOf("{v: ") + 1);
const items = [...changes.slice(0, next > 0 ? next : undefined).matchAll(/\{id: "([a-z0-9-]+)"/g)].map(m => m[1]);
// older builds' items count as answered already, so the walk below is this build's list
const older = {};
if (next > 0) for (const e of changes.slice(next).matchAll(/\{v: "([^"]+)"[\s\S]*?\]\}/g)) for (const m of e[0].matchAll(/\{id: "([a-z0-9-]+)"/g)) older[`${e[1]}/${m[1]}`] = { answer: "works", note: "", at: 1, sent: 1 };

const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".wasm": "application/wasm", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;
const repo = new Map();
for (const f of ["wardrobe.json", "fit-log.json", "laundry.json"]) repo.set(f, { buf: fs.readFileSync(path.join(seedDir, f)), sha: "s-" + f });

let pass = 0, fail = 0;
const check = (c, m) => { if (c) { pass++; console.log("ok:", m); } else { fail++; console.error("FAIL:", m); } };
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});

async function phone({ owner }) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  const page = await ctx.newPage();
  const W = { checks: [], posts: [], ownerCalls: 0 };
  page.errors = []; page.on("pageerror", e => page.errors.push(e.message));
  await page.route("https://fonts.googleapis.com/**", r => r.fulfill({ status: 200, body: "", contentType: "text/css" }));
  await page.route("https://accounts.google.com/**", r => r.fulfill({ status: 200, body: "", contentType: "text/javascript" }));
  await page.route("https://api.open-meteo.com/**", r => r.abort());
  await page.route("https://archive-api.open-meteo.com/**", r => r.abort());
  await page.route("https://api.github.com/**", async route => {
    const req = route.request(), p = decodeURIComponent(new URL(req.url()).pathname.split("/contents/")[1]);
    const f = repo.get(p);
    if (req.method() !== "GET") return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ content: { sha: "x" } }) });
    if (!f) return route.fulfill({ status: 404, body: "{}" });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sha: f.sha, content: f.buf.toString("base64") }) });
  });
  const me = owner ? { name: "Skyler", email: "owner@example.com", owner: true, storage: "account" } : { name: "Ana", email: "ana@example.com", owner: false, storage: "account" };
  await page.route("https://rail-api.skyfro04.workers.dev/**", async route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, j = (o, s = 200) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(o) });
    if (p === "/owner/checks") {
      W.ownerCalls++;
      if (!owner) return j({ error: "owner only" }, 403);
      if (req.method() === "GET") return j({ checks: W.checks });
      const b = JSON.parse(req.postData()); W.posts.push(b);
      W.checks = W.checks.filter(c => !(c.build === b.build && c.item === b.item)).concat([{ build: b.build, item: b.item, answer: b.answer, note: b.note || "", at: b.at }]);
      return j({ ok: true });
    }
    if (p === "/me") return j({ me, token: "sess" });
    if (p.startsWith("/files/")) {
      const f = repo.get(decodeURIComponent(p.slice(7)));
      if (req.method() !== "GET") return j({ sha: "x" });
      return f ? j({ sha: f.sha, content: f.buf.toString("base64") }) : j({ error: "not found" }, 404);
    }
    if (p === "/invites") return j({ invites: [], users: [] });
    if (p === "/codes") return j({ codes: [] });
    if (p === "/reports") return j({ reports: [] });
    return j({ error: "not found" }, 404);
  });
  // owner: closet through the GitHub token, signed in with Google too (how Skyler runs it); tester: an ordinary account
  const cfg = owner ? { owner: "Frostie4Life9", repo: "the-rail-data", branch: "main", token: "test-token", mode: "github", session: "sess", me }
                    : { mode: "account", session: "sess", me };
  await page.addInitScript(({ c, older }) => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("rail.cfg", JSON.stringify(c)); localStorage.setItem("rail.checks", JSON.stringify(older)); sessionStorage.setItem("seeded", "1"); } }, { c: cfg, older });
  await page.goto(base);
  await page.waitForSelector("#view .mast");
  return { page, ctx, W };
}

// ---- owner ----
{
  const { page, W } = await phone({ owner: true });
  const shot = n => page.screenshot({ path: path.join(outDir, n + ".png") });
  check(items.length >= 1 && items.length <= 3, `this build (${VERSION}) has 1-3 check items (${items.length})`);
  await page.waitForSelector("#view .mast .gear .cdot");
  check(/to check/.test(await page.getAttribute("#view .mast .gear", "aria-label")), "gear dot shows and is named for screen readers");
  await shot("1-today-dot");
  await page.click("#view .mast .gear");
  await page.waitForSelector("#chk");
  check((await page.locator("#chk-list li").count()) === items.length, "Settings lists every unchecked item");
  await shot("2-settings-list");
  await page.click("[data-act=chk-start]");
  await page.waitForSelector("#chkp");
  check((await page.textContent("#chkp")).includes(`Check 1 of ${items.length}`), "panel opens on the first item");
  const go0 = await page.evaluate(() => CHANGES[0].check[0].go);
  await page.waitForTimeout(250);
  check(await page.evaluate(t => tab === t, go0.tab), "Show me went to the item's screen");
  check(await page.locator("#chkspot").isVisible(), "the control is ringed");
  await page.waitForTimeout(500); await shot("3-panel-first-item");
  await page.click("#chkp [data-ck=works]");
  if (items.length > 1) {
    await page.waitForFunction(() => /Check 2 of/.test(document.querySelector("#chkp")?.textContent || ""));
    await page.click("#chkp [data-ck=skip]");
  }
  if (items.length > 2) {
    await page.click("#chkp [data-ck=broken]");
    await page.waitForSelector("#chk-note");
    await page.fill("#chk-note", "The note box hid the buttons");
    await page.waitForTimeout(200); await shot("4-panel-broken-note");
    await page.click("#chkp [data-ck=send]");
  }
  await page.waitForFunction(() => !document.getElementById("chkp"));
  await page.waitForFunction(n => [...document.querySelectorAll(".toast")].some(t => /Saved|All checked/.test(t.textContent)), null);
  await page.waitForTimeout(400);
  const byItem = Object.fromEntries(W.checks.map(c => [c.item, c]));
  check(W.posts.every(p => p.build === VERSION), "answers carry the build id");
  check(byItem[items[0]]?.answer === "works", "Works was sent to the Worker");
  if (items.length > 1) check(byItem[items[1]]?.answer === "skip", "Skip was sent");
  if (items.length > 2) check(byItem[items[2]]?.answer === "broken" && byItem[items[2]].note === "The note box hid the buttons", "Broken was sent with the note");
  await page.evaluate(() => { tab = "settings"; render(); });
  await page.waitForSelector("#chk");
  const left = await page.locator("#chk-list li").count();
  check(left === items.length - 1, "Works cleared from the list; skipped and broken stay");
  if (items.length > 2) check((await page.locator("#chk-list li.bad").count()) === 1 && (await page.textContent("#chk-list li.bad")).includes("hid the buttons"), "Broken stays flagged with the note");
  check(items.length > 1 ? !(await page.locator("#view .mast .gear .cdot").count()) : true, "no dot once every item has an answer");
  await page.locator("#chk").scrollIntoViewIfNeeded(); await shot("5-settings-after");
  // a second phone picks the answers up from the Worker
  await page.evaluate(() => { localStorage.removeItem("rail.checks"); CHK = {}; return chkSync(); });
  check(await page.evaluate(i => CHK[CHANGES[0].v + "/" + i]?.answer === "works", items[0]), "answers come back from the Worker on another phone");
  check(!page.errors.length, "owner: no page errors " + page.errors.join(" | "));
}

// ---- tester: never sees it, never calls the owner endpoint ----
{
  const { page, W } = await phone({ owner: false });
  await page.waitForTimeout(800);
  check(!(await page.locator(".cdot").count()), "tester: no gear dot");
  await page.click("#view .mast .gear");
  await page.waitForTimeout(300);
  check(!(await page.locator("#chk").count()), "tester: no Check this build in Settings");
  check(W.ownerCalls === 0, "tester: never calls /owner/checks");
  await page.evaluate(() => chkStart());
  check(!(await page.locator("#chkp").count()) || !(await page.evaluate(() => chkOn())), "tester: review mode is off");
  check(!page.errors.length, "tester: no page errors " + page.errors.join(" | "));
}

await browser.close(); server.close();
console.log(`checks: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
