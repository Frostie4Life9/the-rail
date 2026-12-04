// Profiles and friends on the Worker (worker/rail-api.js, local D1 via Miniflare): who can see what.
// The rule under test: a profile, its shared fits and its photos exist only for that person and their accepted friends.
// Run: node test/social.mjs   (needs miniflare@4)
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
const mf = new Miniflare({ modules: true, script: readFileSync('worker/rail-api.js', 'utf8'), compatibilityDate: '2026-08-01', d1Databases: ['DB'],
  bindings: { GOOGLE_CLIENT_ID: CID, OWNER_EMAIL: 'owner@example.com', SECRET: 'test-secret', __TEST_JWKS: [jwk] } });
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL', m); } };
const call = async (method, path, { token, body } = {}) => {
  const r = await mf.dispatchFetch('https://rail.test' + path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { s: r.status, j: ct.includes('json') ? await r.json() : null, raw: ct.includes('json') ? null : new Uint8Array(await r.arrayBuffer()), ct };
};
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64');
const JPG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6]).toString('base64');

// owner signs in, makes a code; four people join with it
let r = await call('POST', '/auth/google', { body: { credential: await gtoken({ sub: 'o', email: 'owner@example.com', given_name: 'Sky', picture: 'https://lh3.googleusercontent.com/a/sky-photo=s96-c' }) } });
const O = r.j.token;
r = await call('POST', '/codes', { token: O, body: { label: 'test', max: 10 } }); const code = r.j.code;
const join = async (sub, email, given_name, picture) => (await call('POST', '/auth/google', { body: { code, credential: await gtoken({ sub, email, given_name, ...(picture ? { picture } : {}) }) } })).j.token;
const A = await join('a', 'ana@example.com', 'Ana', 'https://lh3.googleusercontent.com/a/ana=s96-c');
const B = await join('b', 'ben@example.com', 'Ben');
const C = await join('c', 'cat@example.com', 'Cat');
const D = await join('d', 'dee@example.com', 'Ana');                     // same first name as Ana: gets another handle
ok(A && B && C && D, 'four people join');

// profiles are made at sign-in from Google
r = await call('GET', '/profile', { token: A });
ok(r.s === 200 && r.j.profile.handle === 'ana' && r.j.profile.name === 'Ana' && r.j.profile.gpic.includes('googleusercontent') && r.j.link.length === 10, 'Ana has a profile from Google');
ok(!JSON.stringify(r.j).includes('@example.com'), 'no email in a profile');
const linkA = r.j.link;
r = await call('GET', '/profile', { token: D });
ok(/^ana\d+$/.test(r.j.profile.handle), 'a second Ana gets ana + digits: ' + r.j.profile.handle);
r = await call('GET', '/profile', { token: B });
ok(r.j.profile.handle === 'ben' && !r.j.profile.gpic && r.j.profile.pic === 'google', 'no Google picture: none shown');
r = await call('GET', '/profile');
ok(r.s === 401, 'profile needs sign-in');

// editing
r = await call('PUT', '/profile', { token: A, body: { handle: '@Ana.Styles', bio: 'thrifted denim, <b>earth</b> tones', styles: ['casual', 'smart', 'nope'],
  palette: [{ h: '#112233', w: 40, n: 'Navy' }, { h: 'red', w: 5 }, { h: '#ABCDEF', w: 900, n: 'Light blue' }],
  fav: { name: 'Rugby', colour: 'Navy', hex: '#112233', slot: 'top', photo: 'photos/items/9001.cut.webp', code: '9001', worn: 12 } } });
