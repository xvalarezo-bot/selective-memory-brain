// A consolidation plan interrupted part-way can always be finished by sending
// it again. If the owner archived or deleted a memory of a step that was
// left, the plan used to be refused (400) every time and the cycle stayed
// unfinished. Now the steps already done stay done, a step that can no longer
// be made changes nothing and the receipt says why, and the rest goes on. A
// merge is made from all of its memories or not at all, also when one goes
// while the plan is running (migration 20270116000000). A new plan is checked
// as strictly as before. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { formatConsolidation, parseConsolidationPlan } from "../../src/maintenance.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };
const hash = () => createEmbedder("hash");
const brainOn = (conn: unknown, id: string, embedder: Embedder = hash()) => new Brain(conn as any, id, embedder, opts);
const FERNS = "Synthetic: the ferns are watered on Mondays";
const BINS = "Synthetic: the bins go out on Thursdays";

/** Two merges and two contradictions in a fresh account. The merges' sources
 *  have evidence 3 and 4, so each merged memory ends with 8. */
async function setUp() {
  const u = await signUp();
  const brain = brainOn(admin, u.id);
  const ids = (await brain.write("owner", [
    { summary: "Synthetic: waters the ferns on Monday", cues: ["synthetic ferns"] },
    { summary: "Synthetic: ferns get water on Mondays", cues: ["synthetic fern watering"] },
    { summary: "Synthetic: puts the bins out on Thursday", cues: ["synthetic bins"] },
    { summary: "Synthetic: bins are collected on Thursdays", cues: ["synthetic bin day"] },
    { summary: "Synthetic: the ferry leaves at ten", cues: ["synthetic ferry"] },
    { summary: "Synthetic: the ferry leaves at nine", cues: ["synthetic ferry time"] },
    { summary: "Synthetic: the market opens at eight", cues: ["synthetic market"] },
    { summary: "Synthetic: the market opens at seven", cues: ["synthetic market hours"] },
  ])).map(m => m.id);
  const [f1, f2, b1, b2, k1, d1, k2, d2] = ids;
  for (const [id, n] of [[f1, 3], [f2, 4], [b1, 3], [b2, 4]] as const)
    assert.equal((await admin.from("memories").update({ evidence_count: n }).eq("id", id)).error, null);
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const plan = parseConsolidationPlan({ cycle_id,
    merges: [
      { ids: [f1, f2], summary: FERNS, cues: ["synthetic ferns", "synthetic Monday chores"] },
      { ids: [b1, b2], summary: BINS, cues: ["synthetic bins", "synthetic Thursday chores"] },
    ],
    contradictions: [{ keep_id: k1, drop_id: d1 }, { keep_id: k2, drop_id: d2 }] });
  return { u, brain, f1, f2, b1, b2, k1, d1, k2, d2, cycle_id, plan };
}
type Set = Awaited<ReturnType<typeof setUp>>;

/** A connection that goes down right before one step of the plan. */
function downBefore(step: "consolidate_merge" | "memory_refute", index: number) {
  return {
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => name === step && args.p_index === index
      ? { data: null, error: { message: "Synthetic: connection reset" } } : admin.rpc(name, args),
  };
}
const interrupt = (s: Set, step: "consolidate_merge" | "memory_refute", index: number) =>
  assert.rejects(brainOn(downBefore(step, index), s.u.id).consolidate("Claude", s.plan), /connection reset/);

async function cycle(id: string) {
  const { data, error } = await admin.from("sleep_cycles").select("consolidation, merged, refuted, progress").eq("id", id).single();
  assert.equal(error, null);
  return data as any;
}
async function state(...ids: string[]) {
  const { data, error } = await admin.from("memories").select("id, status, archive_reason, evidence_count").in("id", ids);
  assert.equal(error, null);
  return ids.map(id => { const r = (data as any[]).find(x => x.id === id); return r ? [r.status, r.archive_reason, r.evidence_count] : null; });
}
async function named(ownerId: string, summary: string) {
  const { data, error } = await admin.from("memories").select("id, status, evidence_count").eq("owner_id", ownerId).eq("summary", summary);
  assert.equal(error, null);
  return (data as any[]).map(r => [r.status, r.evidence_count]);
}
async function set(s: Set, patch: Record<string, boolean>) {
  assert.equal((await admin.from("brain_settings").update(patch).eq("owner_id", s.u.id)).error, null);
}
const status = (code: number) => (e: unknown) => e instanceof BrainError && e.status === code;

