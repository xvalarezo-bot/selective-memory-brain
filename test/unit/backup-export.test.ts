// backup/export.sh against a stand-in pg_dump and a stand-in Cloud Storage:
// what it asks pg_dump for, where and how it uploads, and that it never
// uploads a dump that didn't finish or replaces a file that is already there.
// The real dump and restore are proven by test/drill/restore-drill.test.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const root = join(import.meta.dirname, "..", "..");
const script = join(root, "backup/export.sh");
const work = mkdtempSync(join(tmpdir(), "smb-export-"));
const SECRET = "synthetic-row-text-that-must-not-be-printed";
const DUMP = `--\n-- PostgreSQL database dump\n--\nCOPY public.memories (id, summary) FROM stdin;\n1\t${SECRET}\n\\.\n\n--\n-- PostgreSQL database dump complete\n--\n`;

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
  assert.equal(gunzipSync(up.body).toString(), DUMP);
  assert.match(r.stdout, /Uploaded gs:\/\/synthetic-backups\/db-export\/.*\.sql\.gz \(\d+ bytes\)/);
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
  assert.ok(!r.stdout.includes("pw@"), "nor the database password");
});

test("asks pg_dump for data only: every public table, the sign-in records, without running state", async () => {
  answer = "ok";
  await exportWith(fakePgDump("args", DUMP));
  const args = readFileSync(join(work, "args.args"), "utf8").trim().split("\n");
  for (const a of ["--data-only", "--table=public.*", "--table=auth.users", "--table=auth.identities"]) assert.ok(args.includes(a), a);
  const left = args.filter(a => a.startsWith("--exclude-table-data=")).map(a => a.split("=")[1]).sort();
  assert.deepEqual(left, ["public.brain_sessions", "public.import_run_chunks", "public.import_run_pieces", "public.import_runs",
    "public.oauth_codes", "public.room_presence", "public.session_recalls", "public.social_attempts"]);
  // Each left-out table must exist, or a renamed table's rows would quietly be kept.
  const migrations = readdirSync(join(root, "supabase/migrations")).map(f => readFileSync(join(root, "supabase/migrations", f), "utf8")).join("\n");
  for (const t of left) assert.match(migrations, new RegExp(`create table ${t.replace(".", "\\.")} \\(`), t);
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
  await assert.rejects(exportWith(fakePgDump("p3", DUMP), { BACKUP_BUCKET: "" }), (e: any) => e.code === 2);
  assert.equal(seen.length, 0);
});
