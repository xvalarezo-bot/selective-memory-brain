// A staged write racing a migration cleanup, in both orders. staged_supersedes
// is an array with no foreign key, so the memories_staged_targets trigger
// locks the memories it names as a foreign key would. Two real database
// sessions are needed to hold a transaction open, so this talks to the local
// database container with `docker exec … psql`, like rls-auto-enable.test.ts:
// it never reaches anything but the local stack. In CI a missing container
// fails the test; on a machine without one it is skipped and says so.
// Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import { signUp, type User } from "./harness.js";
import { createEmbedder } from "../../src/embeddings.js";
import { parseImport, runImport } from "../../src/migration.js";
import { REV, fixture } from "../unit/migration-fixture.js";

const CONTAINER = "supabase_db_selective-memory-brain";
const running = (() => {
  try { return execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER], { encoding: "utf8" }).trim() === "true"; }
  catch { return false; }
})();
if (!running && process.env.CI) throw new Error(`the local database container ${CONTAINER} is not running`);
const skip = running ? false : `the local database container ${CONTAINER} is not running here`;

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const sql = (text: string) => execFileSync("docker", ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-Atq"],
  { input: text, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

/** A psql session that stays open, so a transaction can be held across steps. */
class Session {
  private p: ChildProcessWithoutNullStreams;
  private out = "";
  private exited: Promise<number | null>;
  constructor() {
    this.p = spawn("docker", ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-Atq"]);
    this.p.stdout.on("data", d => { this.out += String(d); });
    this.p.stderr.on("data", d => { this.out += String(d); });
    this.exited = new Promise(r => this.p.on("exit", r));
  }
  send(text: string) { this.p.stdin.write(`${text}\n`); }
  /** Waits for a line psql printed, as the answer to `select '<mark>'`. */
  async until(mark: string, ms = 20000) {
    const end = Date.now() + ms;
    while (!this.out.split("\n").includes(mark)) {
      if (Date.now() > end) throw new Error(`psql never printed ${mark}: ${this.out}`);
      await new Promise(r => setTimeout(r, 50));
    }
    return this.out;
  }
  async close() { this.p.stdin.end("\\q\n"); await this.exited; return this.out; }
}

/** Waits until a session running a query with this marker is waiting on a lock. */
async function waitsOnLock(marker: string, ms = 20000) {
  const end = Date.now() + ms;
  while (sql(`select count(*) from pg_stat_activity where wait_event_type = 'Lock' and query like '%${marker}%' and query not like '%pg_stat_activity%'`) !== "1") {
    if (Date.now() > end) throw new Error(`no session with ${marker} is waiting on a lock`);
    await new Promise(r => setTimeout(r, 50));
  }
}

const stagedInsert = (owner: string, target: string, marker: string) => `
select /* ${marker} */ public.memory_insert_capped(
  p_owner => '${owner}', p_max => 0, p_actor => 'claude', p_owner_approved => false, p_type => 'semantic',
  p_summary => 'Synthetic staged correction ${marker}', p_summary_norm => 'synthetic staged correction ${marker}', p_body => null,
  p_salience => 0.5, p_strength => 0.6, p_valence => 0, p_claim_kind => null, p_status => 'staged',
  p_staged_supersedes => array['${target}']::uuid[], p_staged_reason => 'SUPERSEDED');`;

async function imported(): Promise<{ u: User; run: string; target: string }> {
  const u = await signUp();
  const f = fixture();
  const report = await runImport(admin as any, createEmbedder("hash"), u.id, parseImport(f.file, f.manifest, REV));
  const { data } = await admin.from("migration_map").select("memory_id").eq("owner_id", u.id).eq("source_id", "node-a1").single();
  return { u, run: report.migration_id, target: data!.memory_id };
}

test("a staged write that waits for a cleanup drops the memory the cleanup removed", { skip }, async () => {
  const { u, run, target } = await imported();
  const cleanup = new Session();
  cleanup.send(`begin; select public.migration_cleanup('${u.id}', '${run}')->>'outcome'; select 'cleaned';`);
  const out = await cleanup.until("cleaned");
  assert.ok(out.includes("removed"), out);
  const writer = new Session();
  writer.send(`${stagedInsert(u.id, target, "race_after")} select 'written';`);
  await waitsOnLock("race_after");
  cleanup.send("commit;");
  await writer.until("written");
  await Promise.all([cleanup.close(), writer.close()]);
  const { data } = await admin.from("memories").select("status, staged_supersedes").eq("owner_id", u.id);
  assert.deepEqual(data, [{ status: "staged", staged_supersedes: [] }], "only the staged write is left, pointing at nothing gone");
});

test("a staged write that commits first blocks the cleanup", { skip }, async () => {
  const { u, run, target } = await imported();
  const writer = new Session();
  writer.send(`begin; ${stagedInsert(u.id, target, "race_before")} select 'written';`);
  await writer.until("written");
  const cleanup = new Session();
  cleanup.send(`select /* race_cleanup */ public.migration_cleanup('${u.id}', '${run}')::text; select 'cleaned';`);
  await waitsOnLock("race_cleanup");
  writer.send("commit;");
  const out = await cleanup.until("cleaned");
  await Promise.all([cleanup.close(), writer.close()]);
  const result = JSON.parse(out.split("\n").find(l => l.startsWith("{"))!);
  assert.equal(result.outcome, "blocked");
  assert.equal(result.staged_supersedes, 1);
  const { data } = await admin.from("memories").select("id").eq("owner_id", u.id).eq("id", target);
  assert.equal(data!.length, 1, "the migrated memory is still there");
});

test("a staged write keeps only memories of its own account that exist", { skip }, async () => {
  const { u, target } = await imported();
  const other = await imported();
  const gone = "00000000-0000-4000-8000-000000000001";
  const id = sql(`select public.memory_insert_capped(
    p_owner => '${u.id}', p_max => 0, p_actor => 'claude', p_owner_approved => false, p_type => 'semantic',
    p_summary => 'Synthetic staged mix', p_summary_norm => 'synthetic staged mix', p_body => null,
    p_salience => 0.5, p_strength => 0.6, p_valence => 0, p_claim_kind => null, p_status => 'staged',
    p_staged_supersedes => array['${gone}', '${other.target}', '${target}']::uuid[], p_staged_reason => 'SUPERSEDED');`);
  const { data } = await admin.from("memories").select("staged_supersedes").eq("id", id).single();
  assert.deepEqual(data!.staged_supersedes, [target]);
  // An update that adds a missing id and a repeat keeps the real one once.
  sql(`update public.memories set staged_supersedes = array['${target}', '${gone}']::uuid[] || staged_supersedes where id = '${id}'`);
  const again = await admin.from("memories").select("staged_supersedes").eq("id", id).single();
  assert.deepEqual(again.data!.staged_supersedes, [target]);
});
