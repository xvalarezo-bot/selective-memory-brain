// A consolidation's refutation whose answer is lost on the way back. The
// refutation committed in the database, but the server never heard: sending
// the same plan again must finish the cycle, not refuse it because the
// refuted memory is no longer active (it used to answer 400 and leave the
// cycle unfinished). Migration 20270113000000 records the step in the same
// transaction as the refutation. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { parseConsolidationPlan } from "../../src/maintenance.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };

async function reasons(...ids: string[]) {
  const { data } = await admin.from("memories").select("id, status, archive_reason").in("id", ids);
  return ids.map(id => { const r = (data ?? []).find(x => x.id === id)!; return [r.status, r.archive_reason]; });
}

for (const lostAt of [1, 2]) {
  test(`the same plan sent again after refutation ${lostAt}'s answer was lost finishes the cycle, refuting each memory once`, async () => {
    const u = await signUp();
    const brain = new Brain(db, u.id, createEmbedder("hash"), opts);
    const [k1, d1, k2, d2] = await brain.write("owner", [
      { summary: "Synthetic: the ferry leaves at ten", cues: ["synthetic ferry"] },
      { summary: "Synthetic: the ferry leaves at nine", cues: ["synthetic ferry time"] },
      { summary: "Synthetic: the market opens at eight", cues: ["synthetic market"] },
      { summary: "Synthetic: the market opens at seven", cues: ["synthetic market hours"] },
    ]);
    const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
    const plan = parseConsolidationPlan({ cycle_id, merges: [], contradictions: [{ keep_id: k1.id, drop_id: d1.id }, { keep_id: k2.id, drop_id: d2.id }] });
    // A connection that loses the answer to one refutation after it committed.
    let refutes = 0;
    const lossy = {
      from: (t: string) => admin.from(t),
      rpc: async (name: string, args: unknown) => {
        const r = await admin.rpc(name, args as any);
        if (name === "memory_refute" && ++refutes === lostAt) return { data: null, error: { message: "Synthetic: connection reset" } };
        return r;
      },
    };
    await assert.rejects(new Brain(lossy as any, u.id, createEmbedder("hash"), opts).consolidate("Claude", plan), /connection reset/);
    // The refutation itself happened.
    assert.deepEqual((await reasons(lostAt === 1 ? d1.id : d2.id))[0], ["archived", "REFUTED"]);

    const done = await brain.consolidate("Claude", plan);
    assert.equal(done.refuted.length, 2);
    assert.deepEqual(await reasons(d1.id, d2.id), [["archived", "REFUTED"], ["archived", "REFUTED"]]);
    const { data: cyc } = await admin.from("sleep_cycles").select("consolidation, refuted, progress").eq("id", cycle_id).single();
    assert.equal((cyc as any).consolidation, "done");
    assert.equal((cyc as any).refuted, 2);
    assert.deepEqual([...(cyc as any).progress.refuted].sort(), [0, 1], "each step is recorded once");
  });
}

test("a refutation for a cycle that is no longer being consolidated changes nothing", async () => {
  const u = await signUp();
  const brain = new Brain(db, u.id, createEmbedder("hash"), opts);
  const [k, d] = await brain.write("owner", [
    { summary: "Synthetic: the pool shuts at nine", cues: ["synthetic pool"] },
    { summary: "Synthetic: the pool shuts at eight", cues: ["synthetic pool hours"] },
  ]);
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const { data, error } = await admin.rpc("memory_refute", { p_owner: u.id, p_keep: k.id, p_drop: d.id, p_cycle: cycle_id, p_index: 0 });
  assert.equal(error, null);
  assert.equal(data, "lost", "the cycle is still pending, not being consolidated");
  assert.deepEqual(await reasons(d.id), [["active", null]]);
});