ok(r.s === 200 && r.j.profile.handle === 'ana.styles', 'handle change, lowercase, @ dropped');
ok(!r.j.profile.bio.includes('<'), 'bio has no markup');
ok(JSON.stringify(r.j.profile.styles) === '["casual","smart"]', 'only real styles kept');
ok(r.j.profile.palette.length === 2 && r.j.profile.palette[1].w === 100 && r.j.profile.palette[1].h === '#abcdef', 'palette cleaned and capped');
ok(r.j.profile.fav.name === 'Rugby' && !('code' in r.j.profile.fav) && !('worn' in r.j.profile.fav), 'favourite keeps only what friends see');
r = await call('PUT', '/profile', { token: B, body: { handle: 'ana.styles' } });
ok(r.s === 409 && r.j.error === 'taken', 'handle taken');
r = await call('PUT', '/profile', { token: B, body: { handle: 'ANA.STYLES' } });
ok(r.s === 409, 'handle taken regardless of case');
r = await call('PUT', '/profile', { token: B, body: { handle: 'admin' } });
ok(r.s === 409, 'reserved handle');
r = await call('PUT', '/profile', { token: B, body: { handle: '9lives' } });
ok(r.s === 400, 'handle must start with a letter');
r = await call('PUT', '/profile', { token: B, body: { handle: 'x' } });
ok(r.s === 400, 'handle too short');
r = await call('PUT', '/profile', { token: B, body: { name: '   ' } });
ok(r.s === 400, 'empty name refused');
r = await call('PUT', '/profile', { token: B, body: { fav: { name: 'x', photo: 'photos/worn/../../secret.jpg' } } });
ok(r.s === 200 && !r.j.profile.fav.photo, 'odd photo path dropped from a favourite');
r = await call('PUT', '/profile', { token: B, body: { pic: 'own' } });
ok(r.s === 400, "can't pick own photo before uploading one");

// nobody but friends can see a profile
for (const [t, who] of [[B, 'Ben'], [C, 'Cat'], [O, 'the owner']]) {
  r = await call('GET', '/u/ana.styles', { token: t });
  ok(r.s === 404, `${who} (not a friend) can't see Ana's profile`);
}
r = await call('GET', '/u/nobody-here', { token: B });
ok(r.s === 404, 'unknown handle looks the same as a hidden one');
r = await call('GET', '/u/ana.styles');
ok(r.s === 401, 'signed out: nothing');
r = await call('GET', '/u/ana.styles', { token: A });
ok(r.s === 200 && r.j.rel === 'self' && r.j.profile.bio, 'Ana sees her own profile');

// shared fits: Ana shares one; strangers still see nothing, photos included
r = await call('POST', '/shares', { token: A, body: { fit: { name: 'Denim day', date: '2026-12-04', note: 'roll the cuffs',
  pieces: [{ name: 'Rugby', colour: 'Navy', hex: '#112233', slot: 'top', photo: 'photos/items/9001.cut.webp' }, { name: 'Jeans', colour: 'Indigo', slot: 'bottom', photo: 'photos/items/9002.jpg' }, { name: 'Secret', photo: 'photos/worn/me.jpg' }] } } });
ok(r.s === 200 && r.j.id, 'Ana shares a fit');
const shareId = r.j.id;
r = await call('POST', '/shares', { token: A, body: { fit: { name: 'Nothing', pieces: [] } } });
ok(r.s === 400, 'a fit with no pieces is refused');
// Ana's photos (her own closet store)
for (const path of ['photos/items/9001.cut.webp', 'photos/items/9002.jpg', 'photos/items/9003.jpg', 'photos/worn/me.jpg']) {
  const content = path.endsWith('webp') ? Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]).toString('base64') : JPG;
  r = await call('PUT', '/files/' + path, { token: A, body: { content } });
  ok(r.s === 200, 'Ana uploads ' + path);
}
r = await call('GET', '/u/ana.styles/photo?p=' + encodeURIComponent('photos/items/9001.cut.webp'), { token: B });
ok(r.s === 404, "a stranger can't load a shared piece's photo");

// friend requests by handle
r = await call('POST', '/friends/request', { token: B, body: { handle: 'nobody-here' } });
ok(r.s === 404 && /No one/.test(r.j.error), 'request to an unknown handle says so');
r = await call('POST', '/friends/request', { token: B, body: { handle: 'ben' } });
ok(r.s === 400, "can't friend yourself");
r = await call('POST', '/friends/request', { token: B, body: { handle: '@Ana.Styles' } });
ok(r.s === 200 && r.j.state === 'sent' && !r.j.name, 'Ben asks Ana; learns nothing about her yet');
r = await call('GET', '/u/ana.styles', { token: B });
ok(r.s === 404, "a request isn't friendship: Ben still can't see Ana");
r = await call('GET', '/friends', { token: B });
ok(r.j.outgoing.length === 1 && r.j.outgoing[0].handle === 'ana.styles' && !r.j.outgoing[0].name && !r.j.outgoing[0].gpic, "Ben's waiting list shows only the handle");
r = await call('GET', '/friends', { token: A });
ok(r.j.incoming.length === 1 && r.j.incoming[0].handle === 'ben' && r.j.incoming[0].name === 'Ben', 'Ana sees who asked');
ok(!JSON.stringify(r.j).includes('@example.com'), 'no emails in friends lists');
// Ana can see Ben's avatar (he asked her), not his profile
r = await call('PUT', '/profile/photo', { token: B, body: { content: JPG } });
ok(r.s === 200 && r.j.profile.pic === 'own' && r.j.profile.avatar, 'Ben uploads a photo');
r = await call('PUT', '/profile/photo', { token: B, body: { content: Buffer.from('<svg/>').toString('base64') } });
ok(r.s === 400, 'only JPEG for a profile photo');
r = await call('GET', '/u/ben/avatar', { token: A });
ok(r.s === 200 && r.ct === 'image/jpeg', "Ana can see the photo of someone asking her");
r = await call('GET', '/u/ben', { token: A });
ok(r.s === 404, "…but not his profile until she accepts");
r = await call('GET', '/u/ben/avatar', { token: C });
ok(r.s === 404, "Cat can't see Ben's photo");
r = await call('GET', '/files/photos/profile/' + 'x.jpg', { token: C });
ok(r.s === 404, 'profile photos are not reachable as files');

