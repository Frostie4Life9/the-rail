// Tests for worker/rail-api.js on a local D1 (Miniflare). Signs its own "Google" tokens with a test key.
// Run: node test/worker.mjs   (needs wrangler/miniflare installed; NODE_PATH or a local node_modules)
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import { webcrypto as crypto } from 'node:crypto';

const CID = 'test-client.apps.googleusercontent.com';
const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64u = b => Buffer.from(b).toString('base64url');
async function gtoken(claims, { key = kp.privateKey, aud = CID } = {}) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
  const p = b64u(JSON.stringify({ iss: 'https://accounts.google.com', aud, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims }));
  const s = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(h + '.' + p));
  return h + '.' + p + '.' + b64u(s);
}

const mf = new Miniflare({
  modules: true, scriptPath: 'worker/rail-api.js', script: readFileSync('worker/rail-api.js', 'utf8'),
  compatibilityDate: '2026-08-01', d1Databases: ['DB'],
  bindings: { GOOGLE_CLIENT_ID: CID, OWNER_EMAIL: 'owner@example.com', SECRET: 'test-secret', ALLOW_ORIGINS: 'https://frostie4life9.github.io', OWNER_REPO: 'Frostie4Life9/the-rail-data', __TEST_JWKS: [jwk] },
  // a fake GitHub contents API for the owner's repo; only 'github_pat_good...' can read it
  outboundService: async req => {
    const u = new URL(req.url), auth = req.headers.get('authorization') || '';
    ghCalls.push(req.method + ' ' + u.pathname);
    if (u.hostname !== 'api.github.com') return new Response('no', { status: 599 });
    if (!auth.includes('github_pat_good')) return new Response('{"message":"Bad credentials"}', { status: 401 });
    const path = decodeURIComponent(u.pathname.split('/contents/')[1] || '');
    if (req.method === 'GET') { const f = ghRepo.get(path); return f ? Response.json({ content: Buffer.from(f.text).toString('base64'), sha: f.sha }) : new Response('{}', { status: 404 }); }
    const b = await req.json(), cur = ghRepo.get(path);
    if (cur && b.sha !== cur.sha) return new Response('{}', { status: 409 });
    const sha = 'g' + (++ghN); ghRepo.set(path, { text: Buffer.from(b.content, 'base64').toString(), sha });
    return Response.json({ content: { sha } });
  }
});

let pass = 0, fail = 0;
const ghCalls = [], ghRepo = new Map([['wardrobe.json', { text: JSON.stringify({ items: [{ code: '6039', name: 'Rugby' }] }), sha: 'g0' }]]); let ghN = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL', m); } };
const call = async (method, path, { token, body, origin } = {}) => {
  const r = await mf.dispatchFetch('https://rail.test' + path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...(origin ? { origin } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { s: r.status, h: r.headers, j: ct.includes('json') ? await r.json() : null, raw: ct.includes('json') ? null : new Uint8Array(await r.arrayBuffer()) };
};
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64');
const dec = c => JSON.parse(Buffer.from(c, 'base64').toString());

// health + cors
let r = await call('GET', '/health', { origin: 'https://frostie4life9.github.io' });
ok(r.s === 200 && r.j.ok && r.j.signin, 'health');
ok(r.h.get('access-control-allow-origin') === 'https://frostie4life9.github.io', 'cors for the app');
r = await call('GET', '/health', { origin: 'https://evil.example' });
ok(!r.h.get('access-control-allow-origin'), 'no cors for others');

// sign-in rules
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'f1', email: 'friend@example.com', given_name: 'Fran' }) } });
ok(r.s === 403 && r.j.error === 'not invited', 'uninvited friend refused');
const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o1', email: 'owner@example.com' }, { key: other.privateKey }) } });
ok(r.s === 401, 'forged signature refused');
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o1', email: 'owner@example.com' }, { aud: 'someone-else' }) } });
ok(r.s === 401, 'wrong audience refused');
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o1', email: 'owner@example.com', exp: 1 }) } });
ok(r.s === 401, 'expired refused');
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o1', email: 'Owner@Example.com', given_name: 'Sky' }) } });
ok(r.s === 200 && r.j.me.owner && r.j.me.storage === 'account', 'owner signs in (case-insensitive email)');
const OT = r.j.token;

