// A consolidation's receipt says what really happened to each contradiction.
// The plan's memories are checked before anything changes; if the owner then
// archives or deletes one of them before its step runs, nothing is refuted.
// The receipt used to say "archived X, kept Y" all the same, and the cycle
// counted it. Migration 20270115000000 records such a step as missed, and the
// receipt is built from that record. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { formatConsolidation, parseConsolidationPlan, type ConsolidationResult } from "../../src/maintenance.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };
const brainOn = (conn: unknown, id: string) => new Brain(conn as any, id, createEmbedder("hash"), opts);

/** Two contradictions to settle, in a fresh account. */
async function setUp() {
  const u = await signUp();
  const brain = brainOn(admin, u.id);
  const [k1, d1, k2, d2] = (await brain.write("owner", [
    { summary: "Synthetic: the ferry leaves at ten", cues: ["synthetic ferry"] },
    { summary: "Synthetic: the ferry leaves at nine", cues: ["synthetic ferry time"] },
    { summary: "Synthetic: the market opens at eight", cues: ["synthetic market"] },
    { summary: "Synthetic: the market opens at seven", cues: ["synthetic market hours"] },
  ])).map(m => m.id);
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const pairs = [{ keep_id: k1, drop_id: d1 }, { keep_id: k2, drop_id: d2 }];
  return { u, brain, k1, d1, k2, d2, cycle_id, pairs, plan: parseConsolidationPlan({ cycle_id, merges: [], contradictions: pairs }) };
}
type Set = Awaited<ReturnType<typeof setUp>>;

/** A connection on which `before` runs right before the refutation of
 *  contradiction `at`: the owner acting after the plan was checked. With
 *  `lose`, the answer to that refutation is lost after it committed. */
function acting(at: number, before: () => Promise<unknown>, lose = false) {
  return {
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => {
      const mine = name === "memory_refute" && args.p_index === at;
      if (mine) await before();
      const r = await admin.rpc(name, args);
      return mine && lose ? { data: null, error: { message: "Synthetic: connection reset" } } : r;
    },
  };
}

async function memory(id: string) {
  const { data, error } = await admin.from("memories").select("status, archive_reason, superseded_by").eq("id", id).maybeSingle();
  assert.equal(error, null);
  return data as { status: string; archive_reason: string | null; superseded_by: string | null } | null;
}

/** Every line of the receipt against the database, and the cycle's own count. */
async function receiptIsTrue(s: Set, r: ConsolidationResult) {
  const missed = r.not_refuted ?? [];
  assert.equal(r.refuted.length + missed.length, s.pairs.length, "every contradiction is on the receipt once");
  for (const c of r.refuted) {
    assert.deepEqual(await memory(c.drop_id), { status: "archived", archive_reason: "REFUTED", superseded_by: c.keep_id });
    assert.equal((await memory(c.keep_id))?.status, "active", "the kept one is still there");
  }
  for (const c of missed) {
    const [drop, keep] = [await memory(c.drop_id), await memory(c.keep_id)];
    assert.notEqual(drop?.archive_reason, "REFUTED");
    if (c.gone === "drop") assert.notEqual(drop?.status, "active");
    else { assert.equal(drop?.status, "active"); assert.notEqual(keep?.status, "active"); }
  }
  const { data } = await admin.from("sleep_cycles").select("consolidation, refuted").eq("id", s.cycle_id).single();
  assert.deepEqual(data, { consolidation: "done", refuted: r.refuted.length });
  assert.equal((await s.brain.status()).sleep.last_cycle?.refuted, r.refuted.length, "the status report counts the same");
  const text = formatConsolidation(r);
  for (const c of r.refuted) assert.ok(text.includes(`- archived [${c.drop_id}], kept [${c.keep_id}]`));
  for (const c of missed) assert.ok(!text.includes(`archived [${c.drop_id}], kept`));
}

for (const how of ["archives", "deletes"] as const) {
  const act = (s: Set, id: string) => () => (how === "archives" ? s.brain.archive(id) : s.brain.remove(id));

  test(`the owner ${how} the memory to refute before its step: the receipt says it was not applied`, async () => {
    const s = await setUp();
    const r = await brainOn(acting(1, act(s, s.d2)), s.u.id).consolidate("Claude", s.plan);
    assert.deepEqual(r.refuted, [s.pairs[0]]);
    assert.deepEqual(r.not_refuted, [{ ...s.pairs[1], gone: "drop" }]);
    assert.deepEqual(await memory(s.d2), how === "archives" ? { status: "archived", archive_reason: "FORGOTTEN", superseded_by: null } : null, "what the owner did stays");
    await receiptIsTrue(s, r);
  });

  test(`the owner ${how} the memory to keep before its step: the other one stays active, and the receipt says so`, async () => {
    const s = await setUp();
    const r = await brainOn(acting(0, act(s, s.k1)), s.u.id).consolidate("Claude", s.plan);
    assert.deepEqual(r.refuted, [s.pairs[1]], "the plan goes on");
    assert.deepEqual(r.not_refuted, [{ ...s.pairs[0], gone: "keep" }]);
    assert.equal((await memory(s.d1))?.status, "active");
    await receiptIsTrue(s, r);
  });
}

test("the answer to a step that was not applied is lost: the same plan sent again gives the same true receipt", async () => {
  const s = await setUp();
  await assert.rejects(brainOn(acting(0, () => s.brain.archive(s.d1), true), s.u.id).consolidate("Claude", s.plan), /connection reset/);
  const r = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual([r.refuted, r.not_refuted], [[s.pairs[1]], [{ ...s.pairs[0], gone: "drop" }]]);
  await receiptIsTrue(s, r);
});

test("another app settled the step first: both apps' receipts say the same", async () => {
  const s = await setUp();
  // App A reaches the last contradiction; the owner archives its memory, and app B finishes the plan.
  let b!: ConsolidationResult;
  const a = await brainOn({
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => {
      if (name === "memory_refute" && args.p_index === 1) await s.brain.archive(s.d2);
      const r = await admin.rpc(name, args);
      if (name === "memory_refute" && args.p_index === 1) b = await s.brain.consolidate("Other app", s.plan);
      return r;
    },
  }, s.u.id).consolidate("Claude", s.plan);
  assert.deepEqual(a.not_refuted, [{ ...s.pairs[1], gone: "drop" }]);
  assert.deepEqual(a, b);
  await receiptIsTrue(s, a);
});

test("nothing changed meanwhile: both contradictions are applied and the receipt lists both", async () => {
  const s = await setUp();
  const r = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual([r.refuted, r.not_refuted], [s.pairs, undefined]);
  await receiptIsTrue(s, r);
});
