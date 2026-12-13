/* rail-api — accounts and storage for The Rail (multi-user).

   The app saves everything as three JSON files (wardrobe.json, fit-log.json, laundry.json) plus photos, written
   with a version ("sha") so two phones can't overwrite each other. This Worker speaks that same shape, so the app's
   sync code is unchanged: it just talks here instead of to GitHub.

   Who can sign in: the owner (OWNER_EMAIL), anyone the owner has invited by email, and anyone with a live invite code
   (a code has a use limit and can be switched off; the owner shares a link like ?code=ABCD-1234). New sign-ups stop at
   MAX_ACCOUNTS so a leaked link can't fill the free tier. Sign-in is Google's
   ID token (the same OAuth client as Playback — both apps live on frostie4life9.github.io). The Worker checks it
   and hands back its own signed token (30 days, refreshed on every GET /me).

   Where data lives:
     - friends: D1 (files + photos tables). A photo is a compressed JPEG of about 100-400 KB, or a cut-out PNG/WebP.
       Once the PHOTOS R2 bucket is bound, new photos' bytes go to R2 and D1 keeps only the row (bytes empty); older
       photos move over a few a night, each only after the nightly backup holds a verified copy. See "photo storage".
     - the owner: once the Worker has a GitHub token for OWNER_REPO, the owner's files are passed straight through to
       that private repo, so the morning fit-sheet task (which works on that repo) keeps working. The token comes from
       the GH_TOKEN secret, or — the usual way — the owner's phone hands over the token it already uses (POST
       /owner/github); it's kept encrypted in D1 with a key derived from SECRET. Until then the owner signs in only
       to manage invites.

   Routes (all JSON unless noted; Authorization: Bearer <token> on everything except /health and /auth/google):
     GET    /health                       -> {ok, accounts}
     POST   /auth/google {credential, code?} -> {token, me}     403 {error:'not invited'} / {error:'bad code'}; 503 when full
     POST   /auth/handoff {k, credential} -> {ok}   full-page Google sign-in that came back in another browser (iPhone home-screen app):
     POST   /auth/handoff/claim {k}         -> {credential} once, or 404   the app that started it picks the credential up here
     GET    /me                           -> {me, token}
     DELETE /me                           deletes the account, its files and photos
     GET    /export                       -> {files:{path: json}, photos:[path]}
     GET    /files/<path>                 -> {content (base64), sha}   (a photo path returns the image bytes)
     PUT    /files/<path> {content, sha?} -> {sha}   409 if sha is stale, 422 if a photo already exists
     POST   /owner/github {token}         owner: checks the token can read OWNER_REPO, then keeps it (encrypted)
     DELETE /owner/github                 owner: forgets it
     GET    /invites                      owner: -> {invites:[{email, made, used}], users:[...]}
     POST   /invites {email}              owner
     DELETE /invites?email=               owner: takes the invite back (someone who already signed up keeps their account)
     GET    /codes                        owner: -> {codes:[{code, label, max, used, made, off}]}
     POST   /codes {label?, max?}         owner: makes a code
     PATCH  /codes {code, off}            owner: switches a code off or back on
     POST   /owner/testuser {fresh?}      owner: -> {token, me} for the owner's own test account (a blank new user; fresh wipes it first)
     DELETE /owner/testuser               owner: deletes the test account and everything in it
     POST   /report {kind, text, ctx}     anyone signed in: a problem ('report'), an idea ('idea') or an app error ('error')
     GET    /reports                      owner: -> {reports:[...], usage:{accounts, photo_mb}}
     DELETE /reports?id=                  owner: clears one (no id: clears all)
     GET    /owner/checks                 owner: -> {checks:[{build, item, answer, note, at}]}   "check this build" answers, newest first
     POST   /owner/checks {build, item, answer, note?}   owner: answer is works | broken | skip; one row per build+item (last answer wins)
     /profile, /friends, /u/<handle>, /shares   profiles and friends: see "profiles and friends" near the end

   Variables: GOOGLE_CLIENT_ID (comma list: the app's current client first; older ones keep working during a switch), OWNER_EMAIL, OWNER_REPO, ALLOW_ORIGINS (comma list), MAX_ACCOUNTS, PHOTO_MB_TOTAL,
   PHOTO_R2_GB, PHOTO_STORE (r2 | d1), PHOTO_MIGRATE (on | off | back). Secrets: SECRET, GH_TOKEN (optional).
   Bindings: DB (D1), PHOTOS (R2, optional: without it every photo stays in D1, as before). */

const FILES = ['wardrobe.json', 'fit-log.json', 'laundry.json'];
const PHOTO_RE = /^photos\/(items|worn)\/[A-Za-z0-9._-]{1,80}\.(jpg|png|webp)$/;
// photos are JPEG; cut-outs (background removed on the phone, see cutout.js) are PNG or WebP with transparency
const PHOTO_TYPE = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const typeOf = path => PHOTO_TYPE[path.slice(path.lastIndexOf('.') + 1)] || 'image/jpeg';
function magicOk(path, b) {
  const ext = path.slice(path.lastIndexOf('.') + 1);
  if (ext === 'jpg') return b[0] === 0xFF && b[1] === 0xD8;
  if (ext === 'png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47;
  if (ext === 'webp') return b.length > 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP';
  return false;
}
const FILE_MAX = 1500 * 1024;          // decoded JSON text per file
const PHOTO_MAX = 1200 * 1024;         // decoded image bytes
const PHOTOS_PER_USER = 600;           // a big closet with a cut-out + original each, plus mirror pics
const USER_PHOTO_MB = 80;              // per person
// D1's free plan caps one database at 500 MB. Photos kept in D1 stop well before that.
const photoCapMb = env => Number(env.PHOTO_MB_TOTAL) || 400;
// R2's free plan includes 10 GB-month of storage; past it Cloudflare bills, it doesn't refuse. So stop at 9 GB.
const r2CapMb = env => (Number(env.PHOTO_R2_GB) || 9) * 1024;
const maxAccounts = env => Number(env.MAX_ACCOUNTS) || 60;
const CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const cleanCode = s => { s = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4) : ''; };
const GOOGLE_ISS = ['https://accounts.google.com', 'accounts.google.com'];
const TOKEN_DAYS = 30;
/* The owner's test user: a separate, blank account he can switch into from Settings to try The Rail as a new tester.
   Its email is under TEST_DOMAIN (never a real address, so it can't be the owner's and never gets the GitHub pass-through).
   It doesn't count toward MAX_ACCOUNTS or photo space, stays out of the nightly backup and the People list, has smaller
   photo limits, and can only be friends with the owner. */
const TEST_DOMAIN = '@test.rail.invalid';
const isTestEmail = e => String(e || '').toLowerCase().endsWith(TEST_DOMAIN);
const TEST_UIDS = `(SELECT uid FROM users WHERE email LIKE '%${TEST_DOMAIN}')`;
const TEST_PHOTOS = 150, TEST_PHOTO_MB = 20;

let ready = false, gKeys = null, gKeysAt = 0;

export default {
  async scheduled(event, env) {
    let r = null;
    try { r = await backupStep(env, new Date(event.scheduledTime || Date.now())); console.log('rail-api backup', JSON.stringify(r)); } catch (e) { console.error('rail-api backup', e && e.stack || e); }
    // once tonight's backup is written, the rest of the night's runs move older photos from D1 to R2 (see photoMoveStep)
    if (r && r.ok && (r.done || r.snapshot) && env.PHOTOS) {
      try { console.log('rail-api photo move', JSON.stringify(await photoMoveStep(env))); } catch (e) { console.error('rail-api photo move', e && e.stack || e); }
    }
  },
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try { res = await route(request, env); }
    catch (e) { console.error('rail-api', e && e.stack || e); res = json({ error: 'server error' }, 500); }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  }
};

function corsHeaders(request, env) {
  const origin = request.headers.get('origin') || '';
  const allow = String(env.ALLOW_ORIGINS || 'https://frostie4life9.github.io').split(',').map(s => s.trim()).filter(Boolean);
  const ok = allow.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? {
    'Access-Control-Allow-Origin': origin, 'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400'
  } : { 'Vary': 'Origin' };
}
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS users (uid TEXT PRIMARY KEY, sub TEXT UNIQUE NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL, made INTEGER NOT NULL, seen INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS invites (email TEXT PRIMARY KEY, made INTEGER NOT NULL, used INTEGER)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS files (uid TEXT NOT NULL, path TEXT NOT NULL, body TEXT NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, path))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS photos (uid TEXT NOT NULL, path TEXT NOT NULL, bytes BLOB NOT NULL, size INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, path))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, label TEXT NOT NULL, max INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, made INTEGER NOT NULL, off INTEGER NOT NULL DEFAULT 0)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS joins (uid TEXT PRIMARY KEY, code TEXT NOT NULL, at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS backup_blobs (k TEXT PRIMARY KEY, sha TEXT NOT NULL, at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS handoffs (k TEXT PRIMARY KEY, cred TEXT NOT NULL, exp INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS checks (build TEXT NOT NULL, item TEXT NOT NULL, answer TEXT NOT NULL, note TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (build, item))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, email TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, ctx TEXT NOT NULL, at INTEGER NOT NULL)'),
    ...SOCIAL_TABLES.map(t => env.DB.prepare(t))
  ]);
  ready = true;
}