// the owner's phone hands over its GitHub token
r = await call('POST', '/owner/github', { token: OT, body: { token: 'nope' } });
ok(r.s === 400, 'junk token refused');
r = await call('POST', '/owner/github', { token: OT, body: { token: 'github_pat_bad_0123456789abcdefghij' } });
ok(r.s === 400 && /rejected/.test(r.j.error), 'token GitHub rejects is refused');
r = await call('POST', '/owner/github', { token: OT, body: { token: 'github_pat_good_0123456789abcdefghij' } });
ok(r.s === 200 && r.j.me.storage === 'github', 'good token kept; owner now on his repo');
r = await call('GET', '/health');
ok(r.j.owner_repo === true, 'health shows the owner repo is connected');
const dbRow = await (await mf.getD1Database('DB')).prepare("SELECT v FROM kv WHERE k='gh_token'").first();
ok(dbRow && !dbRow.v.includes('github_pat'), 'token is stored encrypted, not in plain text');
r = await call('GET', '/files/wardrobe.json', { token: OT });
ok(r.s === 200 && dec(r.j.content).items[0].name === 'Rugby' && r.j.sha === 'g0', "owner reads his GitHub repo through the Worker");
r = await call('PUT', '/files/wardrobe.json', { token: OT, body: { content: enc({ items: [] }), sha: 'stale' } });
ok(r.s === 409, 'stale write to GitHub reported as a conflict');
r = await call('PUT', '/files/wardrobe.json', { token: OT, body: { content: enc({ items: [{ code: '6039', name: 'Rugby' }, { code: '9001', name: 'New' }] }), sha: 'g0' } });
ok(r.s === 200 && JSON.parse(ghRepo.get('wardrobe.json').text).items.length === 2, 'owner write lands in GitHub');
r = await call('GET', '/me', { token: OT });
ok(r.j.me.storage === 'github', 'me says github storage');

// invites
r = await call('POST', '/invites', { token: OT, body: { email: 'Friend@Example.com' } });
ok(r.s === 200 && r.j.email === 'friend@example.com', 'owner invites');
r = await call('POST', '/invites', { token: OT, body: { email: 'nope' } });
ok(r.s === 400, 'bad email refused');
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'f1', email: 'friend@example.com', given_name: 'Fran' }) } });
ok(r.s === 200 && !r.j.me.owner && r.j.me.name === 'Fran', 'invited friend signs in');
const FT = r.j.token;
r = await call('POST', '/invites', { token: FT, body: { email: 'x@example.com' } });
ok(r.s === 403, 'friend cannot invite');
r = await call('POST', '/owner/github', { token: FT, body: { token: 'github_pat_good_0123456789abcdefghij' } });
ok(r.s === 403, 'friend cannot hand over a GitHub token');
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'f1', email: 'friend@example.com' }) } });
ok(r.j.me.storage === 'account', "friend's storage stays in the account, not the owner's repo");
r = await call('GET', '/invites', { token: OT });
ok(r.s === 200 && r.j.invites[0].used && r.j.users.length === 2, 'invite marked used, users listed');

// tokens
r = await call('GET', '/me', { token: FT.slice(0, -1) + (FT.endsWith('0') ? '1' : '0') });
ok(r.s === 401, 'tampered token refused');
r = await call('GET', '/me', { token: FT });
ok(r.s === 200 && r.j.token && r.j.me.email === 'friend@example.com', 'me + refreshed token');

