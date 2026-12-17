// PR 59 round 7, as Xavier asked: two real database sessions, a restore's
// links write and a pause. Whichever takes the owner's settings row first
// goes first: a pause waits for a links write that holds it, and a links
// write after a committed pause saves nothing. Local database only.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { admin, signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
before(() => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
});

/** One psql session running `sql`; resolves with its output and how long it took. */
function session(sql: string): Promise<{ out: string; ms: number }> {
  const t = Date.now();
  return new Promise((resolve, reject) => {
    const p = spawn("psql", [dbUrl, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", d => out += d);
    p.stderr.on("data", d => err += d);
    p.on("error", reject);
    p.on("close", code => code === 0 ? resolve({ out: out.trim(), ms: Date.now() - t }) : reject(new Error(`psql ${code}: ${err}`)));
    p.stdin.end(sql);
  });
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function fixture() {
  const db = admin();
  const { id } = await signUp();
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 10000 });
  const run = await brain.startImportRun({ fingerprint: "7".repeat(64), pieces: 2, memory_pieces: 1, memories: 2 });
  await brain.importPiece(run.id, 0, { memories: [{ summary: "Rain barrel overflow fix", cues: ["rain barrel"] }, { summary: "Gutter cleaning in autumn", cues: ["gutters"] }] });
  const { data: mems } = await db.from("memories").select("id").eq("owner_id", id).order("id");
  const [a, b] = mems!.map(m => m.id as string);
  const { data: claimed, error } = await db.rpc("import_piece_claim", {
    p_owner: id, p_run: run.id, p_piece: 1, p_hash: createHash("sha256").update("links").digest("hex"), p_lapse_seconds: 600,
  });
  assert.ifError(error);
  const claim = (claimed as { claim: string }).claim;
  const write = `select public.import_links_write('${id}', '${run.id}', 1, '${claim}',
    '[{"from":"${a}","to":"${b}","type":"supports","note":null}]'::jsonb, '[]'::jsonb, 0, 50, 0)->>'outcome'`;
  const links = async () => (await db.from("memory_links").select("id").eq("owner_id", id)).data!.length;
  return { db, id, brain, run, write, links };
}

test("a pause waits for a links write that took the settings row first, then sees it saved", async () => {
  const { id, brain, run, write, links } = await fixture();
  const writer = session(`begin; ${write}; select pg_sleep(1.5); commit;`);
  await sleep(500); // the writer holds the settings row now
  const pause = await session(`update public.brain_settings set paused = true where owner_id = '${id}';`);
  const w = await writer;
  assert.equal(w.out.split("\n")[0], "committed");
  assert.ok(pause.ms >= 600, `the pause waited for the writer (${pause.ms} ms)`);
  assert.equal(await links(), 1);
  assert.equal((await brain.settings()).paused, true);
  assert.equal((await brain.importRunStatus(run.id)).status, "done", "a receipt saved before the pause stays readable");
});

test("a links write after a committed pause saves nothing and answers paused", async () => {
  const { id, run, write, links, brain } = await fixture();
  const pauser = session(`begin; update public.brain_settings set paused = true where owner_id = '${id}'; select pg_sleep(1); commit;`);
  await sleep(400); // the pause holds the settings row now
  const w = await session(`${write};`);
  await pauser;
  assert.equal(w.out, "paused");
  assert.ok(w.ms >= 300, `the writer waited for the pause (${w.ms} ms)`);
  assert.equal(await links(), 0);
  assert.equal((await brain.importRunStatus(run.id)).status, "running");
});

test("an account with no settings row still has one to lock", async () => {
  const { db, id, write } = await fixture();
  await db.from("brain_settings").delete().eq("owner_id", id);
  const w = await session(`${write};`);
  assert.equal(w.out, "committed");
  const { data } = await db.from("brain_settings").select("paused, onboarded, review_writes").eq("owner_id", id).single();
  assert.deepEqual(data, { paused: false, onboarded: false, review_writes: true }, "the row has the defaults an account without one reads as");
});