// accept
r = await call('POST', '/friends/accept', { token: C, body: { handle: 'ben' } });
ok(r.s === 404, "Cat can't accept a request that wasn't to her");
r = await call('POST', '/friends/accept', { token: A, body: { handle: 'ben' } });
ok(r.s === 200 && r.j.state === 'friends', 'Ana accepts Ben');
r = await call('GET', '/u/ana.styles', { token: B });
ok(r.s === 200 && r.j.rel === 'friends' && r.j.shares.length === 1 && r.j.profile.fav.name === 'Rugby', 'Ben now sees Ana: profile, favourite, shared fit');
ok(!JSON.stringify(r.j).includes('@example.com'), 'still no email');
ok(r.j.shares[0].fit.pieces.length === 3 && !r.j.shares[0].fit.pieces[2].photo, 'a worn-photo path never makes it into a share');
r = await call('GET', '/u/ana.styles/photo?p=' + encodeURIComponent('photos/items/9001.cut.webp'), { token: B });
ok(r.s === 200 && r.ct === 'image/webp', 'Ben loads a shared piece photo');
r = await call('GET', '/u/ana.styles/photo?p=' + encodeURIComponent('photos/items/9003.jpg'), { token: B });
ok(r.s === 404, "…but not a photo she didn't share (rest of the closet stays private)");
r = await call('GET', '/u/ana.styles/photo?p=' + encodeURIComponent('photos/worn/me.jpg'), { token: B });
ok(r.s === 404, '…nor her mirror pics');
r = await call('GET', '/files/wardrobe.json', { token: B });
ok(r.s === 404, "Ben's own file route never reaches Ana's");
r = await call('GET', '/u/ben', { token: A });
ok(r.s === 200 && r.j.profile.name === 'Ben', 'and Ana sees Ben');
r = await call('GET', '/u/ana.styles', { token: C });
ok(r.s === 404, 'Cat still sees nothing');

// a deleted share takes its photos with it
r = await call('DELETE', '/shares?id=' + shareId, { token: B });
r = await call('GET', '/u/ana.styles', { token: B });
ok(r.j.shares.length === 1, "Ben can't delete Ana's share");
r = await call('DELETE', '/shares?id=' + shareId, { token: A });
r = await call('GET', '/u/ana.styles/photo?p=' + encodeURIComponent('photos/items/9002.jpg'), { token: B });
ok(r.s === 404, 'unshared: the photo is private again');
r = await call('GET', '/u/ana.styles/photo?p=' + encodeURIComponent('photos/items/9001.cut.webp'), { token: B });
ok(r.s === 200, '…except the one her favourite piece still shows');

// friend link: Cat uses Ana's link, Ana accepts; a reset link stops working
r = await call('POST', '/friends/request', { token: C, body: { link: linkA } });
ok(r.s === 200 && r.j.state === 'sent' && r.j.handle === 'ana.styles', 'Cat asks Ana by her link');
r = await call('POST', '/friends/decline', { token: A, body: { handle: 'cat' } });
r = await call('GET', '/friends', { token: C });
ok(r.j.outgoing.length === 0, 'declined: gone from Cat\'s list');
r = await call('POST', '/profile/link', { token: A });
ok(r.s === 200 && r.j.link !== linkA, 'Ana resets her link');
r = await call('POST', '/friends/request', { token: C, body: { link: linkA } });
ok(r.s === 404, 'the old link is dead');
r = await call('POST', '/friends/request', { token: C, body: { link: r.j?.link || 'zzzzzzzzzz' } });
ok(r.s === 404, 'a made-up link is dead');

