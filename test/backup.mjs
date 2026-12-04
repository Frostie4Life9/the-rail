// Nightly backup (backupStep in worker/rail-api.js) and restore (worker/restore.mjs), end to end on a local D1 with a
// fake GitHub git-data API: seed accounts, files and photos; run the cron until the night's snapshot is written; check
// a photo goes up only once ever; check the weekday branch; then restore the snapshot into an empty SQLite database
// and compare every row and every photo byte with the original.
// Run: node test/backup.mjs   (needs miniflare@4; Node 22+ for node:sqlite)
import { Miniflare } from 'miniflare';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL', m); } };

/* ---- a tiny GitHub git-data API: blobs, trees, commits, refs (git's real blob ids) */
const blobs = new Map(), trees = new Map(), commits = new Map(), refs = new Map(); let calls = [], n = 0;
const gitSha = buf => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
const mf = new Miniflare({
  modules: true, script: readFileSync('worker/rail-api.js', 'utf8'), compatibilityDate: '2026-08-01', d1Databases: ['DB'],
  bindings: { GOOGLE_CLIENT_ID: 'x', OWNER_EMAIL: 'owner@example.com', SECRET: 'test-secret', OWNER_REPO: 'Frostie4Life9/the-rail-data', GH_TOKEN: 'github_pat_good' },
  outboundService: async req => {
    const u = new URL(req.url), m = u.pathname.match(/^\/repos\/Frostie4Life9\/the-rail-data\/git\/(.+)$/);
    calls.push(req.method + ' ' + (m ? m[1].split('/')[0] : u.pathname));
    if (!m || !(req.headers.get('authorization') || '').includes('github_pat_good')) return new Response('{}', { status: 404 });
    const p = m[1], b = req.method === 'GET' ? null : await req.json();
    if (p === 'blobs') { const buf = Buffer.from(b.content, 'base64'), sha = gitSha(buf); blobs.set(sha, buf); return Response.json({ sha }, { status: 201 }); }
    if (p === 'trees') {
      const entries = b.tree.map(e => { if (e.content != null) { const buf = Buffer.from(e.content); const sha = gitSha(buf); blobs.set(sha, buf); return { path: e.path, sha }; }
        if (!blobs.has(e.sha)) throw new Error('tree refers to a missing blob ' + e.sha); return { path: e.path, sha: e.sha }; });
      const sha = 't' + (++n); trees.set(sha, entries); return Response.json({ sha }, { status: 201 });
    }
    if (p === 'commits') { const sha = 'c' + (++n); commits.set(sha, b); return Response.json({ sha }, { status: 201 }); }
    if (p === 'refs') { refs.set(b.ref.replace('refs/heads/', ''), b.sha); return Response.json({ ref: b.ref }, { status: 201 }); }
    if (p.startsWith('refs/heads/')) { const br = p.slice('refs/heads/'.length); if (!refs.has(br)) return new Response('{"message":"Reference does not exist"}', { status: 422 }); refs.set(br, b.sha); return Response.json({}); }
    return new Response('{}', { status: 404 });
  }
});
const w = await mf.getWorker(), db = await mf.getD1Database('DB');
await w.fetch('http://x/health');   // creates the tables