// files: separate per person, versioned
r = await call('GET', '/files/wardrobe.json', { token: FT });
ok(r.s === 404, 'new person has no wardrobe yet');
r = await call('PUT', '/files/wardrobe.json', { token: FT, body: { content: enc({ next_code: 9001, items: [{ code: '9001', name: 'Tee' }] }) } });
ok(r.s === 200 && r.j.sha, 'first write');
const sha1 = r.j.sha;
r = await call('PUT', '/files/wardrobe.json', { token: FT, body: { content: enc({ items: [] }) } });
ok(r.s === 409, 'write without sha over an existing file refused');
r = await call('PUT', '/files/wardrobe.json', { token: FT, body: { content: enc({ items: [1] }), sha: 'stale' } });
ok(r.s === 409, 'stale sha refused');
r = await call('PUT', '/files/wardrobe.json', { token: FT, body: { content: enc({ next_code: 9002, items: [{ code: '9001', name: 'Tee' }, { code: '9002', name: 'Hoodie' }] }), sha: sha1 } });
ok(r.s === 200 && r.j.sha !== sha1, 'write with current sha');
r = await call('GET', '/files/wardrobe.json', { token: FT });
ok(r.s === 200 && dec(r.j.content).items.length === 2, 'read back');
r = await call('GET', '/files/wardrobe.json', { token: OT });
ok(r.s === 200 && dec(r.j.content).items.length === 2 && dec(r.j.content).items[0].name === 'Rugby', "owner sees his own repo, not the friend's wardrobe");
r = await call('PUT', '/files/secrets.json', { token: FT, body: { content: enc({}) } });
ok(r.s === 404, 'unknown file refused');
r = await call('PUT', '/files/fit-log.json', { token: FT, body: { content: Buffer.from('not json').toString('base64') } });
ok(r.s === 400, 'non-JSON refused');

// photos
const jpg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 0xFF, 0xD9]);
r = await call('PUT', '/files/photos/items/2026-11-24_abc.jpg', { token: FT, body: { content: Buffer.from(jpg).toString('base64') } });
ok(r.s === 200, 'photo upload');
r = await call('PUT', '/files/photos/items/2026-11-24_abc.jpg', { token: FT, body: { content: Buffer.from(jpg).toString('base64') } });
ok(r.s === 422, 'second upload of same photo = 422 (app treats as done)');
r = await call('GET', '/files/photos/items/2026-11-24_abc.jpg', { token: FT });
ok(r.s === 200 && r.raw && r.raw.length === jpg.length && r.h.get('content-type') === 'image/jpeg', 'photo read back');
r = await call('GET', '/files/photos/items/2026-11-24_abc.jpg', { token: OT });
ok(r.s === 404, "owner can't see friend's photo");
r = await call('PUT', '/files/photos/items/x.jpg', { token: FT, body: { content: Buffer.from('<svg/>').toString('base64') } });
ok(r.s === 400, 'non-JPEG refused');
// cut-outs: PNG / WebP with transparency, made on the phone
const png = Buffer.from('89504E470D0A1A0A0000000D49484452', 'hex');
r = await call('PUT', '/files/photos/items/2026-11-24_abc.cut.png', { token: FT, body: { content: png.toString('base64') } });
ok(r.s === 200, 'cut-out PNG upload');
r = await call('GET', '/files/photos/items/2026-11-24_abc.cut.png', { token: FT });
ok(r.s === 200 && r.h.get('content-type') === 'image/png', 'cut-out PNG read back as image/png');
r = await call('PUT', '/files/photos/items/fake.png', { token: FT, body: { content: Buffer.from(jpg).toString('base64') } });
ok(r.s === 400, 'JPEG bytes named .png refused');
r = await call('PUT', '/files/photos/items/x.webp', { token: FT, body: { content: Buffer.from('RIFF\0\0\0\0WEBPVP8 ').toString('base64') } });
ok(r.s === 200, 'cut-out WebP upload');
r = await call('PUT', '/files/photos/../wardrobe.jpg', { token: FT, body: { content: Buffer.from(jpg).toString('base64') } });
ok(r.s === 404, 'path trick refused');

// export + delete
r = await call('GET', '/export', { token: FT });
ok(r.s === 200 && r.j.files['wardrobe.json'].items.length === 2 && r.j.photos.length === 3, 'export');
r = await call('DELETE', '/me', { token: FT });
ok(r.s === 200, 'delete account');
r = await call('GET', '/me', { token: FT });
ok(r.s === 401, 'deleted account token dead');
r = await call('GET', '/invites', { token: OT });
ok(r.j.users.length === 1, 'deleted user gone from list');
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'f1', email: 'friend@example.com' }) } });
ok(r.s === 200, 'still-invited friend can come back fresh');
r = await call('GET', '/files/wardrobe.json', { token: r.j.token });
ok(r.s === 404, '...with an empty closet');
r = await call('DELETE', '/invites?email=friend@example.com', { token: OT });
ok(r.s === 200, 'invite removed');

