// Photo storage in R2 (worker/rail-api.js, "photo storage"): new photos go to the PHOTOS bucket, old D1 photos keep
// working, the nightly move empties a D1 copy only after the backup holds the same bytes and R2 reads them back, avatars
// and account deletes clean up R2, and the rollback (PHOTO_STORE=d1, PHOTO_MIGRATE=back, then no bucket at all) loses
// nothing. Runs three Worker instances one after another on the same persisted D1 + R2.
// Run: node test/r2.mjs   (needs miniflare@4)
import { Miniflare } from 'miniflare';
import { readFileSync, mkdtempSync } from 'node:fs';
import { createHash, webcrypto as crypto } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL', m); } };

const CID = 'test-client.apps.googleusercontent.com';
const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64u = b => Buffer.from(b).toString('base64url');
async function gtoken(claims) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
  const p = b64u(JSON.stringify({ iss: 'https://accounts.google.com', aud: CID, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims }));
  return h + '.' + p + '.' + b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(h + '.' + p)));
}

/* a tiny GitHub git-data API (as in test/backup.mjs), with real git blob ids */
const blobs = new Map(); let n = 0;
const gitSha = buf => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
const github = async req => {
  const u = new URL(req.url), m = u.pathname.match(/^\/repos\/Frostie4Life9\/the-rail-data\/git\/(.+)$/);
  if (!m) return new Response('{}', { status: 404 });
  const p = m[1], b = req.method === 'GET' ? null : await req.json();
  if (p === 'blobs') { const buf = Buffer.from(b.content, 'base64'), sha = gitSha(buf); blobs.set(sha, buf); return Response.json({ sha }, { status: 201 }); }
  if (p === 'trees') { for (const e of b.tree) if (e.content == null && !blobs.has(e.sha)) throw new Error('missing blob'); return Response.json({ sha: 't' + (++n) }, { status: 201 }); }
  if (p === 'commits') return Response.json({ sha: 'c' + (++n) }, { status: 201 });
  if (p === 'refs') return Response.json({}, { status: 201 });
  if (p.startsWith('refs/heads/')) return new Response('{}', { status: 422 });
  return new Response('{}', { status: 404 });
};

const dir = mkdtempSync(path.join(os.tmpdir(), 'rail-r2-'));
const base = { GOOGLE_CLIENT_ID: CID, OWNER_EMAIL: 'owner@example.com', SECRET: 'test-secret', OWNER_REPO: 'Frostie4Life9/the-rail-data', GH_TOKEN: 'github_pat_good', __TEST_JWKS: [jwk] };
const make = (vars, bucket = true) => new Miniflare({
  modules: true, script: readFileSync('worker/rail-api.js', 'utf8'), compatibilityDate: '2026-08-01',
  d1Databases: ['DB'], d1Persist: path.join(dir, 'd1'), ...(bucket ? { r2Buckets: ['PHOTOS'], r2Persist: path.join(dir, 'r2') } : {}),
  bindings: { ...base, ...vars }, outboundService: github
});
let mf = make({});
const call = async (method, p, { token, body } = {}) => {
  const r = await mf.dispatchFetch('https://rail.test' + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { s: r.status, j: ct.includes('json') ? await r.json() : null, raw: ct.includes('json') ? null : Buffer.from(await r.arrayBuffer()) };
};
const jpg = (len, seed) => { const b = Buffer.alloc(len); let s = seed; for (let i = 0; i < len; i++) { s = (s * 16807) % 2147483647; b[i] = s & 255; } b[0] = 0xFF; b[1] = 0xD8; return b; };
const put = (token, p, b) => call('PUT', '/files/' + p, { token, body: { content: b.toString('base64') } });
const db = async () => mf.getD1Database('DB');
const bucket = async () => mf.getR2Bucket('PHOTOS');
const row = async (uid, p) => (await db()).prepare('SELECT length(bytes) AS len, size FROM photos WHERE uid = ?1 AND path = ?2').bind(uid, p).first();
const r2Has = async key => !!(await (await bucket()).head(key));
const night = t => mf.getWorker().then(w => w.scheduled({ scheduledTime: t, cron: '*/5 8-13 * * *' }));

let r = await call('GET', '/health');
ok(r.j.photos === 'r2', 'health says new photos go to R2');
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o1', email: 'owner@example.com', given_name: 'Sky' }) } });
const OT = r.j.token;
await call('POST', '/invites', { token: OT, body: { email: 'fran@example.com' } });
await call('POST', '/invites', { token: OT, body: { email: 'jo@example.com' } });
const FT = (await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'f1', email: 'fran@example.com', given_name: 'Fran' }) } })).j.token;
const JT = (await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'j1', email: 'jo@example.com', given_name: 'Jo' }) } })).j.token;
const F = (await (await db()).prepare("SELECT uid FROM users WHERE email = 'fran@example.com'").first()).uid;
const J = (await (await db()).prepare("SELECT uid FROM users WHERE email = 'jo@example.com'").first()).uid;

