// A merge whose own summary or cues can't be saved (only common words, only
// punctuation) used to be found out after the cycle was claimed: an earlier
// merge of the plan was already made, sending the plan again was refused at
// the same place every time (400), and a corrected plan was refused because
// the cycle already had one. Now every merge is checked, by the rules every
// write follows, before a cycle is claimed. A cycle already stuck like that
// finishes when its plan is sent again: what is done stays done, the merge
// that can't be saved is left out and named in the receipt, and its memories
// stay active, to be merged in a new cycle. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { formatConsolidation, parseConsolidationPlan, type ConsolidationPlan } from "../../src/maintenance.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const brainOn = (conn: unknown, id: string) => new Brain(conn as any, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });
const FERNS = "Synthetic: the ferns are watered on Mondays";
const BINS = "Synthetic: the bins go out on Thursdays";
type Merge = ConsolidationPlan["merges"][number];

/** What each kind of bad merge changes, and what the server says about it. */
const BAD: [string, Partial<Merge>, RegExp][] = [
  ["a summary of only common words", { summary: "the and of it" }, /the summary is always a cue too, and it is only common words/],
  ["a summary of only punctuation", { summary: "..." }, /the summary is always a cue too, and it is only common words/],
  ["a summary of only hidden characters", { summary: "\u2060\u2060" }, /every memory needs a summary/],
  ["one cue of only common words", { cues: ["synthetic bins", "synthetic Thursday chores", "the and of it"] }, /cue "the and of it" is only common words/],
];

/** Two merges and two contradictions in a fresh account. The merges' sources
 *  have evidence 3 and 4, so each merged memory ends with 8. */
async function setUp() {
  const u = await signUp();
  const brain = brainOn(admin, u.id);
  const [f1, f2, b1, b2, k1, d1, k2, d2] = (await brain.write("owner", [
    { summary: "Synthetic: waters the ferns on Monday", cues: ["synthetic ferns"] },
    { summary: "Synthetic: ferns get water on Mondays", cues: ["synthetic fern watering"] },
    { summary: "Synthetic: puts the bins out on Thursday", cues: ["synthetic bins"] },
    { summary: "Synthetic: bins are collected on Thursdays", cues: ["synthetic bin day"] },
    { summary: "Synthetic: the ferry leaves at ten", cues: ["synthetic ferry"] },
    { summary: "Synthetic: the ferry leaves at nine", cues: ["synthetic ferry time"] },
    { summary: "Synthetic: the market opens at eight", cues: ["synthetic market"] },
    { summary: "Synthetic: the market opens at seven", cues: ["synthetic market hours"] },
  ])).map(m => m.id);
  for (const [id, n] of [[f1, 3], [f2, 4], [b1, 3], [b2, 4]] as const)
    assert.equal((await admin.from("memories").update({ evidence_count: n }).eq("id", id)).error, null);
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const plan = (cycle: string, bad: Partial<Merge> = {}, contradictions = [{ keep_id: k1, drop_id: d1 }, { keep_id: k2, drop_id: d2 }]) => parseConsolidationPlan({ cycle_id: cycle,
    merges: [
      { ids: [f1, f2], summary: FERNS, cues: ["synthetic ferns", "synthetic Monday chores"] },
      { ids: [b1, b2], summary: BINS, cues: ["synthetic bins", "synthetic Thursday chores"], ...bad },
    ], contradictions });
  return { u, brain, f1, f2, b1, b2, k1, d1, k2, d2, cycle_id, plan };
}
type Set = Awaited<ReturnType<typeof setUp>>;

/** A connection that goes down right before one step, and counts the calls. */
function down(step?: "consolidate_merge" | "memory_refute", index?: number) {
  const calls: [string, number][] = [];
  return {
    calls,
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: any) => {
      if (args.p_index !== undefined) calls.push([name, args.p_index]);
      return name === step && args.p_index === index ? { data: null, error: { message: "Synthetic: connection reset" } } : admin.rpc(name, args);
    },
  };
}

/** Leaves the cycle as the server before this change did: `bad` claimed as
 *  its plan, and stopped at the second merge with the first one made. */
