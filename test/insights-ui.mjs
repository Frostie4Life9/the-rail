// Closet insights in the app: today's challenge, Closet tools (next best buy, pack a trip, cost per wear), the
// forgotten filter, Style it and the price field. Runs on the real closet, then on a business-casual dad's closet.
// Usage: node test/insights-ui.mjs <seed-data-dir> <out-dir>
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const [seedDir, outDir] = process.argv.slice(2);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
fs.mkdirSync(outDir, { recursive: true });
const C = await import("./closets/closets.mjs");

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;
const today = new Date().toLocaleDateString("en-CA");
const check = (c, m) => { if (!c) { console.error("FAIL:", m); process.exitCode = 1; } else console.log("ok:", m); };
const until = async (fn, ms = 8000) => { const t = Date.now(); while (!(await fn())) { if (Date.now() - t > ms) return false; await new Promise(r => setTimeout(r, 100)); } return true; };
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});

async function session(files, label, {dark = false} = {}) {
  const repo = new Map(); let shaN = 0;
  const put = (p, buf) => repo.set(p, { buf, sha: "s" + (++shaN) });
  Object.entries(files).forEach(([k, v]) => put(k, Buffer.from(typeof v === "string" ? v : JSON.stringify(v))));
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, serviceWorkers: "block", colorScheme: dark ? "dark" : "light" });
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => m.type() === "error" && !/Failed to load resource|fonts\./.test(m.text()) && errors.push(m.text()));
  await page.route("https://fonts.googleapis.com/**", r => r.fulfill({ status: 200, body: "", contentType: "text/css" }));
  await page.route("https://accounts.google.com/**", r => r.fulfill({ status: 200, body: "", contentType: "text/javascript" }));
  // the forecast (one day, or 16 for Next best buy) and last year's weather for the rest of the month: a cold December
  const span = n => Array.from({length: n}, (_, i) => i);
  await page.route("https://api.open-meteo.com/**", r => { const n = +(new URL(r.request().url()).searchParams.get("forecast_days") || 1);
    r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time: span(n).map(i => today), temperature_2m_max: span(n).map(i => 48 - (i % 5) * 4), temperature_2m_min: span(n).map(i => 31 - (i % 5) * 3), precipitation_probability_max: span(n).map(i => i % 6 ? 10 : 70), snowfall_sum: span(n).map(() => 0), wind_speed_10m_max: span(n).map(() => 6) } }) }); });
  await page.route("https://archive-api.open-meteo.com/**", r => r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time: span(14).map(() => today), temperature_2m_max: span(14).map(i => 34 + (i % 4) * 3), temperature_2m_min: span(14).map(i => 18 + i % 4), precipitation_sum: span(14).map(i => i % 5 ? 0 : .2), snowfall_sum: span(14).map(i => i % 5 ? 0 : 1), wind_speed_10m_max: span(14).map(() => 8) } }) }));
  await page.route("https://api.github.com/**", async route => {
    const req = route.request(), u = new URL(req.url());
    if (req.headers().authorization !== "Bearer test-token") return route.fulfill({ status: 401, body: JSON.stringify({ message: "Bad credentials" }) });
    const p = decodeURIComponent(u.pathname.split("/contents/")[1]);
    if (req.method() === "GET") {
      const f = repo.get(p); if (!f) return route.fulfill({ status: 404, body: JSON.stringify({ message: "Not Found" }) });
      if ((req.headers().accept || "").includes("raw")) return route.fulfill({ status: 200, body: f.buf, contentType: "image/jpeg" });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sha: f.sha, content: f.buf.toString("base64") }) });
    }
    const body = JSON.parse(req.postData()); const cur = repo.get(p);
    if (cur && body.sha !== cur.sha) return route.fulfill({ status: 409, body: JSON.stringify({ message: "sha mismatch" }) });
    put(p, Buffer.from(body.content, "base64"));
    return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ content: { sha: repo.get(p).sha } }) });
  });
  await page.goto(base + "#owner");
  await page.click("details.gh summary"); await page.fill("#s-token", "test-token"); await page.click("[data-act=save-cfg]");
  await page.waitForSelector(".mast h1");
  const shot = n => page.screenshot({ path: path.join(outDir, `${label}-${n}.png`), fullPage: true });
  const sheetShot = n => page.locator("#sheet").screenshot({ path: path.join(outDir, `${label}-${n}.png`) });
  const J = f => JSON.parse(repo.get(f).buf);
  const closeSheet = async () => { await page.keyboard.press("Escape"); await page.waitForTimeout(350); };
  const tab = async t => { await page.click(`nav.tabs [data-tab=${t}]`); await page.waitForTimeout(250); };
  return {page, ctx, repo, errors, shot, sheetShot, J, closeSheet, tab};
}
const seed = f => JSON.parse(fs.readFileSync(path.join(seedDir, f)));

