// backup/export.sh against a stand-in pg_dump and a stand-in Cloud Storage:
// what it asks pg_dump for, where and how it uploads, and that it never
// uploads a dump that didn't finish, lacks a listed table or holds anything
// but table rows, or replaces a file that is already there.
// The real dump and restore are proven by test/drill/restore-drill.test.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const root = join(import.meta.dirname, "..", "..");
const script = join(root, "backup/export.sh");
const work = mkdtempSync(join(tmpdir(), "smb-export-"));
const SECRET = "synthetic-row-text-that-must-not-be-printed";

/** backup/tables.txt: its format, and each table and whether it is backed up or left out (skip). */
const tablesTxt = readFileSync(join(root, "backup/tables.txt"), "utf8").split("\n").map(l => l.trim().split(/\s+/));
const FORMAT = tablesTxt.find(([k]) => k === "format")?.[1] ?? "";
const listed = tablesTxt.filter(([t, k]) => t && !t.startsWith("#") && t !== "format" && k);
const BACKED_UP = listed.filter(([, k]) => k === "backup").map(([t]) => t);
const LEFT_OUT = listed.filter(([, k]) => k === "skip").map(([t]) => t);

/** A data-only dump shaped like pg_dump's, with a rows section for each table given. */
const dumpOf = (tables: string[], extra = "") => "--\n-- PostgreSQL database dump\n--\n\n\\restrict k3y\n\n"
  + "SET statement_timeout = 0;\nSELECT pg_catalog.set_config('search_path', '', false);\n\n"
  + tables.map(t => `COPY ${t} (id, summary) FROM stdin;\n${t === "public.memories" ? `1\t${SECRET}\n` : ""}\\.\n\n`).join("")
  + extra + "\\unrestrict k3y\n\n--\n-- PostgreSQL database dump complete\n--\n\n";
const DUMP = dumpOf(BACKED_UP);

/** A pg_dump that records its arguments and prints the given dump. */
function fakePgDump(name: string, dump: string): string {
  const dumpFile = join(work, `${name}.sql`);
  writeFileSync(dumpFile, dump);
  const bin = join(work, `${name}.sh`);
  writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > '${join(work, `${name}.args`)}'\ncat '${dumpFile}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

interface Seen { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: Buffer }
let server: Server;
let base = "";
let seen: Seen[] = [];
let answer: "ok" | "exists" | "short" = "ok";

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.url === "/token") return res.end(JSON.stringify({ access_token: "tok-synthetic", expires_in: 3599, token_type: "Bearer" }));
      if (answer === "exists") { res.statusCode = 412; return res.end(JSON.stringify({ error: { code: 412 } })); }
      const name = new URL(req.url!, "http://x").searchParams.get("name");
      res.end(JSON.stringify({ name, size: String(answer === "short" ? body.length - 1 : body.length) }));
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await new Promise(r => server.close(r)); rmSync(work, { recursive: true, force: true }); });

const exportWith = (pgDump: string, env: Record<string, string> = {}) => {
  seen = [];
  return run("bash", [script], { env: {
    PATH: process.env.PATH!, BACKUP_DATABASE_URL: "postgresql://reader:pw@db.invalid:5432/postgres",
    BACKUP_BUCKET: "synthetic-backups", PG_DUMP: pgDump,
    METADATA_TOKEN_URL: `${base}/token`, GCS_UPLOAD_BASE: `${base}/upload`, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", ...env,
  } });
};

test("uploads one gzipped dump under a dated name, never over an existing file, and prints no contents", async () => {
  answer = "ok";
  const r = await exportWith(fakePgDump("ok", DUMP));
  assert.equal(seen.length, 2);
  const [tok, up] = seen;
  assert.equal(tok.headers["metadata-flavor"], "Google");
  assert.equal(up.method, "POST");
  assert.equal(up.headers.authorization, "Bearer tok-synthetic");
  assert.equal(up.headers["content-type"], "application/gzip");
  const url = new URL(up.url, "http://x");
  assert.equal(url.pathname, "/upload/b/synthetic-backups/o");
  assert.equal(url.searchParams.get("uploadType"), "media");
  assert.equal(url.searchParams.get("ifGenerationMatch"), "0", "the upload fails rather than replace a file");
  assert.match(url.searchParams.get("name")!, /^db-export\/\d{4}\/\d{2}\/\d{2}\/smb-\d{8}T\d{6}Z\.sql\.gz$/);
  assert.equal(gunzipSync(up.body).toString(), `-- smb-backup format ${FORMAT}\n${DUMP}`, "the dump, under a line naming its format");
  assert.match(r.stdout, /Uploaded gs:\/\/synthetic-backups\/db-export\/.*\.sql\.gz \(\d+ bytes\)/);
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
  assert.ok(!r.stdout.includes("pw@"), "nor the database password");
});

