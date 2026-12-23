// A consolidation's refutation whose answer is lost on the way back. The
// refutation committed in the database, but the server never heard: sending
// the same plan again must finish the cycle, not refuse it because the
// refuted memory is no longer active (it used to answer 400 and leave the
// cycle unfinished). Migration 20270113000000 records the step in the same
// transaction as the refutation, and a merge's record sets only its own
// step, so it never erases a refutation another app recorded. Synthetic data only.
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

// Two apps send the same plan at once (one merge, two contradictions): app A
// saves the merge but hasn't recorded it yet; app B resumes the plan, records
// the merge and the first refutation, and then the owner turns Pause or
// Review on. When app A records its merge, the refutation app B recorded must
// survive: the server used to write its whole, older copy of the progress
// back, erasing it, and the plan sent again then answered 400.
for (const setting of ["paused", "review_writes"] as const) {
  test(`overlapping apps: an older app's merge record keeps the refutation another app recorded (${setting === "paused" ? "Pause" : "Review"} came on)`, async () => {
    const u = await signUp();
    const brain = new Brain(db, u.id, createEmbedder("hash"), opts);
    const [m1, m2, k1, d1, k2, d2] = await brain.write("owner", [
      { summary: "Synthetic: the ferns need water on Mondays", cues: ["synthetic ferns"] },
      { summary: "Synthetic: water the ferns each Monday", cues: ["synthetic fern chores"] },
      { summary: "Synthetic: the ferry leaves at ten", cues: ["synthetic ferry"] },
      { summary: "Synthetic: the ferry leaves at nine", cues: ["synthetic ferry time"] },
      { summary: "Synthetic: the market opens at eight", cues: ["synthetic market"] },
      { summary: "Synthetic: the market opens at seven", cues: ["synthetic market hours"] },
    ]);
    const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
    const plan = parseConsolidationPlan({ cycle_id,
      merges: [{ ids: [m1.id, m2.id], summary: "Synthetic: the ferns are watered on Mondays", cues: ["synthetic ferns", "synthetic Monday chores"] }],
      contradictions: [{ keep_id: k1.id, drop_id: d1.id }, { keep_id: k2.id, drop_id: d2.id }] });
    const setTo = async (on: boolean) => {
      const { error } = await admin.from("brain_settings").upsert({ owner_id: u.id, [setting]: on }, { onConflict: "owner_id" });
      assert.equal(error, null);
    };
    assert.equal((await admin.from("brain_settings").upsert({ owner_id: u.id, paused: false, review_writes: false }, { onConflict: "owner_id" })).error, null);

    // App A: its merge saves, then it stalls before recording the step.
    let reached!: () => void, release!: () => void;
    const atGate = new Promise<void>(r => { reached = r; });
    const gate = new Promise<void>(r => { release = r; });
    let gated = false;
    const appA = {
      from: (t: string) => admin.from(t),
      rpc: async (name: string, args: unknown) => {
        const r = await admin.rpc(name, args as any);
        if (name === "memory_write_batch" && !gated) { gated = true; reached(); await gate; }
        return r;
      },
    };
    const runA = new Brain(appA as any, u.id, createEmbedder("hash"), opts).consolidate("Claude", plan).then(() => "finished", e => e);
    await atGate;

    // App B: resumes the same plan; the owner switches the setting on right
    // after its first refutation commits.
    const appB = {
      from: (t: string) => admin.from(t),
      rpc: async (name: string, args: any) => {
        const r = await admin.rpc(name, args);
        if (name === "memory_refute" && args.p_index === 0) await setTo(true);
        return r;
      },
    };
    await assert.rejects(new Brain(appB as any, u.id, createEmbedder("hash"), opts).consolidate("Claude", plan),
      (e: any) => (setting === "paused" ? e.status === 423 : e.status === 409));
    assert.deepEqual((await reasons(d1.id))[0], ["archived", "REFUTED"]);

    // App A goes on: it records its merge, then stops at the setting.
    release();
    assert.ok((await runA) instanceof Error, "app A stops at the setting too");
    const { data: mid } = await admin.from("sleep_cycles").select("progress").eq("id", cycle_id).single();
    assert.deepEqual((mid as any).progress.refuted, [0], "app B's refutation is still recorded");

    // The owner switches it off again; the same plan finishes the cycle.
    await setTo(false);
    const done = await brain.consolidate("Claude", plan);
    assert.equal(done.refuted.length, 2);
    assert.deepEqual(await reasons(d1.id, d2.id), [["archived", "REFUTED"], ["archived", "REFUTED"]]);
    assert.deepEqual((await reasons(m1.id, m2.id)).map(([s]) => s), ["archived", "archived"]);
    const { data: cyc } = await admin.from("sleep_cycles").select("consolidation, merged, refuted, progress").eq("id", cycle_id).single();
    assert.deepEqual([(cyc as any).consolidation, (cyc as any).merged, (cyc as any).refuted], ["done", 1, 2]);
    assert.deepEqual([...(cyc as any).progress.refuted].sort(), [0, 1]);
  });
}

test("a merge's record for a cycle no longer being consolidated changes nothing", async () => {
  const u = await signUp();
  const brain = new Brain(db, u.id, createEmbedder("hash"), opts);
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const { data, error } = await admin.rpc("consolidate_merge_progress", { p_owner: u.id, p_cycle: cycle_id, p_index: 0, p_step: { id: cycle_id, done: true } });
  assert.equal(error, null);
  assert.equal(data, "lost");
  const { data: cyc } = await admin.from("sleep_cycles").select("consolidation, progress").eq("id", cycle_id).single();
  assert.equal((cyc as any).consolidation, "pending");
  assert.equal((cyc as any).progress?.merges?.["0"], undefined);
});
