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
     - the owner: once the Worker has a GitHub token for OWNER_REPO, the owner's files are passed straight through to
       that private repo, so the morning fit-sheet task (which works on that repo) keeps working. The token comes from
       the GH_TOKEN secret, or — the usual way — the owner's phone hands over the token it already uses (POST
       /owner/github); it's kept encrypted in D1 with a key derived from SECRET. Until then the owner signs in only
       to manage invites.

   Routes (all JSON unless noted; Authorization: Bearer <token> on everything except /health and /auth/google):
     GET    /health                       -> {ok, accounts}
     POST   /auth/google {credential, code?} -> {token, me}     403 {error:'not invited'} / {error:'bad code'}; 503 when full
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
     POST   /report {kind, text, ctx}     anyone signed in: a problem ('report'), an idea ('idea') or an app error ('error')
     GET    /reports                      owner: -> {reports:[...], usage:{accounts, photo_mb}}
     DELETE /reports?id=                  owner: clears one (no id: clears all)

   Variables: GOOGLE_CLIENT_ID (comma list: the app's current client first; older ones keep working during a switch), OWNER_EMAIL, OWNER_REPO, ALLOW_ORIGINS (comma list), MAX_ACCOUNTS, PHOTO_MB_TOTAL. Secrets: SECRET, GH_TOKEN (optional).
   Binding: DB (D1). */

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
// D1's free plan caps one database at 500 MB, and photos live in it. Stop new photos well before that.
const photoCapMb = env => Number(env.PHOTO_MB_TOTAL) || 400;
const maxAccounts = env => Number(env.MAX_ACCOUNTS) || 60;
const CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const cleanCode = s => { s = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4) : ''; };
const GOOGLE_ISS = ['https://accounts.google.com', 'accounts.google.com'];
const TOKEN_DAYS = 30;

let ready = false, gKeys = null, gKeysAt = 0;

export default {
  async scheduled(event, env) { try { const r = await backupStep(env, new Date(event.scheduledTime || Date.now())); console.log('rail-api backup', JSON.stringify(r)); } catch (e) { console.error('rail-api backup', e && e.stack || e); } },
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
    env.DB.prepare('CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, email TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, ctx TEXT NOT NULL, at INTEGER NOT NULL)')
  ]);
  ready = true;
}