async function route(request, env) {
  const url = new URL(request.url), p = url.pathname.replace(/\/+$/, '') || '/', M = request.method;
  if (!env.DB) return json({ error: 'database not bound' }, 500);
  await init(env);

  if (p === '/health' || p === '/') {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
    return json({ ok: true, app: 'rail-api', accounts: n ? n.n : 0, signin: !!(env.GOOGLE_CLIENT_ID && env.SECRET), owner_repo: !!(await ghToken(env)), photos: r2Writes(env) ? 'r2' : 'd1' });
  }

  if (p === '/auth/google' && M === 'POST') return signIn(request, env);
  if (p === '/auth/handoff' && M === 'POST') return handoffPut(request, env);
  if (p === '/auth/handoff/claim' && M === 'POST') return handoffClaim(request, env);

  const me = await who(request, env);
  if (!me) return json({ error: 'sign in again' }, 401);
  me.owner = isOwner(env, me.email);
  me.test = isTestEmail(me.email);
  me.gh = me.owner && !me.test && !!(await ghToken(env));

  if (p === '/me') {
    if (M === 'GET') {
      await env.DB.prepare('UPDATE users SET seen = ?2 WHERE uid = ?1').bind(me.uid, Date.now()).run();
      return json({ me: meOut(me, env), token: await makeToken(env, me.uid) });
    }
    if (M === 'DELETE') {
      await wipeAccount(env, me.uid, [env.DB.prepare('DELETE FROM users WHERE uid = ?1').bind(me.uid)]);
      return json({ ok: true });
    }
    return json({ error: 'method not allowed' }, 405);
  }

  if (p === '/export' && M === 'GET') {
    const files = {};
    for (const r of (await env.DB.prepare('SELECT path, body FROM files WHERE uid = ?1').bind(me.uid).all()).results || []) {
      try { files[r.path] = JSON.parse(r.body); } catch { files[r.path] = r.body; }
    }
    const photos = ((await env.DB.prepare('SELECT path FROM photos WHERE uid = ?1 ORDER BY path').bind(me.uid).all()).results || []).map(r => r.path);
    return json({ exported: new Date().toISOString(), account: { name: me.name, email: me.email }, files, photos });
  }

  if (p.startsWith('/files/')) {
    const path = decodeURIComponent(p.slice(7));
    const kind = FILES.includes(path) ? 'file' : PHOTO_RE.test(path) ? 'photo' : null;
    if (!kind) return json({ error: 'not a Rail file' }, 404);
    if (me.gh) return ownerRepo(request, env, path, kind);
    if (M === 'GET') return kind === 'file' ? getFile(env, me, path) : getPhoto(env, me, path);
    if (M === 'PUT') {
      if (!(await limit(env, 'w:' + me.uid, 900, 3600))) return json({ error: 'too many saves, try again soon' }, 429);
      return kind === 'file' ? putFile(request, env, me, path) : putPhoto(request, env, me, path);
    }
    return json({ error: 'method not allowed' }, 405);
  }

  if (p === '/owner/github') {
    if (!me.owner) return json({ error: 'owner only' }, 403);
    if (M === 'DELETE') { await env.DB.prepare("DELETE FROM kv WHERE k = 'gh_token'").run(); ghCache = null; return json({ ok: true }); }
    if (M !== 'POST') return json({ error: 'method not allowed' }, 405);
    if (!(await limit(env, 'gh:' + me.uid, 20, 3600))) return json({ error: 'too many tries' }, 429);
    const { j, err } = await body(request, 4096); if (err) return err;
    const token = String(j.token || '').trim();
    if (!/^(github_pat_|ghp_|gho_|ghs_)[A-Za-z0-9_]{20,250}$/.test(token)) return json({ error: "that isn't a GitHub token" }, 400);
    const r = await ghFetch(env, token, 'wardrobe.json', {});
    if (r.status === 401 || r.status === 403) return json({ error: 'GitHub rejected that token' }, 400);
    if (r.status === 404) return json({ error: "that token can't see " + env.OWNER_REPO }, 400);
    if (!r.ok) return json({ error: 'github ' + r.status }, 502);
    await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES ('gh_token', ?1, ?2)").bind(await seal(env, token), Date.now()).run();
    ghCache = null;
    return json({ ok: true, me: meOut({ ...me, gh: true }, env) });
  }

  if (p === '/owner/testuser') {
    if (!me.owner || me.test) return json({ error: 'owner only' }, 403);
    if (!(await limit(env, 'test:' + me.uid, 60, 3600))) return json({ error: 'too many tries' }, 429);
    const t = await testUser(env, me);
    if (M === 'DELETE') { await wipeAccount(env, t.uid); await env.DB.prepare('DELETE FROM users WHERE uid = ?1').bind(t.uid).run(); return json({ ok: true }); }
    if (M !== 'POST') return json({ error: 'method not allowed' }, 405);
    const { j, err } = await body(request, 1024); if (err) return err;
    const now = Date.now();
    if (j.fresh) await wipeAccount(env, t.uid);
    await env.DB.prepare('INSERT INTO users (uid, sub, email, name, made, seen) VALUES (?1, ?2, ?3, ?4, ?5, ?5) ON CONFLICT(uid) DO UPDATE SET seen = ?5' + (j.fresh ? ', made = ?5' : ''))
      .bind(t.uid, t.sub, t.email, t.name, now).run();
    try { await ensureProfile(env, t); } catch (e) { console.error('rail-api test profile', e && e.message); }
    return json({ token: await makeToken(env, t.uid), me: meOut({ ...t, owner: false, gh: false, test: true }, env) });
  }

  /* "Check this build": the owner answers each build's check items (CHANGES in index.html) with Works / Broken / Skip.
     Claude reads these before new work (see CLAUDE.md): SELECT * FROM checks ORDER BY at DESC on the rail D1 database. */
  if (p === '/owner/checks') {
    if (!me.owner || me.test) return json({ error: 'owner only' }, 403);
    if (M === 'GET') return json({ checks: (await env.DB.prepare('SELECT build, item, answer, note, at FROM checks ORDER BY at DESC LIMIT 500').all()).results || [] });
    if (M !== 'POST') return json({ error: 'method not allowed' }, 405);
    if (!(await limit(env, 'chk:' + me.uid, 300, 3600))) return json({ error: 'too many answers, try again soon' }, 429);
    const { j, err } = await body(request, 8192); if (err) return err;
    const build = String(j.build || ''), item = String(j.item || ''), answer = String(j.answer || '');
    if (!/^\d{4}\.\d\d\.\d\d-[a-z]{1,3}$/.test(build) || !/^[a-z0-9-]{1,40}$/.test(item)) return json({ error: 'bad check id' }, 400);
    if (!['works', 'broken', 'skip'].includes(answer)) return json({ error: 'answer is works, broken or skip' }, 400);
    const note = answer === 'broken' ? String(j.note || '').replace(/\u0000/g, '').trim().slice(0, 1000) : '';
    const at = Number(j.at) > 0 && Number(j.at) <= Date.now() + 60000 ? Math.round(Number(j.at)) : Date.now();
    // an older answer (sent late from an offline phone) never overwrites a newer one
    await env.DB.prepare('INSERT INTO checks (build, item, answer, note, at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(build, item) DO UPDATE SET answer = ?3, note = ?4, at = ?5 WHERE excluded.at >= checks.at')
      .bind(build, item, answer, note, at).run();
    return json({ ok: true });
  }

  if (p === '/owner/photos/move' && M === 'POST') {
    // owner: run one step of the D1 -> R2 photo move now instead of waiting for the night (same safety checks)
    if (!me.owner) return json({ error: 'owner only' }, 403);
    if (!(await limit(env, 'move:' + me.uid, 60, 3600))) return json({ error: 'too many tries' }, 429);
    return json(await photoMoveStep(env));
  }

  if (p === '/invites') {
    if (!me.owner) return json({ error: 'owner only' }, 403);
    if (M === 'GET') {
      const invites = (await env.DB.prepare('SELECT email, made, used FROM invites ORDER BY made DESC').all()).results || [];
      const users = (await env.DB.prepare(
        'SELECT u.email, u.name, u.made, u.seen, (SELECT COUNT(*) FROM photos ph WHERE ph.uid = u.uid) AS photos, (SELECT code FROM joins jn WHERE jn.uid = u.uid) AS code FROM users u WHERE u.email NOT LIKE ?1 ORDER BY u.seen DESC').bind('%' + TEST_DOMAIN).all()).results || [];
      return json({ invites, users });
    }
    if (M === 'POST') {
      const { j, err } = await body(request, 4096); if (err) return err;
      const email = cleanEmail(j.email);
      if (!email) return json({ error: "that doesn't look like an email address" }, 400);
      await env.DB.prepare('INSERT OR IGNORE INTO invites (email, made, used) VALUES (?1, ?2, NULL)').bind(email, Date.now()).run();
      return json({ ok: true, email });
    }
    if (M === 'DELETE') {
      const email = cleanEmail(url.searchParams.get('email'));
      if (!email) return json({ error: 'no email' }, 400);
      await env.DB.prepare('DELETE FROM invites WHERE email = ?1').bind(email).run();
      return json({ ok: true });
    }
    return json({ error: 'method not allowed' }, 405);
  }

  if (/^\/(profile|friends|u|shares)(\/|$)/.test(p)) { const r = await social(request, env, me, url, p); if (r) return r; }

  if (p === '/report' && M === 'POST') {
    const { j, err } = await body(request, 16384); if (err) return err;
    const kind = j.kind === 'error' ? 'error' : j.kind === 'idea' ? 'idea' : 'report';
    if (!(await limit(env, kind + ':' + me.uid, kind === 'error' ? 30 : 10, 3600))) return json({ error: 'too many reports, try again later' }, 429);
    const text = String(j.text || '').replace(/\u0000/g, '').trim().slice(0, 4000);
    if (!text) return json({ error: kind === 'idea' ? 'say what your idea is' : 'say what happened' }, 400);
    const ctx = JSON.stringify(j.ctx && typeof j.ctx === 'object' ? j.ctx : {}).slice(0, 4000);
    await env.DB.prepare('INSERT INTO reports (uid, email, kind, text, ctx, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind(me.uid, me.email, kind, text, ctx, Date.now()).run();
    // keep the table small: the newest 500
    await env.DB.prepare('DELETE FROM reports WHERE id NOT IN (SELECT id FROM reports ORDER BY id DESC LIMIT 500)').run();
    if (kind === 'error') console.warn('rail app error', me.uid, text.slice(0, 300));
    return json({ ok: true });
  }

  if (p === '/reports') {
    if (!me.owner) return json({ error: 'owner only' }, 403);
    if (M === 'GET') {
      const reports = ((await env.DB.prepare('SELECT id, email, kind, text, ctx, at FROM reports ORDER BY id DESC LIMIT 100').all()).results || [])
        .map(r => { let ctx = {}; try { ctx = JSON.parse(r.ctx); } catch {} return { ...r, ctx }; });
      return json({ reports, usage: await usage(env) });
    }
    if (M === 'DELETE') {
      const id = Number(url.searchParams.get('id'));
      if (id) await env.DB.prepare('DELETE FROM reports WHERE id = ?1').bind(id).run();
      else await env.DB.prepare('DELETE FROM reports').run();
      return json({ ok: true });
    }
    return json({ error: 'method not allowed' }, 405);
  }

  if (p === '/codes') {
    if (!me.owner) return json({ error: 'owner only' }, 403);
    if (M === 'GET') {
      const codes = (await env.DB.prepare('SELECT code, label, max, used, made, off FROM codes ORDER BY made DESC').all()).results || [];
      return json({ codes, usage: await usage(env) });
    }
    if (M === 'POST') {
      const { j, err } = await body(request, 4096); if (err) return err;
      const max = Math.max(1, Math.min(200, Math.round(Number(j.max) || 25)));
      const label = cleanName(j.label) || 'Invite code';
      const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O or 1/I
      const pick = () => [...crypto.getRandomValues(new Uint8Array(4))].map(b => A[b % A.length]).join('');
      const code = pick() + '-' + pick();
      await env.DB.prepare('INSERT INTO codes (code, label, max, used, made, off) VALUES (?1, ?2, ?3, 0, ?4, 0)').bind(code, label, max, Date.now()).run();
      return json({ ok: true, code, label, max });
    }
    if (M === 'PATCH') {
      const { j, err } = await body(request, 4096); if (err) return err;
      const code = cleanCode(j.code);
      if (!code) return json({ error: 'no code' }, 400);
      const r = await env.DB.prepare('UPDATE codes SET off = ?2 WHERE code = ?1').bind(code, j.off ? 1 : 0).run();
      if (!r.meta || !r.meta.changes) return json({ error: 'no such code' }, 404);
      return json({ ok: true });
    }
    return json({ error: 'method not allowed' }, 405);
  }

  return json({ error: 'not found' }, 404);
}

async function usage(env) {
  const a = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE email NOT LIKE '%${TEST_DOMAIN}'`).first();
  const t = await photoTotals(env);
  const k = await env.DB.prepare("SELECT k, v FROM kv WHERE k IN ('backup_last', 'photo_move')").all();
  const kv = {}; for (const r of k.results || []) { try { kv[r.k] = JSON.parse(r.v); } catch {} }
  const r2 = r2Writes(env), mb = n => Math.round(n / 1048576);
  return { accounts: a ? a.n : 0, max_accounts: maxAccounts(env),
    // photo_mb / photo_mb_cap are for the store new photos go to; the rest says where everything is
    photo_mb: mb(r2 ? t.r2 : t.d1), photo_mb_cap: r2 ? r2CapMb(env) : photoCapMb(env),
    photo_store: r2 ? 'r2' : 'd1', photo_d1_mb: mb(t.d1), photo_r2_mb: mb(t.r2), photos_in_d1: t.d1n, photo_move: kv.photo_move || null,
    backup: kv.backup_last || null };
}

/* ---------------- nightly backup ----------------
   A copy of everything testers keep here goes to the owner's private data repo (OWNER_REPO), one branch per weekday:
   backup-sun … backup-sat. Each night's branch is a fresh snapshot with no history, so there are 7 restore points and
   anything deleted is gone from the backup within a week (privacy.html says so). Main is never touched.

   The Workers free plan allows ~10 ms of CPU and 50 outgoing requests a run, so the cron (every 5 minutes, 08:00-13:55
   UTC, i.e. 1-7 AM in Utah) does a little each time: it uploads a few photos or files that GitHub doesn't have yet
   (each photo goes up once, ever: `backup_blobs` remembers its git blob), and once nothing is waiting it writes the
   night's snapshot in one tree + commit + branch update. Photos and files are referenced by their blob, so a snapshot
   costs a few requests no matter how big the closets get.

   Layout of a snapshot: db/<table>.json (users, invites, codes, joins, reports, profiles, friend_reqs, friends, blocks, shares, checks, files, photos: rows; files/photos rows
   without their contents), files/<uid>/<path>, photos/<uid>/<path>, README.md. Not included: kv (holds the sealed
   GitHub token), rl, backup_blobs. Restore: worker/restore.mjs turns a checkout into SQL for `wrangler d1 execute`. */
const BACKUP_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const BACKUP_BYTES = 1500000, BACKUP_MAX = 6;   // per run: keep CPU (base64) and request counts well inside the free plan
function ghGit(env, token, path, method = 'GET', body) {
  const repo = String(env.OWNER_REPO || '').trim();
  return fetch(`https://api.github.com/repos/${repo}/git/${path}`, { method, body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'rail-api', 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json', ...(body ? { 'Content-Type': 'application/json' } : {}) } });
}
async function ghJson(r, what) { if (!r.ok) throw new Error(`backup: ${what} ${r.status} ${(await r.text()).slice(0, 200)}`); return r.json(); }
async function backupStep(env, now = new Date(), { force = false } = {}) {
  await init(env);
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(env.OWNER_REPO || '').trim())) return { ok: false, why: 'no OWNER_REPO' };
  const token = await ghToken(env); if (!token) return { ok: false, why: 'no GitHub token' };
  const date = now.toISOString().slice(0, 10), branch = 'backup-' + BACKUP_DAYS[now.getUTCDay()];
  const lastRow = await env.DB.prepare("SELECT v FROM kv WHERE k = 'backup_last'").first();
  let last = null; try { last = lastRow ? JSON.parse(lastRow.v) : null; } catch {}
  if (!force && last && last.date === date) return { ok: true, done: true, last };
  // 1. upload what GitHub doesn't have yet: files whose current version has no blob, then photos
  const files = (await env.DB.prepare("SELECT f.uid, f.path, f.sha, f.at, b.sha AS blob FROM files f LEFT JOIN backup_blobs b ON b.k = 'f:' || f.uid || ':' || f.path || ':' || f.sha WHERE f.uid NOT IN " + TEST_UIDS).all()).results || [];
  const photos = (await env.DB.prepare("SELECT p.uid, p.path, p.size, p.at, b.sha AS blob FROM photos p LEFT JOIN backup_blobs b ON b.k = 'p:' || p.uid || ':' || p.path WHERE p.uid NOT IN " + TEST_UIDS).all()).results || [];
  const todo = [...files.filter(f => !f.blob).map(f => Object.assign(f, { kind: 'f', size: 0 })), ...photos.filter(p => !p.blob).map(p => Object.assign(p, { kind: 'p' }))];
  let sent = 0, bytes = 0;
  for (const t of todo) {
    if (sent >= BACKUP_MAX || (sent && bytes + t.size > BACKUP_BYTES)) break;
    let content;
    if (t.kind === 'f') { const r = await env.DB.prepare('SELECT body FROM files WHERE uid = ?1 AND path = ?2').bind(t.uid, t.path).first(); if (!r) continue; content = toB64(new TextEncoder().encode(r.body)); }
    else { const b = await photoBytes(env, t.uid, t.path); if (!b) continue; content = toB64(b); }
    const blob = await ghJson(await ghGit(env, token, 'blobs', 'POST', { content, encoding: 'base64' }), 'blob');
    const k = t.kind === 'f' ? `f:${t.uid}:${t.path}:${t.sha}` : `p:${t.uid}:${t.path}`;
    await env.DB.prepare('INSERT OR REPLACE INTO backup_blobs (k, sha, at) VALUES (?1, ?2, ?3)').bind(k, blob.sha, Date.now()).run();
    t.blob = blob.sha; sent++; bytes += t.size;
  }
  const waiting = todo.filter(t => !t.blob).length;
  // the last runs of the window snapshot whatever is up, so a huge backlog can't skip a night
  if (waiting && !force && now.getUTCHours() < 13) return { ok: true, uploaded: sent, waiting };
  // 2. the snapshot: table rows + every file and photo by blob, one orphan commit, force the weekday branch to it
  const rows = async sql => (await env.DB.prepare(sql).all()).results || [];
  const db = {
    users: await rows(`SELECT uid, sub, email, name, made, seen FROM users WHERE uid NOT IN ${TEST_UIDS} ORDER BY uid`),
    invites: await rows('SELECT email, made, used FROM invites ORDER BY email'),
    codes: await rows('SELECT code, label, max, used, made, off FROM codes ORDER BY code'),
    joins: await rows(`SELECT uid, code, at FROM joins WHERE uid NOT IN ${TEST_UIDS} ORDER BY uid`),
    reports: await rows(`SELECT id, uid, email, kind, text, ctx, at FROM reports WHERE COALESCE(uid, '') NOT IN ${TEST_UIDS} ORDER BY id`),
    profiles: await rows(`SELECT uid, handle, name, bio, styles, palette, fav, pic, gpic, avatar, link, at FROM profiles WHERE uid NOT IN ${TEST_UIDS} ORDER BY uid`),
    friend_reqs: await rows(`SELECT src, dst, at FROM friend_reqs WHERE src NOT IN ${TEST_UIDS} AND dst NOT IN ${TEST_UIDS} ORDER BY src, dst`),
    friends: await rows(`SELECT a, b, at FROM friends WHERE a NOT IN ${TEST_UIDS} AND b NOT IN ${TEST_UIDS} ORDER BY a, b`),
    blocks: await rows(`SELECT src, dst, at FROM blocks WHERE src NOT IN ${TEST_UIDS} AND dst NOT IN ${TEST_UIDS} ORDER BY src, dst`),
    shares: await rows(`SELECT id, uid, at, fit FROM shares WHERE uid NOT IN ${TEST_UIDS} ORDER BY id`),
    checks: await rows('SELECT build, item, answer, note, at FROM checks ORDER BY build, item'),
    files: files.filter(f => f.blob).map(({ uid, path, sha, at }) => ({ uid, path, sha, at })),
    photos: photos.filter(p => p.blob).map(({ uid, path, size, at }) => ({ uid, path, size, at })),
  };
  const tree = [
    { path: 'README.md', mode: '100644', type: 'blob', content: `# The Rail tester backup, ${date}\n\nNightly snapshot of the rail-api D1 database (made by worker/rail-api.js).\n${db.users.length} accounts, ${db.files.length} files, ${db.photos.length} photos${waiting ? `, ${waiting} not yet backed up` : ''}.\n\nRestore: see worker/restore.mjs in the-rail repo.\n` },
    ...Object.entries(db).map(([t, v]) => ({ path: `db/${t}.json`, mode: '100644', type: 'blob', content: JSON.stringify(v, null, 1) })),
    ...files.filter(f => f.blob).map(f => ({ path: `files/${f.uid}/${f.path}`, mode: '100644', type: 'blob', sha: f.blob })),
    ...photos.filter(p => p.blob).map(p => ({ path: `photos/${p.uid}/${p.path}`, mode: '100644', type: 'blob', sha: p.blob })),
  ];
  const t = await ghJson(await ghGit(env, token, 'trees', 'POST', { tree }), 'tree');
  const c = await ghJson(await ghGit(env, token, 'commits', 'POST', { message: `Backup ${date}: ${db.users.length} accounts, ${db.files.length} files, ${db.photos.length} photos`, tree: t.sha, parents: [] }), 'commit');
  let r = await ghGit(env, token, `refs/heads/${branch}`, 'PATCH', { sha: c.sha, force: true });
  if (r.status === 422 || r.status === 404) r = await ghGit(env, token, 'refs', 'POST', { ref: `refs/heads/${branch}`, sha: c.sha });
  await ghJson(r, 'ref');
  const out = { date, at: Date.now(), branch, commit: c.sha, accounts: db.users.length, files: db.files.length, photos: db.photos.length, waiting };
  await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES ('backup_last', ?1, ?2)").bind(JSON.stringify(out), Date.now()).run();
  // forget blobs of photos and file versions that are gone (deleted accounts, older versions of a file)
  await env.DB.batch([
    env.DB.prepare("DELETE FROM backup_blobs WHERE k LIKE 'p:%' AND k NOT IN (SELECT 'p:' || uid || ':' || path FROM photos)"),
    env.DB.prepare("DELETE FROM backup_blobs WHERE k LIKE 'f:%' AND k NOT IN (SELECT 'f:' || uid || ':' || path || ':' || sha FROM files)"),
  ]);
  return { ok: true, uploaded: sent, snapshot: out };
}