async function stick(s: Set, bad: ConsolidationPlan, made = 1) {
  const good = { ...bad, merges: s.plan(s.cycle_id).merges };
  await assert.rejects(brainOn(down("consolidate_merge", made), s.u.id).consolidate("Claude", good), /connection reset/);
  const { error } = await admin.from("sleep_cycles").update({ plan: { merges: bad.merges, contradictions: bad.contradictions } }).eq("id", s.cycle_id);
  assert.equal(error, null);
}

async function cycle(id: string) {
  const { data, error } = await admin.from("sleep_cycles").select("consolidation, plan, merged, refuted, progress").eq("id", id).single();
  assert.equal(error, null);
  return data as any;
}
async function state(...ids: string[]) {
  const { data, error } = await admin.from("memories").select("id, status, archive_reason, evidence_count").in("id", ids);
  assert.equal(error, null);
  return ids.map(id => { const r = (data as any[]).find(x => x.id === id); return [r.status, r.archive_reason, r.evidence_count]; });
}
async function named(ownerId: string, summary: string) {
  const { data, error } = await admin.from("memories").select("status, evidence_count").eq("owner_id", ownerId).eq("summary", summary);
  assert.equal(error, null);
  return (data as any[]).map(r => [r.status, r.evidence_count]);
}
async function count(ownerId: string) {
  const { data, error } = await admin.from("memories").select("id").eq("owner_id", ownerId);
  assert.equal(error, null);
  return data!.length;
}
async function set(s: Set, patch: Record<string, boolean>) {
  assert.equal((await admin.from("brain_settings").update(patch).eq("owner_id", s.u.id)).error, null);
}
const says = (code: number, message: RegExp) => (e: unknown) => e instanceof BrainError && e.status === code && message.test(e.message);
const ACTIVE = [["active", null, 3], ["active", null, 4]];

for (const [what, bad, message] of BAD) {
  test(`a new plan whose second merge has ${what} is refused before anything changes, and the corrected plan goes through`, async () => {
    const s = await setUp();
    const before = await count(s.u.id);
    await assert.rejects(s.brain.consolidate("Claude", s.plan(s.cycle_id, bad)),
      (e: unknown) => says(400, message)(e) && /^merge 2: .*Nothing was changed/.test((e as Error).message));
    const c = await cycle(s.cycle_id);
    assert.deepEqual([c.consolidation, c.plan, c.progress], ["pending", null, {}], "the cycle was not claimed");
    assert.equal(await count(s.u.id), before, "the first merge was not made");
    assert.deepEqual(await state(s.f1, s.f2, s.b1, s.b2), [...ACTIVE, ...ACTIVE]);
    const r = await s.brain.consolidate("Claude", s.plan(s.cycle_id));
    assert.deepEqual([r.merged.length, r.not_merged, r.refuted.length], [2, undefined, 2]);
    assert.deepEqual([await named(s.u.id, FERNS), await named(s.u.id, BINS)], [[["active", 8]], [["active", 8]]]);
  });

  test(`a cycle already stuck on ${what} finishes when its plan is sent again: the first merge isn't repeated, the bad one is left out and can be merged in a new cycle`, async () => {
    const s = await setUp();
    const plan = s.plan(s.cycle_id, bad);
    await stick(s, plan);
    const conn = down();
    const r = await brainOn(conn, s.u.id).consolidate("Claude", plan);
    assert.deepEqual(conn.calls, [["memory_refute", 0], ["memory_refute", 1]], "only the steps that were left are sent");
    assert.deepEqual(r.merged.map(m => [m.summary, m.sources]), [[FERNS, [s.f1, s.f2]]]);
    assert.deepEqual(r.refuted, plan.contradictions, "the steps after it go on");
    const [left] = r.not_merged!;
    assert.deepEqual([r.not_merged!.length, left.summary, left.sources, left.gone, left.locked], [1, plan.merges[1].summary, [s.b1, s.b2], [], []]);
    assert.match(left.problem!, message);
    assert.deepEqual(await named(s.u.id, FERNS), [["active", 8]], "its evidence is counted once");
    assert.deepEqual(await named(s.u.id, plan.merges[1].summary), [], "nothing is saved under wording the rules refuse");
    assert.deepEqual(await state(s.b1, s.b2), ACTIVE);
    const c = await cycle(s.cycle_id);
    assert.deepEqual([c.consolidation, c.merged, c.refuted], ["done", 1, 2]);
    const text = formatConsolidation(r);
    assert.match(text, /1 merge\(s\), 2 contradiction\(s\) resolved, 1 not applied/);
    assert.ok(text.includes(`so this merge saved nothing. To merge [${s.b1}], [${s.b2}], run brain_sleep`), text);
    // What the receipt says to do works.
    const next = await s.brain.sleep("Claude", new Date(), { consolidate: true });
    const again = await s.brain.consolidate("Claude", { ...s.plan(next.cycle_id, {}, []), merges: [s.plan(next.cycle_id).merges[1]] });
    assert.deepEqual([again.merged.length, again.not_merged], [1, undefined]);
    assert.deepEqual(await named(s.u.id, BINS), [["active", 8]]);
  });
}