// invite codes
r = await call('POST', '/codes', { token: OT, body: { label: 'Therapist', max: 2 } });
ok(r.s === 200 && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(r.j.code) && r.j.max === 2, 'owner makes a code');
const CODE = r.j.code;
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 's1', email: 'stranger1@example.com', given_name: 'Sam' }) } });
ok(r.s === 403 && r.j.error === 'not invited', 'stranger without a code refused');
r = await call('POST', '/auth/google', { body: { code: 'ZZZZ-ZZZZ', credential: await gtoken({ sub: 's1', email: 'stranger1@example.com' }) } });
ok(r.s === 403 && r.j.error === 'bad code', 'wrong code refused');
r = await call('POST', '/auth/google', { body: { code: CODE.toLowerCase().replace('-', ' '), credential: await gtoken({ sub: 's1', email: 'stranger1@example.com', given_name: 'Sam' }) } });
ok(r.s === 200 && r.j.me.name === 'Sam' && r.j.me.storage === 'account', 'stranger signs up with a code (case and dash forgiving)');
const ST = r.j.token;
r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 's1', email: 'stranger1@example.com' }) } });
ok(r.s === 200, 'code user signs back in without the code');
r = await call('POST', '/auth/google', { body: { code: CODE, credential: await gtoken({ sub: 's2', email: 'stranger2@example.com' }) } });
ok(r.s === 200, 'second use of a 2-use code');
r = await call('POST', '/auth/google', { body: { code: CODE, credential: await gtoken({ sub: 's3', email: 'stranger3@example.com' }) } });
ok(r.s === 403 && r.j.error === 'code used up', 'code used up after max');
r = await call('GET', '/codes', { token: OT });
ok(r.s === 200 && r.j.codes[0].used === 2 && r.j.usage.accounts >= 3, 'codes list shows uses and usage');
r = await call('GET', '/invites', { token: OT });
ok(r.j.users.some(u => u.email === 'stranger1@example.com' && u.code === CODE), 'people list shows which code they used');
r = await call('POST', '/codes', { token: OT, body: {} });
const C2 = r.j.code;
ok(r.j.max === 25 && r.j.label === 'Invite code', 'code defaults');
r = await call('PATCH', '/codes', { token: OT, body: { code: C2, off: true } });
ok(r.s === 200, 'code turned off');
r = await call('POST', '/auth/google', { body: { code: C2, credential: await gtoken({ sub: 's4', email: 'stranger4@example.com' }) } });
ok(r.s === 403 && r.j.error === 'bad code', 'turned-off code refused');
r = await call('PATCH', '/codes', { token: OT, body: { code: C2, off: false } });
r = await call('POST', '/auth/google', { body: { code: C2, credential: await gtoken({ sub: 's4', email: 'stranger4@example.com' }) } });
ok(r.s === 200, 'turned back on works');

// reports
r = await call('POST', '/report', { token: ST, body: { kind: 'report', text: 'The camera is black', ctx: { v: '2026.12.02-a', dev: 'iOS Safari' } } });
ok(r.s === 200, 'problem report sent');
r = await call('POST', '/report', { token: ST, body: { kind: 'error', text: 'TypeError: x is undefined', ctx: {} } });
ok(r.s === 200, 'error report sent');
r = await call('POST', '/report', { token: ST, body: { text: '   ' } });
ok(r.s === 400, 'empty report refused');
r = await call('POST', '/report', { body: { text: 'hi' } });
ok(r.s === 401, 'report needs sign-in');
r = await call('GET', '/reports', { token: ST });
ok(r.s === 403, 'only owner reads reports');
r = await call('GET', '/reports', { token: OT });
ok(r.s === 200 && r.j.reports.length === 2 && r.j.reports[1].ctx.dev === 'iOS Safari' && r.j.reports[1].email === 'stranger1@example.com', 'owner reads reports with context');
r = await call('DELETE', '/reports?id=' + r.j.reports[0].id, { token: OT });
r = await call('GET', '/reports', { token: OT });
ok(r.j.reports.length === 1, 'one report cleared');
r = await call('POST', '/report', { token: ST, body: { kind: 'idea', text: 'Let me tag pieces by season', ctx: { from: 'Closet' } } });
ok(r.s === 200, 'idea sent');
r = await call('GET', '/reports', { token: OT });
ok(r.j.reports[0].kind === 'idea' && r.j.reports[0].ctx.from === 'Closet', 'idea kept as an idea, with the screen it came from');