/* ---------------- sign-in ---------------- */
async function signIn(request, env) {
  if (!env.GOOGLE_CLIENT_ID || !env.SECRET) return json({ error: 'sign-in is not set up yet' }, 409);
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  if (!(await limit(env, 'login:' + ip, 40, 3600))) return json({ error: 'too many sign-ins, try again later' }, 429);
  const { j, err } = await body(request, 8192); if (err) return err;
  let pay;
  try { pay = await googleVerify(env, j.credential); } catch (e) { return json({ error: "couldn't reach Google, try again" }, 502); }
  if (!pay) return json({ error: 'Google sign-in was not accepted' }, 401);
  const email = cleanEmail(pay.email);
  if (!email || pay.email_verified === false || pay.email_verified === 'false') return json({ error: 'that Google account has no verified email' }, 401);
  const now = Date.now();
  let u = await env.DB.prepare('SELECT uid, email, name FROM users WHERE sub = ?1').bind(String(pay.sub)).first();
  if (!u) {
    const owner = isOwner(env, email);
    const inv = owner ? null : await env.DB.prepare('SELECT email FROM invites WHERE email = ?1').bind(email).first();
    let code = null;
    if (!owner && !inv) {
      const c = cleanCode(j.code);
      if (!c) return json({ error: 'not invited', email }, 403);
      if (!(await limit(env, 'code:' + ip, 15, 3600))) return json({ error: 'too many tries, try again later' }, 429);
      code = await env.DB.prepare('SELECT code, max, used, off FROM codes WHERE code = ?1').bind(c).first();
      if (!code || code.off) return json({ error: 'bad code', email }, 403);
      if (code.used >= code.max) return json({ error: 'code used up', email }, 403);
    }
    if (!owner) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE email NOT LIKE '%${TEST_DOMAIN}'`).first();
      if (n && n.n >= maxAccounts(env)) return json({ error: 'full' }, 503);
    }
    const uid = [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('');
    const name = cleanName(pay.given_name || pay.name) || email.split('@')[0];
    const steps = [env.DB.prepare('INSERT INTO users (uid, sub, email, name, made, seen) VALUES (?1, ?2, ?3, ?4, ?5, ?5)').bind(uid, String(pay.sub), email, name, now)];
    if (inv) steps.push(env.DB.prepare('UPDATE invites SET used = ?2 WHERE email = ?1').bind(email, now));
    if (code) steps.push(
      env.DB.prepare('UPDATE codes SET used = used + 1 WHERE code = ?1').bind(code.code),
      env.DB.prepare('INSERT OR REPLACE INTO joins (uid, code, at) VALUES (?1, ?2, ?3)').bind(uid, code.code, now));
    await env.DB.batch(steps);
    u = { uid, email, name };
  } else {
    // An invite taken back after sign-up doesn't lock someone out of their own closet; deleting their account does.
    await env.DB.prepare('UPDATE users SET seen = ?2, email = ?3 WHERE uid = ?1').bind(u.uid, now, email).run();
    u.email = email;
  }
  u.owner = isOwner(env, u.email);
  u.gh = u.owner && !!(await ghToken(env));
  try { await ensureProfile(env, u, pay.picture); } catch (e) { console.error('rail-api profile', e && e.message); }   // a profile problem never blocks sign-in
  return json({ token: await makeToken(env, u.uid), me: meOut(u, env) });
}
/* Full-page Google sign-in from an iPhone home-screen app. The app sends the person to Google with a random state
   (kept on the phone) and Google sends them back to the app's page with an ID token in the address. iOS may open that
   page in a browser sheet whose storage isn't the app's, so that page parks the token here under the state, and the app
   (which still has the state) claims it once. Only a token Google signed for this app is parked; it's kept 10 minutes,
   hashed key, single use. The token alone signs in nobody: the app still posts it to /auth/google with its invite code. */
const HANDOFF_MS = 10 * 60 * 1000;
const handoffKey = async k => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('handoff:' + k)))].map(b => b.toString(16).padStart(2, '0')).join('');
const okState = k => typeof k === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(k);
async function handoffPut(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  if (!(await limit(env, 'ho:' + ip, 30, 3600))) return json({ error: 'too many sign-ins, try again later' }, 429);
  const { j, err } = await body(request, 8192); if (err) return err;
  if (!okState(j.k)) return json({ error: 'bad state' }, 400);
  let pay;
  try { pay = await googleVerify(env, j.credential); } catch (e) { return json({ error: "couldn't reach Google, try again" }, 502); }
  if (!pay) return json({ error: 'Google sign-in was not accepted' }, 401);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM handoffs WHERE exp < ?1').bind(now),
    // first one wins: a second page load with the same state can't swap in another token
    env.DB.prepare('INSERT OR IGNORE INTO handoffs (k, cred, exp) VALUES (?1, ?2, ?3)').bind(await handoffKey(j.k), String(j.credential), now + HANDOFF_MS)
  ]);
  return json({ ok: true });
}
async function handoffClaim(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  if (!(await limit(env, 'hc:' + ip, 300, 3600))) return json({ error: 'too many tries, try again later' }, 429);
  const { j, err } = await body(request, 1024); if (err) return err;
  if (!okState(j.k)) return json({ error: 'bad state' }, 400);
  const k = await handoffKey(j.k);
  const row = await env.DB.prepare('SELECT cred, exp FROM handoffs WHERE k = ?1').bind(k).first();
  if (!row) return json({ error: 'not yet' }, 404);
  await env.DB.prepare('DELETE FROM handoffs WHERE k = ?1').bind(k).run();
  if (row.exp < Date.now()) return json({ error: 'not yet' }, 404);
  return json({ credential: row.cred });
}
const isOwner = (env, email) => !!email && cleanEmail(env.OWNER_EMAIL) === cleanEmail(email);
const meOut = (u, env) => ({ name: u.name, email: u.email, owner: !!u.owner, storage: u.gh ? 'github' : 'account', ...(isTestEmail(u.email) ? { test: true } : {}) });
/* the owner's test account (see TEST_DOMAIN): its id comes from his, so there is only ever one, and it's the same each time */
async function testUser(env, owner) {
  const uid = (await hmac(env, 'testuser:' + owner.uid)).slice(0, 16);
  return { uid, sub: 'test:' + owner.uid, email: 'test-' + uid + TEST_DOMAIN, name: 'Test' };
}
/* everything an account keeps: files, photos (D1 and R2), invite-code join, profile and friends. `more` runs in the same batch. */
async function wipeAccount(env, uid, more = []) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM files WHERE uid = ?1').bind(uid),
    env.DB.prepare('DELETE FROM photos WHERE uid = ?1').bind(uid),
    env.DB.prepare('DELETE FROM joins WHERE uid = ?1').bind(uid),
    ...socialDeleteSteps(env, uid),
    ...more
  ]);
  await photoDropAll(env, uid);
}

/* ---------------- the owner's GitHub token: the GH_TOKEN secret, or the one his phone handed over (sealed in D1) ---------------- */
let ghCache = null;   // {v, at}
async function sealKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('rail-gh:' + String(env.SECRET).trim()));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealKey(env), new TextEncoder().encode(text)));
  return toB64(iv) + '.' + toB64(ct);
}
async function unseal(env, v) {
  const [a, b] = String(v).split('.');
  try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(a) }, await sealKey(env), fromB64(b))); } catch { return ''; }
}
async function ghToken(env) {
  if (env.GH_TOKEN) return String(env.GH_TOKEN).trim();
  if (!env.SECRET) return '';
  if (ghCache && Date.now() - ghCache.at < 60000) return ghCache.v;
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'gh_token'").first();
  ghCache = { v: r ? await unseal(env, r.v) : '', at: Date.now() };
  return ghCache.v;
}
function cleanEmail(s) { s = String(s || '').trim().toLowerCase(); return /^[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[a-z]{2,}$/.test(s) ? s : ''; }
const cleanName = s => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);

const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), c => c.charCodeAt(0));
async function googleKeys(env, force) {
  if (env.__TEST_JWKS) return env.__TEST_JWKS;                      // tests only (never set in production)
  if (!force && gKeys && Date.now() - gKeysAt < 3600 * 1000) return gKeys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('google keys ' + r.status);
  gKeys = (await r.json()).keys || []; gKeysAt = Date.now();
  return gKeys;
}
/* signature, issuer, audience (this app's client id) and expiry */
async function googleVerify(env, cred) {
  const parts = String(cred || '').split('.');
  if (parts.length !== 3 || String(cred).length > 4096) return null;
  let head, pay;
  try { head = JSON.parse(new TextDecoder().decode(b64u(parts[0]))); pay = JSON.parse(new TextDecoder().decode(b64u(parts[1]))); }
  catch { return null; }
  if (head.alg !== 'RS256') return null;
  let jwk = (await googleKeys(env, false)).find(k => k.kid === head.kid);
  if (!jwk) jwk = (await googleKeys(env, true)).find(k => k.kid === head.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  if (!GOOGLE_ISS.includes(pay.iss) || !String(env.GOOGLE_CLIENT_ID).split(',').map(x => x.trim()).filter(Boolean).includes(pay.aud) || !(pay.exp > Date.now() / 1000) || !pay.sub) return null;
  return pay;
}

async function hmac(env, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode('rail:' + String(env.SECRET).trim()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
function same(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
async function makeToken(env, uid) { const b = uid + '.' + (Date.now() + TOKEN_DAYS * 86400000); return 'rl1.' + b + '.' + await hmac(env, b); }
/* the signed-in person, or null. A deleted account's token stops working at once. */
async function who(request, env) {
  if (!env.SECRET) return null;
  const m = /^Bearer rl1\.([0-9a-f]{16})\.(\d{10,14})\.([0-9a-f]{64})$/.exec(request.headers.get('authorization') || '');
  if (!m || !(Number(m[2]) > Date.now()) || !same(m[3], await hmac(env, m[1] + '.' + m[2]))) return null;
  return await env.DB.prepare('SELECT uid, email, name FROM users WHERE uid = ?1').bind(m[1]).first();
}

async function limit(env, k, max, secs) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT n, exp FROM rl WHERE k = ?1').bind(k).first();
  if (!row || row.exp < now) { await env.DB.prepare('INSERT OR REPLACE INTO rl (k, n, exp) VALUES (?1, 1, ?2)').bind(k, now + secs * 1000).run(); return true; }
  if (row.n >= max) return false;
  await env.DB.prepare('UPDATE rl SET n = n + 1 WHERE k = ?1').bind(k).run();
  return true;
}
async function body(request, max) {
  const t = await request.text();
  if (t.length > max) return { err: json({ error: 'too large' }, 413) };
  try { return { j: JSON.parse(t || '{}') }; } catch { return { err: json({ error: 'not valid JSON' }, 400) }; }
}

/* ---------------- files (D1) ---------------- */
const toB64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
function fromB64(s) { try { return Uint8Array.from(atob(String(s).replace(/\s/g, '')), c => c.charCodeAt(0)); } catch { return null; } }
async function shaOf(bytes) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join(''); }

async function getFile(env, me, path) {
  const r = await env.DB.prepare('SELECT body, sha FROM files WHERE uid = ?1 AND path = ?2').bind(me.uid, path).first();
  if (!r) return json({ error: 'not found' }, 404);
  return json({ content: toB64(new TextEncoder().encode(r.body)), sha: r.sha });
}
async function putFile(request, env, me, path) {
  const { j, err } = await body(request, Math.ceil(FILE_MAX * 4 / 3) + 4096); if (err) return err;
  const bytes = fromB64(j.content);
  if (!bytes || bytes.length > FILE_MAX) return json({ error: 'file is too large or not base64' }, 413);
  const text = new TextDecoder().decode(bytes);
  try { JSON.parse(text); } catch { return json({ error: 'not valid JSON' }, 400); }
  const sha = await shaOf(bytes), now = Date.now();
  const cur = await env.DB.prepare('SELECT sha FROM files WHERE uid = ?1 AND path = ?2').bind(me.uid, path).first();
  if (cur) {
    if (!j.sha || j.sha !== cur.sha) return json({ error: 'changed on another device' }, 409);
    // Only write if nobody changed it between the read above and now.
    const r = await env.DB.prepare('UPDATE files SET body = ?3, sha = ?4, at = ?5 WHERE uid = ?1 AND path = ?2 AND sha = ?6').bind(me.uid, path, text, sha, now, cur.sha).run();
    if (!r.meta || r.meta.changes !== 1) return json({ error: 'changed on another device' }, 409);
  } else {
    if (j.sha) return json({ error: 'changed on another device' }, 409);
    try { await env.DB.prepare('INSERT INTO files (uid, path, body, sha, at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(me.uid, path, text, sha, now).run(); }
    catch { return json({ error: 'changed on another device' }, 409); }
  }
  return json({ sha });
}
async function getPhoto(env, me, path) {
  return photoResponse(env, me.uid, path, 'private, max-age=31536000, immutable');
}
async function putPhoto(request, env, me, path) {
  const { j, err } = await body(request, Math.ceil(PHOTO_MAX * 4 / 3) + 4096); if (err) return err;
  const bytes = fromB64(j.content);
  if (!bytes || bytes.length > PHOTO_MAX) return json({ error: 'photo is too large' }, 413);
  if (!magicOk(path, bytes)) return json({ error: 'photo bytes do not match its name (.jpg, .png or .webp)' }, 400);
  const n = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS s FROM photos WHERE uid = ?1').bind(me.uid).first();
  const [cap, capMb] = me.test ? [TEST_PHOTOS, TEST_PHOTO_MB] : [PHOTOS_PER_USER, USER_PHOTO_MB];
  if (n && (n.n >= cap || n.s + bytes.length > capMb * 1048576)) return json({ error: "You've reached the photo limit for your account" }, 507);
  // photos never change once up; checking first also keeps a repeat upload from overwriting the R2 copy
  if (await env.DB.prepare('SELECT 1 AS x FROM photos WHERE uid = ?1 AND path = ?2').bind(me.uid, path).first()) return json({ error: 'already uploaded' }, 422);
  const r2 = r2Writes(env), t = await photoTotals(env);
  if ((r2 ? t.r2 : t.d1) + bytes.length > (r2 ? r2CapMb(env) : photoCapMb(env)) * 1048576) { console.error('rail-api photo storage full', r2 ? 'r2' : 'd1'); return json({ error: 'The Rail is out of photo space for now. Your piece is saved without the photo' }, 507); }
  try { await (await photoInsert(env, me.uid, path, bytes)).run(); }
  catch { return json({ error: 'already uploaded' }, 422); }
  return json({ sha: await shaOf(bytes) });
}

/* ---------------- photo storage: D1, or R2 once the PHOTOS bucket is bound ----------------
   Every photo has a row in D1's photos table (uid, path, size, at), which is what counts, lists, backs up and checks
   access. Where the bytes are is the row's `bytes`: the image itself (D1, as it always was), or empty (R2, under the key
   <uid>/<path>). Reads look at the row first, so old D1 photos and new R2 photos work side by side, and a database put
   back from a backup (bytes inline again) works too.

   Switches (wrangler vars, all optional):
     PHOTO_STORE   r2 (default once PHOTOS is bound) or d1: where new photos go. d1 is the rollback.
     PHOTO_MIGRATE on (default): the cron moves older D1 photos to R2 after each night's backup; off: leave them;
                   back: move R2 photos back into D1 (R2 copies are kept), for a full rollback before unbinding.
     PHOTO_R2_GB   9 (default): stop new R2 photos here, under the free plan's 10 GB.
   Without the PHOTOS binding nothing here touches R2 and the Worker behaves exactly as before.

   The move never loses a photo: a D1 copy is emptied only when (1) the nightly backup has the photo and its git blob id
   matches these exact bytes, (2) R2 accepted the upload with a matching SHA-1 and (3) reading it back from R2 gives the
   same bytes; the emptying UPDATE also checks the D1 bytes didn't change in between. */
const MOVE_MAX = 5, MOVE_BYTES = 3000000;   // per run, like the backup: well inside the free plan's CPU and request limits
const r2Writes = env => !!env.PHOTOS && String(env.PHOTO_STORE || 'r2').trim() !== 'd1';
const r2Key = (uid, path) => uid + '/' + path;
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha1Hex = async b => hex(await crypto.subtle.digest('SHA-1', b));
const gitBlobSha = async b => { const h = new TextEncoder().encode(`blob ${b.length}\0`), all = new Uint8Array(h.length + b.length); all.set(h); all.set(b, h.length); return sha1Hex(all); };
const sameBytes = (a, b) => { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };

async function photoTotals(env) {
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(CASE WHEN length(bytes) > 0 THEN size ELSE 0 END), 0) AS d1, COALESCE(SUM(CASE WHEN length(bytes) = 0 THEN size ELSE 0 END), 0) AS r2, COALESCE(SUM(CASE WHEN length(bytes) > 0 THEN 1 ELSE 0 END), 0) AS d1n, COUNT(*) AS n FROM photos WHERE uid NOT IN ${TEST_UIDS}`).first();
  return r || { d1: 0, r2: 0, d1n: 0, n: 0 };
}
/* one photo's bytes wherever they are, or null */
async function photoBytes(env, uid, path) {
  const r = await env.DB.prepare('SELECT length(bytes) AS len, bytes FROM photos WHERE uid = ?1 AND path = ?2').bind(uid, path).first();
  if (!r) return null;
  if (r.len > 0) return new Uint8Array(r.bytes);
  if (!env.PHOTOS) { console.error('rail-api photo is in R2 but PHOTOS is not bound', uid, path); return null; }
  const o = await env.PHOTOS.get(r2Key(uid, path));
  if (!o) { console.error('rail-api photo missing from R2', uid, path); return null; }
  return new Uint8Array(await o.arrayBuffer());
}
async function photoResponse(env, uid, path, cache) {
  const b = await photoBytes(env, uid, path);
  return b ? new Response(b, { headers: { 'content-type': typeOf(path), 'cache-control': cache } }) : json({ error: 'not found' }, 404);
}
/* store a new photo's bytes and return the D1 statement that records it (the caller runs it, alone or in a batch).
   With R2 the bytes go up first, so a row never points at an object that isn't there. */