test("asks pg_dump for data only, for each listed table by name, and fails if one is missing", async () => {
  answer = "ok";
  await exportWith(fakePgDump("args", DUMP));
  const args = readFileSync(join(work, "args.args"), "utf8").trim().split("\n");
  for (const a of ["--data-only", "--strict-names"]) assert.ok(args.includes(a), a);
  const asked = args.filter(a => a.startsWith("--table=")).map(a => a.slice("--table=".length)).sort();
  assert.deepEqual(asked, [...BACKED_UP].sort());
  assert.ok(!args.some(a => a.includes("*") || a.startsWith("--exclude")), "no patterns: every table is named");
  for (const t of ["auth.users", "auth.identities", "public.memories", "public.memory_cues", "public.friendships",
    "public.projects", "public.todos", "public.rooms", "public.room_turns", "public.access_tokens"]) assert.ok(asked.includes(t), t);
});

test("backup/tables.txt names every table the migrations create, once, and nothing else", () => {
  const migrations = readdirSync(join(root, "supabase/migrations")).map(f => readFileSync(join(root, "supabase/migrations", f), "utf8")).join("\n");
  const created = [...migrations.matchAll(/create table (?:if not exists )?(public\.[a-z_]+)/gi)].map(m => m[1].toLowerCase());
  const all = listed.map(([t]) => t);
  assert.equal(new Set(all).size, all.length, "a table is listed twice");
  for (const t of created) assert.ok(all.includes(t), `${t} is not in backup/tables.txt: back it up (backup) or leave it out (skip)`);
  for (const t of all.filter(t => t.startsWith("public."))) assert.ok(created.includes(t), `${t} is listed but no migration creates it`);
  assert.deepEqual(all.filter(t => !t.startsWith("public.")).sort(), ["auth.identities", "auth.users"]);
  for (const [t, k] of listed) assert.ok(["backup", "skip"].includes(k), `${t}: ${k}`);
  for (const t of ["public.brain_sessions", "public.oauth_codes", "public.room_presence", "public.import_runs"]) assert.ok(LEFT_OUT.includes(t), t);
});

// The tables each backup format holds. Changing the backed-up list without
// raising "format" in backup/tables.txt would make restore.sh read an older
// backup as if it had today's tables; raise the format and add its list here.
const FORMATS: Record<string, string[]> = {
  "2": ["auth.identities", "auth.users", "public.access_tokens", "public.blocks", "public.brain_maintenance", "public.brain_settings",
    "public.disclaimer_acceptances", "public.dream_proposals", "public.friend_holds", "public.friend_invites", "public.friend_requests",
    "public.friend_sent", "public.friendships", "public.memories", "public.memory_cues", "public.memory_links", "public.memory_provenance",
    "public.memory_shares", "public.migration_links", "public.migration_map", "public.migration_runs", "public.migration_todos",
    "public.oauth_clients", "public.profiles", "public.project_log", "public.projects", "public.room_turns", "public.rooms",
    "public.sleep_cycles", "public.todos", "public.username_holds"],
};

FORMATS["3"] = [...FORMATS["2"], "public.admin_recall_changes"].sort();
FORMATS["4"] = [...FORMATS["3"], "public.openai_consent_log"].sort();
FORMATS["5"] = [...FORMATS["4"], "public.legal_acceptances"].sort();
FORMATS["6"] = [...FORMATS["5"], "public.billing_accounts", "public.billing_places"].sort();