test("a cycle stuck on its first merge goes on to the ones after it", async () => {
  const s = await setUp();
  const good = s.plan(s.cycle_id);
  const plan = { ...good, merges: [{ ...good.merges[0], summary: "the and of it" }, good.merges[1]] };
  await stick(s, plan, 0);
  const r = await s.brain.consolidate("Claude", plan);
  assert.deepEqual([r.merged.map(m => m.summary), r.not_merged!.map(m => m.sources), r.refuted.length], [[BINS], [[s.f1, s.f2]], 2]);
  assert.deepEqual(await state(s.f1, s.f2), ACTIVE);
  assert.deepEqual(await named(s.u.id, BINS), [["active", 8]]);
});

for (const why of ["can't be saved as written", "lost a memory the owner archived"] as const) {
  test(`a merge that ${why} is reported as having saved nothing, not its memories as unchanged: the next merge may be saved into one of them`, async () => {
    const s = await setUp();
    const good = s.plan(s.cycle_id);
    // The second merge says the same as b1, one of the first merge's memories, so it is saved into it.
    const reuse = { ids: [s.f1, s.f2], summary: "Synthetic: puts the bins out on Thursday", body: null, cues: ["synthetic ferns", "synthetic Monday chores"] };
    const left = { ...good.merges[1], ...(why === "can't be saved as written" ? { summary: "the and of it" } : {}) };
    const plan = { ...good, merges: [left, reuse] };
    await stick(s, plan, 0);
    if (why !== "can't be saved as written") await s.brain.archive(s.b2);
    const r = await s.brain.consolidate("Claude", plan);
    assert.deepEqual([r.merged.map(m => m.id), r.not_merged!.map(m => m.sources)], [[s.b1], [[s.b1, s.b2]]]);
    assert.deepEqual(await state(s.b1), [["active", null, 11]], "b1 went from 3 to 11: this save, and the evidence of f1 and f2");
    const text = formatConsolidation(r);
    assert.match(text, /- not merged: .*, so this merge saved nothing/);
    assert.doesNotMatch(text, /stayed|unchanged|as (it was|they were)/);
  });
}

