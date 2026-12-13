// Turn a nightly backup (a checkout of a backup-<weekday> branch of the data repo) back into the rail-api D1 database.
//
//   git clone --single-branch --branch backup-mon https://github.com/Frostie4Life9/the-rail-data rail-backup
//   node worker/restore.mjs rail-backup restore-sql            # writes restore-sql/01.sql, 02.sql, …
//   for f in restore-sql/*.sql; do npx wrangler d1 execute rail --remote --file "$f"; done
//
// The first file creates any missing tables and empties the backed-up ones (users, invites, codes, joins, reports,
// profiles, friend_reqs, friends, blocks, shares, checks, files, photos), so the database ends up exactly as it was that night. kv (the sealed GitHub token: the owner signs in
// once with the token form again), rl and backup_blobs are not in the backup and are left alone, except backup_blobs is
// cleared so the next night re-checks every photo. Try it on a scratch database first: --database-name of a copy.
// Photos come back inline in D1 (bytes in the row), whether they were in D1 or R2 that night; the Worker reads both, and the
// nightly move takes them back to R2 once the backup has them again. The R2 bucket itself is left alone.
import fs from "node:fs";
import path from "node:path";

const [src, out = "restore-sql"] = process.argv.slice(2);
if (!src || !fs.existsSync(path.join(src, "db", "users.json"))) { console.error("usage: node worker/restore.mjs <backup-checkout> [out-dir]"); process.exit(2); }
fs.mkdirSync(out, { recursive: true });
const read = t => JSON.parse(fs.readFileSync(path.join(src, "db", t + ".json"), "utf8"));
const q = v => v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
const here = path.dirname(new URL(import.meta.url).pathname);
const creates = [...fs.readFileSync(path.join(here, "rail-api.js"), "utf8").matchAll(/'(CREATE TABLE IF NOT EXISTS [^']+)'/g)].map(m => m[1] + ";");

const LIMIT = 40 * 1024 * 1024;   // keep each file well under what one `d1 execute --file` takes
let n = 0, buf = [], size = 0;
const flush = () => { if (!buf.length) return; fs.writeFileSync(path.join(out, String(++n).padStart(2, "0") + ".sql"), buf.join("\n") + "\n"); buf = []; size = 0; };
const emit = s => { if (size + s.length > LIMIT) flush(); buf.push(s); size += s.length + 1; };

creates.forEach(emit);
for (const t of ["users", "invites", "codes", "joins", "reports", "profiles", "friend_reqs", "friends", "blocks", "shares", "checks", "files", "photos", "backup_blobs"]) emit(`DELETE FROM ${t};`);
const cols = { users: ["uid", "sub", "email", "name", "made", "seen"], invites: ["email", "made", "used"], codes: ["code", "label", "max", "used", "made", "off"],
  joins: ["uid", "code", "at"], reports: ["id", "uid", "email", "kind", "text", "ctx", "at"],
  // profiles and friends (since 2026.12.04); a backup from before then has no files for them and restores none
  profiles: ["uid", "handle", "name", "bio", "styles", "palette", "fav", "pic", "gpic", "avatar", "link", "at"],
  friend_reqs: ["src", "dst", "at"], friends: ["a", "b", "at"], blocks: ["src", "dst", "at"], shares: ["id", "uid", "at", "fit"],
  checks: ["build", "item", "answer", "note", "at"] };
const counts = {};
for (const [t, cs] of Object.entries(cols)) {
  if (!fs.existsSync(path.join(src, "db", t + ".json"))) continue;
  const rows = read(t); counts[t] = rows.length;
  for (const r of rows) emit(`INSERT INTO ${t} (${cs.join(", ")}) VALUES (${cs.map(c => q(r[c])).join(", ")});`);
}
const files = read("files"); counts.files = files.length;
for (const f of files) {
  const body = fs.readFileSync(path.join(src, "files", f.uid, f.path), "utf8");
  emit(`INSERT INTO files (uid, path, body, sha, at) VALUES (${q(f.uid)}, ${q(f.path)}, ${q(body)}, ${q(f.sha)}, ${f.at});`);
}
const photos = read("photos"); counts.photos = photos.length;
for (const p of photos) {
  const bytes = fs.readFileSync(path.join(src, "photos", p.uid, p.path));
  if (bytes.length !== p.size) throw new Error(`photo ${p.uid}/${p.path}: ${bytes.length} bytes, backup says ${p.size}`);
  emit(`INSERT INTO photos (uid, path, bytes, size, at) VALUES (${q(p.uid)}, ${q(p.path)}, X'${bytes.toString("hex")}', ${p.size}, ${p.at});`);
}
flush();
console.log(`restore: ${n} SQL file(s) in ${out}:`, Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", "));