test("the backed-up table list is the one its format names", () => {
  assert.match(FORMAT, /^\d+$/, "backup/tables.txt has a format line");
  assert.ok(FORMATS[FORMAT], `format ${FORMAT} has no pinned table list in this test`);
  assert.deepEqual([...BACKED_UP].sort(), FORMATS[FORMAT],
    "the backed-up tables changed: raise format in backup/tables.txt and pin the new list here");
});

test("a dump that holds rows of a table left out on purpose is never uploaded", async () => {
  answer = "ok";
  const r = exportWith(fakePgDump("extra", dumpOf([...BACKED_UP, "public.brain_sessions"])));
  await assert.rejects(r, (e: any) => /rows for public\.brain_sessions, which a backup must not hold/.test(e.stderr) && !e.stderr.includes(SECRET));
  assert.equal(seen.length, 0);
});

test("a dump that lacks a listed table is never uploaded", async () => {
  answer = "ok";
  const r = exportWith(fakePgDump("noid", dumpOf(BACKED_UP.filter(t => t !== "auth.identities"))));
  await assert.rejects(r, (e: any) => /no rows section for auth\.identities/.test(e.stderr) && /Nothing was uploaded/.test(e.stderr)
    && !e.stderr.includes(SECRET));
  assert.equal(seen.length, 0);
});

test("a dump with anything but table rows in it is never uploaded", async () => {
  answer = "ok";
  for (const [name, extra] of [["sql", "DELETE FROM public.memories;\n"], ["meta", "\\! rm -rf /\n"],
    ["twice", "COPY public.memories (id, summary) FROM stdin;\n\\.\n"]] as const) {
    await assert.rejects(exportWith(fakePgDump(name, dumpOf(BACKED_UP, extra))),
      (e: any) => /line \d+ is not something pg_dump writes|twice/.test(e.stderr) && !e.stderr.includes(SECRET), name);
    assert.equal(seen.length, 0, name);
  }
});

test("pg_dump failing (a listed table that isn't there) is never uploaded", async () => {
  answer = "ok";
  const bin = join(work, "fail.sh");
  writeFileSync(bin, "#!/usr/bin/env bash\necho 'pg_dump: error: no matching tables were found for pattern' >&2\nexit 1\n");
  chmodSync(bin, 0o755);
  await assert.rejects(exportWith(bin), (e: any) => /pg_dump failed; nothing was uploaded/.test(e.stderr));
  assert.equal(seen.length, 0);
});

test("a dump that stopped early is never uploaded", async () => {
  answer = "ok";
  await assert.rejects(exportWith(fakePgDump("cut", DUMP.slice(0, 80))), (e: any) => /did not finish/.test(e.stderr));
  assert.equal(seen.length, 0);
});

test("a name that is already taken fails the job instead of replacing the file", async () => {
  answer = "exists";
  await assert.rejects(exportWith(fakePgDump("exists", DUMP)), (e: any) => /nothing was replaced/.test(e.stderr));
});

test("an upload the bucket stored at another size fails the job", async () => {
  answer = "short";
  await assert.rejects(exportWith(fakePgDump("short", DUMP)), (e: any) => /reports \d+ size, not \d+ bytes/.test(e.stderr));
});

test("refuses a folder that could reach outside the backup prefix, and a run with nowhere to put the file", async () => {
  await assert.rejects(exportWith(fakePgDump("p1", DUMP), { BACKUP_PREFIX: "../migration" }), (e: any) => e.code === 2);
  await assert.rejects(exportWith(fakePgDump("p2", DUMP), { BACKUP_PREFIX: "/abs" }), (e: any) => e.code === 2);
  // The alert test in docs/BACKUP.md: refused before the database is read.
  await assert.rejects(exportWith(fakePgDump("alert", DUMP), { BACKUP_PREFIX: "/alert-test" }), (e: any) => e.code === 2);
  assert.ok(!existsSync(join(work, "alert.args")), "pg_dump never ran");
  await assert.rejects(exportWith(fakePgDump("p3", DUMP), { BACKUP_BUCKET: "" }), (e: any) => e.code === 2);
  // A local run (tests, drills) never uploads, even with a bucket still set.
  await assert.rejects(exportWith(fakePgDump("p4", DUMP), { BACKUP_OUT: work }), (e: any) => e.code === 2 && /not both/.test(e.stderr));
  assert.equal(seen.length, 0);
});
