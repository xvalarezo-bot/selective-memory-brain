// Disaster-recovery drill: backup/export.sh makes a backup of a local stack full
// of synthetic accounts, the stack is wiped back to a fresh project (only the
// migrations, as `npx supabase db push` leaves a new Supabase project), and
// backup/restore.sh rebuilds it. Every kept table must come back row for row,
// the people must be able to sign in with their old passwords, every app token
// and invite link from the backup must be revoked, and a damaged, incomplete
// or tampered backup, or a restore missing its checks, must restore nothing and
// print no row.
//
// It WIPES the local database, so it runs only from scripts/e2e-local.sh, after
// the end-to-end suite, and refuses anything but this repo's own local stack:
// the database container named for this project's project_id, published on
// the port LOCAL_DB_URL names. Needs Docker: pg_dump and psql run inside that
// container, so their version always matches the server's. The export runs in
// local mode only: no bucket, no metadata server, no upload. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, cpSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { admin, agreeToOpenAI, freshSignIn, handle, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "../e2e/harness.js";
import { consentStatus, mayUseOpenAI, recordNo } from "../../src/openai-consent.js";

const run = promisify(execFile);
const root = join(import.meta.dirname, "..", "..");

const api = process.env.SUPABASE_URL ?? "";
const dbUrl = process.env.LOCAL_DB_URL ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(api) || !/@(127\.0\.0\.1|localhost):/.test(dbUrl))
  throw new Error("The restore drill wipes the database; it runs only against a local stack (npm run e2e:local).");

// This repo's stack only: the container `supabase start` names after the
// project_id in supabase/config.jsonc, and only if it publishes LOCAL_DB_URL's port.
const projectId = /"project_id"\s*:\s*"([A-Za-z0-9_.-]+)"/.exec(readFileSync(join(root, "supabase/config.jsonc"), "utf8"))?.[1];
if (!projectId) throw new Error("No project_id in supabase/config.jsonc.");
const container = `supabase_db_${projectId}`;
const running = execFileSync("docker", ["ps", "--filter", `name=^${container}$`, "--format", "{{.Names}}"], { encoding: "utf8" }).trim();
if (running !== container) throw new Error(`This project's database container (${container}) is not running.`);
const published = execFileSync("docker", ["port", container, "5432/tcp"], { encoding: "utf8" }).trim().split("\n");
if (!published.some(p => p.endsWith(`:${new URL(dbUrl).port}`)))
  throw new Error(`LOCAL_DB_URL's port is not the one ${container} publishes; refusing to touch another stack.`);
const inContainer = (user: string, pw: string) => `postgresql://${user}:${pw}@127.0.0.1:5432/postgres`;
const ADMIN_URL = inContainer("postgres", "postgres");
const sql = (q: string) => execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-tA", "-v", "ON_ERROR_STOP=1", "-d", ADMIN_URL, "-c", q], { encoding: "utf8" }).trim();

/** Tables whose rows a backup leaves out on purpose (backup/tables.txt, skip). */
const LEFT_OUT = readFileSync(join(root, "backup/tables.txt"), "utf8").split("\n")
  .map(l => l.trim().split(/\s+/)).filter(([t, k]) => t && !t.startsWith("#") && k === "skip").map(([t]) => t.replace("public.", ""));
/** Restored, then revoked: compared without what the restore clears. */
const CLEARED: Record<string, string[]> = {
  "public.access_tokens": ["revoked_at"],
  "public.friend_invites": ["revoked_at"],
  "auth.users": ["recovery_token", "confirmation_token", "email_change_token_new", "email_change_token_current",
    "reauthentication_token", "phone_change_token"],
};

/** Row count and a fingerprint of every row, per table: what "the same data" means here. */
function snapshot(): Map<string, string> {
  const tables = sql("select 'public.' || tablename from pg_tables where schemaname = 'public' order by 1").split("\n");
  tables.push("auth.users", "auth.identities");
  const out = new Map<string, string>();
  for (const t of tables) {
    const row = CLEARED[t] ? `(to_jsonb(r) - ${CLEARED[t].map(c => `'${c}'`).join(" - ")})::text` : "r::text";
    out.set(t, sql(`select count(*) || ' ' || md5(coalesce(string_agg(${row}, E'\\n' order by ${row}), '')) from ${t} r`));
  }
  return out;
}
const rows = (t: string) => Number(sql(`select count(*) from ${t}`));

