// A memory edit that races an archive. The edit reads the memory as active,
// then its write waits while another session archives it. Asking for the
// status the memory had must not write that status, so the write that lands
// after the archive can't make the memory active again past the memory cap's
// transaction. Two real database sessions are needed to hold the row, so this
// talks to the local database container with `docker exec … psql`, like
// migration-race.test.ts: it never reaches anything but the local stack. In CI
// a missing container fails the test; on a machine without one it is skipped
// and says so. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { signUp, startServer, web } from "./harness.js";

const CONTAINER = "supabase_db_selective-memory-brain";
const running = (() => {
  try { return execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER], { encoding: "utf8" }).trim() === "true"; }
  catch { return false; }
})();
if (!running && process.env.CI) throw new Error(`the local database container ${CONTAINER} is not running`);
const skip = running ? false : `the local database container ${CONTAINER} is not running here`;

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

/** Waits until some session is waiting on a lock the session with this backend pid holds. */
async function blockedBy(pid: string, ms = 20000) {
  const end = Date.now() + ms;
  while (sql(`select count(*) from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`) === "0") {
    if (Date.now() > end) throw new Error(`nothing waited on the session ${pid}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

test("an edit that asks for the status a memory already has never writes it: archived meanwhile, it stays archived", { skip }, async () => {
  const h = await startServer({ maxMemories: 2 });
  try {
    const u = await signUp();
    const write = async (summary: string) => {
      const r = await web(h, u, "/memories", { body: { summary, cues: [summary.split(" ")[1]] } });
      assert.ok(r.status < 300, JSON.stringify(r.body));
      return r.body.id as string;
    };
    const m = await write("Synthetic sailing log notes");
    await write("Synthetic chess opening notes");
    const holder = new Session();
    holder.send(`begin; select pg_backend_pid(); select 'pid-shown'; select id from public.memories where id = '${m}' for update; select 'held';`);
    const out = await holder.until("held");
    const pid = out.split("\n").find(l => /^\d+$/.test(l))!;
    // The edit reads the memory as active, then waits for the row.
    const edit = web(h, u, `/memories/${m}`, { method: "PATCH", body: { status: "active", salience: 0.3 } });
    await blockedBy(pid);
    // Meanwhile the memory is archived.
    holder.send(`update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where id = '${m}'; commit; select 'archived';`);
    await holder.until("archived");
    await holder.close();
    const r = await edit;
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const now = (await web(h, u, `/memories/${m}`)).body;
    assert.equal(now.status, "archived", "the edit did not make the memory active again");
    assert.equal(now.salience, 0.3, "the edit itself went through");
    // The room the archive made is there to use, up to the cap and not past it.
    await write("Synthetic pottery glaze notes");
    assert.equal((await web(h, u, "/memories?status=active&limit=50")).body.total, 2, "the account is at its cap, not past it");
  } finally { await h.stop(); }
});