for (const how of ["archives", "deletes"] as const) {
  const act = (s: Set, id: string) => (how === "archives" ? s.brain.archive(id) : s.brain.remove(id));

  test(`interrupted after the first merge, and the owner ${how} a memory of the second: the plan finishes, the first merge stays, the second is reported and merges nothing`, async () => {
    const s = await setUp();
    await interrupt(s, "consolidate_merge", 1);
    await act(s, s.b1);
    const r = await s.brain.consolidate("Claude", s.plan);
    assert.deepEqual(r.merged.map(m => [m.summary, m.sources]), [[FERNS, [s.f1, s.f2]]]);
    assert.deepEqual(r.not_merged, [{ summary: BINS, sources: [s.b1, s.b2], gone: [s.b1], locked: [] }]);
    assert.deepEqual(r.refuted, s.plan.contradictions, "the steps after it go on");
    assert.deepEqual(await named(s.u.id, FERNS), [["active", 8]], "the finished merge counts its evidence once");
    assert.deepEqual(await named(s.u.id, BINS), [], "no memory was made from half of the merge");
    assert.deepEqual(await state(s.b1, s.b2), [how === "archives" ? ["archived", "FORGOTTEN", 3] : null, ["active", null, 4]]);
    const c = await cycle(s.cycle_id);
    assert.deepEqual([c.consolidation, c.merged, c.refuted], ["done", 1, 2]);
    const text = formatConsolidation(r);
    assert.match(text, /1 merge\(s\), 2 contradiction\(s\) resolved, 1 not applied/);
    assert.ok(text.includes(`- not merged: ${BINS}: [${s.b1}] was archived or deleted before this step, so nothing was saved and [${s.b2}] stayed as it was`));
    await assert.rejects(s.brain.consolidate("Claude", s.plan), /already consolidated/);
  });

  test(`interrupted before the contradictions, and the owner ${how} one memory of each: the plan finishes, says which, and refutes nothing`, async () => {
    const s = await setUp();
    await interrupt(s, "memory_refute", 0);
    await act(s, s.d1);
    await act(s, s.k2);
    const r = await s.brain.consolidate("Claude", s.plan);
    assert.deepEqual([r.merged.length, r.not_merged, r.refuted], [2, undefined, []]);
    assert.deepEqual(r.not_refuted, [{ keep_id: s.k1, drop_id: s.d1, gone: "drop" }, { keep_id: s.k2, drop_id: s.d2, gone: "keep" }]);
    assert.deepEqual((await state(s.k1, s.d2)).map(x => x![0]), ["active", "active"]);
    assert.deepEqual([await named(s.u.id, FERNS), await named(s.u.id, BINS)], [[["active", 8]], [["active", 8]]]);
    const c = await cycle(s.cycle_id);
    assert.deepEqual([c.consolidation, c.merged, c.refuted], ["done", 2, 0]);
  });

  test(`the owner ${how} a memory while its merge is being prepared: nothing is merged from the rest`, async () => {
    const s = await setUp();
    let calls = 0;
    const embedder = { ...hash(), async embedMany(texts: string[]) { if (++calls === 1) await act(s, s.f2); return hash().embedMany(texts); } } as Embedder;
    const r = await brainOn(admin, s.u.id, embedder).consolidate("Claude", s.plan);
    assert.deepEqual(r.not_merged, [{ summary: FERNS, sources: [s.f1, s.f2], gone: [s.f2], locked: [] }]);
    assert.deepEqual(r.merged.map(m => m.summary), [BINS]);
    assert.deepEqual(await named(s.u.id, FERNS), []);
    assert.deepEqual(await state(s.f1), [["active", null, 3]]);
  });
}

test("a memory that became a DECISION after the interruption is kept out: its merge is reported and the plan finishes", async () => {
  const s = await setUp();
  // Never approved by the owner, so an app saving it again may set its kind.
  assert.equal((await admin.from("memories").update({ owner_approved: false }).eq("id", s.b2)).error, null);
  await interrupt(s, "consolidate_merge", 1);
  const [again] = await s.brain.write("Other app", [{ summary: "Synthetic: bins are collected on Thursdays", cues: ["synthetic bins"], claim_kind: "DECISION" }], { fromApp: true });
  assert.equal(again.id, s.b2);
  const r = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual(r.not_merged, [{ summary: BINS, sources: [s.b1, s.b2], gone: [], locked: [s.b2] }]);
  assert.deepEqual((await state(s.b1, s.b2)).map(x => x![0]), ["active", "active"]);
  assert.equal((await cycle(s.cycle_id)).consolidation, "done");
});