async function photoInsert(env, uid, path, bytes) {
  if (!r2Writes(env)) return env.DB.prepare('INSERT INTO photos (uid, path, bytes, size, at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(uid, path, bytes, bytes.length, Date.now());
  await env.PHOTOS.put(r2Key(uid, path), bytes, { httpMetadata: { contentType: typeOf(path) }, sha1: await sha1Hex(bytes) });
  return env.DB.prepare('INSERT INTO photos (uid, path, bytes, size, at) VALUES (?1, ?2, zeroblob(0), ?3, ?4)').bind(uid, path, bytes.length, Date.now());
}
const avatarPaths = async (env, uid) => ((await env.DB.prepare("SELECT path FROM photos WHERE uid = ?1 AND path LIKE 'photos/profile/%'").bind(uid).all()).results || []).map(r => r.path);
/* after rows are deleted: drop their R2 copies (if any). A miss here only leaves an orphan object, never a broken row. */
async function photoDrop(env, uid, paths) {
  if (!env.PHOTOS || !paths.length) return;
  try { await env.PHOTOS.delete(paths.map(p => r2Key(uid, p))); } catch (e) { console.error('rail-api R2 delete', e && e.stack || e); }
}
async function photoDropAll(env, uid) {
  if (!env.PHOTOS) return;
  try {
    let cursor;
    do {
      const l = await env.PHOTOS.list({ prefix: uid + '/', cursor, limit: 1000 });
      if (l.objects.length) await env.PHOTOS.delete(l.objects.map(o => o.key));
      cursor = l.truncated ? l.cursor : undefined;
    } while (cursor);
  } catch (e) { console.error('rail-api R2 delete account', e && e.stack || e); }
}

/* one step of the move between D1 and R2 (cron, after the night's backup; or the owner's POST /owner/photos/move) */
async function photoMoveStep(env) {
  await init(env);
  if (!env.PHOTOS) return { ok: false, why: 'no PHOTOS bucket' };
  const mode = String(env.PHOTO_MIGRATE || 'on').trim();
  if (mode === 'off') return { ok: true, why: 'PHOTO_MIGRATE is off' };
  const out = mode === 'back' ? await photoMoveBack(env) : r2Writes(env) ? await photoMoveOut(env) : { ok: true, why: 'PHOTO_STORE is d1' };
  if (out.ok && out.why === undefined) {
    const t = await photoTotals(env);
    Object.assign(out, { left_in_d1: t.d1n, in_r2: t.n - t.d1n });
    await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES ('photo_move', ?1, ?2)").bind(JSON.stringify({ at: Date.now(), ...out }), Date.now()).run();
  }
  return out;
}
async function photoMoveOut(env) {
  // only photos the backup already holds; the oldest first
  const rows = (await env.DB.prepare("SELECT p.uid, p.path, p.size, b.sha AS blob FROM photos p JOIN backup_blobs b ON b.k = 'p:' || p.uid || ':' || p.path WHERE length(p.bytes) > 0 ORDER BY p.at LIMIT 20").all()).results || [];
  let moved = 0, bytes = 0; const skipped = [];
  for (const row of rows) {
    if (moved >= MOVE_MAX || (moved && bytes + row.size > MOVE_BYTES)) break;
    const b = await photoBytes(env, row.uid, row.path);
    if (!b || !b.length) continue;
    // (1) the backup's copy is these exact bytes
    if (await gitBlobSha(b) !== row.blob) { skipped.push(row.path + ': backup differs'); continue; }
    // (2) R2 checks the SHA-1 on arrival, (3) and we read it back
    const key = r2Key(row.uid, row.path);
    await env.PHOTOS.put(key, b, { httpMetadata: { contentType: typeOf(row.path) }, sha1: await sha1Hex(b) });
    const o = await env.PHOTOS.get(key);
    if (!o || !sameBytes(new Uint8Array(await o.arrayBuffer()), b)) { skipped.push(row.path + ': R2 read-back differs'); continue; }
    const u = await env.DB.prepare('UPDATE photos SET bytes = zeroblob(0) WHERE uid = ?1 AND path = ?2 AND bytes = ?3').bind(row.uid, row.path, b).run();
    if (u.meta && u.meta.changes === 1) { moved++; bytes += b.length; }
  }
  if (skipped.length) console.error('rail-api photo move skipped', JSON.stringify(skipped));
  return { ok: true, dir: 'to r2', moved, skipped: skipped.length };
}
async function photoMoveBack(env) {
  const rows = (await env.DB.prepare('SELECT uid, path, size FROM photos WHERE length(bytes) = 0 ORDER BY at LIMIT 20').all()).results || [];
  let moved = 0, bytes = 0, missing = 0;
  const t = await photoTotals(env);
  for (const row of rows) {
    if (moved >= MOVE_MAX || (moved && bytes + row.size > MOVE_BYTES)) break;
    if (t.d1 + bytes + row.size > photoCapMb(env) * 1048576) return { ok: true, dir: 'to d1', moved, missing, full: true };
    const o = await env.PHOTOS.get(r2Key(row.uid, row.path));
    if (!o) { missing++; console.error('rail-api photo missing from R2', row.uid, row.path); continue; }
    const b = new Uint8Array(await o.arrayBuffer());
    if (b.length !== row.size) { missing++; continue; }
    // the R2 copy stays where it is; it's only dropped when the photo or its account is deleted
    const u = await env.DB.prepare('UPDATE photos SET bytes = ?3 WHERE uid = ?1 AND path = ?2 AND length(bytes) = 0').bind(row.uid, row.path, b).run();
    if (u.meta && u.meta.changes === 1) { moved++; bytes += b.length; }
  }
  return { ok: true, dir: 'to d1', moved, missing };
}

/* ---------------- the owner's GitHub repo (pass-through) ---------------- */
function ghFetch(env, token, path, { method = 'GET', raw = false, body } = {}) {
  const repo = String(env.OWNER_REPO || '').trim(), branch = String(env.OWNER_BRANCH || 'main').trim();
  const url = `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}` + (method === 'GET' ? `?ref=${encodeURIComponent(branch)}` : '');
  return fetch(url, { method, body, headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'rail-api', 'X-GitHub-Api-Version': '2022-11-28',
    Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', ...(body ? { 'Content-Type': 'application/json' } : {}) } });
}
async function ownerRepo(request, env, path, kind) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(env.OWNER_REPO || '').trim())) return json({ error: 'OWNER_REPO is not set' }, 500);
  const token = await ghToken(env);
  if (request.method === 'GET') {
    const r = await ghFetch(env, token, path, { raw: kind === 'photo' });
    if (r.status === 401) return json({ error: 'GitHub token expired. Sign out and back in with a fresh token on the GitHub form' }, 502);
    if (!r.ok) return json({ error: 'github ' + r.status }, r.status === 404 ? 404 : 502);
    if (kind === 'photo') return new Response(r.body, { headers: { 'content-type': typeOf(path), 'cache-control': 'private, max-age=31536000, immutable' } });
    const j = await r.json();
    return json({ content: String(j.content || '').replace(/\n/g, ''), sha: j.sha });
  }
  if (request.method === 'PUT') {
    const { j, err } = await body(request, Math.ceil(Math.max(FILE_MAX, PHOTO_MAX) * 4 / 3) + 4096); if (err) return err;
    const out = { message: String(j.message || `rail: ${path}`).slice(0, 200), content: String(j.content || ''), branch: String(env.OWNER_BRANCH || 'main').trim() };
    if (j.sha) out.sha = String(j.sha);
    const r = await ghFetch(env, token, path, { method: 'PUT', body: JSON.stringify(out) });
    if (r.status === 409 || r.status === 422) return json({ error: 'changed on another device' }, r.status);
    if (r.status === 401) return json({ error: 'GitHub token expired' }, 502);
    if (!r.ok) return json({ error: 'github ' + r.status }, 502);
    return json({ sha: (await r.json()).content.sha });
  }
  return json({ error: 'method not allowed' }, 405);
}

