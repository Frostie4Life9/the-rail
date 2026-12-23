# The Rail (v2)

Phone-first PWA for Skyler's daily outfits. Static site on GitHub Pages; no build step.

- `index.html` — the whole app (HTML/CSS/JS inline). Bump `VERSION` here AND in `sw.js` on every change.
  Versions are date-based: `YYYY.MM.DD-a` (then `-b`, `-c`… for more releases the same day). The new-version
  bar at the bottom of index.html reads `VERSION` from the live page and only shows when it's newer; test it
  with `node test/update-bar.mjs`.
- **Check this build (Skyler's rule, since 2026.12.13-a). Two hard rules for every session:**
  1. **Before starting new work, read Skyler's latest answers and fix anything Broken first.** Query the `checks` table in
     the `rail` D1 database (id `821def7a-20ee-486c-af6a-ae1cdfe2f67f`): `SELECT build, item, answer, note, datetime(at/1000,'unixepoch') AS at FROM checks ORDER BY at DESC LIMIT 30`.
     Ways in: the Cloudflare connector (`mcp__Cloudflare_API__d1_studio` with that database id, or `execute` →
     `POST /accounts/{accountId}/d1/database/<id>/query` with `{sql}`); `npx wrangler d1 execute rail --remote --command "<sql>"`
     with a Cloudflare token; or the nightly backup (`db/checks.json` on the `backup-<weekday>` branches of the-rail-data).
     `answer` is works | broken | skip; `note` is Skyler's text for Broken; `build` + `item` match `CHANGES` in index.html.
     A Broken item stays Broken until Skyler answers it again, so the fix build adds its own check item for the fix.
     Skipped and unanswered items are just not checked yet: mention them, don't fix blind.
  2. **No build ships without 1-3 check items.** Add an entry at the top of `CHANGES` (right above `SLOTS` in index.html):
     `{v: VERSION, what: "one line", check: [{id, text, go: {tab, sel, open?}}]}`. `text` is plain English naming the exact
     screen and control ("Closet, a piece's sheet: Style it opens Suggest fits built around that piece"). `id` is short
     kebab-case, unique in the build. `go.tab` is today | closet | hamper | worn | settings | me; `go.sel` is a CSS selector
     for the control (first visible match is ringed); `go.open` is optional, clicked first. Make sure the selector exists
     on that screen for the owner. `node test/checks.mjs <data> <out>` checks the newest entry has 1-3 items and walks the
     flow. Drop entries older than ~60 days once answered. Report the check items in the write-up you give Skyler.
  How it works: owner only (`chkOn()`: owner, not test mode; testers never see it or call the endpoint). The gear gets a
  violet dot while items have no answer; Settings → Check this build lists open items and "Start checking" opens a panel
  docked above the tabs (Works / Broken + optional note / Skip / Show me, which switches tab and rings the control).
  Answers live in `rail.checks` on the phone and go to the Worker (`GET|POST /owner/checks`, owner only, last answer per
  build+item wins, a late older answer never overwrites a newer one) once the owner is signed in with Google.
- `engine.js` — the free in-app fit engine ("Suggest fits"; no AI). A linear model over named features: `PRIOR` (hand)
  + `TUNED` (learned). Retrain after a few weeks of new fits: `node test/engine-train.mjs <the-rail-data> --write`
  (5-fold by-day cross-validation, then writes TUNED). `FIXED` weights (rotation, safety, church formality) are policy
  and never learned. `personalize()` retunes on the device from the person's own worn log once ~12 fits exist.
  Backtest: `node test/engine-eval.mjs <the-rail-data>`; UI: `test/suggest.mjs`.
  Taste signal (`tastePairs()`): the engine learns most from Skyler's own choices, not from Claude's sheets. A worn fit
  logged from Suggest fits keeps `suggested` (the fit as offered) and `passed` (the other fits shown, up to 8); a fit
  logged from a sheet gets the same from `from_plan` + that day's other sheet fits of the same occasion kind. Swaps
  (wore vs. the piece put back, weight 4) and choices (wore vs. passed, 1.5) feed `engine-train.mjs` and `personalize()`.
  The number to watch is "held-out YOUR CHOICES" in engine-train; one-swap is synthetic (a random swap is often just
  as good a fit, so its ceiling is well under 100%). Nov 28 2026: 26 choice pairs, hand weights 54%, roughly a coin flip.
- Open animation (since 2026.12.09-c, `#intro` right after `<body>`): inline SVG + CSS, the icon's flat lay (pants, sneakers, tee,
  cap) drops piece by piece onto violet paper like landing on a bed, then the r badge lifts off the tee and flies to the top-left
  corner of the app column while the paper fades into the app booting underneath, ~2.2 s. Smoothness (since 2026.12.09-d): each
  piece is its own HTML layer animated only by transform/opacity with CSS delays (no timers), and each element has at most ONE
  animation per property (the badge's whole path is one `in-badge` keyframes the script writes from a single layout read), so
  it runs on the compositor while the app's startup blocks the main thread. Home-screen app: cold start only (sessionStorage
  `rail.intro`, not on reload). Browser (PC/phone): every page load. Always skipped: reduced motion, the update bar's `?v=`, a
  Google sign-in return, `navigator.webdriver` (`?intro` forces it). Tap skips; CSS hides it at 2.25 s. Test: `node test/intro.mjs`.
