// A consolidation's merge counts each piece of evidence once, whatever is
// lost on the way back and however many apps send the same plan at once.
// The merged memory used to be saved before its step was recorded, and its
// sources were folded in separate requests after that, so a plan sent again
// saved it again (evidence 8 became 9, strength 0.60 became 0.64) or folded
// the sources again (15). Migration 20270114000000 does the whole step in one
// transaction, once. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { parseConsolidationPlan } from "../../src/maintenance.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };
const SUMMARY = "Synthetic: the ferns are watered on Mondays";
const hash = () => createEmbedder("hash");

/** Two memories with evidence 3 and 4, and the plan that merges them: 1 for
 *  the merge itself, 3 and 4 make 8, at strength 0.60. */
async function setUp(review = false) {
  const u = await signUp();
  const brain = new Brain(db, u.id, hash(), opts);
  const [a, b] = await brain.write("owner", [
    { summary: "Synthetic: waters the ferns on Monday", cues: ["synthetic ferns"] },
    { summary: "Synthetic: ferns get water on Mondays", cues: ["synthetic fern watering"] },
  ]);
  for (const [m, n] of [[a, 3], [b, 4]] as const)
    assert.equal((await admin.from("memories").update({ evidence_count: n }).eq("id", m.id)).error, null);
  if (review) await set(u.id, { review_writes: true });
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const plan = parseConsolidationPlan({ cycle_id, contradictions: [],
    merges: [{ ids: [a.id, b.id], summary: SUMMARY, cues: ["synthetic ferns", "synthetic Monday chores"] }] });
  return { u, brain, a, b, cycle_id, plan };
}

async function set(ownerId: string, patch: Record<string, boolean>) {
  assert.equal((await admin.from("brain_settings").update(patch).eq("owner_id", ownerId)).error, null);
}

async function mergedRows(ownerId: string) {
  const { data, error } = await admin.from("memories").select("id, status, evidence_count, strength").eq("owner_id", ownerId).eq("summary", SUMMARY);
  assert.equal(error, null);
  return (data as any[]).map(r => ({ id: r.id as string, status: r.status as string, evidence: r.evidence_count as number, strength: Number(Number(r.strength).toFixed(3)) }));
}

/** One merged memory, everything counted once, both sources archived into it. */
async function mergedOnce(s: Awaited<ReturnType<typeof setUp>>, note = "") {
  const rows = await mergedRows(s.u.id);
  assert.deepEqual(rows.map(({ id: _, ...r }) => r), [{ status: "active", evidence: 8, strength: 0.6 }], note);
  const { data } = await admin.from("memories").select("status, archive_reason, superseded_by").in("id", [s.a.id, s.b.id]);
  assert.deepEqual(data, [1, 2].map(() => ({ status: "archived", archive_reason: "MERGED", superseded_by: rows[0].id })), note);
}

async function cycle(id: string) {
  const { data, error } = await admin.from("sleep_cycles").select("consolidation, merged, progress").eq("id", id).single();
  assert.equal(error, null);
  return data as any;
}

/** A connection that loses the answer to the `lose`th change it makes, after
 *  the database committed it. `lost` says whether it came to that. */
function lossy(lose: number) {
  const state = { changes: 0, lost: false };
  const answer = (r: any) => {
    if (++state.changes !== lose) return r;
    state.lost = true;
    return { data: null, error: { message: "Synthetic: connection reset" } };
  };
  const conn = {
    async rpc(name: string, args: unknown) { return answer(await admin.rpc(name, args as any)); },
    from(table: string) {
      const track = (q: any, change: boolean): any => new Proxy(q, {
        get(t, name: string) {
          if (name === "then") return (ok: any, bad: any) => t.then((r: any) => (change ? answer(r) : r)).then(ok, bad);
          const f = t[name];
          return typeof f === "function" ? (...args: unknown[]) => track(f.apply(t, args), change || ["insert", "update", "delete", "upsert"].includes(name)) : f;
        },
      });
      return track(admin.from(table), false);
    },
  };
  return { conn: conn as any, state };
}

/** A connection held right after its first merge save commits. */
function heldAfterMerge() {
  let reached!: () => void, release!: () => void;
  const atGate = new Promise<void>(r => { reached = r; });
  const gate = new Promise<void>(r => { release = r; });
  let held = false;
  const conn = {
    from: (t: string) => admin.from(t),
    rpc: async (name: string, args: unknown) => {
      const r = await admin.rpc(name, args as any);
      if (["memory_write_batch", "consolidate_merge"].includes(name) && !held) { held = true; reached(); await gate; }
      return r;
    },
  };
  return { conn: conn as any, atGate, release };
}

test("whichever answer is lost, the same plan sent again leaves the merge with evidence 8 and strength 0.60", async () => {
  // Every change a consolidation makes, one at a time, until it makes no more.
  const failures: string[] = [];
  let tried = 0;
  for (let lose = 1; lose <= 12; lose++) {
    const s = await setUp();
    const { conn, state } = lossy(lose);
    const first = await new Brain(conn, s.u.id, hash(), opts).consolidate("Claude", s.plan).then(() => null, e => e as Error);
    if (!state.lost) break;
    tried++;
    assert.match(first!.message, /connection reset/);
    // Only when the cycle's own closing was the lost answer is there nothing left to send.
    if ((await cycle(s.cycle_id)).consolidation === "processing") {
      const done = await s.brain.consolidate("Claude", s.plan);
      assert.equal(done.merged.length, 1);
      assert.equal(done.merged[0].id, (await mergedRows(s.u.id))[0].id);
    }
    assert.equal((await cycle(s.cycle_id)).consolidation, "done");
    await mergedOnce(s, `lost answer ${lose}`).catch(e => failures.push(`lost answer ${lose}: ${JSON.stringify((e as any).actual)}`));
  }
  assert.ok(tried >= 3, "the claim, the merge and the close each lost their answer");
  assert.deepEqual(failures, []);
});

