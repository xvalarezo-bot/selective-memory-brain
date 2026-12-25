// With Review on, a consolidation's contradictions are refused, and what the
// refusal tells the app to do has to work. It used to say "send the plan again
// without contradictions" even when the sleep cycle had already started, and
// then that plan was refused too, because a started cycle takes no other.
// Only what the server says changed: nothing it protects did. Each test does
// what the message says. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { parseConsolidationPlan } from "../../src/maintenance.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const brainOn = (conn: unknown, id: string) => new Brain(conn as any, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });
const DROP_THEM = /[Ss]end the plan again without contradictions/;
const STARTED = /review is on.*already started with this plan and takes no other, so don't change it.*the same plan finishes the rest if the owner turns review off.*brain_sleep for a new cycle/;

async function setUp() {
  const u = await signUp();
  const brain = brainOn(admin, u.id);
  const [a, b, k1, d1, k2, d2] = (await brain.write("owner", [
    { summary: "Synthetic: waters the ferns on Monday", cues: ["synthetic ferns"] },
    { summary: "Synthetic: ferns get water on Mondays", cues: ["synthetic fern watering"] },
    { summary: "Synthetic: the train leaves at ten", cues: ["synthetic train"] },
    { summary: "Synthetic: the train leaves at nine", cues: ["synthetic train time"] },
    { summary: "Synthetic: the market opens at eight", cues: ["synthetic market"] },
    { summary: "Synthetic: the market opens at seven", cues: ["synthetic market hours"] },
  ])).map(m => m.id);
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const merge = { ids: [a, b], summary: "Synthetic: the ferns are watered on Mondays", cues: ["synthetic ferns", "synthetic Monday chores"] };
  const plan = parseConsolidationPlan({ cycle_id, merges: [merge], contradictions: [{ keep_id: k1, drop_id: d1 }, { keep_id: k2, drop_id: d2 }] });
  return { u, brain, a, b, k1, d1, k2, d2, cycle_id, merge, plan };
}
type Set = Awaited<ReturnType<typeof setUp>>;

async function review(s: Set, on: boolean) {
  assert.equal((await admin.from("brain_settings").update({ review_writes: on }).eq("owner_id", s.u.id)).error, null);
}
/** A connection on which one step fails, or the owner turns Review on, right before it. */
const before = (step: string, index: number, act: () => Promise<unknown>) => ({
  from: (t: string) => admin.from(t),
  rpc: async (name: string, args: any) => {
    if (name === step && args.p_index === index) { const answer = await act(); if (answer) return answer; }
    return admin.rpc(name, args);
  },
});
const reset = async () => ({ data: null, error: { message: "Synthetic: connection reset" } });
async function status(...ids: string[]) {
  const { data, error } = await admin.from("memories").select("id, status").in("id", ids);
  assert.equal(error, null);
  return ids.map(id => (data as any[]).find(r => r.id === id).status);
}
async function cycle(id: string) {
  const { data, error } = await admin.from("sleep_cycles").select("consolidation, progress").eq("id", id).single();
  assert.equal(error, null);
  return data as any;
}
const refusal = async (run: Promise<unknown>, code: number) => {
  const e = await run.then(() => assert.fail("it was not refused"), (err: unknown) => err);
  assert.ok(e instanceof BrainError && e.status === code, String(e));
  return (e as BrainError).message;
};

test("a plan that hasn't started is told to leave the contradictions out, and that works", async () => {
  const s = await setUp();
  await review(s, true);
  assert.match(await refusal(s.brain.consolidate("Claude", s.plan), 400), DROP_THEM);
  assert.deepEqual([(await cycle(s.cycle_id)).consolidation, await status(s.d1, s.d2)], ["pending", ["active", "active"]]);
  const r = await s.brain.consolidate("Claude", { ...s.plan, contradictions: [] });
  assert.equal(r.merged[0].staged, true);
});

test("an interrupted plan sent again with Review on is told not to change it, changes nothing, and finishes once Review is off", async () => {
  const s = await setUp();
  await assert.rejects(brainOn(before("memory_refute", 1, reset), s.u.id).consolidate("Claude", s.plan), /connection reset/);
  await review(s, true);
  const was = await cycle(s.cycle_id);
  const said = await refusal(s.brain.consolidate("Claude", s.plan), 400);
  assert.match(said, STARTED);
  assert.doesNotMatch(said, DROP_THEM);
  assert.deepEqual([await cycle(s.cycle_id), await status(s.k2, s.d2)], [was, ["active", "active"]], "the protection is as it was");
  await review(s, false);
  const r = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual([r.merged.length, r.refuted.length], [1, 2]);
});

test("the other way it names works too: a new cycle without contradictions, while the started one stays as it is", async () => {
  const s = await setUp();
  await assert.rejects(brainOn(before("consolidate_merge", 0, reset), s.u.id).consolidate("Claude", s.plan), /connection reset/);
  await review(s, true);
  assert.match(await refusal(s.brain.consolidate("Claude", s.plan), 400), STARTED);
  const next = await s.brain.sleep("Claude", new Date(), { consolidate: true });
  const r = await s.brain.consolidate("Claude", parseConsolidationPlan({ cycle_id: next.cycle_id, merges: [s.merge], contradictions: [] }));
  assert.equal(r.merged[0].staged, true, "the merge waits for the owner");
  assert.deepEqual(await status(s.a, s.b, s.d1, s.d2), ["active", "active", "active", "active"]);
  assert.equal((await cycle(s.cycle_id)).consolidation, "processing");
});

test("a started cycle sent the plan without its contradictions says the original only works once Review is off", async () => {
  const s = await setUp();
  await assert.rejects(brainOn(before("memory_refute", 0, reset), s.u.id).consolidate("Claude", s.plan), /connection reset/);
  const changed = { ...s.plan, contradictions: [] };
  assert.match(await refusal(s.brain.consolidate("Claude", changed), 400), /send that same plan again to finish it$/, "with Review off, that is all there is to do");
  await review(s, true);
  assert.match(await refusal(s.brain.consolidate("Claude", changed), 400), /different plan.*It has contradictions, so that works only once the owner turns review off; until then, run brain_sleep for a new cycle$/);
});

test("Review turned on while the plan runs gives the same instructions", async () => {
  const s = await setUp();
  const said = await refusal(brainOn(before("memory_refute", 1, async () => { await review(s, true); }), s.u.id).consolidate("Claude", s.plan), 409);
  assert.match(said, STARTED);
  assert.deepEqual(await status(s.d1, s.d2), ["archived", "active"], "what was done stays done, and nothing more is");
  await review(s, false);
  assert.equal((await s.brain.consolidate("Claude", s.plan)).refuted.length, 2);
});

test("a finished cycle says it is finished, not to send the plan again without contradictions", async () => {
  const s = await setUp();
  await s.brain.consolidate("Claude", s.plan);
  await review(s, true);
  const said = await refusal(s.brain.consolidate("Claude", s.plan), 400);
  assert.match(said, /already consolidated; run brain_sleep for a new one/);
});