/* ---------------- profiles and friends ----------------
   Everyone signed in has a profile: a display name (their Google first name to start), a handle (@sky), a photo (their
   Google picture, one they upload, or none), a short style line, the styles they dress for, a palette strip (colour
   weights from their closet, never piece counts) and an optional favourite piece. Profiles are friends-only: to anyone
   who isn't a friend, a profile doesn't exist (404, same as a handle nobody has). Email is never part of any of it.

   Friends are mutual. A request goes by handle or by a friend link (…/the-rail/?friend=<link>; the link can be reset),
   and nothing connects until the other person accepts. If both ask each other, that's a yes from both. Remove is one
   call. Block removes the friendship and any requests both ways and makes later requests from them vanish (they're told
   "sent", so a block isn't announced); "block and report" also files a report for the owner.

   Shared fits: a snapshot the person chose to post to friends (look name, date, note, pieces with name, colour and photo
   path). A friend can load a piece photo only if one of that person's shares, or their favourite piece, names it.

   Routes:
     GET    /profile                        -> {profile, link}     (made on first sign-in; older accounts on first GET)
     PUT    /profile {name?, handle?, bio?, styles?, palette?, fav?, pic?}   409 {error:'taken'} for a handle in use
     PUT    /profile/photo {content}        a JPEG up to 300 KB; DELETE /profile/photo goes back to Google's picture
     POST   /profile/link                   a new friend link; the old one stops working
     GET    /friends                        -> {friends, incoming, outgoing, blocked}
     POST   /friends/request {handle | link} -> {state: 'sent' | 'friends', handle}
     POST   /friends/accept|decline|cancel|remove|unblock {handle}
     POST   /friends/block {handle, report?, why?}
     GET    /u/<handle>                     friends and self only -> {profile, shares}
     GET    /u/<handle>/avatar              their uploaded photo: friends, self, or someone who asked you to be friends
     GET    /u/<handle>/photo?p=<path>      a piece photo named by one of their shares or their favourite
     POST   /shares {fit}                   -> {id}   (the newest 60 are kept)
     DELETE /shares?id=                                                                                       */