test("two apps overlapping: one saved the merge and stalls, the other finishes the plan, and the evidence stays 8", async () => {
  const s = await setUp();
  const a = heldAfterMerge();
  const runA = new Brain(a.conn, s.u.id, hash(), opts).consolidate("Claude", s.plan).then(r => r, e => e as Error);
  await a.atGate;
  const b = await s.brain.consolidate("Other app", s.plan);
  await mergedOnce(s, "after the second app");
  a.release();
  const r = await runA;
  await mergedOnce(s, "after the first app went on");
  assert.ok(!(r instanceof Error), "the first app's merge was already saved, so it finishes too");
  assert.equal(r.merged[0].id, b.merged[0].id);
  assert.deepEqual(await cycle(s.cycle_id).then(c => [c.consolidation, c.merged]), ["done", 1]);
});

for (const finished of [false, true]) {
  test(`two apps overlapping: the merge is saved ${finished ? "and the plan finished " : ""}while the other app is still preparing it, and the evidence stays 8`, async () => {
    const s = await setUp();
    // While app A embeds the merge's cues, app B sends the same plan: it
    // saves the merge, and then either finishes or stalls there.
    const b = heldAfterMerge();
    let runB: Promise<unknown> | undefined;
    const embedder = { ...hash(), async embedMany(texts: string[]) {
      if (finished) await s.brain.consolidate("Other app", s.plan);
      else if (!runB) { runB = new Brain(b.conn, s.u.id, hash(), opts).consolidate("Other app", s.plan); await b.atGate; }
      return hash().embedMany(texts);
    } } as Embedder;
    const r = await new Brain(db, s.u.id, embedder, opts).consolidate("Claude", s.plan).then(r => r, e => e as Error);
    await mergedOnce(s);
    if (finished) assert.ok(r instanceof BrainError && r.status === 409, "the cycle was finished by the other app");
    else assert.ok(!(r instanceof Error));
    b.release();
    await runB;
    await mergedOnce(s, "after both");
    assert.equal((await cycle(s.cycle_id)).consolidation, "done");
  });
}

test("with Review on, a lost answer and a plan sent again leave one staged merge with evidence 1, and approving it makes 8", async () => {
  const s = await setUp(true);
  const { conn, state } = lossy(2); // the claim, then the merge
  await assert.rejects(new Brain(conn, s.u.id, hash(), opts).consolidate("Claude", s.plan), /connection reset/);
  assert.ok(state.lost);
  const done = await s.brain.consolidate("Claude", s.plan);
  assert.deepEqual([done.merged[0].staged, done.merged[0].sources], [true, [s.a.id, s.b.id]]);
  const [staged] = await mergedRows(s.u.id);
  assert.deepEqual([staged.status, staged.evidence, staged.strength], ["staged", 1, 0.6]);
  await s.brain.approve(staged.id);
  await mergedOnce(s);
});

test("Pause confirmed while the merge is being prepared saves none of it, and the plan finishes once memory is resumed", async () => {
  const s = await setUp();
  const pausing = { ...hash(), async embedMany(texts: string[]) { await set(s.u.id, { paused: true }); return hash().embedMany(texts); } } as Embedder;
  await assert.rejects(new Brain(db, s.u.id, pausing, opts).consolidate("Claude", s.plan), (e: unknown) => e instanceof BrainError && e.status === 423);
  assert.deepEqual(await mergedRows(s.u.id), []);
  assert.deepEqual((await cycle(s.cycle_id)).progress.merges, {});
  await set(s.u.id, { paused: false });
  await s.brain.consolidate("Claude", s.plan);
  await mergedOnce(s);
});

test("a merge an earlier server saved but had not folded is finished once, by two apps at the same time", async () => {
  const s = await setUp();
  // What the server before this change leaves behind when it stops there.
  const saved = await s.brain.write("Claude", [{ summary: SUMMARY, cues: ["synthetic ferns"], type: "semantic", salience: 0.5 }]);
  const step = { id: saved[0].id, summary: SUMMARY, staged: false, done: false };
  const plan = { merges: s.plan.merges, contradictions: s.plan.contradictions };
  assert.equal((await admin.from("sleep_cycles").update({ consolidation: "processing", plan, progress: { merges: { 0: step }, refuted: [] } }).eq("id", s.cycle_id)).error, null);
  const runs = await Promise.all([1, 2].map(() => new Brain(db, s.u.id, hash(), opts).consolidate("Claude", s.plan).then(r => r, e => e as Error)));
  await mergedOnce(s);
  assert.ok(runs.some(r => !(r instanceof Error)), "at least one of them finishes the cycle");
  const c = await cycle(s.cycle_id);
  assert.equal(c.consolidation, "done");
  assert.deepEqual(c.progress.merges["0"], { ...step, done: true, sources: [s.a.id, s.b.id] });
});

test("a merge for a cycle that is not being consolidated saves nothing", async () => {
  const s = await setUp();
  const { data, error } = await admin.rpc("consolidate_merge", { p_owner: s.u.id, p_max: 0, p_actor: "Claude", p_ops: [], p_app_review: false,
    p_cycle: s.cycle_id, p_index: 0, p_sources: [s.a.id, s.b.id] });
  assert.equal(error, null);
  assert.deepEqual(data, { outcome: "lost" });
  assert.deepEqual(await mergedRows(s.u.id), []);
});