const work = mkdtempSync(join(tmpdir(), "smb-drill-"));
const outDir = join(work, "out");
const readerPw = `drill-${randomUUID()}`;
const word = `synthdrill${randomUUID().replace(/-/g, "").slice(0, 10)}`;

let h: Harness;
let ana: User, ben: User, cyd = "";
let anaToken = "";
let inviteToken = "";
let anaMemories: string[] = [];
let before_: Map<string, string>;
let backupFile = "";
let resetLinkHash = "";
let places = "";

/** Asks Supabase Auth to accept an emailed password-reset link by its token. */
const useResetLink = (tokenHash: string) => fetch(`${api}/auth/v1/verify`, {
  method: "POST", headers: { apikey: process.env.SUPABASE_ANON_KEY ?? "", "Content-Type": "application/json" },
  body: JSON.stringify({ type: "recovery", token_hash: tokenHash }),
});

const resetToFreshProject = async () => {
  await run("npx", ["supabase", "db", "reset", "--local"], { cwd: root, env: { ...process.env, DO_NOT_TRACK: "1" } });
  // GoTrue and PostgREST reconnect after the reset; wait until sign-up answers.
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`${api}/auth/v1/health`).catch(() => null);
    if (r?.ok) return;
    await new Promise(res => setTimeout(res, 500));
  }
  throw new Error("auth did not come back after the reset");
};

const restore = (file: string, opts: { dir?: string; resetPasswords?: boolean } = {}) =>
  run("bash", [join(opts.dir ?? join(root, "backup"), "restore.sh"), ...(opts.resetPasswords ? ["--reset-passwords"] : []), file], {
    env: { ...process.env, RESTORE_DATABASE_URL: ADMIN_URL, PSQL: `docker exec -i ${container} psql` },
  });
/** A copy of backup/ with one file changed (or removed, with null). */
const scriptsWith = (name: string, file: string, content: string | null) => {
  const dir = join(work, name);
  cpSync(join(root, "backup"), dir, { recursive: true });
  if (content === null) rmSync(join(dir, file)); else writeFileSync(join(dir, file), content);
  return dir;
};
const gz = (name: string, text: string) => { const f = join(work, name); writeFileSync(f, gzipSync(text)); return f; };
/** The restore failed, printed neither the memory text nor an email, and saved nothing. */
const refusedCleanly = (pattern: RegExp) => (e: any) => {
  assert.match(e.stderr, pattern);
  assert.ok(!e.stderr.includes(word) && !e.stdout.includes(word), "no memory text in the output");
  assert.ok(!e.stderr.includes(ana.email), "no email in the output");
  assert.equal(rows("auth.users"), 0, "nothing was saved");
  assert.equal(rows("public.memory_cues"), 0, "nothing was saved");
  return true;
};

before(async () => {
  sql("drop role if exists smb_backup");
  execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-v", `password=${readerPw}`, "-d", ADMIN_URL, "-f", "-"],
    { input: readFileSync(join(root, "backup/reader-role.sql")) });
  h = await startServer();
});
after(async () => {
  await h?.stop();
  try { sql("drop role if exists smb_backup"); } catch { /* the stack may be gone */ }
  rmSync(work, { recursive: true, force: true });
});

