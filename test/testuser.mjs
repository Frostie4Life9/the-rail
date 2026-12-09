// The owner's test user (POST/DELETE /owner/testuser in worker/rail-api.js) on a local D1 + R2 with a fake GitHub.
// What must hold: the test account is a separate blank account; nothing it does reaches the owner's files (GitHub repo)
// or anyone else's; it doesn't count toward MAX_ACCOUNTS or photo space; it's not in People or the nightly backup;
// it can meet only the owner; "fresh" wipes it; DELETE removes it and its R2 photos.
// Run: node test/testuser.mjs   (needs miniflare@4)
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import { webcrypto as crypto } from 'node:crypto';

const CID = 'test-client.apps.googleusercontent.com';
const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64u = b => Buffer.from(b).toString('base64url');
async function gtoken(claims) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
  const p = b64u(JSON.stringify({ iss: 'https://accounts.google.com', aud: CID, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims }));
  const s = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(h + '.' + p));
  return h + '.' + p + '.' + b64u(s);
}
// fake GitHub: the owner's repo (contents API) and the git-data API the backup writes with
const repo = new Map([['wardrobe.json', { text: JSON.stringify({ items: [{ code: '6039', name: 'Rugby' }] }), sha: 'g0' }]]);
const trees = []; let gn = 0, ghWrites = [];
const mf = new Miniflare({
  modules: true, script: readFileSync('worker/rail-api.js', 'utf8'), compatibilityDate: '2026-08-01', d1Databases: ['DB'], r2Buckets: ['PHOTOS'],
  bindings: { GOOGLE_CLIENT_ID: CID, OWNER_EMAIL: 'owner@example.com', SECRET: 'test-secret', OWNER_REPO: 'Frostie4Life9/the-rail-data', GH_TOKEN: 'github_pat_good', MAX_ACCOUNTS: '2', __TEST_JWKS: [jwk] },
  outboundService: async req => {
    const u = new URL(req.url);
    if (u.pathname.includes('/contents/')) {
      const path = decodeURIComponent(u.pathname.split('/contents/')[1]);
      if (req.method === 'GET') { const f = repo.get(path); return f ? Response.json({ content: Buffer.from(f.text).toString('base64'), sha: f.sha }) : new Response('{}', { status: 404 }); }
      const b = await req.json(); ghWrites.push(path); const sha = 'g' + (++gn); repo.set(path, { text: Buffer.from(b.content, 'base64').toString(), sha });
      return Response.json({ content: { sha } });
    }
    const m = u.pathname.match(/\/git\/(.+)$/); if (!m) return new Response('{}', { status: 404 });
    const b = req.method === 'GET' ? null : await req.json();
    if (m[1] === 'trees') trees.push(b.tree);
    if (m[1].startsWith('refs/heads/')) return Response.json({});
    return Response.json({ sha: 'x' + (++gn) }, { status: 201 });
  }
});
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL', m); } };
const call = async (method, path, { token, body } = {}) => {
  const r = await mf.dispatchFetch('https://rail.test' + path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { s: r.status, j: ct.includes('json') ? await r.json() : null };
};
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64');
const dec = c => JSON.parse(Buffer.from(c, 'base64').toString());
const JPG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6]).toString('base64');

let r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o', email: 'owner@example.com', given_name: 'Sky' }) } });
const O = r.j.token;
ok(r.j.me.owner && r.j.me.storage === 'github', 'owner signs in, files through GitHub');
r = await call('POST', '/codes', { token: O, body: { label: 't', max: 10 } }); const code = r.j.code;
r = await call('POST', '/auth/google', { body: { code, credential: await gtoken({ sub: 'a', email: 'ana@example.com', given_name: 'Ana' }) } });
const A = r.j.token;
ok(!!A, 'a tester joins (2 of MAX_ACCOUNTS 2 with the owner)');

// only the owner can make one
r = await call('POST', '/owner/testuser', { token: A, body: {} });
ok(r.s === 403, 'a tester cannot make a test user');
r = await call('POST', '/owner/testuser', { body: {} });
ok(r.s === 401, 'nor can someone signed out');

r = await call('POST', '/owner/testuser', { token: O, body: { fresh: true } });
ok(r.s === 200 && r.j.me.test === true && r.j.me.owner === false && r.j.me.storage === 'account', 'owner gets a test account: not owner, files in D1');
ok(r.j.me.email.endsWith('@test.rail.invalid'), 'its email is not a real address');
const T = r.j.token;
r = await call('GET', '/me', { token: T });
ok(r.s === 200 && r.j.me.test && !r.j.me.owner, '/me says test');

// a blank closet; writes stay in D1, never the owner's repo
r = await call('GET', '/files/wardrobe.json', { token: T });
ok(r.s === 404, 'test closet starts empty (not the owner\'s)');
ghWrites = [];
r = await call('PUT', '/files/wardrobe.json', { token: T, body: { content: enc({ items: [{ code: '9001', name: 'Test tee' }] }) } });
ok(r.s === 200, 'test user saves a closet');
r = await call('PUT', '/files/photos/items/t1.jpg', { token: T, body: { content: JPG } });
ok(r.s === 200, 'test user saves a photo');
ok(ghWrites.length === 0 && JSON.parse(repo.get('wardrobe.json').text).items[0].name === 'Rugby', 'owner\'s GitHub files untouched');
r = await call('GET', '/files/wardrobe.json', { token: O });
ok(dec(r.j.content).items[0].name === 'Rugby', 'owner still reads his own closet');
const db = await mf.getD1Database('DB'), bucket = await mf.getR2Bucket('PHOTOS');
const tuid = (await db.prepare("SELECT uid FROM users WHERE email LIKE '%@test.rail.invalid'").first()).uid;
ok(!!(await bucket.get(tuid + '/photos/items/t1.jpg')), 'test photo is in R2 under the test uid');