test("a stuck cycle takes no other plan, and says how to get out; one that isn't stuck says only to send the same plan", async () => {
  const s = await setUp();
  await stick(s, s.plan(s.cycle_id, { summary: "the and of it" }));
  await assert.rejects(s.brain.consolidate("Claude", s.plan(s.cycle_id)), says(400, /part-way through a different plan; send that same plan again to finish it\. A merge in it that can't be saved as written is then left out/));
  assert.deepEqual(await named(s.u.id, FERNS), [["active", 8]]);
  assert.equal((await cycle(s.cycle_id)).consolidation, "processing");
  const other = await setUp();
  await assert.rejects(brainOn(down("consolidate_merge", 1), other.u.id).consolidate("Claude", other.plan(other.cycle_id)), /connection reset/);
  await assert.rejects(other.brain.consolidate("Claude", other.plan(other.cycle_id, { summary: "Synthetic: bins on Thursday" })), says(400, /send that same plan again to finish it$/));
});

test("a stuck cycle interrupted once more, or whose refutation's answer is lost, still repeats nothing", async () => {
  const s = await setUp();
  const plan = s.plan(s.cycle_id, { summary: "the and of it" });
  await stick(s, plan);
  const lossy = { from: (t: string) => admin.from(t), rpc: async (name: string, args: any) => {
    const r = await admin.rpc(name, args);
    return name === "memory_refute" && args.p_index === 0 ? { data: null, error: { message: "Synthetic: connection reset" } } : r;
  } };
  await assert.rejects(brainOn(lossy, s.u.id).consolidate("Claude", plan), /connection reset/);
  assert.deepEqual((await cycle(s.cycle_id)).progress.refuted, [0]);
  const conn = down();
  const r = await brainOn(conn, s.u.id).consolidate("Claude", plan);
  assert.deepEqual(conn.calls, [["memory_refute", 1]]);
  assert.deepEqual([r.merged.length, r.not_merged!.length, r.refuted.length], [1, 1, 2]);
  assert.deepEqual(await named(s.u.id, FERNS), [["active", 8]]);
});

test("two apps send a stuck plan at the same time: each step happens once and the cycle finishes", async () => {
  const s = await setUp();
  const plan = s.plan(s.cycle_id, { cues: BAD[3][1].cues });
  await stick(s, plan);
  const before = await count(s.u.id);
  const runs = await Promise.allSettled([s.brain.consolidate("Claude", plan), brainOn(admin, s.u.id).consolidate("Other app", plan)]);
  assert.ok(runs.some(r => r.status === "fulfilled"));
  for (const r of runs) if (r.status === "rejected") assert.ok(r.reason instanceof BrainError && [400, 409].includes(r.reason.status), String(r.reason));
  assert.equal(await count(s.u.id), before, "neither saved anything");
  assert.deepEqual([await named(s.u.id, FERNS), await state(s.b1, s.b2)], [[["active", 8]], ACTIVE]);
  const c = await cycle(s.cycle_id);
  assert.deepEqual([c.consolidation, c.merged, c.refuted, c.progress.refuted], ["done", 1, 2, [0, 1]]);
});

/** A connection that waits, right before it closes the cycle, until released. */
function heldAtClose() {
  let reached!: () => void, release!: () => void;
  const atClose = new Promise<void>(r => { reached = r; });
  const gate = new Promise<void>(r => { release = r; });
  const hold = (q: any): any => new Proxy(q, { get: (t, name: string) => name === "then"
    ? (ok: any, bad: any) => { reached(); return gate.then(() => t).then(ok, bad); }
    : (...x: unknown[]) => hold(t[name](...x)) });
  return {
    atClose, release,
    from: (t: string) => {
      const q: any = admin.from(t);
      return t !== "sleep_cycles" ? q : new Proxy(q, { get: (_q, name: string) => (...x: any[]) =>
        name === "update" && x[0].consolidation === "done" ? hold(q.update(...x)) : q[name](...x) });
    },
    rpc: (name: string, args: any) => admin.rpc(name, args),
  };
}

for (const contradictions of [0, 2]) for (const first of ["the app that recorded it", "the app that skipped it"]) {
  test(`two apps recover a stuck cycle with ${contradictions} contradictions, and the owner archives a memory after one skipped the merge: with ${first} closing first, both receipts name the archived memory`, async () => {
    const s = await setUp();
    const full = s.plan(s.cycle_id, { summary: "the and of it" });
    const plan = { ...full, contradictions: full.contradictions.slice(0, contradictions) };
    await stick(s, plan);
    // App A skips the merge for its wording, and stops right before it closes the cycle.
    const a = heldAtClose(), b = heldAtClose();
    const runA = brainOn(a, s.u.id).consolidate("Claude", plan);
    await a.atClose;
    // Only then is the memory archived, and app B records that.
    await s.brain.archive(s.b1);
    const runB = brainOn(b, s.u.id).consolidate("Other app", plan);
    await b.atClose;
    assert.deepEqual((await cycle(s.cycle_id)).progress.unmerged, { 1: { gone: [s.b1], locked: [] } });
    const order = first === "the app that skipped it" ? [[a, runA], [b, runB]] as const : [[b, runB], [a, runA]] as const;
    for (const [conn, run] of order) { conn.release(); await run; }
    const [ra, rb] = [await runA, await runB];
    assert.deepEqual(ra, rb);
    assert.equal(formatConsolidation(ra), formatConsolidation(rb));
    assert.deepEqual(ra.not_merged, [{ summary: "the and of it", sources: [s.b1, s.b2], gone: [s.b1], locked: [] }]);
    assert.ok(formatConsolidation(ra).includes(`[${s.b1}] was archived or deleted before this step, so this merge saved nothing`));
    assert.deepEqual(await named(s.u.id, FERNS), [["active", 8]]);
    const c = await cycle(s.cycle_id);
    assert.deepEqual([c.consolidation, c.merged, c.refuted], ["done", 1, contradictions]);
  });
}

test("the owner archived a memory of the stuck merge: that is recorded and reported, and the plan finishes", async () => {
  const s = await setUp();
  const plan = s.plan(s.cycle_id, { summary: "the and of it" });
  await stick(s, plan);
  await s.brain.archive(s.b1);
  const r = await s.brain.consolidate("Claude", plan);
  assert.deepEqual(r.not_merged, [{ summary: "the and of it", sources: [s.b1, s.b2], gone: [s.b1], locked: [] }]);
  assert.deepEqual((await cycle(s.cycle_id)).progress.unmerged, { 1: { gone: [s.b1], locked: [] } });
  assert.deepEqual(await state(s.b2), [["active", null, 4]]);
});

test("Pause and Review hold for a stuck cycle as for any other: paused it changes nothing, and with Review on the good merge waits for the owner", async () => {
  const s = await setUp();
  const good = s.plan(s.cycle_id, {}, []);
  const plan = { ...good, merges: [{ ...good.merges[0], summary: "the and of it" }, good.merges[1]] };
  await stick(s, plan, 0);
  await set(s, { paused: true });
  await assert.rejects(s.brain.consolidate("Claude", plan), says(423, /paused/));
  assert.equal((await cycle(s.cycle_id)).consolidation, "processing");
  await set(s, { paused: false, review_writes: true });
  const r = await s.brain.consolidate("Claude", plan);
  assert.deepEqual([r.merged.map(m => [m.summary, m.staged]), r.not_merged!.length], [[[BINS, true]], 1]);
  assert.deepEqual(await state(s.f1, s.f2, s.b1, s.b2), [...ACTIVE, ...ACTIVE], "nothing is archived before the owner approves");
});

test("Pause switched on after the bad merge was passed stops the next step, and the plan finishes once memory is resumed", async () => {
  const s = await setUp();
  const plan = s.plan(s.cycle_id, { summary: "..." });
  await stick(s, plan);
  const pausing = { from: (t: string) => admin.from(t), rpc: async (name: string, args: any) => { if (name === "memory_refute") await set(s, { paused: true }); return admin.rpc(name, args); } };
  await assert.rejects(brainOn(pausing, s.u.id).consolidate("Claude", plan), says(423, /paused/));
  assert.deepEqual((await state(s.d1, s.d2)).map(x => x[0]), ["active", "active"]);
  await set(s, { paused: false });
  const r = await s.brain.consolidate("Claude", plan);
  assert.deepEqual([r.merged.length, r.not_merged!.length, r.refuted.length], [1, 1, 2]);
});

test("a cue of only punctuation beside enough good ones is dropped, as in every write, and the merge is made", async () => {
  const s = await setUp();
  const r = await s.brain.consolidate("Claude", s.plan(s.cycle_id, { cues: ["synthetic bins", "...", "synthetic Thursday chores"] }));
  assert.deepEqual([r.merged.length, r.not_merged], [2, undefined]);
});