test("a new plan is still refused whole when any memory in it is not active or is a DECISION, and nothing changes", async () => {
  for (const [spoil, message] of [
    [(s: Set) => s.brain.archive(s.b1), /is not an active memory/],
    [(s: Set) => s.brain.archive(s.d2), /is not an active memory/],
    [(s: Set) => admin.from("memories").update({ claim_kind: "DECISION" }).eq("id", s.b2), /is a DECISION: keep it out of merges/],
  ] as const) {
    const s = await setUp();
    await spoil(s);
    await assert.rejects(s.brain.consolidate("Claude", s.plan), (e: unknown) => status(400)(e) && message.test((e as Error).message));
    assert.deepEqual([await named(s.u.id, FERNS), await named(s.u.id, BINS)], [[], []]);
    const c = await cycle(s.cycle_id);
    assert.deepEqual([c.consolidation, c.progress], ["pending", {}], "the cycle can still take a correct plan");
  }
});

test("an interrupted cycle still takes only the plan it started with", async () => {
  const s = await setUp();
  await interrupt(s, "consolidate_merge", 1);
  await s.brain.archive(s.b1);
  await assert.rejects(s.brain.consolidate("Claude", { ...s.plan, merges: [s.plan.merges[0]] }), (e: unknown) => status(400)(e) && /part-way through a different plan/.test((e as Error).message));
});

test("the answer to a merge that could not be made is lost: sent again it gives the same receipt, even if the owner restored the memory since", async () => {
  const s = await setUp();
  await interrupt(s, "consolidate_merge", 1);
  await s.brain.archive(s.b1);
  const lossy = {
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => {
      const r = await admin.rpc(name, args);
      return name === "consolidate_merge" && args.p_index === 1 ? { data: null, error: { message: "Synthetic: connection reset" } } : r;
    },
  };
  await assert.rejects(brainOn(lossy, s.u.id).consolidate("Claude", s.plan), /connection reset/);
  assert.deepEqual((await cycle(s.cycle_id)).progress.unmerged, { 1: { gone: [s.b1], locked: [] } });
  assert.equal((await admin.from("memories").update({ status: "active", archive_reason: null, archived_at: null }).eq("id", s.b1)).error, null);
  const r = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual(r.not_merged, [{ summary: BINS, sources: [s.b1, s.b2], gone: [s.b1], locked: [] }]);
  assert.deepEqual((await state(s.b1, s.b2)).map(x => x![0]), ["active", "active"]);
  assert.deepEqual(await named(s.u.id, BINS), []);
});

test("the owner restores the memory before the plan is sent again: the merge is made whole, also when it comes back at the last moment", async () => {
  const restore = (s: Set) => admin.from("memories").update({ status: "active", archive_reason: null, archived_at: null }).eq("id", s.b1);
  const s = await setUp();
  await interrupt(s, "consolidate_merge", 1);
  await s.brain.archive(s.b1);
  // Restored after the server read it as archived: nothing is settled, and the plan is asked for again.
  const lastMoment = {
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => { if (name === "consolidate_merge") await restore(s); return admin.rpc(name, args); },
  };
  await assert.rejects(brainOn(lastMoment, s.u.id).consolidate("Claude", s.plan), (e: unknown) => status(409)(e) && /send the same plan again/.test((e as Error).message));
  assert.equal((await cycle(s.cycle_id)).progress.unmerged?.["1"], undefined);
  const r = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual([r.merged.length, r.not_merged], [2, undefined]);
  assert.deepEqual(await named(s.u.id, BINS), [["active", 8]]);
});

test("two apps overlapping: one settles the merge while the other is still preparing it, and neither merges what is left", async () => {
  const s = await setUp();
  await interrupt(s, "consolidate_merge", 1);
  // App A read all the sources and is embedding; the owner archives one, and app B gets past that merge and stalls.
  let reached!: () => void, release!: () => void;
  const atGate = new Promise<void>(r => { reached = r; });
  const gate = new Promise<void>(r => { release = r; });
  const b = {
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => { const r = await admin.rpc(name, args); if (name === "consolidate_merge") { reached(); await gate; } return r; },
  };
  let runB!: Promise<any>;
  const embedder = { ...hash(), async embedMany(texts: string[]) {
    await s.brain.archive(s.b1);
    runB = brainOn(b, s.u.id).consolidate("Other app", s.plan);
    await atGate;
    return hash().embedMany(texts);
  } } as Embedder;
  const a = await brainOn(admin, s.u.id, embedder).consolidate("Claude", s.plan);
  release();
  assert.deepEqual(a.not_merged, [{ summary: BINS, sources: [s.b1, s.b2], gone: [s.b1], locked: [] }]);
  await assert.rejects(runB, status(409), "the cycle was finished by the other app");
  assert.deepEqual(await named(s.u.id, BINS), []);
  assert.deepEqual(await named(s.u.id, FERNS), [["active", 8]]);
  assert.deepEqual([(await cycle(s.cycle_id)).merged, (await cycle(s.cycle_id)).refuted], [1, 2]);
});

