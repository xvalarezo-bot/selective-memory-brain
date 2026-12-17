// Xavier's round 5 review of PR 59: a restored memory deleted to make room,
// a links piece whose receipt was interrupted, and Restore again refused by
// the hourly limit. Synthetic local data only.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { admin, signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";

before(() => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)));

async function fixture(maxMemories = 10000) {
  const db = admin();
  const { id } = await signUp();
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories });
  return { db, id, brain };
}

const garden = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  summary: `Garden bed ${i} planting plan`, body: `Bed ${i}: tomatoes`, cues: [`garden bed ${i}`, `bed ${i} soil`] }));

test("deleting a restored memory to make room lets the stopped piece finish", async () => {
  const { db, id, brain } = await fixture(55);
  const memories = garden(60); // two chunks: 50, then 10 that pass the limit of 55
  const run = await brain.startImportRun({ fingerprint: "e".repeat(64), pieces: 1, memory_pieces: 1, memories: 60 });
  await assert.rejects(brain.importPiece(run.id, 0, { memories }), (e: any) => e.status === 403);
  // The owner makes room by deleting five memories the first chunk restored.
  const { data: restored } = await db.from("memories").select("id").eq("owner_id", id).order("created_at").limit(5);
  for (const r of restored!) assert.equal(await brain.remove(r.id), true);
  const answer = await brain.importPiece(run.id, 0, { memories });
  assert.equal(answer.state, "done");
  const { count } = await db.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", id);
  assert.equal(count, 55);
  const gone = new Set(restored!.map(r => r.id));
  const { data: cues } = await db.from("memory_cues").select("memory_id").eq("owner_id", id);
  assert.ok(cues!.every(c => !gone.has(c.memory_id)), "nothing comes back for a deleted memory");
});

test("a links piece interrupted around its receipt counts as one clean run would", async () => {
  const counts = async (interrupt: boolean) => {
    const { db, brain } = await fixture();
    const memories = garden(4);
    const links = { memory_links: [
      { from_id: memories[0].id, to_id: memories[1].id, type: "supports", status: "active" },
      { from_id: memories[1].id, to_id: memories[2].id, type: "related", status: "active" },
      { from_id: memories[0].id, to_id: "00000000-0000-4000-8000-999999999999", type: "related", status: "active" },
    ], dream_proposals: [
      { a_id: memories[2].id, b_id: memories[3].id, kind: "related", score: 0.7, status: "rejected" },
      { a_id: memories[0].id, b_id: memories[3].id, kind: "duplicate", score: 0.95, status: "rejected" },
    ] };
    const run = await brain.startImportRun({ fingerprint: (interrupt ? "f" : "a").repeat(64), pieces: 2, memory_pieces: 1, memories: 4 });
    await brain.importPiece(run.id, 0, { memories });
    if (interrupt) {
      const real = db.rpc.bind(db) as any;
      let hit = false;
      (db as any).rpc = (name: string, args: any, ...rest: any[]) => {
        // Before: the links are saved, then the receipt write is lost.
        if (!hit && name === "import_piece_finish" && args?.p_result && "links" in args.p_result) { hit = true; throw new Error("interrupted before the receipt"); }
        // After: the links and the receipt are saved together, then the answer is lost.
        if (!hit && name === "import_links_write") { hit = true; return Promise.resolve(real(name, args, ...rest)).then(() => { throw new Error("answer lost"); }); }
        return real(name, args, ...rest);
      };
      await assert.rejects(brain.importPiece(run.id, 1, links), /interrupted|answer lost/);
      (db as any).rpc = real;
    }
    const answer = await brain.importPiece(run.id, 1, links);
    assert.equal(answer.state, "done");
    return (answer as any).result;
  };
  assert.deepEqual(await counts(true), await counts(false));
  assert.deepEqual(await counts(false), { links: 2, links_skipped: 1, dream_rejections: 2 });
});

test("Restore again refused by the hourly limit keeps the finished restore and its receipt", async () => {
  const { db, id, brain } = await fixture();
  const shape = { fingerprint: "b".repeat(64), pieces: 1, memory_pieces: 1, memories: 3 };
  const run = await brain.startImportRun(shape);
  await brain.importPiece(run.id, 0, { memories: garden(3) });
  assert.equal((await brain.importRunStatus(run.id)).status, "done");
  await assert.rejects(brain.startImportRun({ ...shape, again: true }, () => 60), (e: any) => e.status === 429);
  const { data } = await db.from("import_runs").select("id, status").eq("owner_id", id);
  assert.deepEqual(data, [{ id: run.id, status: "done" }]);
  const again = await brain.startImportRun(shape);
  assert.deepEqual([again.id, again.status, again.totals.imported], [run.id, "done", 3]);
});