/* ---- seed: two accounts, files with JSON and quotes, 12 photos (one 700 KB), a code, a report */
const rnd = (len, seed) => { const b = Buffer.alloc(len); let s = seed; for (let i = 0; i < len; i++) { s = (s * 16807) % 2147483647; b[i] = s & 255; } b[0] = 0xFF; b[1] = 0xD8; return b; };
const T = 1764800000000;
await db.batch([
  db.prepare('INSERT INTO users VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind('u1', 'g1', 'a@example.com', "Sam O'Neil", T, T),
  db.prepare('INSERT INTO users VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind('u2', 'g2', 'b@example.com', 'Jo', T, T + 5),
  db.prepare('INSERT INTO codes VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind('ABCD-1234', 'therapist', 25, 2, T, 0),
  db.prepare('INSERT INTO joins VALUES (?1, ?2, ?3)').bind('u2', 'ABCD-1234', T),
  db.prepare('INSERT INTO invites VALUES (?1, ?2, ?3)').bind('c@example.com', T, null),
  db.prepare('INSERT INTO reports (uid, email, kind, text, ctx, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind('u1', 'a@example.com', 'idea', "Sort by colour, it's \"handy\"\nplease", '{"from":"Closet"}', T),
  db.prepare('INSERT INTO files VALUES (?1, ?2, ?3, ?4, ?5)').bind('u1', 'wardrobe.json', JSON.stringify({ items: [{ name: "Sam's \"best\" tee", colour: 'Navy' }] }, null, 1), 's1', T),
  db.prepare('INSERT INTO files VALUES (?1, ?2, ?3, ?4, ?5)').bind('u2', 'fit-log.json', '{"days":{}}', 's2', T),
  ...Array.from({ length: 12 }, (_, i) => { const b = rnd(i === 3 ? 700000 : 20000 + i * 1000, i + 1); return db.prepare('INSERT INTO photos VALUES (?1, ?2, ?3, ?4, ?5)').bind(i < 8 ? 'u1' : 'u2', `photos/items/p${i}.jpg`, b, b.length, T + i); }),
  db.prepare("INSERT INTO kv VALUES ('gh_token', 'sealed-secret', 1)"),
]);

/* ---- the cron: a few uploads per run, then the snapshot */
const night = new Date('2026-12-05T08:00:00Z');   // a Saturday, 1 AM in Utah
let runs = 0;
for (; runs < 20; runs++) {
  calls = [];
  await w.scheduled({ scheduledTime: new Date(night.getTime() + runs * 300000), cron: '*/5 8-13 * * *' });
  ok(calls.length <= 45, `run ${runs + 1}: ${calls.length} GitHub requests (free plan allows 50)`);
  if (refs.has('backup-sat')) break;
}
ok(refs.has('backup-sat'), `snapshot written to backup-sat after ${runs + 1} runs`);
ok(runs >= 2, 'the uploads were spread over several runs');
const blobCalls = () => calls.filter(c => c === 'POST blobs').length;
calls = []; await w.scheduled({ scheduledTime: new Date(night.getTime() + 3600000), cron: '' });
ok(calls.length === 0, 'once the night is done, later runs do nothing');

// the next night: one new photo, one changed file; only those go up again
await db.batch([
  db.prepare('INSERT INTO photos VALUES (?1, ?2, ?3, ?4, ?5)').bind('u2', 'photos/items/new.jpg', rnd(5000, 99), 5000, T + 99),
  db.prepare("UPDATE files SET body = ?1, sha = 's3' WHERE uid = 'u2'").bind('{"days":{"2026-12-05":{}}}'),
]);
calls = []; await w.scheduled({ scheduledTime: new Date('2026-12-06T08:00:00Z'), cron: '' });
let up = blobCalls();
for (let i = 0; i < 5 && !refs.has('backup-sun'); i++) { await w.scheduled({ scheduledTime: new Date(Date.parse('2026-12-06T08:05:00Z') + i * 300000), cron: '' }); up += blobCalls(); }
ok(refs.has('backup-sun') && refs.has('backup-sat'), 'Sunday gets its own branch and Saturday is kept');
ok(up === 2, `next night uploads only what changed (${up} blobs)`);
const c = commits.get(refs.get('backup-sun'));
ok(c && Array.isArray(c.parents) && c.parents.length === 0, 'each snapshot has no history (deleted data leaves within a week)');

// the owner's usage shows the last backup
const last = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'backup_last'").first()).v);
ok(last.branch === 'backup-sun' && last.photos === 13 && last.accounts === 2 && last.waiting === 0, 'last backup recorded: ' + JSON.stringify(last));

/* ---- restore Sunday's snapshot into an empty SQLite and compare */
const dir = mkdtempSync(path.join(os.tmpdir(), 'rail-backup-'));
for (const e of trees.get(c.tree)) { const f = path.join(dir, e.path); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, blobs.get(e.sha)); }
ok(!trees.get(c.tree).some(e => e.path.startsWith('db/kv')) && !readFileSync(path.join(dir, 'db/users.json'), 'utf8').includes('sealed-secret'), 'the sealed GitHub token is not in the backup');
const sqlDir = path.join(dir, 'sql');
execFileSync('node', ['worker/restore.mjs', dir, sqlDir], { stdio: 'pipe' });
const lite = new DatabaseSync(':memory:');
for (const f of readdirSync(sqlDir).sort()) lite.exec(readFileSync(path.join(sqlDir, f), 'utf8'));
for (const [t, key] of [['users', 'uid'], ['invites', 'email'], ['codes', 'code'], ['joins', 'uid'], ['reports', 'id'], ['files', 'uid, path']]) {
  const a = (await db.prepare(`SELECT * FROM ${t} ORDER BY ${key}`).all()).results, b = lite.prepare(`SELECT * FROM ${t} ORDER BY ${key}`).all();
  ok(JSON.stringify(a) === JSON.stringify(b.map(r => ({ ...r }))), `restored ${t} match (${a.length} rows)`);
}
const pa = (await db.prepare('SELECT uid, path, size, at, hex(bytes) h FROM photos ORDER BY uid, path').all()).results;
const pb = lite.prepare('SELECT uid, path, size, at, hex(bytes) h FROM photos ORDER BY uid, path').all();
ok(pa.length === 13 && JSON.stringify(pa) === JSON.stringify(pb.map(r => ({ ...r }))), `restored photos match byte for byte (${pb.length})`);

await mf.dispose();
console.log(`backup: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