// check this build: owner-only answers, one row per build+item, an older answer never overwrites a newer one
r = await call('POST', '/owner/checks', { token: ST, body: { build: '2026.12.13-a', item: 'gear-dot', answer: 'works' } });
ok(r.s === 403, 'a tester cannot answer checks');
r = await call('GET', '/owner/checks', { token: ST });
ok(r.s === 403, 'a tester cannot read checks');
r = await call('POST', '/owner/testuser', { token: OT, body: {} });
r = await call('GET', '/owner/checks', { token: r.j.token });
ok(r.s === 403, 'the test user cannot read checks');
r = await call('POST', '/owner/checks', { token: OT, body: { build: '2026.12.13-a', item: 'gear-dot', answer: 'maybe' } });
ok(r.s === 400, 'unknown answer refused');
r = await call('POST', '/owner/checks', { token: OT, body: { build: 'latest', item: 'gear-dot', answer: 'works' } });
ok(r.s === 400, 'bad build id refused');
const T0 = Date.now() - 60000;
r = await call('POST', '/owner/checks', { token: OT, body: { build: '2026.12.13-a', item: 'answers', answer: 'broken', note: 'Note did not save', at: T0 + 2000 } });
ok(r.s === 200, 'owner marks one broken');
r = await call('POST', '/owner/checks', { token: OT, body: { build: '2026.12.13-a', item: 'answers', answer: 'works', at: T0 } });
r = await call('POST', '/owner/checks', { token: OT, body: { build: '2026.12.13-a', item: 'gear-dot', answer: 'works', note: 'ignored', at: T0 + 1000 } });
r = await call('GET', '/owner/checks', { token: OT });
const ck = Object.fromEntries((r.j.checks || []).map(c => [c.item, c]));
ok(r.s === 200 && r.j.checks.length === 2 && ck.answers.answer === 'broken' && ck.answers.note === 'Note did not save', 'late older answer does not overwrite a newer one');
ok(ck['gear-dot'].answer === 'works' && ck['gear-dot'].note === '', 'works keeps no note');
r = await call('POST', '/owner/checks', { token: OT, body: { build: '2026.12.13-a', item: 'answers', answer: 'works', at: T0 + 3000 } });
r = await call('GET', '/owner/checks', { token: OT });
ok(r.j.checks.find(c => c.item === 'answers').answer === 'works', 'a newer answer replaces Broken');
r = await call('POST', '/report', { token: ST, body: { kind: 'bogus', text: 'x' } });
r = await call('GET', '/reports', { token: OT });
ok(r.j.reports[0].kind === 'report', 'unknown kinds are stored as problems');
for (let i = 0; i < 9; i++) await call('POST', '/report', { token: ST, body: { text: 'spam ' + i } });
r = await call('POST', '/report', { token: ST, body: { text: 'one more' } });
ok(r.s === 429, 'reports are rate limited');

// photo storage caps
const big = new Uint8Array(1100 * 1024); big[0] = 0xFF; big[1] = 0xD8;
r = await call('PUT', '/files/photos/items/big.jpg', { token: ST, body: { content: Buffer.from(big).toString('base64') } });
ok(r.s === 200, 'large photo under the per-photo cap');

// account cap
const mf2 = new Miniflare({ modules: true, script: readFileSync('worker/rail-api.js', 'utf8'), compatibilityDate: '2026-08-01', d1Databases: ['DB'],
  bindings: { GOOGLE_CLIENT_ID: CID, OWNER_EMAIL: 'owner@example.com', SECRET: 's', MAX_ACCOUNTS: '1', PHOTO_MB_TOTAL: '1', __TEST_JWKS: [jwk] } });