// doesn't use up a tester seat, photo space, or show in People
r = await call('GET', '/codes', { token: O });
ok(r.j.usage.accounts === 2 && r.j.usage.photo_mb === 0, 'usage leaves the test account out: ' + JSON.stringify(r.j.usage.accounts));
r = await call('POST', '/auth/google', { body: { code, credential: await gtoken({ sub: 'b', email: 'ben@example.com', given_name: 'Ben' }) } });
ok(r.s === 503, 'MAX_ACCOUNTS counts real people only (full at 2)');
r = await call('GET', '/invites', { token: O });
ok(!r.j.users.some(u => u.email.includes('test.rail.invalid')), 'not in the People list');

// smaller photo limit for the test account
r = await call('GET', '/me', { token: T });
const n = 150;
await db.batch(Array.from({ length: n - 1 }, (_, i) => db.prepare('INSERT INTO photos (uid, path, bytes, size, at) VALUES (?1, ?2, zeroblob(0), 10, 1)').bind(tuid, `photos/items/f${i}.jpg`)));
r = await call('PUT', '/files/photos/items/t2.jpg', { token: T, body: { content: JPG } });
ok(r.s === 507, 'test photo cap is 150');
await db.prepare("DELETE FROM photos WHERE uid = ?1 AND path LIKE 'photos/items/f%'").bind(tuid).run();

// meets only the owner
const handleOf = async t => (await call('GET', '/profile', { token: t })).j.profile.handle;
const th = await handleOf(T), ah = await handleOf(A), oh = await handleOf(O);
r = await call('POST', '/friends/request', { token: T, body: { handle: ah } });
ok(r.s === 404, 'test user cannot find a tester');
r = await call('POST', '/friends/request', { token: A, body: { handle: th } });
ok(r.s === 404, 'a tester cannot find the test user');
r = await call('GET', '/u/' + th, { token: A });
ok(r.s === 404, 'test profile hidden from testers');
const tlink = (await call('GET', '/profile', { token: T })).j.link;
r = await call('POST', '/friends/request', { token: A, body: { link: tlink } });
ok(r.s === 404, 'a test friend link does nothing for a tester');
r = await call('POST', '/friends/request', { token: T, body: { handle: oh } });
ok(r.s === 200 && r.j.state === 'sent', 'test user can ask the owner');
r = await call('POST', '/friends/accept', { token: O, body: { handle: th } });
ok(r.s === 200 && r.j.state === 'friends', 'owner can accept his test user');
r = await call('POST', '/owner/testuser', { token: T, body: {} });
ok(r.s === 403, 'the test user cannot make test users');

// the backup leaves it out
await (await mf.getWorker()).scheduled({ scheduledTime: new Date('2026-12-05T13:00:00Z'), cron: '' });
const flat = JSON.stringify(trees);
ok(trees.length === 1, 'a backup was written');
ok(!flat.includes(tuid) && !flat.includes('test.rail.invalid'), 'nothing of the test account in the backup');
ok(flat.includes('ana@example.com'), 'testers are in the backup');

// same account again, unless fresh
r = await call('POST', '/owner/testuser', { token: O, body: {} });
const T2 = r.j.token;
r = await call('GET', '/files/wardrobe.json', { token: T2 });
ok(r.s === 200 && dec(r.j.content).items[0].name === 'Test tee', 'pick up where you left off keeps the test closet');
r = await call('POST', '/owner/testuser', { token: O, body: { fresh: true } });
const T3 = r.j.token;
r = await call('GET', '/files/wardrobe.json', { token: T3 });
ok(r.s === 404, 'fresh wipes the test closet');
r = await call('GET', '/friends', { token: T3 });
ok(r.j.friends.length === 0 && r.j.incoming.length === 0, 'fresh: no friends');
ok(!(await bucket.get(tuid + '/photos/items/t1.jpg')), 'fresh: R2 photos gone');
r = await call('GET', '/friends', { token: O });
ok(r.j.friends.length === 0, 'and the owner no longer has it as a friend');
ok((await db.prepare('SELECT COUNT(*) AS n FROM users WHERE uid = ?1').bind(tuid).first()).n === 1, 'same single test account row');

// delete
r = await call('DELETE', '/owner/testuser', { token: O });
ok(r.s === 200, 'owner deletes the test user');
r = await call('GET', '/me', { token: T3 });
ok(r.s === 401, 'its token stops working');
ok((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE email LIKE '%test.rail.invalid'").first()).n === 0, 'no test row left');
r = await call('GET', '/files/wardrobe.json', { token: O });
ok(dec(r.j.content).items[0].name === 'Rugby', 'owner closet still there after all of it');
r = await call('GET', '/me', { token: A });
ok(r.s === 200, 'tester untouched');

console.log(`testuser: ${pass} passed, ${fail} failed`);
await mf.dispose();
process.exit(fail ? 1 : 0);