/* ---------- 1. the real closet ---------- */
{
  const log = seed("fit-log.json"); log.planned = (log.planned || []).filter(p => p.date !== today);
  const s = await session({"wardrobe.json": seed("wardrobe.json"), "fit-log.json": log, "laundry.json": seed("laundry.json")}, "owner");
  const {page} = s;

  // today's challenge
  check(await until(async () => await page.isVisible("#chal")), "Today: the challenge card shows");
  const t1 = await page.textContent("#chal h3");
  check(t1 && t1.length > 4, `Today: challenge reads "${t1}"`);
  await s.shot("1-today");
  await page.click("[data-act=chal-show]"); await page.waitForSelector("#sheet.on .fit");
  check((await page.textContent("#sheet h2")).trim().toLowerCase() === t1.trim().toLowerCase(), "Show me: the sheet is titled with the challenge");
  check(await page.locator("#sheet .fit").count() >= 1, `Show me: ${await page.locator("#sheet .fit").count()} fits that meet it`);
  await s.sheetShot("2-challenge-sheet"); await s.closeSheet();
  await page.click("[data-act=chal-skip]");
  check(await until(async () => (await page.isVisible("#chal")) && (await page.textContent("#chal h3")) !== t1), "Another one: a different challenge");

  // closet tools
  await s.tab("closet");
  check(await page.isVisible(".smarts [data-act=next-buy]") && await page.isVisible(".smarts [data-act=trip]"), "Closet: the tools row shows");
  const fgChip = page.locator('[data-filter="forgotten"]');
  check(await fgChip.count() === 1, `Closet: a Forgotten filter (${await fgChip.textContent().catch(() => "")})`);
  await fgChip.click(); await page.waitForTimeout(250);
  const notes = await page.locator(".grid .piece .cl").allTextContents();
  check(notes.length > 0 && notes.every(t => /days|Not worn yet/.test(t)), `Forgotten: ${notes.length} pieces, each says how long (${notes.slice(0, 2).join("; ")})`);
  await s.shot("3-forgotten");
  await page.click('[data-filter="all"]');

  await page.click("[data-act=next-buy]");
  await page.waitForSelector("#sheet .buy", {timeout: 10000});
  const buys = await page.locator("#sheet .buy b").allTextContents();
  check(buys.length >= 3, `Next best buy: ${buys.join(", ")}`);
  check(/You have \d+ tops/.test(await page.textContent("#sheet .lead")), "Next best buy: says what the closet has");
  check(/The next 30 days: .*\d+ cold/.test(await page.textContent("#sheet .lead")), "Next best buy: reads the month ahead (" + (await page.textContent("#sheet .lead")).split("fits. ")[1] + ")");
  const nums = await page.locator("#sheet .buy .n").allTextContents();
  check(nums.every(t => /you'd wear/.test(t)), `Next best buy: counts fits he'd wear (${nums.join(", ")})`);
  const whys = await page.locator("#sheet .buy .t > span").allTextContents();
  check(whys.some(t => /days ahead/.test(t)), `Next best buy: says which days a pick is for (${whys.find(t => /days ahead/.test(t))})`);
  await s.sheetShot("4-next-buy"); await s.closeSheet();

  await page.click("[data-act=trip]");
  await page.waitForSelector("#sheet .trip-sum");
  const days0 = +(await page.textContent("#sheet .stepper b"));
  check(await page.locator("#sheet .entry").count() === days0, `Pack a trip: a fit for each of ${days0} days`);
  await page.click("#sheet [data-t='days+']"); await page.waitForTimeout(300);
  check(await page.locator("#sheet .entry").count() === days0 + 1, "Pack a trip: one more day, one more fit");
  await page.click("#sheet [data-t=wx][data-k=cold]"); await page.waitForTimeout(300);
  check(/25–38°F/.test(await page.textContent("#sheet")), "Pack a trip: cold weather");
  const packed = await page.locator("#sheet .rows .prow b").allTextContents();
  check(packed.length >= 4, `Pack a trip: ${packed.length} rows packed`);
  await s.sheetShot("5-trip"); await s.closeSheet();

  await page.click("[data-act=cpw]"); await page.waitForSelector("#sheet h2");
  check(/Add what you paid/.test(await page.textContent("#sheet .lead")), "Cost per wear: explains how to start when nothing has a price");
  await s.closeSheet();

  // a piece: price, then Style it, then wear it
  const code = await page.getAttribute(".grid .piece .hit >> nth=2", "data-code");
  await page.click(`.grid .hit[data-code="${code}"]`); await page.waitForSelector("#i-price");
  await page.fill("#i-price", "$45"); await page.press("#i-price", "Tab");
  check(await until(() => s.J("wardrobe.json").items.find(i => i.code === code)?.price === 45), "Price: $45 saved to the piece");
  check(/a wear|Not worn yet/.test(await page.textContent("#i-cpw")), `Price: ${await page.textContent("#i-cpw")}`);
  await s.sheetShot("6-piece");
  await page.click("[data-i=style]"); await page.waitForSelector("#sheet .fit");
  check((await page.textContent("#sheet h2")).trim().toLowerCase() === "style it", "Style it: the sheet opens");
  const nf = await page.locator("#sheet .fit").count();
  check(nf >= 1 && await page.locator(`#sheet .fit [data-code="${code}"]`).count() === nf, `Style it: all ${nf} fits have the piece`);
  await s.sheetShot("7-style-it");
  await page.click("#sheet [data-s=wear] >> nth=0"); await page.waitForSelector("[data-w=save]"); await page.click("[data-w=save]");
  check(await until(() => s.J("fit-log.json").worn.some(x => x.date === today && x.items.includes(code))), "Style it: wearing one logs it");
  await page.click("[data-act=cpw]"); await page.waitForSelector("#sheet .prow");
  check(/\$45 a wear, 1 wear, paid \$45|a wear/.test(await page.textContent("#sheet .rows")), `Cost per wear: ${await page.textContent("#sheet .rows .t span")}`);
  await s.sheetShot("8-cpw"); await s.closeSheet();

  // diary nudge opens Style it
  await s.tab("worn");
  if (await page.$(".nudge[data-act=style-it]")) {
    await page.click(".nudge[data-act=style-it]"); await page.waitForSelector("#sheet .fit");
    check((await page.textContent("#sheet h2")).trim().toLowerCase() === "style it", "Diary: the forgotten-piece nudge opens Style it");
    await s.closeSheet();
  } else check(true, "Diary: no forgotten nudge this month");
  check(!s.errors.length, "no page errors: " + s.errors.join(" | "));
  await s.ctx.close();
}

/* ---------- 2. a business-casual dad, in dark mode ---------- */
{
  const W0 = seed("wardrobe.json"), ph = W0.items.find(i => i.photo)?.photo;
  const items = C.dad.items.map(i => ({...i, photo: ph, avoid: false}));
  const s = await session({"wardrobe.json": {next_code: 9001, items, rules: C.dad.rules}, "fit-log.json": {planned: [], worn: []}, "laundry.json": seed("laundry.json")}, "dad", {dark: true});
  const {page} = s;
  check(await until(async () => await page.isVisible(".day-style")), "Dad: a Dressing for row (three styles)");
  await page.click(".day-style [data-k=business]");
  check(await until(async () => await page.isVisible("#chal")), "Dad: a challenge shows for a business day");
  await s.shot("1-today");
  await s.tab("closet");
  await page.click("[data-act=next-buy]"); await page.waitForSelector("#sheet .buy", {timeout: 10000});
  check(/For (business casual|business|casual)/.test(await page.textContent("#sheet .buys")), "Dad: next buys say which style they're for");
  check((await page.locator("#sheet .buy .n").allTextContents()).every(t => /fits$/.test(t.trim())) && /Once you've logged a few more fits/.test(await page.textContent("#sheet .fine")), "Dad: no worn log yet, so plain fit counts and a note on why");
  await s.sheetShot("2-next-buy"); await s.closeSheet();
  await page.click("[data-act=trip]"); await page.waitForSelector("#sheet .trip-sum");
  await page.click("#sheet [data-t=style][data-k=business]"); await page.waitForTimeout(400);
  const packed = (await page.locator("#sheet .rows .prow b").allTextContents()).join(", ");
  check(/tie/i.test(packed) && /belt/i.test(packed) && /suit jacket|blazer|sport coat/i.test(packed), `Dad: a business trip packs ties, a belt and a jacket (${packed})`);
  await s.sheetShot("3-trip-business"); await s.closeSheet();
  const suit = items.find(i => i.name === "Charcoal suit jacket").code;
  await page.click('[data-filter="layer"]'); await page.click(`.grid .hit[data-code="${suit}"]`); await page.waitForSelector("[data-i=style]");
  await page.click("[data-i=style]"); await page.waitForSelector("#sheet .fit");
  const fitText = await page.locator("#sheet .fit .legend").allTextContents();
  check(fitText.length && fitText.every(t => /Charcoal suit jacket/.test(t) && /Charcoal suit trousers/.test(t)), `Dad: the suit jacket is styled with its own trousers (${fitText[0]})`);
  await s.sheetShot("4-style-suit"); await s.closeSheet();
  check(!s.errors.length, "no page errors: " + s.errors.join(" | "));
  await s.ctx.close();
}
await browser.close(); server.close();