test("another app makes the merge between this app's two reads: it is reported as made, not as impossible", async () => {
  const s = await setUp();
  await interrupt(s, "consolidate_merge", 1);
  let first = true;
  const racing = {
    from: (t: string) => {
      const q = admin.from(t);
      if (t !== "memories" || !first) return q;
      first = false;
      // App B saves the second merge, archiving its sources, right before this read.
      return { select: (...c: any[]) => new Proxy({}, { get: (_t, name: string) => (...x: unknown[]) => hold((q as any).select(...c)[name](...x)) }) };
    },
    rpc: (name: string, args: any) => admin.rpc(name, args),
  };
  const hold = (q: any): any => new Proxy(q, { get: (t, name: string) => name === "then"
    ? (ok: any, bad: any) => assert.rejects(brainOn(downBefore("memory_refute", 0), s.u.id).consolidate("Other app", s.plan), /connection reset/).then(() => t).then(ok, bad)
    : (...x: unknown[]) => hold(t[name](...x)) });
  const r = await brainOn(racing, s.u.id).consolidate("Claude", s.plan);
  assert.deepEqual([r.merged.map(m => m.sources), r.not_merged], [[[s.f1, s.f2], [s.b1, s.b2]], undefined]);
  assert.deepEqual(await named(s.u.id, BINS), [["active", 8]]);
});

test("Pause while it is sent again records nothing, and it finishes once memory is resumed", async () => {
  const s = await setUp();
  await interrupt(s, "consolidate_merge", 1);
  await s.brain.archive(s.b1);
  // Paused after the server's own check, right before the step.
  const pausing = {
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => { if (name === "consolidate_merge") await set(s, { paused: true }); return admin.rpc(name, args); },
  };
  await assert.rejects(brainOn(pausing, s.u.id).consolidate("Claude", s.plan), status(423));
  assert.equal((await cycle(s.cycle_id)).progress.unmerged?.["1"], undefined);
  await set(s, { paused: false });
  const r = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual([r.merged.length, r.not_merged!.length, r.refuted.length], [1, 1, 2]);
});

test("Review switched on before it is sent again: the merge that can't be made is reported, the other one waits for the owner", async () => {
  const s = await setUp();
  const plan = { ...s.plan, contradictions: [] };
  await assert.rejects(brainOn(downBefore("consolidate_merge", 0), s.u.id).consolidate("Claude", plan), /connection reset/);
  await s.brain.archive(s.f1);
  await set(s, { review_writes: true });
  const r = await s.brain.consolidate("Claude", plan);
  assert.deepEqual(r.not_merged, [{ summary: FERNS, sources: [s.f1, s.f2], gone: [s.f1], locked: [] }]);
  assert.deepEqual(r.merged.map(m => [m.summary, m.staged]), [[BINS, true]]);
  assert.deepEqual([await named(s.u.id, FERNS), (await named(s.u.id, BINS)).map(x => x[0])], [[], ["staged"]]);
  assert.deepEqual((await state(s.f2, s.b1, s.b2)).map(x => x![0]), ["active", "active", "active"], "nothing is archived before the owner approves");
});

test("a server from before this change never makes a merge that was settled as not made", async () => {
  const s = await setUp();
  await interrupt(s, "consolidate_merge", 1);
  await s.brain.archive(s.b1);
  await assert.rejects(brainOn(downBefore("memory_refute", 0), s.u.id).consolidate("Claude", s.plan), /connection reset/);
  // Its call has no p_whole.
  const { data, error } = await admin.rpc("consolidate_merge", { p_owner: s.u.id, p_max: 0, p_actor: "Claude", p_ops: null, p_app_review: null,
    p_cycle: s.cycle_id, p_index: 1, p_sources: [s.b1, s.b2] });
  assert.equal(error, null);
  assert.deepEqual(data, { outcome: "lost" });
});