const HANDLE_RE = /^[a-z][a-z0-9_.]{2,19}$/;
const HANDLE_RESERVED = new Set(['admin', 'administrator', 'rail', 'therail', 'the.rail', 'support', 'help', 'owner', 'official', 'staff',
  'mod', 'moderator', 'system', 'null', 'undefined', 'anonymous', 'everyone', 'friends', 'settings', 'profile']);
const STYLE_KEYS = ['casual', 'smart', 'bizcas', 'business'];
const SLOT_KEYS = ['layer', 'top', 'bottom', 'shoes', 'socks', 'cap', 'tie', 'belt'];
const SHARE_PHOTO_RE = /^(photos\/items\/[A-Za-z0-9._-]{1,80}\.(jpg|png|webp)|tiles\/[A-Za-z0-9._-]{1,80}\.(jpg|png|webp))$/;
const AVATAR_PATH_RE = /^photos\/profile\/[a-z0-9]{12}\.jpg$/;
const GPIC_RE = /^https:\/\/lh\d\.googleusercontent\.com\/[A-Za-z0-9_\-\/=.~%+]{10,600}$/;
const FRIENDS_MAX = 300, OUTGOING_MAX = 50, SHARES_MAX = 60, AVATAR_MAX = 300 * 1024;
const SOCIAL_TABLES = [
  'CREATE TABLE IF NOT EXISTS profiles (uid TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, bio TEXT NOT NULL, styles TEXT NOT NULL, palette TEXT NOT NULL, fav TEXT, pic TEXT NOT NULL, gpic TEXT, avatar TEXT, link TEXT UNIQUE NOT NULL, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS friend_reqs (src TEXT NOT NULL, dst TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (src, dst))',
  'CREATE TABLE IF NOT EXISTS friends (a TEXT NOT NULL, b TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (a, b))',
  'CREATE TABLE IF NOT EXISTS blocks (src TEXT NOT NULL, dst TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (src, dst))',
  'CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, uid TEXT NOT NULL, at INTEGER NOT NULL, fit TEXT NOT NULL)',
];
const rid = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => 'abcdefghijkmnopqrstuvwxyz23456789'[b % 33]).join('');
const cleanText = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const cleanHandle = s => String(s || '').trim().replace(/^@+/, '').toLowerCase();
const hexOk = h => typeof h === 'string' && /^#[0-9a-f]{6}$/i.test(h);
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