async function route(request, env) {
  const url = new URL(request.url), p = url.pathname.replace(/\/+$/, '') || '/', M = request.method;
  if (!env.DB) return json({ error: 'database not bound' }, 500);
  await init(env);

  if (p === '/health' || p === '/') {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
    return json({ ok: true, app: 'rail-api', accounts: n ? n.n : 0, signin: !!(env.GOOGLE_CLIENT_ID && env.SECRET), owner_repo: !!(await ghToken(env)) });
  }

  if (p === '/auth/google' && M === 'POST') return signIn(request, env);

  const me = await who(request, env);
  if (!me) return json({ error: 'sign in again' }, 401);
  me.owner = isOwner(env, me.email);
  me.gh = me.owner && !!(await ghToken(env));

  if (p === '/me') {
    if (M === 'GET') {
      await env.DB.prepare('UPDATE users SET seen = ?2 WHERE uid = ?1').bind(me.uid, Date.now()).run();
      return json({ me: meOut(me, env), token: await makeToken(env, me.uid) });
    }
    if (M === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM files WHERE uid = ?1').bind(me.uid),
        env.DB.prepare('DELETE FROM photos WHERE uid = ?1').bind(me.uid),
        env.DB.prepare('DELETE FROM joins WHERE uid = ?1').bind(me.uid),
        env.DB.prepare('DELETE FROM users WHERE uid = ?1').bind(me.uid)
      ]);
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

  if (p === '/invites') {
    if (!me.owner) return json({ error: 'owner only' }, 403);
    if (M === 'GET') {
      const invites = (await env.DB.prepare('SELECT email, made, used FROM invites ORDER BY made DESC').all()).results || [];
      const users = (await env.DB.prepare(
        'SELECT u.email, u.name, u.made, u.seen, (SELECT COUNT(*) FROM photos ph WHERE ph.uid = u.uid) AS photos, (SELECT code FROM joins jn WHERE jn.uid = u.uid) AS code FROM users u ORDER BY u.seen DESC').all()).results || [];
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
  const a = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  const b = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM photos').first();
  const k = await env.DB.prepare("SELECT v FROM kv WHERE k = 'backup_last'").first();
  let backup = null; try { backup = k ? JSON.parse(k.v) : null; } catch {}
  return { accounts: a ? a.n : 0, max_accounts: maxAccounts(env), photo_mb: Math.round((b ? b.s : 0) / 1048576), photo_mb_cap: photoCapMb(env), backup };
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

   Layout of a snapshot: db/<table>.json (users, invites, codes, joins, reports, files, photos: rows; files/photos rows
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
  const files = (await env.DB.prepare("SELECT f.uid, f.path, f.sha, f.at, b.sha AS blob FROM files f LEFT JOIN backup_blobs b ON b.k = 'f:' || f.uid || ':' || f.path || ':' || f.sha").all()).results || [];
  const photos = (await env.DB.prepare("SELECT p.uid, p.path, p.size, p.at, b.sha AS blob FROM photos p LEFT JOIN backup_blobs b ON b.k = 'p:' || p.uid || ':' || p.path").all()).results || [];
  const todo = [...files.filter(f => !f.blob).map(f => Object.assign(f, { kind: 'f', size: 0 })), ...photos.filter(p => !p.blob).map(p => Object.assign(p, { kind: 'p' }))];
  let sent = 0, bytes = 0;
  for (const t of todo) {
    if (sent >= BACKUP_MAX || (sent && bytes + t.size > BACKUP_BYTES)) break;
    let content;
    if (t.kind === 'f') { const r = await env.DB.prepare('SELECT body FROM files WHERE uid = ?1 AND path = ?2').bind(t.uid, t.path).first(); if (!r) continue; content = toB64(new TextEncoder().encode(r.body)); }
    else { const r = await env.DB.prepare('SELECT bytes FROM photos WHERE uid = ?1 AND path = ?2').bind(t.uid, t.path).first(); if (!r) continue; content = toB64(new Uint8Array(r.bytes)); }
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
    users: await rows('SELECT uid, sub, email, name, made, seen FROM users ORDER BY uid'),
    invites: await rows('SELECT email, made, used FROM invites ORDER BY email'),
    codes: await rows('SELECT code, label, max, used, made, off FROM codes ORDER BY code'),
    joins: await rows('SELECT uid, code, at FROM joins ORDER BY uid'),
    reports: await rows('SELECT id, uid, email, kind, text, ctx, at FROM reports ORDER BY id'),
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
      const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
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
  return json({ token: await makeToken(env, u.uid), me: meOut(u, env) });
}
const isOwner = (env, email) => !!email && cleanEmail(env.OWNER_EMAIL) === cleanEmail(email);
const meOut = (u, env) => ({ name: u.name, email: u.email, owner: !!u.owner, storage: u.gh ? 'github' : 'account' });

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
  const r = await env.DB.prepare('SELECT bytes FROM photos WHERE uid = ?1 AND path = ?2').bind(me.uid, path).first();
  if (!r) return json({ error: 'not found' }, 404);
  return new Response(new Uint8Array(r.bytes), { headers: { 'content-type': typeOf(path), 'cache-control': 'private, max-age=31536000, immutable' } });
}
async function putPhoto(request, env, me, path) {
  const { j, err } = await body(request, Math.ceil(PHOTO_MAX * 4 / 3) + 4096); if (err) return err;
  const bytes = fromB64(j.content);
  if (!bytes || bytes.length > PHOTO_MAX) return json({ error: 'photo is too large' }, 413);
  if (!magicOk(path, bytes)) return json({ error: 'photo bytes do not match its name (.jpg, .png or .webp)' }, 400);
  const n = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS s FROM photos WHERE uid = ?1').bind(me.uid).first();
  if (n && (n.n >= PHOTOS_PER_USER || n.s + bytes.length > USER_PHOTO_MB * 1048576)) return json({ error: "You've reached the photo limit for your account" }, 507);
  const all = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM photos').first();
  if (all && all.s + bytes.length > photoCapMb(env) * 1048576) { console.error('rail-api photo storage full'); return json({ error: 'The Rail is out of photo space for now. Your piece is saved without the photo' }, 507); }
  try { await env.DB.prepare('INSERT INTO photos (uid, path, bytes, size, at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(me.uid, path, bytes, bytes.length, Date.now()).run(); }
  catch { return json({ error: 'already uploaded' }, 422); }
  return json({ sha: await shaOf(bytes) });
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
