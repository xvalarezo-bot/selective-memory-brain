// PR 59 round 6, beside Xavier's round6 tests: a pause that lands while a
// links piece is being saved, the paused code a slow request leaves, and two
// Restore again starts at once. Synthetic local data only.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { admin, signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";

before(() => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)));

async function fixture(fingerprint: string) {
  const db = admin();
  const { id } = await signUp();
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 10000 });
  const memories = Array.from({ length: 3 }, (_, n) => ({ id: randomUUID(), summary: `Compost turning week ${n}`, cues: [`compost week ${n}`] }));
  const [a, b, c] = memories.map(m => m.id);
  const links = {
    memory_links: [{ from_id: a, to_id: b, type: "supports", status: "active" }],
    dream_proposals: [{ a_id: a, b_id: c, kind: "related", score: 0.7, status: "rejected" }],
  };
  const plan = { fingerprint: fingerprint.repeat(64), pieces: 2, memory_pieces: 1, memories: 3 };
  const run = await brain.startImportRun(plan);
  await brain.importPiece(run.id, 0, { memories });
  return { db, id, brain, run, plan, links };
}

const rows = async (db: ReturnType<typeof admin>, id: string) => Promise.all(["memory_links", "dream_proposals"].map(async t => {
  const r = await db.from(t).select("id").eq("owner_id", id);
  assert.ifError(r.error);
  return r.data!.length;
}));

test("a pause that lands just before the links piece is written saves nothing, and the piece finishes after resume", async () => {
  const { db, id, brain, run, links } = await fixture("c");
  const rpc = db.rpc.bind(db) as any;
  (db as any).rpc = async (name: string, ...args: any[]) => {
    if (name === "import_links_write") await brain.updateSettings({ paused: true });
    return rpc(name, ...args);
  };
  try {
    await assert.rejects(brain.importPiece(run.id, 1, links), (e: any) => e.status === 423);
  } finally { (db as any).rpc = rpc; }
  assert.deepEqual(await rows(db, id), [0, 0]);
  const status = await brain.importRunStatus(run.id);
  assert.equal(status.status, "running");
  assert.deepEqual(status.failed?.map(f => [f.piece, f.code, f.final]), [[1, "paused", true]], "a slow request can still learn why");
  const { data: piece } = await db.from("import_run_pieces").select("claim").eq("run_id", run.id).eq("piece", 1).single();
  assert.equal(piece!.claim, null, "the claim is let go");
  await brain.updateSettings({ paused: false });
  assert.equal((await brain.importPiece(run.id, 1, links)).state, "done");
  assert.deepEqual(await rows(db, id), [1, 1]);
  assert.equal((await brain.importRunStatus(run.id)).failed?.length ?? 0, 0);
});

test("a piece saved before the pause still answers with its receipt", async () => {
  const { brain, run, links } = await fixture("d");
  const first = await brain.importPiece(run.id, 1, links);
  await brain.updateSettings({ paused: true });
  assert.deepEqual(await brain.importPiece(run.id, 1, links), first);
});

test("two Restore again starts at the same moment end on one new run", async () => {
  const { db, id, brain, run, plan, links } = await fixture("e");
  await brain.importPiece(run.id, 1, links);
  const [x, y] = await Promise.all([brain.startImportRun({ ...plan, again: true }), brain.startImportRun({ ...plan, again: true })]);
  assert.equal(x.id, y.id);
  assert.notEqual(x.id, run.id);
  const { data } = await db.from("import_runs").select("id").eq("owner_id", id);
  assert.deepEqual(data!.map(r => r.id), [x.id]);
});