// both ask each other: connected
r = await call('POST', '/friends/request', { token: C, body: { handle: 'ben' } });
r = await call('POST', '/friends/request', { token: B, body: { handle: 'cat' } });
ok(r.j.state === 'friends', 'two crossed requests make friends');
r = await call('POST', '/friends/cancel', { token: D, body: { handle: 'cat' } });
ok(r.s === 200, 'cancel with nothing pending is harmless');

// remove is one call, both sides lose access
r = await call('POST', '/friends/remove', { token: B, body: { handle: 'cat' } });
ok(r.s === 200, 'Ben removes Cat');
r = await call('GET', '/u/ben', { token: C });
ok(r.s === 404, "Cat can't see Ben any more");
r = await call('GET', '/u/cat', { token: B });
ok(r.s === 404, "…nor Ben Cat");

// block: removes friendship, stops requests quietly, can report
r = await call('POST', '/friends/block', { token: A, body: { handle: 'ben', report: true, why: 'rude' } });
ok(r.s === 200 && r.j.state === 'blocked', 'Ana blocks and reports Ben');
r = await call('GET', '/u/ana.styles', { token: B });
ok(r.s === 404, 'blocked: Ben loses Ana\'s profile');
r = await call('GET', '/u/ana.styles/photo?p=' + encodeURIComponent('photos/items/9001.cut.webp'), { token: B });
ok(r.s === 404, '…and her photos');
r = await call('POST', '/friends/request', { token: B, body: { handle: 'ana.styles' } });
ok(r.s === 200 && r.j.state === 'sent', 'Ben asks again: looks sent');
r = await call('GET', '/friends', { token: A });
ok(r.j.incoming.length === 0 && r.j.blocked.length === 1 && r.j.blocked[0].handle === 'ben', '…but Ana never gets it; Ben is on her blocked list');
r = await call('POST', '/friends/request', { token: A, body: { handle: 'ben' } });
ok(r.s === 400, 'Ana must unblock before asking Ben');
r = await call('GET', '/reports', { token: O });
ok(r.j.reports.some(x => /Blocked and reported @ben/.test(x.text) && /rude/.test(x.text)), 'the owner gets the report');
r = await call('POST', '/friends/unblock', { token: A, body: { handle: 'ben' } });
r = await call('GET', '/u/ana.styles', { token: B });
ok(r.s === 404, 'unblocking does not re-friend');

// handle change keeps friendships
r = await call('POST', '/friends/request', { token: D, body: { handle: 'ana.styles' } });
r = await call('POST', '/friends/accept', { token: A, body: { handle: (await call('GET', '/profile', { token: D })).j.profile.handle } });
ok(r.j.state === 'friends', 'Dee and Ana are friends');
r = await call('PUT', '/profile', { token: A, body: { handle: 'ana' } });
ok(r.s === 200, 'Ana changes handle');
r = await call('GET', '/u/ana', { token: D });
ok(r.s === 200, 'Dee still sees her under the new handle');
r = await call('GET', '/u/ana.styles', { token: D });
ok(r.s === 404, 'old handle is free');

// deleting an account removes the profile, friendships and shares
await call('POST', '/shares', { token: D, body: { fit: { name: 'x', pieces: [{ name: 'Tee' }] } } });
r = await call('DELETE', '/me', { token: D });
ok(r.s === 200, 'Dee deletes her account');
r = await call('GET', '/friends', { token: A });
ok(r.j.friends.length === 0, 'gone from Ana\'s friends');
const db = await mf.getD1Database('DB');
const left = await db.prepare("SELECT (SELECT COUNT(*) FROM profiles WHERE handle LIKE 'ana%' AND handle != 'ana') AS p, (SELECT COUNT(*) FROM shares WHERE fit LIKE '%\"x\"%') AS s").first();
ok(left.p === 0 && left.s === 0, 'her profile and shares are deleted');

// the shared fit limit keeps the newest 60; the same fit shared twice replaces itself
for (let i = 0; i < 3; i++) await call('POST', '/shares', { token: C, body: { fit: { name: 'Same', date: '2026-12-01', pieces: [{ name: 'Tee' }] } } });
r = await call('GET', '/u/cat', { token: C });
ok(r.j.shares.length === 1, 'sharing the same look again replaces it');

console.log(`social: ${pass} passed, ${fail} failed`);
await mf.dispose();
process.exit(fail ? 1 : 0);