/* A piece as friends see it: name, colour, swatch, slot, photo path. Nothing else of the closet leaves. */
function cleanPiece(o) {
  if (!o || typeof o !== 'object') return null;
  const name = cleanText(o.name, 60); if (!name) return null;
  const p = { name, colour: cleanText(o.colour, 40) };
  if (hexOk(o.hex)) p.hex = o.hex.toLowerCase();
  if (SLOT_KEYS.includes(o.slot)) p.slot = o.slot;
  if (typeof o.type === 'string' && /^[a-z]{2,16}$/.test(o.type)) p.type = o.type;
  if (typeof o.photo === 'string' && SHARE_PHOTO_RE.test(o.photo)) p.photo = o.photo;
  return p;
}
function cleanFit(o) {
  if (!o || typeof o !== 'object') return null;
  const pieces = (Array.isArray(o.pieces) ? o.pieces : []).slice(0, 14).map(cleanPiece).filter(Boolean);
  if (!pieces.length) return null;
  const f = { name: cleanText(o.name, 60) || 'A fit', pieces };
  if (typeof o.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.date)) f.date = o.date;
  const note = cleanText(o.note, 280); if (note) f.note = note;
  if (STYLE_KEYS.includes(o.style)) f.style = o.style;
  return f;
}
function cleanPalette(a) {
  return (Array.isArray(a) ? a : []).slice(0, 12).filter(c => c && hexOk(c.h))
    .map(c => ({ h: c.h.toLowerCase(), w: Math.max(1, Math.min(100, Math.round(Number(c.w) || 1))), n: cleanText(c.n, 24) }));
}

