// Disaster-recovery drill: backup/export.sh makes a backup of a local stack full
// of synthetic accounts, the stack is wiped back to a fresh project (only the
// migrations, as `npx supabase db push` leaves a new Supabase project), and
// backup/restore.sh rebuilds it. Every kept table must come back row for row,
// the people must be able to sign in with their old passwords, their apps'
// tokens must still work, and a damaged backup must restore nothing.
//
// It WIPES the local database, so it runs only from scripts/e2e-local.sh, after
// the end-to-end suite, and refuses anything but a local stack. Needs Docker:
// pg_dump and psql run inside the stack's own database container, so their
// version always matches the server's. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { freshSignIn, handle, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "../e2e/harness.js";

const run = promisify(execFile);
const root = join(import.meta.dirname, "..", "..");

const api = process.env.SUPABASE_URL ?? "";
const dbUrl = process.env.LOCAL_DB_URL ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(api) || !/@(127\.0\.0\.1|localhost):/.test(dbUrl))
  throw new Error("The restore drill wipes the database; it runs only against a local stack (npm run e2e:local).");

const container = execFileSync("docker", ["ps", "--filter", "name=^supabase_db_", "--format", "{{.Names}}"], { encoding: "utf8" }).trim().split("\n")[0];
if (!container) throw new Error("No local Supabase database container is running.");
const inContainer = (user: string, pw: string) => `postgresql://${user}:${pw}@127.0.0.1:5432/postgres`;
const ADMIN_URL = inContainer("postgres", "postgres");
const sql = (q: string) => execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-tA", "-v", "ON_ERROR_STOP=1", "-d", ADMIN_URL, "-c", q], { encoding: "utf8" }).trim();

/** Tables whose rows a backup leaves out on purpose (backup/export.sh). */
const LEFT_OUT = ["brain_sessions", "session_recalls", "oauth_codes", "room_presence", "social_attempts", "import_runs", "import_run_pieces", "import_run_chunks"];

/** Row count and a fingerprint of every row, per table: what "the same data" means here. */
function snapshot(): Map<string, string> {
  const tables = sql("select 'public.' || tablename from pg_tables where schemaname = 'public' order by 1").split("\n");
  tables.push("auth.users", "auth.identities");
  const out = new Map<string, string>();
  for (const t of tables)
    out.set(t, sql(`select count(*) || ' ' || md5(coalesce(string_agg(r::text, E'\\n' order by r::text), '')) from ${t} r`));
  return out;
}
const rows = (t: string) => Number(sql(`select count(*) from ${t}`));

const work = mkdtempSync(join(tmpdir(), "smb-drill-"));
const outDir = join(work, "out");
const readerPw = `drill-${randomUUID()}`;
const word = `synthdrill${randomUUID().replace(/-/g, "").slice(0, 10)}`;

let h: Harness;
let ana: User, ben: User;
let anaToken = "";
let anaMemories: string[] = [];
let before_: Map<string, string>;
let backupFile = "";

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

const restore = (file: string) => run("bash", [join(root, "backup/restore.sh"), file], {
  env: { ...process.env, RESTORE_DATABASE_URL: ADMIN_URL, PSQL: `docker exec -i ${container} psql` },
});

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
  const room = /room ([0-9a-f-]{36})/.exec((await c.call("brain_room_open", { topic: `Synthetic meeting ${word}` })).text)![1];
  assert.match((await c.call("brain_room_post", { room_id: room, content: "My turn\nSynthetic turn\nInput\nnone\nReady: no\nHandoff: none", prompt: "synthetic" })).text, /posted turn #1/);
  await c.close();
  const b = await mcp(h, (await personalToken(h, ben, "write", "Claude")).token);
  assert.equal((await b.call("brain_write", { memories: [{ summary: "Synthetic: ben likes plain toast", cues: ["toast"] }] })).isError, false);
  await b.close();

  for (const t of ["memories", "memory_cues", "memory_links", "friendships", "profiles", "todos", "projects", "project_log",
                   "rooms", "room_turns", "access_tokens", "brain_settings", "disclaimer_acceptances", "brain_sessions", "session_recalls"])
    assert.ok(rows(`public.${t}`) > 0, `seeded rows in ${t}`);
});

test("the export is one consistent file that holds the accounts and leaves out only running state", async () => {
  before_ = snapshot();
  const r = await run("bash", [join(root, "backup/export.sh")], {
    env: { ...process.env, BACKUP_DATABASE_URL: inContainer("smb_backup", readerPw), BACKUP_OUT: outDir, PG_DUMP: `docker exec -i ${container} pg_dump` },
  });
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

  // A damaged backup (the memories' rows gone, their cues left) restores nothing.
  const dump = gunzipSync(readFileSync(backupFile)).toString("utf8");
  const damaged = dump.replace(/(COPY public\.memories [^\n]*\n)[\s\S]*?\n\\\.\n/, "$1\\.\n");
  assert.notEqual(damaged, dump);
  const damagedFile = join(work, "damaged.sql.gz");
  writeFileSync(damagedFile, gzipSync(damaged));
  await assert.rejects(restore(damagedFile), (e: any) => /point at missing rows/.test(e.stderr) && !e.stderr.includes(word));
  assert.equal(rows("auth.users"), 0, "the whole restore rolled back");
  assert.equal(rows("public.memory_cues"), 0);

  // A backup that stopped early is refused before anything loads.
  const cut = join(work, "cut.sql.gz");
  writeFileSync(cut, gzipSync(dump.slice(0, Math.floor(dump.length / 2))));
  await assert.rejects(restore(cut), (e: any) => /not a complete backup/.test(e.stderr));

  const r = await restore(backupFile);
  assert.ok(!r.stdout.includes(word), "the restore prints counts, not contents");
  const after_ = snapshot();
  for (const [t, v] of before_) {
    if (LEFT_OUT.includes(t.replace("public.", ""))) assert.match(after_.get(t)!, /^0 /, `${t} starts empty`);
    else assert.equal(after_.get(t), v, `${t} came back row for row`);
  }

  // A second restore into the now-full project is refused and changes nothing.
  await assert.rejects(restore(backupFile), (e: any) => /fresh project/.test(e.stderr));
  assert.equal(rows("public.memories"), Number(before_.get("public.memories")!.split(" ")[0]));
});

test("on the rebuilt brain people sign in with their old passwords, apps keep their tokens, friends stay friends", async () => {
  h = await startServer();
  ana.jwt = await freshSignIn(ana);
  ben.jwt = await freshSignIn(ben);
  const list = await web(h, ana, "/memories");
  assert.equal(list.status, 200);
  const ids = (list.body.memories as { id: string; summary: string }[]).map(m => m.id).sort();
  assert.deepEqual(ids, [...anaMemories].sort(), "both of ana's memories, with their old ids, and none of ben's");
  assert.equal((await web(h, ben, "/friends")).body.friends.length, 1);

  const c = await mcp(h, anaToken);
  const session = /session_id: (\S+)/.exec((await c.call("brain_wake", { actor: "Claude" })).text)![1];
  const hit = await c.call("brain_sweep", { message: `where is the shed key ${word}`, session_id: session });
  assert.match(hit.text, new RegExp(word), "the app's old token still reads the restored memories, cues and all");
  assert.match((await c.call("brain_todo_list")).text, /oil the shed hinge/);
  assert.equal((await c.call("brain_write", { memories: [{ summary: "Synthetic: written after the restore", cues: ["after restore"] }] })).isError, false,
    "and can write again");
  await c.close();
});