- `sw.js` — offline shell + tile cache. `tiles/` — the original item photos, named by tag code (kept as
  sources). `cut/` — the same photos with the background removed (transparent WebP); the app shows `cut/`
  for any `tiles/` path and so does `rail.py sheet`. A new tile needs a matching `cut/<name>.webp`.
  The SW caches `cut/` forever by URL, so bump `CUT_V` in index.html whenever cut photos are re-made.
- Data is NOT in this repo (it's public). Two ways in, both speaking the GitHub-contents shape (`{content b64, sha}`),
  so the sync code is one path (`Store()` picks `API` or `GH` in index.html):
  - **Accounts** (friends, and the owner once set up): Google sign-in → the `rail-api` Worker (`worker/rail-api.js`,
    `wrangler.jsonc`, https://rail-api.skyfro04.workers.dev). Invite-only: OWNER_EMAIL plus emails the owner adds in
    Settings, or anyone with a live invite code (`codes` table: use limit, can be turned off; owner makes them in
    Settings → Invite codes and shares `…/the-rail/?code=ABCD-1234`, which fills in the sign-in form). New sign-ups stop
    at `MAX_ACCOUNTS` (default 60). Friends' files and photos live in D1 (`rail`). D1's free plan caps the database at
    500 MB, so photos stop at `PHOTO_MB_TOTAL` (default 400) and 80 MB / 600 photos per person; a refused photo is
    skipped and the piece still saves. Feedback (Settings → Feedback & ideas: Problem or Idea; a "Feedback or idea?" link ends every screen and tags the form with that screen, `fb.from`) and uncaught app errors (max 5 per
    visit) go to the `reports` table; the owner reads them in Settings. The owner's files pass straight through to the private repo
    `Frostie4Life9/the-rail-data` once the Worker has a GitHub token: when the owner signs in on a phone that has the
    token form filled, the app hands that token to the Worker (`POST /owner/github`, sealed in D1 with AES-GCM from
    `SECRET`) and drops it from the phone. A `GH_TOKEN` secret, if set, wins. Until then the owner signs in only to manage
    invites. Google client = The Rail's own (Google Cloud project "The Rail", published, since Dec 4 2026); `GCID` in index.html
    must be the first ID in `GOOGLE_CLIENT_ID` (a comma list) in wrangler.jsonc. Playback's old client is second, for the switch-over. Workers Builds deploys the Worker when `worker/*` or `wrangler.jsonc`
    change on main. Secrets (`SECRET`, `GH_TOKEN`) live only in Cloudflare.
    Nightly backup (since 2026.12.04-j): the Worker's cron (`*/5 8-13 * * *` UTC, 1-7 AM Utah) runs `backupStep()`: a few
    new photos/file versions per run go up as git blobs to OWNER_REPO (remembered in `backup_blobs`, so each goes up once),
    then one orphan commit per night on `backup-<weekday>` (7 restore points, no history; main untouched). Owner sees
    "Last backup" in Settings → Invite codes. Restore: `node worker/restore.mjs <checkout> <out>` → SQL files for
    `wrangler d1 execute rail --remote --file`. Test: `node test/backup.mjs` (backup + restore, byte-for-byte).
    Two ways to sign in with Google (since 2026.12.06-c): in a browser, Google's own popup button (GIS, `mountGsi()`); in an
    iPhone home-screen app (`navigator.standalone`), where the popup opens in a sheet that can't answer back, a full-page
    OpenID Connect sign-in (`googleRedirect()`: response_type=id_token, state + nonce kept in `rail.gsign`, back to this page
    with the token in the fragment; `finishGoogleReturn()` at boot checks state and nonce). Browsers also get a "Sign in on a
    full page" link. If iOS brings Google's answer back in a browser sheet with its own storage, that page parks the token at
    `POST /auth/handoff` (hashed state, 10 min, first wins, single use) and the app claims it (`claimHandoff()`, on
    visibilitychange/pageshow and every 2.5 s). Requires `https://frostie4life9.github.io/the-rail/` under Authorized
    redirect URIs on the Google client; it's off (`G_FULLPAGE = false`, the popup everywhere as before) until that's added. Test: `node test/signin-redirect.mjs <out>`.
    Photo storage (since 2026.12.06-a): with the R2 binding `PHOTOS` (bucket `rail-photos`), new photo bytes go to R2 under
    `<uid>/<path>` and the D1 `photos` row keeps uid/path/size with `bytes` empty (zeroblob); reads check the row, so D1 and R2
    photos work side by side. After each night's backup the cron moves older D1 photos to R2 (5 a run), emptying a D1 copy
    only when the backup's git blob id matches the bytes and R2 reads them back identical; owner can run a step with
    `POST /owner/photos/move`. Vars: `PHOTO_STORE` (r2|d1, d1 = rollback for new photos), `PHOTO_MIGRATE` (on|off|back;
    back copies R2 photos into D1, keeping the R2 copies), `PHOTO_R2_GB` (cap, default 9; R2's free plan is 10 GB and bills
    past it rather than refusing). Removing the binding is safe only once every row has its bytes in D1 again.
    Test: `node test/r2.mjs`.
  - **GitHub token** (the owner's original path, under "Owner: connect with a GitHub token" in Settings): a fine-grained
    token on the device, straight to `the-rail-data` (wardrobe.json, fit-log.json, laundry.json, photos/, tools/rail.py).
- The GitHub-token form in Settings only shows when the phone already has a token, or with `#owner` on the address
  (tests open `base + "#owner"`). Strangers never see it. Weather is Provo unless the person sets a town in Settings
  (Open-Meteo geocoding; `cfg.lat/lon/place`, on the phone only). `privacy.html` is the privacy notice; keep it true
  when what's stored changes.
- The suite apps bar shows only to the owner (`html.rail-owner`, set in <head> before paint and kept in step by `render()`).
  Testers on a phone browser (not installed) get a "Put The Rail on your home screen" card on Today until they hide it
  (`rail.a2hs` in localStorage). Screen titles shrink to fit via `fitTitle()` instead of breaking mid-word.
  `test/newcomer.mjs` walks a new tester's first look on a 360px iPhone and checks long titles.
- Tests for accounts: `node test/worker.mjs` (Worker on a local D1) and `node test/accounts.mjs <out-dir>` (a friend's
  whole first visit in Playwright against the real Worker). Both need `miniflare@4`.
- Adding a piece: `openCamera()` in index.html is an in-app viewfinder (getUserMedia). Live guide (`live.js`, `RailLive`,
  since 2026.12.04-d): the cut-out model runs on a 240x320 copy of the frame whenever the last run is done (~1/s), the
  paper is found on a 90x120 copy (bright, near-colourless, roughly rectangular blob; not the piece itself) and both are
  outlined; `verdict()` says what to change and turns outlines + shutter green when ready. The shot's colour is fixed from
  the paper it found and cropped to the piece (`cropOf`). The model runs in ONNX Runtime's proxy worker so the page never
  freezes (falls back to a fresh main-thread copy, `?direct`, if the worker can't start). Until the model loads, or if it
  fails or takes >4 s a run 3 times, the fallback is a fixed dashed outline per type
  (`SIL`, 300x400 frame) and a fixed paper box. Print fix (2026.12.13-b): U²-Net-p is a saliency model and can lock onto a
  bright print on a dark tee (a tester's navy "USA" tee came out as just the letters). `RailCut.widen(img, m)` learns the floor
  colour from the frame border and grows the mask to the whole not-floor blob it sits in (holes filled), only when the
  model's mask is under 80% of that blob and the blob stays off the border; used by the live guide and `RailCut.cut`.
  Test fixture: `test/fixtures/print-tee-on-carpet.jpg` (in `test/cutout.mjs`). `photo.js` (pure functions, `RailPhoto`) white-balances
  each shot from that paper (reads the brightest cluster in the box so half-covered paper still works, falls back to a gentle ±4% gray-world and says "approximate"; a shadow toe keeps near-blacks from being lifted or tinted), lets you tap anything white
  to re-fix, and the shot is cropped to the outline (`FRAME.garment`). Library photos: no outline/crop, tap-to-fix.
  Items record `colour_ref` (paper / tap / auto); `uncalibrated` is true for auto. Colour is measured, not just typed
  (since 2026.12.04-h): `RailPhoto.pieceColour()` k-means in Lab over the cut-out (or the photo's middle if the cut failed),
  `nameColour()` picks the nearest of ~50 clothing names (`NAMES`, CIEDE2000; "Dark"/"Light" when far off; "Navy / white"
  when a second colour covers ≥25%) and fills the Colour field while it's empty or untouched. The exact colour is saved as
  `hex` (unless they renamed it to another colour) and used for swatches (`pieceHex`), laundry loads and the engine's
  lightness (`engine.js colours()`); names still drive colour families, so new names need a regex in engine.js COLOURS. Tests: `node test/photo.mjs`,
  `node test/camera.mjs <data> <out> <flatlay.y4m> <library.jpg>` (fixed-outline fallback, model blocked; Chromium fake camera; make
  the y4m with a warm cast, limited-range BT.601 `C420`, or colours come out wrong), `node test/live.mjs` (guide unit tests) and
  `node test/camera-live.mjs <data> <out>` (live guide with the real model; makes its own clips).
- Background cut-out (`cutout.js`, `RailCut`): after a piece's photo is taken/chosen, the add sheet cuts the background off on the
  phone with U²-Net-p (`models/u2netp.onnx`, 4.6 MB) on ONNX Runtime Web (`vendor/ort/`, wasm, single thread since Pages
  can't send COOP/COEP), then refines edges with a guided filter, drops specks, defringes against the floor colour, crops,
  caps at 640px. Free, nothing leaves the phone; the SW caches `models/` + `vendor/` in `rail-cut` forever (new model = new
  file name). Saved as `photos/items/<id>.cut.webp` (PNG on Safari) in `photo`, the original JPEG in `photo_full`; both go
  up with the op (`uploads: [...]`). "Keep background" saves just the JPEG. The piece sheet offers "Remove background" for
  plain photos and "Use the original photo" (keeps the cut in `photo_cut` to swap back). `isCut()` = tiles/ or .png/.webp.
  The Worker accepts .jpg/.png/.webp photos (magic bytes checked). Test: `node test/cutout.mjs <out>`. Licences: vendor/README.md.
- Test user (since 2026.12.09-b): Settings → "Try it as a new user" (owner only, needs his Google sign-in) switches the phone to
  the owner's test account: a separate blank account on the Worker (`POST /owner/testuser {fresh}`, `DELETE` wipes it; uid
  derived from his, email `test-<uid>@test.rail.invalid`). It never gets the GitHub pass-through, isn't counted in
  MAX_ACCOUNTS / photo space, isn't in People or the nightly backup, has a 150 photo / 20 MB cap, and can only meet the owner
  (friends/handles/links). In the app every `rail.*` localStorage key is set aside under `railreal` and put back on exit
  (`testEnter` / `testRestart` / `testExit`); the head script restores an interrupted switch. The red `#testbar` (Start over,
  Exit) pushes everything down by raising `--safe-t` (`html.rail-test`). Sign out in test mode = exit; Google sign-in and the
  token form are never offered inside it. Tests: `node test/testuser.mjs` (Worker), `node test/testmode.mjs <out>` (app).
- Per-person fit rules (Settings → "Your fit rules"): saved as `rules` in that person's wardrobe.json via the `setRules` op
  (`{cap: "always"|"optional"|"never", labDays, church}`). Nothing saved → owner gets `RULES_OWNER` (his originals),
  friends get `RULES_FRIEND`. `engineRules()` maps them to the engine's `{cap, labShortSleeve}`; `myOccasions()` hides
  the Lab / Church chips. Hidden pieces and pooled pieces (`qty`) stay per item; any socks can become a pool from the
  piece sheet. Test: `node test/rules.mjs <data> <out>`.
- Style focus (since 2026.12.04-h): `rules.styles` (one or more of casual, smart, bizcas, business; saved with `setRules`,
  missing = casual) in Settings → "Styles you dress for". Casual is the original engine, untouched (`test/styles.mjs` checks
  this against the real closet). Each piece has a formality level 1-5 (`level()` in engine.js: type + name, nudged by fabric,
  colour, graphics; `item.formality` overrides, set from the piece sheet's Dressiness chips, picking the guess clears it).
  A non-casual `opts.style` keeps top/bottom/shoes inside `STYLES[k].lo..hi` (layer one lower; a slot with nothing in range
  falls back to its dressiest pieces and is named in `gaps`), scores mean level vs `tgt` and the spread (FIXED policy
  weights), adds a belt matched to the shoes (slots `belt`, `tie`) and a tie on business days, and drops the cap. With
  2+ styles Today shows a "Dressing for" row (`rail.style` in localStorage) that Suggest fits follows; worn fits keep
  `style`. New types: polo, dressshirt, blazer, chinos, slacks, loafers, dressshoes, tie, belt; `typeOrder()` puts the
  dressy ones first in the camera chips and add sheet for dressier styles. Tests: `node test/styles.mjs <data>`,
  `node test/styles-ui.mjs <data> <out>`.
- Add a bunch (since 2026.12.04-n): `batchStart()` opens `openCamera(null, null, batch)`. The camera stays open; each shot is
  colour-fixed, cropped and handed to `batchAdd()`; "Any piece" is the default chip (a picked chip sticks for the next shots).
  Auto-shutter (`RailLive.autoShutter`, on by default, `rail.autoshoot`): fires once the verdict has been ready for 0.9 s, then
  waits until the piece is gone or its shape/colour changes, and after re-arming waits for two fresh model runs (`L.runs`) so a
  stale outline never fires on an empty frame. `batchWork()` processes shots one at a time (cut-out, colour, type guess, name);
  `RailCut.run` is serialized so the live guide and the queue can share the session. Shots and results persist (Cache
  `rail-batch` + `rail.batch` in localStorage) so a reload doesn't lose a session; Today shows "N photos waiting". Review grid
  (`batchReview()`): the guess is the first type chip, alternatives one tap away, tap the photo to rename / recolour / keep
  background / set dressiness, "Same as the one before?" flags doubles, Save all runs one `addItem` per piece.
  Type guessing (`guess.js`, `RailGuess`): shape features of the cut-out's alpha + nearest neighbours among the owner's 67
  cut-outs plus 8 single shoes split from the cleanly separable pairs (packed into guess.js). A long blob (h/w > 1.45) is
  never a cap. Shoes go in as a pair: with a shoe type (or "Any piece" in Add a bunch) the camera shows `camTip()`, "both
  shoes in one photo, side by side, toes up". One shoe alone still reads as socks first (shape can't tell them apart), with
  Shoes offered; `test/fixtures/single-shoes.json` holds a tester's single shoes that once came out "cap". Leave-one-out: right category 90%, exact type 76%, true type among the chips 91%.
  Retrain after changing features/weights: `node test/guess.mjs --write` (fixture `test/fixtures/closet-masks.json` from cut/).
  `RailGuess.nameFor(colour, type)` makes "Navy crewneck"; the single add sheet uses it too (name is optional now) and takes
  the guessed type when no chip was tapped. Tests: `node test/guess.mjs`, `node test/live.mjs`,
  `node test/bunch.mjs <data> <out>` (real model, fake camera clip: tee, gap, pants).
- Photo uploads wait in Cache `rail-outbox` (`stashUpload()`), not as base64 in the localStorage queue (5 MB limit).
- First visit (`setupHtml()` on Today): a 3-step card (add pieces with per-category counts, "Add a bunch" first → check rules
  right on the card (`quickRulesHtml()`: styles, caps, weather town; changes there save `confirmed: false` until "These look
  right") → first fits) shown
  while `inSetup()` (friends only): no fit logged yet and `setup_done` not set in wardrobe.json (the "hide this" link sets it via the
  `setupDone` op). Suggest fits names missing categories (`missingSlots()`).
  Socks are optional for testers (`engineRules().socksOptional`); the owner's fits always include them. Until a tester logs a
  fit, Today shows one (`firstFitHtml()`) as soon as there's a top, a bottom and shoes. Test: `node test/onboarding.mjs <data> <out>`.
- Share a fit (since 2026.12.04-l): a share button on each Today look, each Suggest fits look and each Diary entry opens
  `shareFit()`, which draws `fitCard()` (1080x1920 JPEG on a canvas: the look's paper sweep, the flat lay from `layPlace()`,
  name, date, piece names, "the rail" mark) and hands it to the Web Share sheet (files), or downloads it where there's none.
  Client only: no server record, no public link. The card is made before the Share tap because iOS refuses a share that
  starts long after the tap. Test: `node test/share.mjs <data> <out> [fonts-dir]`.
- Profiles and friends (since 2026.12.04-m): every account gets a profile at sign-in (`ensureProfile` in the Worker: Google
  first name, Google picture URL, a handle made from the name). Worker section "profiles and friends" at the end of
  rail-api.js; tables profiles, friend_reqs, friends (both directions stored), blocks, shares (all in the nightly backup and
  restore.mjs). Friends-only: `/u/<handle>` 404s for anyone not self/friend; a piece photo of someone else's loads through
  `/u/<handle>/photo?p=` only if one of their shares or their favourite names it; their uploaded avatar also shows to someone
  they asked. Requests by handle or friend link (`?friend=<10 chars>`, kept in `cfg.friendLink` until signed in; reset via
  POST /profile/link); crossed requests auto-accept; block is silent to the blocked person, "block and report" adds a report.
  App: people button (`headBtns()`, class `hbtn`, never `gear`) opens `tab="me"` (`viewMe`), a friend is `tab="friend"`
  (`viewFriend`). State in `SO`; friends' pieces become `~` codes in `SNAP` so `item()`/`layPlace()`/`fcStyle()` draw them;
  `u:<handle>:<path>` photo paths load via the Worker and are never put in Cache Storage. Styles, colour strip
  (`myPalette()`, weights not counts) and the pinned piece (`wardrobe.fav`, op `pinFav`) are pushed by `publishBits()` when
  they change. "Post to my profile" is in the share sheet. Email never appears in any profile response. Tests:
  `node test/social.mjs` (Worker access rules) and `node test/friends.mjs <out>` (two phones in Playwright).
- Closet insights (since 2026.12.04-n, `insights.js`, `RailInsights`, pure, on the phone, built on the engine): a fit is "good"
  when its look score (LOOK features only: colour, contrast, statement pieces, dressiness, style rules; no weather, no
  history) clears `GOOD` (0.5, near the middle of Skyler's closet). `nextBuy()` tries a catalogue of plain basics per style
  (`CATALOG`; suits are a jacket+trousers pair) and counts new good fits each would add (layers only count combos they turn
  from clearly bad to clearly good), plus `essentials` (a missing slot, no tie/jacket for business, no belt for dressy styles,
  no layer at all). Since 2026.12.04-p it ranks by fits you'd wear and the weeks ahead: `taste()` (needs 6+ worn fits) gives
  each piece a wear rate smoothed over similar pieces (`pieceSim`: colour family, type, level, loudness; a new piece borrows
  from the owned ones most like it, prior = average), a fit's like = geometric mean of its three, divided by `like.bar` (25th
  percentile of worn fits) and capped at 1; `likely` = that soft count of new good fits (shown "+N you'd wear"; plain
  `adds` without taste). `days` (app: `monthWx()`, 16-day forecast + last year's same dates from Open-Meteo's archive,
  cached a day in `rail.wx30`) are grouped by `weatherKinds()` (cold/chilly/mild/warm/hot, wet, snow); `dressedFor()` is a
  rule check on the engine's weather features, warmth relative to the best the closet manages that day. Each kind's gain
  is share x (ln(1+have+add) - ln(1+have)), so thin kinds of day count most; `mix` (app: `styleMix()`, worn styles over
  60 days) weights styles. Score = base x (.5 + 3 gain) + 40 gain; `soon` names the kind of day a pick helps most.
  `forgotten()` = not worn in 30+ days, only once the log goes back 30 days, new pieces excluded.
  `pack()` = greedy fewest-pieces-most-fits for a trip's days and weather (weather counts here: a fit must be within 1.2 of
  the best weather score the closet can do), suits travel as pairs, business packs tailored jackets + a coat when cold,
  belts per shoe colour, ties; then a day-by-day plan. `costPerWear()` uses `item.price` (optional, set in the piece sheet,
  saved with `setItem`). `challenge()` picks today's prompt (order fixed by the date) that the closet can meet, with engine
  fits that meet it; skips live in `rail.chal` (localStorage); a worn fit from it keeps `challenge`. In the app: Closet
  tools row (Next best buy, Pack a trip, Cost per wear), a Forgotten filter chip, Style it on each piece (Suggest fits with
  `opts.must`, the engine's "build around this piece"), Today's challenge card. Tests: `node test/insights.mjs [data]`
  (sample closets in `test/closets/closets.mjs`: business-casual dad, suits-only, smart-casual, starter, bare minimum) and
  `node test/insights-ui.mjs <data> <out>`.
- Engine policy features added with the sample closets (all FIXED, none fire on Skyler's casual closet): `suitSplit` (a suit
  jacket only with its own trousers), `tooFormal` (suits/dress shoes in a casual fit, except church), `capDressy` (no cap
  with a dressy fit, or in a dressier style with loafers/dress shoes/a blazer), `bootsShorts`, `bootsHot`. Business needs a
  tailored jacket (`tailored()`: blazer, sport coat, suit jacket), not an overcoat; coats don't count toward a style's
  dressiness. Business casual allows dress shoes (`shoeHi: 5`). A hoodie or sweater worn over a tee counts toward
  `topTooWarm` (it used to slip past it on hot days).
- Design pass (since 2026.12.04-o, one CSS block after `.sr{…}` marked "design pass"): titles off Today are a step smaller
  (`.mast.hero` keeps Today's weekday big); once the title scrolls off, `#minibar` (title, sync, `headBtns()`) slides in
  (`chrome()` / `onScroll()` after each render); every `.filters` / `.smarts` row bleeds to the screen edge and fades on the
  side with more (`chipHint()`, classes `more-l` / `more-r`, kept current by a MutationObserver on the sheet); the colour bar
  and profile strip sit on a track with a faint edge on each swatch so black shows on dark; a closet under 5 pieces is two big
  columns plus a dashed "Add a piece" tile; Add a piece folds to a round + past 140px of scroll (`html.scrolled`); toasts sit
  above the FAB; a sheet with 3+ actions lays them two to a row, unpinned. Today hides the hamper strip until there's
  something to say. Screenshots: `node test/design.mjs <out> <seed-dir>...` (375 and 390 wide, light and dark).
  New-tester walkthrough: `FONTS=<dir> node test/walkthrough.mjs <out>` (375x667 iPhone Safari, real Worker, real model, fake
  camera: invite link, Add a bunch x5, shoes and socks, casual + business, wear, share, profile, friend, closet tools).
- Every change in the app is a named op (`OPS` in index.html) that is applied locally, queued, then
  re-applied to a fresh copy of the file and written with its sha — keep ops deterministic and replayable.
- The daily "Morning fit sheet" scheduled task writes today's plan into fit-log.json via tools/rail.py.
- Before shipping: `node --check` the extracted script and run the Playwright smoke test (`test/smoke.mjs`),
  plus `test/studio.mjs` (walks every tab in light and dark and saves screenshots; pass a folder of local .ttf
  files as the 3rd argument to see the real fonts when Google Fonts can't be reached).
- Look: "Seamless" (since 2026.11.27-a; replaced "Studio"). The app is a small photo studio for clothes: a cool dove-grey
  backdrop-paper ground (#E4E1E8 light / #141218 dark), Rail violet as the one accent (`--sage`, buttons, tab bar, FAB),
  `--pop` only for things to deal with (hamper counts). The loud thing is Today: each look stands on its own paper sweep
  (wall gradient + curved floor `.fit::before`) dyed by the outfit (`leadOf` → `--fc`); `colourOf` turns colour words into a
  swatch. Everywhere else is quiet: Closet cut-outs stand straight on the page with a soft floor shadow (no boxes).
  Type: Darker Grotesque 800, lowercase, only for screen titles, look names, sheet titles and section heads
  (`.mast h1`, `.fit-head h2`, `.sheet h2`, `.sect`); Hanken Grotesk for everything else, sentence case. No all-caps labels,
  no mono, and no " · " joins in UI strings (use commas). Today's title is the weekday. Tabs: Today, Closet, Hamper, Diary
  (`tab="worn"`); Settings is the gear in each header. Never show item code numbers in the UI. Studio test fonts:
  `node test/studio.mjs <data> <out> <fonts-dir>` with DarkerGrotesque-800.woff2, HankenGrotesk-{400..700}.woff2 (from @fontsource).
- Part of Skyler's app suite (Kitchen, Grocery, Lift, DishLog, Protocol, Rail, Game Log, Playback). The top bar and shared motion
  (`window.SX`) between the `suite:css` / `suite:bar` markers are generated by `tools/suite.py` in the
  `Frostie4Life9/kitchen` repo — edit there and re-run, never by hand here. Rail's suite color is violet
  (#3A2A63 light / #B9A6F2 dark); icons are `icons/rail-*.png`: since 2026.12.09-a a drawn flat lay (white tee with a violet "r" patch, lavender pants, coral cap, white/coral low-tops) on violet paper; the 32px favicon is just the "r" in a white circle. Masters and mockups are in the project files (rail/icon-mockups/); the maskable one keeps everything inside the middle 80% circle.
- v1 (Gemini/Supabase, single file) is preserved on branch `v1-archive`.