const call2 = async (m, path, { token, body } = {}) => { const x = await mf2.dispatchFetch('https://rail.test' + path, { method: m, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { s: x.status, j: await x.json() }; };
r = await call2('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o1', email: 'owner@example.com' }) } });
const O2 = r.j.token;
r = await call2('POST', '/codes', { token: O2, body: { max: 5 } });
const C3 = r.j.code;
r = await call2('POST', '/auth/google', { body: { code: C3, credential: await gtoken({ sub: 'z1', email: 'z1@example.com' }) } });
ok(r.s === 503 && r.j.error === 'full', 'sign-ups stop at MAX_ACCOUNTS');
r = await call2('PUT', '/files/photos/items/a.jpg', { token: O2, body: { content: Buffer.from(big).toString('base64') } });
ok(r.s === 507 && /photo space/.test(r.j.error), 'photos stop at PHOTO_MB_TOTAL');
await mf2.dispose();

// a switch of Google client: GOOGLE_CLIENT_ID is a list; any listed client signs in, others don't
const mf3 = new Miniflare({ modules: true, script: readFileSync('worker/rail-api.js', 'utf8'), compatibilityDate: '2026-08-01', d1Databases: ['DB'],
  bindings: { GOOGLE_CLIENT_ID: 'new-client.apps.googleusercontent.com, ' + CID, OWNER_EMAIL: 'owner@example.com', SECRET: 's', __TEST_JWKS: [jwk] } });
const sign3 = async aud => (await mf3.dispatchFetch('https://rail.test/auth/google', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential: await gtoken({ sub: 'o1', email: 'owner@example.com' }, { aud }) }) })).status;
ok(await sign3('new-client.apps.googleusercontent.com') === 200, 'new Google client signs in');
ok(await sign3(CID) === 200, 'old Google client still signs in during the switch');
ok(await sign3('someone-else.apps.googleusercontent.com') === 401, 'unlisted Google client refused');
await mf3.dispose();

// full-page sign-in hand-off (iPhone home-screen app): park a Google token under a state, claim it once
const HST = 'a'.repeat(48);
r = await call('POST', '/auth/handoff', { body: { k: 'short', credential: await gtoken({ sub: 'h1', email: 'h@example.com' }) } });
ok(r.s === 400, 'hand-off: a short state is refused');
r = await call('POST', '/auth/handoff', { body: { k: HST, credential: await gtoken({ sub: 'h1', email: 'h@example.com' }, { aud: 'someone-else' }) } });
ok(r.s === 401, 'hand-off: a token for another app is refused');
r = await call('POST', '/auth/handoff/claim', { body: { k: HST } });
ok(r.s === 404, 'hand-off: nothing to claim yet');
const HT = await gtoken({ sub: 'h1', email: 'h@example.com' });
r = await call('POST', '/auth/handoff', { body: { k: HST, credential: HT } });
ok(r.s === 200, 'hand-off: a real token is parked');
r = await call('POST', '/auth/handoff', { body: { k: HST, credential: await gtoken({ sub: 'evil', email: 'evil@example.com' }) } });
const hrow = await (await mf.getD1Database('DB')).prepare('SELECT k, cred FROM handoffs').all();
ok(hrow.results.length === 1 && !hrow.results[0].k.includes('aaaa'), 'hand-off: first token wins, key stored hashed');
r = await call('POST', '/auth/handoff/claim', { body: { k: 'b'.repeat(48) } });
ok(r.s === 404, 'hand-off: another state gets nothing');
r = await call('POST', '/auth/handoff/claim', { body: { k: HST } });
ok(r.s === 200 && r.j.credential === HT, 'hand-off: claimed with the right state');
r = await call('POST', '/auth/handoff/claim', { body: { k: HST } });
ok(r.s === 404, 'hand-off: single use');
await (await mf.getD1Database('DB')).prepare('INSERT INTO handoffs (k, cred, exp) VALUES (?1, ?2, ?3)').bind(
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('handoff:' + 'c'.repeat(48))))].map(b => b.toString(16).padStart(2, '0')).join(''), HT, Date.now() - 1).run();
r = await call('POST', '/auth/handoff/claim', { body: { k: 'c'.repeat(48) } });
ok(r.s === 404, 'hand-off: expired token not handed out');

r = await call('DELETE', '/owner/github', { token: OT });
r = await call('GET', '/me', { token: OT });
ok(r.j.me.storage === 'account', 'owner can disconnect the repo');
await mf.dispose();
console.log(`worker: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