test("a brain full of synthetic accounts: memories, cues, links, friends, projects, to-dos, meetings, tokens", async () => {
  [ana, ben] = [await signUp(), await signUp()];
  const [anaName, benName] = [await withUsername(h, ana, handle("d")), await withUsername(h, ben, handle("d"))];
  assert.equal((await web(h, ana, "/friends/requests", { body: { username: benName } })).status, 202);
  const req = (await web(h, ben, "/friends")).body.incoming.find((r: any) => r.from.username === anaName);
  assert.equal((await web(h, ben, `/friends/requests/${req.id}/accept`, { body: {} })).status, 200);

  anaToken = (await personalToken(h, ana, "write", "Claude")).token;
  const inv = await web(h, ana, "/invites", { body: { kind: "link", days: 7 } });
  assert.equal(inv.status, 201);
  inviteToken = inv.body.token;
  assert.equal((await web(h, ben, "/invites/peek", { body: { token: inviteToken } })).status, 200, "the link works before the backup");
  const c = await mcp(h, anaToken);
  const session = /session_id: (\S+)/.exec((await c.call("brain_wake", { actor: "Claude" })).text)![1];
  const w = await c.call("brain_write", { actor: "Claude", memories: [
    { summary: `Synthetic: the shed key ${word} hangs by the back door`, cues: ["shed key", word] },
    { summary: `Synthetic: the spare shed key ${word} is with the neighbour`, cues: ["spare key"] },
  ] });
  assert.equal(w.isError, false, w.text);
  anaMemories = idsIn(w.text);
  assert.equal((await c.call("brain_link_add", { from: anaMemories[1], to: anaMemories[0], type: "supports", note: "Synthetic link" })).isError, false);
  assert.match((await c.call("brain_sweep", { message: "where is the shed key", session_id: session })).text, /shed key/);
  assert.equal((await c.call("brain_todo_add", { text: "Synthetic: oil the shed hinge" })).isError, false);
  const project = /\[([0-9a-f-]{36})\]/.exec((await c.call("brain_project_open", { title: "Synthetic: shed", goal: "Synthetic: a dry shed" })).text)![1];
  await c.call("brain_project_update", { id: project, change: "add_step", text: "Synthetic: patch the roof" });
  await c.call("brain_project_update", { id: project, change: "step_in_progress", step: 1 });
  const room = /room ([0-9a-f-]{36})/.exec((await c.call("brain_room_open", { topic: `Synthetic meeting ${word}` })).text)![1];
  assert.match((await c.call("brain_room_post", { room_id: room, content: "My turn\nSynthetic turn\nInput\nnone\nReady: no\nHandoff: none", prompt: "synthetic" })).text, /posted turn #1/);
  await c.close();
  const b = await mcp(h, (await personalToken(h, ben, "write", "Claude")).token);
  assert.equal((await b.call("brain_write", { memories: [{ summary: "Synthetic: ben likes plain toast", cues: ["toast"] }] })).isError, false);
  await b.close();
  // Ana agreed to OpenAI. The record is backed up; the yes itself is not.
  await agreeToOpenAI(ana.id);
  assert.equal(await mayUseOpenAI(admin(), ana.id), true);
  // Ben said no.
  await recordNo(admin(), ben.id, { source: "settings", lang: "en", id: randomUUID() });
  // Ben pauses his brain: a restore must bring the pause back, never drop it.
  assert.equal((await web(h, ben, "/settings", { method: "PATCH", body: { paused: true } })).status, 200);
  assert.equal(sql(`select paused from public.brain_settings where owner_id = '${ben.id}'`), "t");
  // Cyd's account is from before sign-up wrote a settings row, so its Review is on: the restore must not give it one.
  cyd = (await signUp()).id;
  sql(`delete from public.brain_settings where owner_id = '${cyd}'`);
  // Ben pays for the plan; ana and ben are among the first 10, and so was an account that is gone by now.
  sql(`insert into public.billing_accounts (owner_id, customer_id, status, live, paid, amount, currency, every, every_count, period_end, asked, saved, checked_at)
    values ('${ben.id}', 'cus_${word}', 'active', true, true, 900, 'usd', 'month', 1, now() + interval '20 days', 3, 3, now())`);
  sql("delete from public.billing_places");
  sql(`insert into public.billing_places (n, owner_id) values (1, '${ana.id}'), (2, null), (3, '${ben.id}')`);
  places = sql("select string_agg(n || ':' || coalesce(owner_id::text, 'gone'), ' ' order by n) from public.billing_places");
  // Ana asks for a password reset and the link sits unused in her mail.
  const link = await admin().auth.admin.generateLink({ type: "recovery", email: ana.email });
  assert.equal(link.error, null);
  resetLinkHash = link.data.properties!.hashed_token;
  assert.ok(resetLinkHash);

  for (const t of ["memories", "memory_cues", "memory_links", "friendships", "profiles", "todos", "projects", "project_log",
                   "rooms", "room_turns", "access_tokens", "friend_invites", "brain_settings", "disclaimer_acceptances", "legal_acceptances", "openai_consent", "openai_consent_nos", "openai_consent_log", "brain_sessions", "session_recalls", "billing_accounts", "billing_places"])
    assert.ok(rows(`public.${t}`) > 0, `seeded rows in ${t}`);
});

test("the export is one consistent file that holds the accounts and leaves out only running state", async () => {
  before_ = snapshot();
  // Local mode only: no bucket, and no way to reach a metadata server or Cloud Storage.
  const env: NodeJS.ProcessEnv = { ...process.env, BACKUP_DATABASE_URL: inContainer("smb_backup", readerPw), BACKUP_OUT: outDir, PG_DUMP: `docker exec -i ${container} pg_dump` };
  for (const k of ["BACKUP_BUCKET", "METADATA_TOKEN_URL", "GCS_UPLOAD_BASE"]) delete env[k];
  const r = await run("bash", [join(root, "backup/export.sh")], { env });
  assert.match(r.stdout, /^Saved /, "saved locally, never uploaded");
  assert.ok(!r.stdout.includes(word) && !r.stderr.includes(word), "the job's output names the file, never its contents");
  assert.ok(!r.stdout.includes(ana.email), "and no email");
  const files = readdirSync(outDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^smb-\d{8}T\d{6}Z\.sql\.gz$/);
  backupFile = join(outDir, files[0]);
  const dump = gunzipSync(readFileSync(backupFile)).toString("utf8");
  assert.ok(dump.includes(word), "memory text is in the backup");
  assert.ok(dump.includes(ana.email), "so are the sign-in records");
  for (const t of LEFT_OUT) assert.ok(!dump.includes(`COPY public.${t} `), `no rows of ${t}`);
  for (const t of ["memories", "memory_cues", "memory_links", "friendships", "projects", "todos", "rooms", "room_turns", "access_tokens"])
    assert.ok(dump.includes(`COPY public.${t} `), `rows of ${t}`);
});

test("the backup role can read but not write", () => {
  const asReader = (q: string) => execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-tA", "-v", "ON_ERROR_STOP=1", "-d", inContainer("smb_backup", readerPw), "-c", q], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  assert.equal(asReader("select count(*) > 0 from public.memories"), "t");
  assert.throws(() => asReader("delete from public.memories"), /read-only|permission denied/);
  assert.throws(() => asReader("set transaction read write; delete from public.memories"), /permission denied/);
});

test("a fresh project rebuilt from the backup has every kept row, and nothing of running state", async () => {
  await h.stop();
  await resetToFreshProject();
  assert.equal(rows("auth.users"), 0, "fresh project: no accounts");
  assert.equal(rows("public.memories"), 0, "fresh project: no memories");

  const dump = gunzipSync(readFileSync(backupFile)).toString("utf8");
  const copyBlock = (t: string) => new RegExp(`COPY ${t.replace(".", "\\.")} [^\\n]*\\n[\\s\\S]*?\\n\\\\\\.\\n`);

  // Without its check step a restore refuses to start; with a step that never
  // records it passed, it loads and then rolls everything back.
  await assert.rejects(restore(backupFile, { dir: scriptsWith("no-check", "check.sql", null) }), refusedCleanly(/check\.sql is missing/));
  await assert.rejects(restore(backupFile, { dir: scriptsWith("check-skipped", "check.sql", "-- :'restore_nonce' is never set\nselect 1;\n") }),
    refusedCleanly(/the checks did not finish/));
  await assert.rejects(restore(backupFile, { dir: scriptsWith("revoke-skipped", "revoke.sql", "-- :'restore_nonce' is never set\nselect 1;\n") }),
    refusedCleanly(/the checks did not finish/));

  // A damaged backup (the memories' rows gone, their cues left) restores nothing.
  const damaged = dump.replace(/(COPY public\.memories [^\n]*\n)[\s\S]*?\n\\\.\n/, "$1\\.\n");
  assert.notEqual(damaged, dump);
  await assert.rejects(restore(gz("damaged.sql.gz", damaged)), refusedCleanly(/point at missing rows: .*memory_cues_owner_memory_fkey/));

  // A row the database rejects: the error names the code, constraint and line,
  // never the row, though PostgreSQL's own message quotes it in full.
  const header = /COPY public\.memories \(([^)]*)\) FROM stdin;\n/.exec(dump)!;
  const ownerCol = header[1].split(", ").indexOf("owner_id");
  assert.ok(ownerCol >= 0);
  const lineStart = header.index + header[0].length;
  const lineEnd = dump.indexOf("\n", lineStart);
  const fields = dump.slice(lineStart, lineEnd).split("\t");
  assert.ok(fields.join("\t").includes(word) || dump.includes(word));
  fields[ownerCol] = "\\N";
  const badRow = dump.slice(0, lineStart) + fields.join("\t") + dump.slice(lineEnd);
  await assert.rejects(restore(gz("bad-row.sql.gz", badRow)),
    refusedCleanly(/database error 23502 on memories \(COPY memories, line 1\)/));

  // A backup without any one of its tables, with a table left out on purpose,
  // of another format, or with anything but data in it, is refused before loading.
  const noIdentities = dump.replace(copyBlock("auth.identities"), "");
  assert.notEqual(noIdentities, dump);
  await assert.rejects(restore(gz("no-identities.sql.gz", noIdentities)), refusedCleanly(/no rows section for auth\.identities/));
  // Without brain_settings, ben's pause would be lost and his brain would wake.
  const noSettings = dump.replace(copyBlock("public.brain_settings"), "");
  assert.notEqual(noSettings, dump);
  await assert.rejects(restore(gz("no-settings.sql.gz", noSettings)), refusedCleanly(/no rows section for public\.brain_settings/));
  const withSessions = dump.replace(/\n(COPY public\.todos )/, `\nCOPY public.brain_sessions (id, owner_id) FROM stdin;\n${randomUUID()}\t${ana.id}\n\\.\n\n$1`);
  assert.notEqual(withSessions, dump);
  await assert.rejects(restore(gz("with-sessions.sql.gz", withSessions)),
    refusedCleanly(/rows for public\.brain_sessions, which a backup must not hold/));
  assert.match(dump, /^-- smb-backup format \d+\n/, "the backup's first line names its format");
  await assert.rejects(restore(gz("old-format.sql.gz", dump.replace(/^-- smb-backup format \d+\n/, "-- smb-backup format 1\n"))),
    refusedCleanly(/made with backup format 1 and these scripts read format \d+/));
  await assert.rejects(restore(gz("no-format.sql.gz", dump.replace(/^-- smb-backup format \d+\n/, ""))),
    refusedCleanly(/does not say which backup format/));
  const tampered = dump.replace(/\n(COPY public\.todos )/, "\nDELETE FROM public.memories;\n$1");
  assert.notEqual(tampered, dump);
  await assert.rejects(restore(gz("tampered.sql.gz", tampered)), refusedCleanly(/line \d+ is not something pg_dump writes/));

  // A backup that stopped early is refused before anything loads.
  await assert.rejects(restore(gz("cut.sql.gz", dump.slice(0, Math.floor(dump.length / 2)))), refusedCleanly(/not a complete backup/));

  const r = await restore(backupFile);
  assert.ok(!r.stdout.includes(word), "the restore prints counts, not contents");
  const after_ = snapshot();
  for (const [t, v] of before_) {
    if (LEFT_OUT.includes(t.replace("public.", ""))) assert.match(after_.get(t)!, /^0 /, `${t} starts empty`);
    else assert.equal(after_.get(t), v, `${t} came back row for row`);
  }
  assert.ok(rows("public.access_tokens") > 0);
  assert.equal(rows("public.access_tokens where revoked_at is null"), 0, "every app token from the backup is revoked");
  assert.equal(rows("public.friend_invites where revoked_at is null and used_at is null"), 0, "and every open invite link");
  assert.equal(sql(`select paused from public.brain_settings where owner_id = '${ben.id}'`), "t", "ben's brain is still paused");
  assert.deepEqual([rows(`auth.users where id = '${cyd}'`), rows(`public.brain_settings where owner_id = '${cyd}'`)], [1, 0], "cyd is back, still without a settings row");
  assert.equal(rows("pg_trigger where tgname = 'settings_at_sign_up' and tgenabled = 'O'"), 1, "and sign-up writes one for new accounts");
  // Loading the accounts gave nobody a place: the list is the one from before, and the next account gets the next one.
  assert.equal(sql("select string_agg(n || ':' || coalesce(owner_id::text, 'gone'), ' ' order by n) from public.billing_places"), places);
  assert.equal(rows("pg_trigger where tgname = 'billing_place_take' and tgenabled = 'O'"), 1);
  assert.equal(rows(`auth.users where coalesce(recovery_token, '') <> '' or coalesce(confirmation_token, '') <> ''
    or coalesce(email_change_token_new, '') <> '' or coalesce(email_change_token_current, '') <> ''
    or coalesce(reauthentication_token, '') <> ''`), 0, "every emailed link's token is cleared");

  // A second restore into the now-full project is refused and changes nothing.
  await assert.rejects(restore(backupFile), (e: any) => /fresh project/.test(e.stderr));
  assert.equal(rows("public.memories"), Number(before_.get("public.memories")!.split(" ")[0]));
});