async function ensureProfile(env, u, gpic) {
  let p = await env.DB.prepare('SELECT * FROM profiles WHERE uid = ?1').bind(u.uid).first();
  if (p) {
    if (gpic && GPIC_RE.test(gpic) && p.gpic !== gpic) { await env.DB.prepare('UPDATE profiles SET gpic = ?2 WHERE uid = ?1').bind(u.uid, gpic).run(); p.gpic = gpic; }
    return p;
  }
  let base = String(u.name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
  if (!/^[a-z]/.test(base)) base = 'rail' + base;
  base = base.slice(0, 14); if (base.length < 3) base = (base + 'rail').slice(0, 6);
  for (let i = 0; i < 8; i++) {
    const handle = i === 0 && !HANDLE_RESERVED.has(base) ? base : base + String(Math.floor(Math.random() * (i < 4 ? 900 : 90000)) + (i < 4 ? 100 : 10000));
    try {
      await env.DB.prepare("INSERT INTO profiles (uid, handle, name, bio, styles, palette, fav, pic, gpic, avatar, link, at) VALUES (?1, ?2, ?3, '', '[]', '[]', NULL, 'google', ?4, NULL, ?5, ?6)")
        .bind(u.uid, handle, cleanName(u.name) || handle, gpic && GPIC_RE.test(gpic) ? gpic : null, rid(10), Date.now()).run();
      return await env.DB.prepare('SELECT * FROM profiles WHERE uid = ?1').bind(u.uid).first();
    } catch (e) {
      const again = await env.DB.prepare('SELECT * FROM profiles WHERE uid = ?1').bind(u.uid).first();
      if (again) return again;   // made by a request running alongside this one
    }
  }
  throw new Error('could not pick a handle');
}
/* the photo to show: Google's picture URL, our own avatar route, or nothing (the app draws initials) */
const picOut = p => p.pic === 'own' && p.avatar ? { avatar: p.avatar.slice(15, 27) } : p.pic === 'google' && p.gpic ? { gpic: p.gpic } : {};
const cardOut = p => ({ handle: p.handle, name: p.name, ...picOut(p) });
function profileOut(p) {
  return { handle: p.handle, name: p.name, bio: p.bio, styles: parse(p.styles, []), palette: parse(p.palette, []), fav: parse(p.fav, null), pic: p.pic, ...picOut(p), hasGoogle: !!p.gpic };
}
/* the owner's test account only ever meets the owner: real testers can't find it, and it can't find them */
const testMayMeet = (env, me, t) => { const tt = isTestEmail(t.email); return !(me.test || tt) || (me.test && !tt && isOwner(env, t.email)) || (tt && me.owner && !me.test); };
async function relation(env, me, other) {
  if (me === other) return 'self';
  const r = await env.DB.prepare(`SELECT
      EXISTS(SELECT 1 FROM friends WHERE a = ?1 AND b = ?2) AS f,
      EXISTS(SELECT 1 FROM blocks WHERE (src = ?1 AND dst = ?2) OR (src = ?2 AND dst = ?1)) AS bl,
      EXISTS(SELECT 1 FROM friend_reqs WHERE src = ?2 AND dst = ?1) AS inc,
      EXISTS(SELECT 1 FROM friend_reqs WHERE src = ?1 AND dst = ?2) AS out`).bind(me, other).first();
  return r.bl ? 'blocked' : r.f ? 'friends' : r.inc ? 'incoming' : r.out ? 'outgoing' : 'none';
}
const byHandle = (env, h) => HANDLE_RE.test(h) ? env.DB.prepare('SELECT p.*, u.email FROM profiles p JOIN users u ON u.uid = p.uid WHERE p.handle = ?1').bind(h).first() : null;
function unfriendSteps(env, a, b) {
  return [
    env.DB.prepare('DELETE FROM friends WHERE (a = ?1 AND b = ?2) OR (a = ?2 AND b = ?1)').bind(a, b),
    env.DB.prepare('DELETE FROM friend_reqs WHERE (src = ?1 AND dst = ?2) OR (src = ?2 AND dst = ?1)').bind(a, b),
  ];
}
function befriendSteps(env, a, b) {
  const now = Date.now();
  return [
    env.DB.prepare('DELETE FROM friend_reqs WHERE (src = ?1 AND dst = ?2) OR (src = ?2 AND dst = ?1)').bind(a, b),
    env.DB.prepare('INSERT OR IGNORE INTO friends (a, b, at) VALUES (?1, ?2, ?3)').bind(a, b, now),
    env.DB.prepare('INSERT OR IGNORE INTO friends (a, b, at) VALUES (?2, ?1, ?3)').bind(a, b, now),
  ];
}
function socialDeleteSteps(env, uid) {
  return [
    env.DB.prepare('DELETE FROM profiles WHERE uid = ?1').bind(uid),
    env.DB.prepare('DELETE FROM friends WHERE a = ?1 OR b = ?1').bind(uid),
    env.DB.prepare('DELETE FROM friend_reqs WHERE src = ?1 OR dst = ?1').bind(uid),
    env.DB.prepare('DELETE FROM blocks WHERE src = ?1 OR dst = ?1').bind(uid),
    env.DB.prepare('DELETE FROM shares WHERE uid = ?1').bind(uid),
  ];
}
/* a piece photo of someone else's, by path: from D1, or from the owner's repo when his closet lives there */
async function theirPhoto(env, t, path) {
  if (isOwner(env, t.email) && await ghToken(env) && !path.startsWith('photos/profile/')) {
    const r = await ghFetch(env, await ghToken(env), path, { raw: true });
    if (!r.ok) return json({ error: 'not found' }, 404);
    return new Response(r.body, { headers: { 'content-type': typeOf(path), 'cache-control': 'private, max-age=86400' } });
  }
  return photoResponse(env, t.uid, path, 'private, max-age=86400');
}

async function social(request, env, me, url, p) {
  const M = request.method;
  const mine = () => ensureProfile(env, me);

  if (p === '/profile') {
    if (M === 'GET') { const pr = await mine(); return json({ profile: profileOut(pr), link: pr.link }); }
    if (M !== 'PUT') return json({ error: 'method not allowed' }, 405);
    const pr = await mine();
    const { j, err } = await body(request, 16384); if (err) return err;
    const set = {};
    if ('name' in j) { const n = cleanName(j.name); if (!n) return json({ error: 'your name can\'t be empty' }, 400); set.name = n; }
    if ('bio' in j) set.bio = cleanText(j.bio, 80);
    if ('styles' in j) set.styles = JSON.stringify(STYLE_KEYS.filter(k => (Array.isArray(j.styles) ? j.styles : []).includes(k)));
    if ('palette' in j) set.palette = JSON.stringify(cleanPalette(j.palette));
    if ('fav' in j) { const f = j.fav === null ? null : cleanPiece(j.fav); if (j.fav !== null && !f) return json({ error: 'that piece can\'t be pinned' }, 400); set.fav = f ? JSON.stringify(f) : null; }
    if ('pic' in j) {
      if (!['google', 'own', 'none'].includes(j.pic)) return json({ error: 'bad photo choice' }, 400);
      if (j.pic === 'own' && !pr.avatar) return json({ error: 'upload a photo first' }, 400);
      set.pic = j.pic;
    }
    if ('handle' in j) {
      const h = cleanHandle(j.handle);
      if (h !== pr.handle) {
        if (!HANDLE_RE.test(h)) return json({ error: 'Handles are 3 to 20 letters, numbers, dots or underscores, starting with a letter' }, 400);
        if (HANDLE_RESERVED.has(h)) return json({ error: 'taken' }, 409);
        if (!(await limit(env, 'handle:' + me.uid, 10, 86400))) return json({ error: 'too many handle changes today' }, 429);
        const other = await env.DB.prepare('SELECT uid FROM profiles WHERE handle = ?1').bind(h).first();
        if (other) return json({ error: 'taken' }, 409);
        set.handle = h;
      }
    }
    const keys = Object.keys(set);
    if (keys.length) {
      try { await env.DB.prepare(`UPDATE profiles SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(', ')}, at = ?${keys.length + 2} WHERE uid = ?1`).bind(me.uid, ...keys.map(k => set[k]), Date.now()).run(); }
      catch { return json({ error: 'taken' }, 409); }   // a handle claimed between the check and the write
    }
    const out = await mine();
    return json({ profile: profileOut(out), link: out.link });
  }

  if (p === '/profile/photo') {
    const pr = await mine();
    if (M === 'PUT') {
      if (!(await limit(env, 'avatar:' + me.uid, 20, 3600))) return json({ error: 'too many tries, try again later' }, 429);
      const { j, err } = await body(request, Math.ceil(AVATAR_MAX * 4 / 3) + 1024); if (err) return err;
      const bytes = fromB64(j.content);
      if (!bytes || bytes.length > AVATAR_MAX) return json({ error: 'photo is too large' }, 413);
      if (!(bytes[0] === 0xFF && bytes[1] === 0xD8)) return json({ error: 'that isn\'t a JPEG' }, 400);
      const path = 'photos/profile/' + rid(12) + '.jpg';
      const old = await avatarPaths(env, me.uid);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM photos WHERE uid = ?1 AND path LIKE \'photos/profile/%\'').bind(me.uid),
        await photoInsert(env, me.uid, path, bytes),
        env.DB.prepare("UPDATE profiles SET avatar = ?2, pic = 'own', at = ?3 WHERE uid = ?1").bind(me.uid, path, Date.now()),
      ]);
      await photoDrop(env, me.uid, old);
      return json({ profile: profileOut(await mine()) });
    }
    if (M === 'DELETE') {
      const old = await avatarPaths(env, me.uid);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM photos WHERE uid = ?1 AND path LIKE \'photos/profile/%\'').bind(me.uid),
        env.DB.prepare('UPDATE profiles SET avatar = NULL, pic = ?2, at = ?3 WHERE uid = ?1').bind(me.uid, pr.gpic ? 'google' : 'none', Date.now()),
      ]);
      await photoDrop(env, me.uid, old);
      return json({ profile: profileOut(await mine()) });
    }
    return json({ error: 'method not allowed' }, 405);
  }

  if (p === '/profile/link' && M === 'POST') {
    await mine();
    const link = rid(10);
    await env.DB.prepare('UPDATE profiles SET link = ?2 WHERE uid = ?1').bind(me.uid, link).run();
    return json({ link });
  }

  if (p === '/friends' && M === 'GET') {
    await mine();
    const list = async (sql) => ((await env.DB.prepare(sql).bind(me.uid).all()).results || []);
    const friends = (await list('SELECT p.*, f.at AS since FROM friends f JOIN profiles p ON p.uid = f.b WHERE f.a = ?1 ORDER BY p.name COLLATE NOCASE'))
      .map(r => ({ ...cardOut(r), bio: r.bio, since: r.since }));
    const incoming = (await list('SELECT p.*, r.at AS asked FROM friend_reqs r JOIN profiles p ON p.uid = r.src WHERE r.dst = ?1 ORDER BY r.at DESC')).map(r => ({ ...cardOut(r), asked: r.asked }));
    // someone you asked: just the handle you typed (or the link's), until they say yes
    const outgoing = (await list('SELECT p.handle, r.at AS asked FROM friend_reqs r JOIN profiles p ON p.uid = r.dst WHERE r.src = ?1 ORDER BY r.at DESC')).map(r => ({ handle: r.handle, asked: r.asked }));
    const blocked = (await list('SELECT p.handle, p.name FROM blocks b JOIN profiles p ON p.uid = b.dst WHERE b.src = ?1 ORDER BY b.at DESC')).map(r => ({ handle: r.handle, name: r.name }));
    return json({ friends, incoming, outgoing, blocked });
  }

  const fm = /^\/friends\/(request|accept|decline|cancel|remove|block|unblock)$/.exec(p);
  if (fm && M === 'POST') {
    const act = fm[1];
    if (!(await limit(env, 'friends:' + me.uid, act === 'request' ? 40 : 120, 3600))) return json({ error: 'too many tries, try again later' }, 429);
    const { j, err } = await body(request, 4096); if (err) return err;
    const pr = await mine();
    let t;
    if (act === 'request' && j.link) {
      const link = String(j.link).replace(/[^a-z0-9]/g, '').slice(0, 20);
      t = link.length === 10 ? await env.DB.prepare('SELECT p.*, u.email FROM profiles p JOIN users u ON u.uid = p.uid WHERE p.link = ?1').bind(link).first() : null;
      if (!t) return json({ error: 'That friend link has been turned off. Ask for a new one.' }, 404);
    } else {
      t = await byHandle(env, cleanHandle(j.handle));
      if (!t) return json({ error: 'No one has that handle. Check the spelling.' }, 404);
    }
    if (t.uid === me.uid) return json({ error: act === 'request' ? "That's your own handle." : "That's you." }, 400);
    if (!testMayMeet(env, me, t)) return json({ error: act === 'request' && j.link ? 'That friend link has been turned off. Ask for a new one.' : 'No one has that handle. Check the spelling.' }, 404);
    const rel = await relation(env, me.uid, t.uid);
    const out = extra => json({ ok: true, handle: t.handle, ...extra });
    if (act === 'request') {
      // a block is never announced: the request looks sent and goes nowhere
      if (rel === 'blocked') {
        const iBlocked = await env.DB.prepare('SELECT 1 FROM blocks WHERE src = ?1 AND dst = ?2').bind(me.uid, t.uid).first();
        return iBlocked ? json({ error: "You've blocked them. Unblock them in Friends first." }, 400) : out({ state: 'sent' });
      }
      if (rel === 'friends') return out({ state: 'friends', name: t.name });
      if (rel === 'outgoing') return out({ state: 'sent' });
      const n = await env.DB.prepare('SELECT (SELECT COUNT(*) FROM friends WHERE a = ?1) AS f, (SELECT COUNT(*) FROM friend_reqs WHERE src = ?1) AS o').bind(me.uid).first();
      if (n.f >= FRIENDS_MAX) return json({ error: 'You have as many friends as The Rail allows for now' }, 400);
      if (rel === 'incoming') { await env.DB.batch(befriendSteps(env, me.uid, t.uid)); return out({ state: 'friends', name: t.name }); }
      if (n.o >= OUTGOING_MAX) return json({ error: 'You have a lot of requests waiting. Cancel a few first.' }, 400);
      await env.DB.prepare('INSERT OR IGNORE INTO friend_reqs (src, dst, at) VALUES (?1, ?2, ?3)').bind(me.uid, t.uid, Date.now()).run();
      return out({ state: 'sent' });
    }
    if (act === 'accept') {
      if (rel === 'friends') return out({ state: 'friends' });
      if (rel !== 'incoming') return json({ error: 'That request is gone' }, 404);
      await env.DB.batch(befriendSteps(env, me.uid, t.uid));
      return out({ state: 'friends' });
    }
    if (act === 'decline') { await env.DB.prepare('DELETE FROM friend_reqs WHERE src = ?2 AND dst = ?1').bind(me.uid, t.uid).run(); return out({ state: 'none' }); }
    if (act === 'cancel') { await env.DB.prepare('DELETE FROM friend_reqs WHERE src = ?1 AND dst = ?2').bind(me.uid, t.uid).run(); return out({ state: 'none' }); }
    if (act === 'remove') { await env.DB.batch(unfriendSteps(env, me.uid, t.uid)); return out({ state: 'none' }); }
    if (act === 'unblock') { await env.DB.prepare('DELETE FROM blocks WHERE src = ?1 AND dst = ?2').bind(me.uid, t.uid).run(); return out({ state: 'none' }); }
    if (act === 'block') {
      const steps = [...unfriendSteps(env, me.uid, t.uid), env.DB.prepare('INSERT OR IGNORE INTO blocks (src, dst, at) VALUES (?1, ?2, ?3)').bind(me.uid, t.uid, Date.now())];
      if (j.report) {
        const why = cleanText(j.why, 1000);
        steps.push(env.DB.prepare("INSERT INTO reports (uid, email, kind, text, ctx, at) VALUES (?1, ?2, 'report', ?3, ?4, ?5)")
          .bind(me.uid, me.email, `Blocked and reported @${t.handle} (${t.name}, ${t.email})${why ? ': ' + why : ''}`, JSON.stringify({ about: t.handle, from: 'Friends' }), Date.now()));
      }
      await env.DB.batch(steps);
      return out({ state: 'blocked' });
    }
  }

  const um = /^\/u\/([^/]+)(?:\/(avatar|photo))?$/.exec(p);
  if (um && M === 'GET') {
    const t = await byHandle(env, cleanHandle(decodeURIComponent(um[1])));
    const nope = json({ error: 'not found' }, 404);
    if (!t || !testMayMeet(env, me, t)) return nope;
    const rel = await relation(env, me.uid, t.uid);
    if (um[2] === 'avatar') {
      if (!['self', 'friends', 'incoming'].includes(rel) || !t.avatar) return nope;
      return photoResponse(env, t.uid, t.avatar, 'private, max-age=86400');
    }
    if (rel !== 'self' && rel !== 'friends') return nope;
    const shares = ((await env.DB.prepare('SELECT id, at, fit FROM shares WHERE uid = ?1 ORDER BY at DESC').bind(t.uid).all()).results || []).map(s => ({ id: s.id, at: s.at, fit: parse(s.fit, null) })).filter(s => s.fit);
    if (um[2] === 'photo') {
      const path = String(url.searchParams.get('p') || '');
      if (!SHARE_PHOTO_RE.test(path) || path.startsWith('tiles/')) return nope;
      const fav = parse(t.fav, null);
      const named = (fav && fav.photo === path) || shares.some(s => s.fit.pieces.some(x => x.photo === path));
      return named ? theirPhoto(env, t, path) : nope;
    }
    const since = rel === 'friends' ? (await env.DB.prepare('SELECT at FROM friends WHERE a = ?1 AND b = ?2').bind(me.uid, t.uid).first()).at : null;
    return json({ profile: profileOut(t), shares, rel, since });
  }

  if (p === '/shares') {
    if (M === 'POST') {
      if (!(await limit(env, 'share:' + me.uid, 60, 3600))) return json({ error: 'too many shares, try again later' }, 429);
      const { j, err } = await body(request, 32768); if (err) return err;
      const fit = cleanFit(j.fit);
      if (!fit) return json({ error: 'that fit has no pieces to share' }, 400);
      await mine();
      const id = rid(12), text = JSON.stringify(fit);
      // the same look shared twice (same name, date and pieces) replaces the first
      const dup = ((await env.DB.prepare('SELECT id, fit FROM shares WHERE uid = ?1').bind(me.uid).all()).results || [])
        .find(s => { const f = parse(s.fit, {}); return f.name === fit.name && f.date === fit.date && JSON.stringify((f.pieces || []).map(x => x.name)) === JSON.stringify(fit.pieces.map(x => x.name)); });
      await env.DB.batch([
        ...(dup ? [env.DB.prepare('DELETE FROM shares WHERE id = ?1').bind(dup.id)] : []),
        env.DB.prepare('INSERT INTO shares (id, uid, at, fit) VALUES (?1, ?2, ?3, ?4)').bind(id, me.uid, Date.now(), text),
        env.DB.prepare('DELETE FROM shares WHERE uid = ?1 AND id NOT IN (SELECT id FROM shares WHERE uid = ?1 ORDER BY at DESC LIMIT ?2)').bind(me.uid, SHARES_MAX),
      ]);
      return json({ ok: true, id });
    }
    if (M === 'DELETE') {
      await env.DB.prepare('DELETE FROM shares WHERE uid = ?1 AND id = ?2').bind(me.uid, String(url.searchParams.get('id') || '')).run();
      return json({ ok: true });
    }
    return json({ error: 'method not allowed' }, 405);
  }
  return null;
}
