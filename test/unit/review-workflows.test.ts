// The whole workflows the PR 91 review found broken by the save's Review
// recheck, run with the real Brain, Rooms and Projects on a fake database:
// the owner switches Review while an app's write is saving, so the save
// answers "retry" once and the settings read again show the new setting.
//
// - An app closing a meeting or a project must be refused, with the turns
//   or the board left as they were and no summary part kept.
// - Consolidation must give a merge the sources that match how it is saved:
//   staged with its sources (MERGED) for approval to fold, or active with
//   none, its sources then folded in the same transaction (consolidate_merge).
//
// The same workflows run against the real database in
// test/e2e/write-pause-review.test.ts. Synthetic data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain, BrainError } from "../../src/brain.js";
import { Rooms } from "../../src/rooms.js";
import { Projects } from "../../src/projects.js";
import { parseConsolidationPlan } from "../../src/maintenance.js";

const OWNER = "owner-1";
const U = (n: number) => `0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a${String(n).padStart(2, "0")}`;
const T = "2026-12-23T10:00:00Z";
const off = { paused: false, onboarded: true, review_writes: false };
const on = { paused: false, onboarded: true, review_writes: true };

type Op = [string, ...unknown[]];
interface Query { table: string; ops: Op[] }
type Answer = (q: Query) => unknown[] | undefined;

/** A fake database. Settings reads answer from `settings` in turn (the last
 *  repeats); other reads ask `answer`; rpcs answer from `rpc` by name, in
 *  turn. Every query and rpc is recorded. */
