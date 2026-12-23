// A restore stops, saving nothing more, when memory is paused while it runs:
// each restore save that the database can answer "paused" turns that answer
// into the 423 refusal, and the piece is let go with the code "paused" so the
// app can say what to do. The PR 90 review found that the unit tests missed a
// planted defect that dropped this handling during restore (only end-to-end
// tests caught it); these pin it at each place it happens. Fake database,
// synthetic data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain, BrainError } from "../../src/brain.js";

const OWNER = "owner-1";
const RUN = "0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a50";

type Op = [string, ...unknown[]];
interface Query { table: string; ops: Op[] }

/** A fake database: reads answer from `rows` by table, rpcs from `rpc` by name. */
function rig(rows: Record<string, unknown[]>, rpc: Record<string, unknown>) {
  const queries: Query[] = [];
  const rpcs: [string, any][] = [];
  const db = {
    from(table: string) {
      const q: Query = { table, ops: [] };
      queries.push(q);
      const run = (single: boolean) => {
        const data = rows[table] ?? [];
        return Promise.resolve({ data: single ? data[0] ?? null : data, error: null });
      };
      const chain: any = new Proxy({}, {
        get(_t, name: string) {
          if (name === "then") return (ok: any, bad: any) => run(false).then(ok, bad);
          if (name === "maybeSingle" || name === "single") return () => run(true);
          return (...args: unknown[]) => { q.ops.push([name, ...args]); return chain; };
        },
      });
      return chain;
    },
    async rpc(name: string, args: unknown) {
      rpcs.push([name, args]);
      return { data: rpc[name] ?? null, error: null };
    },
  };
  const brain = new Brain(db as any, OWNER, { embedMany: async (t: string[]) => t.map(() => [1, 2]) } as any, { semanticThreshold: 0.45, sweepLimit: 5 });
  return { brain, queries, rpcs };
}

const awake = { brain_settings: [{ paused: false, onboarded: true, review_writes: false }] };
const is423 = (e: unknown) => e instanceof BrainError && e.status === 423;

test("restore: cues added while memory is paused are refused with 423", async () => {
  const r = rig(awake, { import_cues_add: { outcome: "paused" } });
  const restorer = (r.brain as any).restorer;
  await assert.rejects(restorer.addImportedCues([{ memory_id: "m1" }], "add restored cues"), is423);
  assert.deepEqual(r.rpcs.map(([n]) => n), ["import_cues_add"]);
});

test("restore: a chunk's receipt saved while memory is paused is refused with 423", async () => {
  const r = rig(awake, { import_chunk_write: { outcome: "paused" } });
  const restorer = (r.brain as any).restorer;
  await assert.rejects(restorer.saveEmptyChunk({ run: RUN, piece: 0, chunk: 0, claim: "c1" }, []), is423);
  assert.equal(r.rpcs[0][1].p_ops.length, 0);
});

test("restore: a chunk of memories saved while memory is paused is refused with 423", async () => {
  const r = rig(awake, { import_chunk_write: { outcome: "paused" } });
  await assert.rejects(r.brain.write("import", [{ summary: "Synthetic sailing log", cues: ["sailing"] }],
    { ownerApproved: false, chunk: { run: RUN, piece: 0, chunk: 0, claim: "c1", map: (x: unknown[]) => x as any } }), is423);
});

test("restore: a links piece that finds memory paused stops with 423 and lets the piece go as paused", async () => {
  const r = rig({ ...awake, import_runs: [{ memory_pieces: 1, pieces_total: 2, id_map: {} }] },
    { import_piece_claim: { state: "claimed", claim: "c1" }, import_links_write: { outcome: "paused" } });
  await assert.rejects(r.brain.importPiece(RUN, 1, { memory_links: [], dream_proposals: [] }), is423);
  assert.deepEqual(r.rpcs.map(([n]) => n), ["import_piece_claim", "import_links_write"]);
  const letGo = r.queries.find(q => q.table === "import_run_pieces" && q.ops.some(o => o[0] === "update"))!;
  const update = letGo.ops.find(o => o[0] === "update")![1] as Record<string, unknown>;
  assert.equal(update.claim, null);
  assert.equal(update.last_error, "paused");
  assert.ok(letGo.ops.some(o => o[0] === "eq" && o[1] === "owner_id" && o[2] === OWNER));
  assert.ok(letGo.ops.some(o => o[0] === "eq" && o[1] === "claim" && o[2] === "c1"));
});

test("restore: a links piece is not saved at all while memory is already paused", async () => {
  const r = rig({ brain_settings: [{ paused: true, onboarded: true, review_writes: false }], import_runs: [{ memory_pieces: 1, pieces_total: 2, id_map: {} }] },
    { import_piece_claim: { state: "claimed", claim: "c1" } });
  await assert.rejects(r.brain.importPiece(RUN, 1, { memory_links: [], dream_proposals: [] }), is423);
  assert.deepEqual(r.rpcs.map(([n]) => n), ["import_piece_claim"]);
});