/* ---- photos from before R2: inline in D1, still read */
const old = [jpg(300000, 1), jpg(40000, 2), jpg(50000, 3)];
const D = await db();
await D.batch(old.map((b, i) => D.prepare('INSERT INTO photos (uid, path, bytes, size, at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(F, `photos/items/old${i}.jpg`, b, b.length, 1000 + i)));
r = await call('GET', '/files/photos/items/old0.jpg', { token: FT });
ok(r.s === 200 && r.raw.equals(old[0]), 'an old D1 photo still loads');

/* ---- new photos go to R2; D1 keeps an empty row */
const fresh = jpg(120000, 7);
r = await put(FT, 'photos/items/new.jpg', fresh);
ok(r.s === 200, 'upload accepted');
let rw = await row(F, 'photos/items/new.jpg');
ok(rw && rw.len === 0 && rw.size === fresh.length, 'D1 row has the size but no bytes');
ok(await r2Has(`${F}/photos/items/new.jpg`), 'bytes are in R2 under <uid>/<path>');
r = await call('GET', '/files/photos/items/new.jpg', { token: FT });
ok(r.s === 200 && r.raw.equals(fresh), 'the R2 photo loads, byte for byte');
r = await put(FT, 'photos/items/new.jpg', jpg(1000, 8));
ok(r.s === 422, 'a second upload to the same path is refused');
r = await call('GET', '/files/photos/items/new.jpg', { token: FT });
ok(r.raw.equals(fresh), '... and did not overwrite the R2 copy');
r = await call('GET', '/files/photos/items/new.jpg', { token: JT });
ok(r.s === 404, "someone else can't load it by path");
r = await call('GET', '/export', { token: FT });
ok(r.j.photos.includes('photos/items/new.jpg') && r.j.photos.includes('photos/items/old0.jpg'), 'export lists photos in both places');

/* ---- usage for the owner */
r = await call('GET', '/reports', { token: OT });
ok(r.j.usage.photo_store === 'r2' && r.j.usage.photo_mb_cap === 9 * 1024 && r.j.usage.photos_in_d1 === 3, 'usage: R2, 9 GB cap, 3 photos still in D1');

/* ---- avatars: in R2, the old one dropped when replaced or removed */
r = await call('PUT', '/profile/photo', { token: FT, body: { content: jpg(20000, 11).toString('base64') } });
const av1 = (await D.prepare("SELECT path FROM photos WHERE uid = ?1 AND path LIKE 'photos/profile/%'").bind(F).first()).path;
ok(r.s === 200 && await r2Has(`${F}/${av1}`), 'avatar stored in R2');
r = await call('GET', '/u/fran/avatar', { token: FT });
ok(r.s === 200 && r.raw.length === 20000, 'own avatar loads from R2');
await call('PUT', '/profile/photo', { token: FT, body: { content: jpg(21000, 12).toString('base64') } });
ok(!(await r2Has(`${F}/${av1}`)), 'replaced avatar is gone from R2');
const av2 = (await D.prepare("SELECT path FROM photos WHERE uid = ?1 AND path LIKE 'photos/profile/%'").bind(F).first()).path;
await call('DELETE', '/profile/photo', { token: FT });
ok(!(await r2Has(`${F}/${av2}`)), 'removed avatar is gone from R2');

/* ---- the move: nothing moves before the backup has it */
r = await call('POST', '/owner/photos/move', { token: FT });
ok(r.s === 403, 'only the owner can run a move step');
r = await call('POST', '/owner/photos/move', { token: OT });
ok(r.s === 200 && r.j.moved === 0 && r.j.left_in_d1 === 3, 'no backup yet: nothing moves');
// a backup record that doesn't match the bytes (e.g. a photo re-made since) must not let it move
await D.prepare("INSERT INTO backup_blobs (k, sha, at) VALUES (?1, 'deadbeef', 1)").bind(`p:${F}:photos/items/old2.jpg`).run();
r = await call('POST', '/owner/photos/move', { token: OT });
ok(r.j.moved === 0 && r.j.skipped === 1 && (await row(F, 'photos/items/old2.jpg')).len === 50000, 'a mismatched backup blocks the move');
await D.prepare('DELETE FROM backup_blobs').run();

/* ---- the night: backup first (reads R2 photos too), then the move */
for (let i = 0; i < 30; i++) {
  await night(new Date(Date.UTC(2026, 11, 5, 8, 0) + i * 300000));
  if ((await row(F, 'photos/items/old0.jpg')).len === 0 && (await row(F, 'photos/items/old2.jpg')).len === 0) break;
}
ok(blobs.has(gitSha(fresh)), 'the backup copied the R2 photo to GitHub');
for (let i = 0; i < 3; i++) {
  rw = await row(F, `photos/items/old${i}.jpg`);
  ok(rw.len === 0 && rw.size === old[i].length, `old${i} moved out of D1`);
  const o = await (await bucket()).get(`${F}/photos/items/old${i}.jpg`);
  ok(o && Buffer.from(await o.arrayBuffer()).equals(old[i]), `old${i} is in R2, byte for byte`);
  ok(blobs.has(gitSha(old[i])), `old${i} was in the backup before it moved`);
  r = await call('GET', `/files/photos/items/old${i}.jpg`, { token: FT });
  ok(r.raw.equals(old[i]), `old${i} still loads`);
}
r = await call('GET', '/reports', { token: OT });
ok(r.j.usage.photos_in_d1 === 0 && r.j.usage.photo_d1_mb === 0 && r.j.usage.photo_move && r.j.usage.photo_move.left_in_d1 === 0, 'usage shows the move finished');

/* ---- rollback, step 1: new photos back to D1, R2 photos copied back (R2 copies kept) */
await mf.dispose();
mf = make({ PHOTO_STORE: 'd1', PHOTO_MIGRATE: 'back' });
r = await call('GET', '/health');
ok(r.j.photos === 'd1', 'PHOTO_STORE=d1: health says D1');
const back = jpg(30000, 21);
r = await put(FT, 'photos/items/after.jpg', back);
ok(r.s === 200 && (await row(F, 'photos/items/after.jpg')).len === back.length, 'new photo goes to D1 again');
ok(!(await r2Has(`${F}/photos/items/after.jpg`)), '... and not to R2');
r = await call('GET', '/files/photos/items/new.jpg', { token: FT });
ok(r.raw.equals(fresh), 'R2 photos still load during the rollback');
for (let i = 0; i < 5; i++) await call('POST', '/owner/photos/move', { token: OT });
for (const [p, b] of [['photos/items/new.jpg', fresh], ...old.map((b, i) => [`photos/items/old${i}.jpg`, b])]) {
  ok((await row(F, p)).len === b.length, `${p} back in D1`);
  ok(await r2Has(`${F}/${p}`), `${p}'s R2 copy kept`);
}

/* ---- rollback, step 2: no bucket at all; every photo is still there */
await mf.dispose();
mf = make({}, false);
r = await call('GET', '/health');
ok(r.j.photos === 'd1', 'without the bucket: D1, as before');
for (const [p, b] of [['photos/items/new.jpg', fresh], ['photos/items/after.jpg', back], ...old.map((b, i) => [`photos/items/old${i}.jpg`, b])]) {
  r = await call('GET', '/files/' + p, { token: FT });
  ok(r.s === 200 && r.raw.equals(b), `${p} loads with no bucket bound`);
}

/* ---- back on R2: deleting an account clears its R2 objects, nobody else's */
await mf.dispose();
mf = make({});
await put(JT, 'photos/items/jo.jpg', jpg(10000, 31));
await put(FT, 'photos/items/new2.jpg', jpg(10000, 32));
const before = (await (await bucket()).list({ prefix: F + '/' })).objects.length;
ok(before >= 5, `Fran has ${before} R2 objects`);
r = await call('DELETE', '/me', { token: FT });
ok(r.s === 200, 'account deleted');
ok((await (await bucket()).list({ prefix: F + '/' })).objects.length === 0, "the account's R2 objects are gone");
ok(await r2Has(`${J}/photos/items/jo.jpg`), "someone else's R2 photo stays");
ok(!(await (await db()).prepare('SELECT 1 AS x FROM photos WHERE uid = ?1').bind(F).first()), "the account's photo rows are gone");

/* ---- the R2 cap */
await mf.dispose();
mf = make({ PHOTO_R2_GB: '0.0001' });   // about 105 KB
r = await put(JT, 'photos/items/big.jpg', jpg(200000, 41));
ok(r.s === 507 && /out of photo space/.test(r.j.error), 'over the R2 cap: refused with the usual message');
await mf.dispose();

console.log(`r2: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