test("on the rebuilt brain people sign in with their old passwords and reconnect their apps; friends stay friends", async () => {
  h = await startServer();
  ana.jwt = await freshSignIn(ana);
  ben.jwt = await freshSignIn(ben);
  const list = await web(h, ana, "/memories");
  assert.equal(list.status, 200);
  const ids = (list.body.memories as { id: string; summary: string }[]).map(m => m.id).sort();
  assert.deepEqual(ids, [...anaMemories].sort(), "both of ana's memories, with their old ids, and none of ben's");
  assert.equal((await web(h, ben, "/friends")).body.friends.length, 1);

  // Nobody's yes to OpenAI comes back from a backup: ana may have taken hers back since. Her record does.
  assert.equal(await mayUseOpenAI(admin(), ana.id), false);
  assert.equal(rows(`public.openai_consent_log where owner_id = '${ana.id}' and state = 'agreed'`), 1);
  // And whoever said no is asked again too, with nothing sent until they answer.
  assert.deepEqual([(await consentStatus(admin(), ben.id)).state, rows(`public.openai_consent_log where owner_id = '${ben.id}' and state = 'declined'`)], ["none", 1]);

  // The app's token from the backup, and the invite link, no longer work.
  const old = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${anaToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(old.status, 401, "a token from the backup is refused");
  assert.equal((await web(h, ben, "/invites/peek", { body: { token: inviteToken } })).status, 404, "an invite link from the backup is dead");
  assert.equal((await useResetLink(resetLinkHash)).status, 403, "so is a password-reset link emailed before the backup");

  // Reconnecting the app (a new token) reaches the restored memories, cues and all.
  const c = await mcp(h, (await personalToken(h, ana, "write", "Claude")).token);
  const session = /session_id: (\S+)/.exec((await c.call("brain_wake", { actor: "Claude" })).text)![1];
  const hit = await c.call("brain_sweep", { message: `where is the shed key ${word}`, session_id: session });
  assert.match(hit.text, new RegExp(word), "a reconnected app reads the restored memories");
  assert.match((await c.call("brain_todo_list")).text, /oil the shed hinge/);
  assert.equal((await c.call("brain_write", { memories: [{ summary: "Synthetic: written after the restore", cues: ["after restore"] }] })).isError, false,
    "and can write again");
  await c.close();
});

test("with --reset-passwords, no password from the backup signs in", async () => {
  await h.stop();
  await resetToFreshProject();
  const r = await restore(backupFile, { resetPasswords: true });
  assert.match(r.stdout, /Passwords from the backup are cleared/);
  assert.equal(rows("auth.users where coalesce(encrypted_password, '') <> ''"), 0);
  h = await startServer();
  await assert.rejects(freshSignIn(ana), /fresh sign-in failed/);
  await assert.rejects(freshSignIn(ben), /fresh sign-in failed/);
  assert.equal((await useResetLink(resetLinkHash)).status, 403, "and no reset link emailed before the backup sets one");
  // A reset asked for after the rebuild works, so people can set a new password.
  const fresh = await admin().auth.admin.generateLink({ type: "recovery", email: ana.email });
  assert.equal(fresh.error, null);
  assert.equal((await useResetLink(fresh.data.properties!.hashed_token)).status, 200, "a new reset link works");
});