function rig(settings: object[], answer: Answer, rpc: Record<string, unknown[]>) {
  const queries: Query[] = [];
  const rpcs: [string, any][] = [];
  let reads = 0;
  const calls: Record<string, number> = {};
  const db = {
    from(table: string) {
      const q: Query = { table, ops: [] };
      queries.push(q);
      const run = (single: boolean) => {
        const rows = table === "brain_settings" ? [settings[Math.min(reads++, settings.length - 1)]] : answer(q) ?? [];
        return Promise.resolve({ data: single ? rows[0] ?? null : rows, error: null, count: rows.length });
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
      const list = rpc[name] ?? [null];
      const n = calls[name] = (calls[name] ?? 0) + 1;
      return { data: list[Math.min(n - 1, list.length - 1)], error: null };
    },
  };
  const brain = new Brain(db as any, OWNER, { embedMany: async (t: string[]) => t.map(() => [1, 2]) } as any, { semanticThreshold: 0.45, sweepLimit: 5 });
  return { db, brain, queries, rpcs };
}

const savedAs = (...ids: string[]) => ({ outcome: "saved", results: ids.map(id => ({ id, merged: false, superseded: [] })) });
const retry = { outcome: "retry" };
const writes = (rpcs: [string, any][]) => rpcs.filter(([n]) => n === "memory_write_batch").map(([, a]) => a);

// ---------------------------------------------------------------- meeting

test("an app's meeting close is refused when Review comes on while the summary saves, and the room is never finished", async () => {
  const room = { id: U(1), topic: "Synthetic garden plan", state: "closing", opened_by: "Claude", opened_at: T,
    chair_approved_at: T, closed_at: null, closed_by: null, summary_memory_id: null, invited: null };
  const turn = { seq: 1, actor: "Claude", post_type: "TURN", content: "My turn\nInput\nbeans\nReady: yes\nHandoff: none", prompt: null, ready: true, handoff: "none", created_at: T };
  const r = rig([off, off, on], q => q.table === "rooms" ? [room] : q.table === "room_turns" ? [turn]
    : q.table === "room_presence" ? [{ last_seen_seq: 1 }] : [], { memory_write_batch: [retry, savedAs(U(9))], room_finish_close: ["closed"] });
  const rooms = new Rooms(r.db as any, OWNER, r.brain);
  await assert.rejects(rooms.close("Claude", room.id, { summary: "Synthetic: beans in April", body: null, cues: ["synthetic garden"] }),
    (e: unknown) => e instanceof BrainError && e.status === 409 && /apps can't close the meeting room/.test(e.message));
  assert.deepEqual(r.rpcs.map(([n]) => n), ["memory_write_batch"], "one save that answered retry, which saved nothing; the room was not finished");
  assert.ok(!r.queries.some(q => q.table === "room_turns" && q.ops.some(o => o[0] === "delete")), "no turn was deleted");
});

// ---------------------------------------------------------------- project

function projectRig(settings: object[], writeAnswers: unknown[], big: boolean, abandon: string = "abandoned") {
  const at = T;
  const board = {
    id: U(2), title: "Synthetic shed repair", goal: "Synthetic: " + (big ? "g".repeat(980) : "a dry shed"), status: "active",
    steps: [{ n: 1, text: "Synthetic: buy roof felt", done: false, done_by: null, done_at: null }], next_step: null, blockers: [],
    decisions: Array.from({ length: big ? 50 : 1 }, (_, i) => ({ text: `Synthetic decision ${i}: ` + (big ? "d".repeat(460) : "green felt"), by: "Claude", at })),
    last_step_n: 1, last_blocker_n: 0, version: 3, opened_by: "Claude", closed_by: null, outcome_memory_id: null,
    created_at: at, updated_at: at, closed_at: null, closing_at: null, closing_outcome: null, closing_cues: null,
  };
  const closing = { ...board, status: "closing", closing_at: at, closing_outcome: "Synthetic: fixed the roof. " + (big ? "o".repeat(1900) : ""), closing_cues: ["synthetic shed"], closed_by: "Claude" };
  // After a lost claim, another close finished the project.
  const closed = { ...board, status: "closed", closed_by: "Other app", closed_at: at, outcome_memory_id: U(12), steps: [], decisions: [] };
  let gaveBack = false;
  const r = rig(settings, q => q.table === "projects"
    ? (q.ops.some(o => o[0] === "update" && (o[1] as any).status === "closing") ? [closing] : gaveBack && abandon === "lost" ? [closed] : [board]) : [],
    { memory_write_batch: writeAnswers, project_finish_close: [true], project_abandon_close: [abandon] });
  const rpc = r.db.rpc;
  r.db.rpc = async (name: string, args: unknown) => { if (name === "project_abandon_close") gaveBack = true; return rpc(name, args); };
  const projects = new Projects(r.db as any, OWNER, r.brain, { maxActive: 0 });
  return { r, projects, board, outcome: closing.closing_outcome };
}

/** The close was given back through project_abandon_close, under its own claim, and nothing was deleted any other way. */
function gaveBack(r: ReturnType<typeof rig>, parts: string[]) {
  const back = r.rpcs.filter(([n]) => n === "project_abandon_close");
  assert.equal(back.length, 1);
  assert.deepEqual(back[0][1], { p_owner: OWNER, p_id: U(2), p_closing_at: T, p_parts: parts });
  assert.ok(!r.queries.some(q => q.table === "memories" && q.ops.some(o => o[0] === "delete")), "parts come out only in that transaction");
  assert.ok(!r.queries.some(q => q.table === "projects" && q.ops.some(o => o[0] === "update" && (o[1] as any).status === "active")), "the board goes back only in that transaction");
}

test("an app's project close is refused when Review comes on while the summary saves, and the board is put back", async () => {
  const { r, projects, outcome } = projectRig([off, off, on], [retry, savedAs(U(9))], false);
  await assert.rejects(projects.close("Claude", U(2), { outcome, cues: ["synthetic shed"] }, { fromApp: true }),
    (e: unknown) => e instanceof BrainError && e.status === 409 && /apps can't close projects/.test(e.message));
  assert.ok(!r.rpcs.some(([n]) => n === "project_finish_close"), "the board and log were not cleared");
  gaveBack(r, []);
});

test("an app's several-part project close is refused when Review comes on during its last part, and the parts it saved come out", async () => {
  // Settings: the close's own read, the later parts' write, then the first part's write, which finds Review on after a retry.
  const { r, projects, outcome } = projectRig([off, off, off, on], [savedAs(U(10), U(11)), retry, savedAs(U(9))], true);
  await assert.rejects(projects.close("Claude", U(2), { outcome, cues: ["synthetic shed"] }, { fromApp: true }),
    (e: unknown) => e instanceof BrainError && e.status === 409 && /apps can't close projects/.test(e.message));
  assert.ok(!r.rpcs.some(([n]) => n === "project_finish_close"));
  const parts = writes(r.rpcs)[0].p_ops.length;
  assert.ok(parts >= 1, "the later parts were saved first");
  gaveBack(r, [U(10), U(11)].slice(0, parts));
});

test("a project close whose claim lapsed and was taken over deletes nothing when it fails, and reports the close that finished", async () => {
  const { r, projects, outcome } = projectRig([off, off, off, on], [savedAs(U(10), U(11)), retry, savedAs(U(9))], true, "lost");
  const receipt = await projects.close("Claude", U(2), { outcome, cues: ["synthetic shed"] }, { fromApp: true });
  assert.equal(receipt.already_closed, true);
  assert.equal(receipt.memory_id, U(12), "the other close's summary");
  const parts = writes(r.rpcs)[0].p_ops.length;
  gaveBack(r, [U(10), U(11)].slice(0, parts));
});

// ---------------------------------------------------------------- consolidation

/** consolidate_merge's answer: the merge saved, or already recorded, as one step. */
const step = (staged: boolean, sources = [U(3), U(4)]) =>
  ({ id: U(9), summary: "Synthetic: the ferns are watered on Mondays", staged, done: true, sources });
const mergeSaved = (staged: boolean) => ({ ...savedAs(U(9)), step: step(staged) });
const merges = (rpcs: [string, any][]) => rpcs.filter(([n]) => n === "consolidate_merge").map(([, a]) => a);

function consolidationRig(settings: object[], merge: unknown[], refute: unknown[] = ["refuted"], cycle: object = { consolidation: "pending", plan: null, progress: {} }) {
  const [a, b] = [U(3), U(4)];
  const mem = (id: string, evidence: number) => ({ id, type: "semantic", claim_kind: null, strength: 0.5, salience: 0.5, valence: 0, fire_count: 1, evidence_count: evidence, last_fired_at: null });
  const r = rig(settings, q => {
    if (q.table === "sleep_cycles") return q.ops.some(o => o[0] === "update") ? [{ id: U(5) }] : [{ id: U(5), ...cycle }];
    if (q.table === "memories" && q.ops.some(o => o[0] === "in" && o[1] === "id"))
      return (q.ops.find(o => o[0] === "in" && o[1] === "id")![2] as string[]).map(id => mem(id, id === a ? 3 : id === b ? 4 : 1));
    return [];
  }, { consolidate_merge: merge, memory_refute: refute });
  const plan = parseConsolidationPlan({ cycle_id: U(5), merges: [{ ids: [a, b], summary: "Synthetic: the ferns are watered on Mondays", cues: ["synthetic ferns", "synthetic Monday chores"] }], contradictions: [] });
  return { r, plan, a, b };
}

/** Every change to the merged memory and its sources is consolidate_merge's: none is made around it. */
function onlyThroughMerge(r: ReturnType<typeof rig>) {
  assert.deepEqual(writes(r.rpcs), [], "the merged memory is not saved on its own");
  assert.ok(!r.rpcs.some(([n]) => n === "consolidate_merge_progress"), "its step is not recorded on its own");
  assert.ok(!r.queries.some(q => q.table === "memories" && q.ops.some(o => o[0] === "update")), "nothing is folded or archived on its own");
}

test("consolidation: Review switched on while the merge saves gives the staged merge its sources, to fold on approval", async () => {
  // Settings: assertNotPaused, the staging read, the write's read, then the write's re-read after the retry.
  const { r, plan, a, b } = consolidationRig([off, off, off, on], [retry, mergeSaved(true)]);
  const res = await r.brain.consolidate("Claude", plan);
  assert.deepEqual(res.merged, [{ id: U(9), summary: "Synthetic: the ferns are watered on Mondays", sources: [a, b], staged: true }]);
  const calls = merges(r.rpcs);
  assert.deepEqual(calls.map(c => c.p_app_review), [false, true]);
  const [first, second] = calls.map(c => c.p_ops[0]);
  assert.deepEqual([first.status, first.supersedes], ["active", []]);
  assert.deepEqual([second.status, second.supersedes, second.staged_reason], ["staged", [a, b], "MERGED"]);
  onlyThroughMerge(r);
});

test("consolidation: Review switched off while the merge saves saves it active, its sources folded in the same call", async () => {
  const { r, plan, a, b } = consolidationRig([off, on, on, off], [retry, mergeSaved(false)]);
  const res = await r.brain.consolidate("Claude", plan);
  assert.equal(res.merged[0].staged, false);
  const calls = merges(r.rpcs);
  const [first, second] = calls.map(c => c.p_ops[0]);
  assert.deepEqual([first.status, first.supersedes, first.staged_reason], ["staged", [a, b], "MERGED"]);
  assert.deepEqual([second.status, second.supersedes, second.staged_reason], ["active", [], null], "the save itself archives nothing as SUPERSEDED");
  assert.deepEqual(calls[1].p_sources, [a, b]);
  onlyThroughMerge(r);
});

test("consolidation: each contradiction is refuted through memory_refute, which refuses once Review or Pause came on, keeping what is done", async () => {
  for (const [answer, check] of [["review", (e: unknown) => e instanceof BrainError && e.status === 409 && /review is on/.test(e.message)],
    ["paused", (e: unknown) => e instanceof BrainError && e.status === 423]] as const) {
    const { r, a, b } = consolidationRig([off], [mergeSaved(false)], ["refuted", answer]);
    const plan = parseConsolidationPlan({ cycle_id: U(5), merges: [{ ids: [a, b], summary: "Synthetic: the ferns are watered on Mondays", cues: ["synthetic ferns", "synthetic Monday chores"] }],
      contradictions: [{ keep_id: U(6), drop_id: U(7) }, { keep_id: U(8), drop_id: U(10) }] });
    await assert.rejects(r.brain.consolidate("Claude", plan), check, answer);
    // memory_refute records each step in the cycle's progress itself, in the
    // same transaction as the refutation (20270113000000).
    assert.deepEqual(r.rpcs.filter(([n]) => n === "memory_refute").map(([, x]) => x), [
      { p_owner: OWNER, p_keep: U(6), p_drop: U(7), p_cycle: U(5), p_index: 0 },
      { p_owner: OWNER, p_keep: U(8), p_drop: U(10), p_cycle: U(5), p_index: 1 }]);
    assert.ok(!r.queries.some(q => q.table === "memories" && q.ops.some(o => o[0] === "update" && (o[1] as any).archive_reason === "REFUTED")),
      "no refutation outside memory_refute");
  }
});

test("consolidation: the same plan sent again after a refutation's answer was lost goes straight on", async () => {
  // The first refutation committed, with its step recorded in the same
  // transaction, but its answer never came back: the cycle shows it done,
  // and its memory is archived.
  const [keep1, drop1, keep2, drop2] = [U(6), U(7), U(8), U(10)];
  const raw = { cycle_id: U(5), merges: [], contradictions: [{ keep_id: keep1, drop_id: drop1 }, { keep_id: keep2, drop_id: drop2 }] };
  const plan = parseConsolidationPlan(raw);
  const active = new Set([keep1, keep2, drop2]);
  const r = rig([off], q => {
    if (q.table === "sleep_cycles") return q.ops.some(o => o[0] === "update") ? [{ id: U(5) }]
      : [{ id: U(5), consolidation: "processing", plan: { merges: plan.merges, contradictions: plan.contradictions }, progress: { merges: {}, refuted: [0] } }];
    if (q.table === "memories" && q.ops.some(o => o[0] === "in" && o[1] === "id"))
      return (q.ops.find(o => o[0] === "in" && o[1] === "id")![2] as string[]).filter(id => active.has(id)).map(id => ({ id, claim_kind: null }));
    return [];
  }, { memory_refute: ["refuted"] });
  const res = await r.brain.consolidate("Claude", plan);
  assert.equal(res.refuted.length, 2);
  assert.deepEqual(r.rpcs.filter(([n]) => n === "memory_refute").map(([, x]) => x.p_index), [1], "only the step not yet recorded is sent");
  const read = r.queries.find(q => q.table === "memories" && q.ops.some(o => o[0] === "in" && o[1] === "id"))!;
  assert.ok(!(read.ops.find(o => o[0] === "in")![2] as string[]).includes(drop1), "the archived memory of the recorded step is not checked again");
});

test("consolidation: a merge is saved with its place in the plan, and never by writing back the whole progress", async () => {
  // The place (cycle, index) is what makes the same merge sent again the same
  // step. Another app may have refuted a memory of the same plan since this
  // app read the cycle; writing back its older copy would erase that record.
  const { r, plan, a, b } = consolidationRig([off], [mergeSaved(false)]);
  await r.brain.consolidate("Claude", plan);
  assert.deepEqual(merges(r.rpcs).map(c => [c.p_owner, c.p_cycle, c.p_index, c.p_sources, c.p_ops.length]), [[OWNER, U(5), 0, [a, b], 1]]);
  const progressWrites = r.queries.filter(q => q.table === "sleep_cycles" && q.ops.some(o => o[0] === "update" && "progress" in (o[1] as any)));
  assert.equal(progressWrites.length, 1, "only the claim sets progress, while the cycle is still pending");
  assert.ok(progressWrites[0].ops.some(o => o[0] === "eq" && o[1] === "consolidation" && o[2] === "pending"));
});

test("consolidation: a merge another app recorded meanwhile is reported as it was recorded, not saved again", async () => {
  const { r, plan, b } = consolidationRig([off], [{ outcome: "recorded", step: { ...step(false, [U(4)]), id: U(11) } }]);
  const res = await r.brain.consolidate("Claude", plan);
  assert.deepEqual([res.merged[0].id, res.merged[0].sources], [U(11), [b]]);
  assert.equal(merges(r.rpcs).length, 1);
  onlyThroughMerge(r);
});

test("consolidation: a merge an earlier server saved but had not folded is finished without saving it again", async () => {
  const seen = consolidationRig([off], []).plan;
  const cycle = () => ({ consolidation: "processing", plan: { merges: seen.merges, contradictions: [] }, progress: { merges: { 0: { id: U(9), summary: "Synthetic: the ferns are watered on Mondays", staged: false, done: false } }, refuted: [] } });
  const { r, plan, a, b } = consolidationRig([off], [{ outcome: "recorded", step: step(false) }], ["refuted"], cycle());
  const res = await r.brain.consolidate("Claude", plan);
  assert.deepEqual(res.merged[0].sources, [a, b]);
  assert.deepEqual(merges(r.rpcs).map(c => [c.p_ops, c.p_cycle, c.p_index, c.p_sources]), [[null, U(5), 0, [a, b]]]);
  onlyThroughMerge(r);
  // Pause, or a cycle finished meanwhile, stops it there.
  for (const [outcome, status] of [["paused", 423], ["lost", 409]] as const) {
    const again = consolidationRig([off], [{ outcome }], ["refuted"], cycle());
    await assert.rejects(again.r.brain.consolidate("Claude", again.plan), (e: unknown) => e instanceof BrainError && e.status === status);
  }
});

test("consolidation: a merge for a cycle no longer being consolidated stops the plan", async () => {
  const { r, plan } = consolidationRig([off], [{ outcome: "lost" }]);
  await assert.rejects(r.brain.consolidate("Claude", plan), (e: unknown) => e instanceof BrainError && e.status === 409 && /no longer being consolidated/.test(e.message));
  onlyThroughMerge(r);
});

test("consolidation: the receipt and the counts come from what the cycle recorded, not from the plan", async () => {
  // The second contradiction's memory was archived by the owner after the
  // plan was checked: memory_refute settled that step without archiving.
  const pairs = [{ keep_id: U(6), drop_id: U(7) }, { keep_id: U(8), drop_id: U(10) }];
  const plan = parseConsolidationPlan({ cycle_id: U(5), merges: [], contradictions: pairs });
  let settled = 0;
  const r = rig([off], q => {
    if (q.table === "sleep_cycles") return [{ id: U(5), consolidation: "pending", plan: null, progress: settled < 2 ? {} : { merges: {}, refuted: [0, 1], missed: { 1: "drop" } } }];
    if (q.table === "memories") return [U(6), U(7), U(8), U(10)].map(id => ({ id, claim_kind: null }));
    return [];
  }, { memory_refute: ["refuted"] });
  const rpc = r.db.rpc;
  r.db.rpc = async (name: string, args: unknown) => { if (name === "memory_refute") settled++; return rpc(name, args); };
  const res = await r.brain.consolidate("Claude", plan);
  assert.deepEqual(res.refuted, [pairs[0]]);
  assert.deepEqual(res.not_refuted, [{ ...pairs[1], gone: "drop" }]);
  const closing = r.queries.filter(q => q.table === "sleep_cycles").flatMap(q => q.ops).find(o => o[0] === "update" && (o[1] as any).consolidation === "done")!;
  assert.equal((closing[1] as any).refuted, 1);
});

test("consolidation: a memory missing when an interrupted plan is sent again settles its merge without preparing one, and the plan goes on", async () => {
  const [a, b, keep, drop] = [U(3), U(4), U(6), U(7)];
  const plan = parseConsolidationPlan({ cycle_id: U(5), merges: [{ ids: [a, b], summary: "Synthetic: the ferns are watered on Mondays", cues: ["synthetic ferns", "synthetic Monday chores"] }],
    contradictions: [{ keep_id: keep, drop_id: drop }] });
  const run = (consolidation: string, merge: unknown) => {
    const saved = consolidation === "pending" ? { plan: null, progress: {} } : { plan: { merges: plan.merges, contradictions: plan.contradictions }, progress: { merges: {}, refuted: [] } };
    const r = rig([off], q => {
      if (q.table === "sleep_cycles") return q.ops.some(o => o[0] === "update") ? [{ id: U(5) }] : [{ id: U(5), consolidation, ...saved }];
      if (q.table === "memories") return [b, keep, drop].map(id => ({ id, claim_kind: null })); // a was archived
      return [];
    }, { consolidate_merge: [merge], memory_refute: ["refuted"] });
    return { r, done: r.brain.consolidate("Claude", plan) };
  };
  const unmerged = { gone: [a], locked: [] };
  const { r, done } = run("processing", { outcome: "missed", unmerged });
  const res = await done;
  assert.deepEqual([res.merged, res.refuted.length], [[], 1]);
  assert.deepEqual(res.not_merged, [{ summary: plan.merges[0].summary, sources: [a, b], ...unmerged }]);
  assert.deepEqual(merges(r.rpcs).map(c => [c.p_ops, c.p_whole, c.p_sources]), [[null, true, [a, b]]], "the database decides, under its locks");
  onlyThroughMerge(r);
  const closing = r.queries.filter(q => q.table === "sleep_cycles").flatMap(q => q.ops).find(o => o[0] === "update" && (o[1] as any).consolidation === "done")!;
  assert.deepEqual([(closing[1] as any).merged, (closing[1] as any).refuted], [0, 1]);
  // Restored since it was read: nothing is settled, and the plan is asked for again.
  await assert.rejects(run("processing", { outcome: "retry" }).done, (e: unknown) => e instanceof BrainError && e.status === 409 && /send the same plan again/.test(e.message));
  // The same plan, new: refused before anything changes.
  const fresh = run("pending", null);
  await assert.rejects(fresh.done, (e: unknown) => e instanceof BrainError && e.status === 400 && /is not an active memory/.test(e.message));
  assert.deepEqual(fresh.r.rpcs, []);
});

test("consolidation: every merge asks for all of its sources or nothing, and one that went meanwhile is reported", async () => {
  const { r, plan, a, b } = consolidationRig([off], [{ outcome: "missed", unmerged: { gone: [U(4)], locked: [] } }]);
  const res = await r.brain.consolidate("Claude", plan);
  assert.deepEqual([res.merged, res.not_merged], [[], [{ summary: plan.merges[0].summary, sources: [a, b], gone: [b], locked: [] }]]);
  assert.deepEqual(merges(r.rpcs).map(c => [c.p_ops.length, c.p_whole]), [[1, true]]);
  onlyThroughMerge(r);
});

test("consolidation: how every merge is written is checked before the cycle is claimed, and a cycle an earlier server left stuck on one goes past it", async () => {
  const bad = { ids: [U(6), U(7)], summary: "Synthetic: the bins go out on Thursdays", cues: ["synthetic bins", "synthetic Thursday chores", "the and of it"] };
  const good = { ids: [U(3), U(4)], summary: "Synthetic: the ferns are watered on Mondays", cues: ["synthetic ferns", "synthetic Monday chores"] };
  const plan = parseConsolidationPlan({ cycle_id: U(5), merges: [good, bad], contradictions: [] });
  // New: nothing is claimed, saved or even read from the memories.
  const fresh = consolidationRig([off], [mergeSaved(false)]).r;
  await assert.rejects(fresh.brain.consolidate("Claude", plan),
    (e: unknown) => e instanceof BrainError && e.status === 400 && /^merge 2: cue "the and of it" is only common words/.test(e.message));
  assert.deepEqual(fresh.rpcs, []);
  assert.ok(!fresh.queries.some(q => q.table === "memories" || q.ops.some(o => o[0] === "update")));
  // Stuck: the first merge is recorded, the second was refused after the claim.
  const { r } = consolidationRig([off], [], ["refuted"], { consolidation: "processing", plan: { merges: plan.merges, contradictions: [] }, progress: { merges: { 0: step(false) }, refuted: [] } });
  const res = await r.brain.consolidate("Claude", plan);
  assert.deepEqual([res.merged.map(m => m.id), res.not_merged!.map(m => [m.sources, m.gone, m.locked])], [[U(9)], [[[U(6), U(7)], [], []]]]);
  assert.match(res.not_merged![0].problem!, /only common words/);
  assert.deepEqual(r.rpcs, [], "the first merge is not sent again and the second is never sent");
  const closing = r.queries.filter(q => q.table === "sleep_cycles").flatMap(q => q.ops).find(o => o[0] === "update")!;
  assert.deepEqual([(closing[1] as any).consolidation, (closing[1] as any).merged], ["done", 1]);
});
