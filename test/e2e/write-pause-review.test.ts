// An app's write must not land after the owner pauses memory or switches
// Review on while it is saving. The server reads the settings, embeds the
// write's cues, then saves; these tests change the setting during that
// embedding, as the owner would from the web app, and check the save itself
// refuses: nothing is saved and nothing is archived when memory was paused,
// and the write waits for review, replacing nothing yet, when Review came
// on. Before migration 20270112000000 both writes saved the new memory as
// active and archived the one it replaces.
//
// The PR 91 review then found that the retry this adds broke the workflows
// that act on what they save: an app closing a meeting or a project went on
// to delete the turns or clear the board after its summary was saved staged,
// and consolidation kept the sources it had planned under the old setting.
// The tests further down run each whole workflow with Review switched during
// the save. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { Rooms } from "../../src/rooms.js";
import { Projects } from "../../src/projects.js";
import { parseConsolidationPlan } from "../../src/maintenance.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };

/** The hash embedder, which changes the owner's settings the `call`th time
 *  it is asked (the first by default): the owner acting while an app's cues
 *  are being embedded. */
function embedderThat(change: () => Promise<void>, call = 1): Embedder {
  const base = createEmbedder("hash");
  let calls = 0;
  return {
    ...base,
    async embedMany(texts: string[]) {
      if (++calls === call) await change();
      return base.embedMany(texts);
    },
  } as Embedder;
}

async function setSettings(ownerId: string, patch: Record<string, boolean>) {
  const { error } = await admin.from("brain_settings").update(patch).eq("owner_id", ownerId);
  assert.equal(error, null);
}

async function rowsOf(ownerId: string) {
  const { data, error } = await admin.from("memories").select("id, summary, status, superseded_by, staged_supersedes")
    .eq("owner_id", ownerId).order("summary");
  assert.equal(error, null);
  return data as { id: string; summary: string; status: string; superseded_by: string | null; staged_supersedes: string[] }[];
}

/** An account with review off and one memory of the owner's, which an app's
 *  write then replaces. */
async function setUp() {
  const u = await signUp();
  const [old] = await new Brain(db, u.id, createEmbedder("hash"), opts)
    .write("owner", [{ summary: "Synthetic harbor ferry leaves at nine", cues: ["synthetic ferry time"] }]);
  const replacement = { summary: "Synthetic harbor ferry leaves at ten", cues: ["synthetic ferry time"], supersedes: [old.id] };
  return { u, old, replacement };
}

test("an app's replacement saved while the owner pauses memory saves nothing and archives nothing", async () => {
  const { u, old, replacement } = await setUp();
  const brain = new Brain(db, u.id, embedderThat(() => setSettings(u.id, { paused: true })), opts);
  await assert.rejects(brain.write("Claude", [replacement], { fromApp: true }), (e: unknown) => e instanceof BrainError && e.status === 423);
  const rows = await rowsOf(u.id);
  assert.deepEqual(rows.map(r => [r.summary, r.status, r.superseded_by]), [["Synthetic harbor ferry leaves at nine", "active", null]]);
  assert.equal(rows[0].id, old.id);
});

test("an app's replacement saved while the owner switches Review on waits for review and archives nothing", async () => {
  const { u, old, replacement } = await setUp();
  const brain = new Brain(db, u.id, embedderThat(() => setSettings(u.id, { review_writes: true })), opts);
  const [saved] = await brain.write("Claude", [replacement], { fromApp: true });
  assert.equal(saved.staged, true);
  assert.deepEqual(saved.superseded, []);
  const rows = await rowsOf(u.id);
  assert.deepEqual(rows.map(r => [r.summary, r.status]), [
    ["Synthetic harbor ferry leaves at nine", "active"],
    ["Synthetic harbor ferry leaves at ten", "staged"],
  ]);
  assert.equal(rows[0].superseded_by, null);
  assert.deepEqual(rows[1].staged_supersedes, [old.id]);
});

test("the owner's own replacement saved while Review comes on is still saved and replaces at once", async () => {
  const { u, replacement } = await setUp();
  const brain = new Brain(db, u.id, embedderThat(() => setSettings(u.id, { review_writes: true })), opts);
  const [saved] = await brain.write("owner", [replacement]);
  assert.equal(saved.staged, false);
  assert.equal(saved.superseded.length, 1);
  const rows = await rowsOf(u.id);
  assert.deepEqual(rows.map(r => [r.summary, r.status]), [
    ["Synthetic harbor ferry leaves at nine", "archived"],
    ["Synthetic harbor ferry leaves at ten", "active"],
  ]);
});

test("a write while memory is paused before it starts is refused before anything is embedded", async () => {
  const { u, replacement } = await setUp();
  await setSettings(u.id, { paused: true });
  let embedded = false;
  const brain = new Brain(db, u.id, embedderThat(async () => { embedded = true; }), opts);
  await assert.rejects(brain.write("Claude", [replacement], { fromApp: true }), (e: unknown) => e instanceof BrainError && e.status === 423);
  assert.equal(embedded, false);
});

// ---------------------------------------------------------------- whole workflows

const turn = (text: string) => `My turn\nInput\n${text}\nReady: yes\nHandoff: none`;
const reviewOn = (id: string) => () => setSettings(id, { review_writes: true });
const reviewOff = (id: string) => () => setSettings(id, { review_writes: false });

async function memoriesLike(ownerId: string, pattern: string) {
  const { data, error } = await admin.from("memories").select("id, summary, status").eq("owner_id", ownerId).like("summary", pattern);
  assert.equal(error, null);
  return data as { id: string; summary: string; status: string }[];
}

test("an app closing a meeting while the owner switches Review on is refused, and the room and its turns stay", async () => {
  const u = await signUp();
  const setup = new Rooms(db, u.id, new Brain(db, u.id, createEmbedder("hash"), opts));
  const { room } = await setup.open("Claude", "Synthetic garden plan");
  await setup.post("Claude", room.id, turn("Synthetic: plant the beans in April"), "TURN");
  await setup.read("Claude", room.id);
  await setup.chairApproveClose(room.id);
  const closer = new Rooms(db, u.id, new Brain(db, u.id, embedderThat(reviewOn(u.id)), opts));
  await assert.rejects(closer.close("Claude", room.id, { summary: "Synthetic: beans in April", body: null, cues: ["synthetic garden plan"] }),
    (e: unknown) => e instanceof BrainError && e.status === 409 && /apps can't close the meeting room/.test(e.message));
  const after = await setup.read("Claude", room.id, { readOnly: true });
  assert.equal(after.room.state, "closing");
  assert.equal(after.room.summary_memory_id, null);
  assert.equal(after.turns.length, 1, "the turns are still there");
  assert.match(after.turns[0].content, /plant the beans in April/);
  assert.deepEqual(await memoriesLike(u.id, "Meeting %"), [], "no summary was saved, active or staged");
});

async function projectWithBoard(u: { id: string }, big = false) {
  const projects = new Projects(db, u.id, new Brain(db, u.id, createEmbedder("hash"), opts), { maxActive: 0 });
  const p = await projects.open("Claude", { title: "Synthetic shed repair", goal: "Synthetic: " + (big ? "g".repeat(980) : "a dry shed") }, { fromApp: true });
  await projects.update("Claude", p.id, { kind: "add_step", text: "Synthetic: buy the roof felt" }, { fromApp: true });
  await projects.update("Claude", p.id, { kind: "decision", text: "Synthetic: green felt" }, { fromApp: true });
  if (big) {
    const at = new Date().toISOString();
    const decisions = Array.from({ length: 50 }, (_, i) => ({ text: `Synthetic decision ${i}: ` + "d".repeat(460), by: "e2e", at }));
    const { error } = await admin.from("projects").update({ decisions }).eq("id", p.id);
    assert.equal(error, null);
  }
  return p;
}

async function boardOf(id: string) {
  const { data, error } = await admin.from("projects").select("status, steps, decisions, closing_at, outcome_memory_id").eq("id", id).single();
  assert.equal(error, null);
  const { count } = await admin.from("project_log").select("id", { count: "exact", head: true }).eq("project_id", id);
  return { ...(data as any), log: count };
}

for (const [name, big, call] of [["one-part", false, 1], ["several-part", true, 1], ["several-part, on its last part", true, 2]] as const) {
  test(`an app closing a ${name} project while the owner switches Review on is refused, and the board, its log and no summary stay`, async () => {
    const u = await signUp();
    const p = await projectWithBoard(u, big);
    const before = await boardOf(p.id);
    const closer = new Projects(db, u.id, new Brain(db, u.id, embedderThat(reviewOn(u.id), call), opts), { maxActive: 0 });
    await assert.rejects(closer.close("Claude", p.id, { outcome: "Synthetic: fixed the roof. " + (big ? "o".repeat(1900) : ""), cues: ["synthetic shed"] }, { fromApp: true }),
      (e: unknown) => e instanceof BrainError && e.status === 409 && /apps can't close projects/.test(e.message));
    const after = await boardOf(p.id);
    assert.equal(after.status, "active");
    assert.equal(after.closing_at, null);
    assert.deepEqual(after.steps, before.steps);
    assert.deepEqual(after.decisions, before.decisions);
    assert.equal(after.log, before.log);
    assert.ok(before.log > 0);
    assert.deepEqual(await memoriesLike(u.id, "Project %"), [], "no summary part was kept, active or staged");
  });
}

/** Two memories with evidence 3 and 4 to merge, and a sleep cycle to merge them in. */
async function mergeSetUp(review: boolean) {
  const u = await signUp();
  const brain = new Brain(db, u.id, createEmbedder("hash"), opts);
  const [a, b, keep, drop] = await brain.write("owner", [
    { summary: "Synthetic: waters the ferns on Monday", cues: ["synthetic ferns"] },
    { summary: "Synthetic: ferns get water on Mondays", cues: ["synthetic fern watering"] },
    { summary: "Synthetic: the train leaves at ten", cues: ["synthetic train"] },
    { summary: "Synthetic: the train leaves at nine", cues: ["synthetic train time"] },
  ]);
  for (const [m, n] of [[a, 3], [b, 4]] as const) {
    const { error } = await admin.from("memories").update({ evidence_count: n }).eq("id", m.id);
    assert.equal(error, null);
  }
  if (review) await setSettings(u.id, { review_writes: true });
  const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
  const merge = { ids: [a.id, b.id], summary: "Synthetic: the ferns are watered on Mondays", cues: ["synthetic ferns", "synthetic Monday chores"] };
  return { u, brain, a, b, keep, drop, cycle_id, merge };
}

async function merged(ownerId: string) {
  const { data } = await admin.from("memories").select("id, status, evidence_count").eq("owner_id", ownerId)
    .eq("summary", "Synthetic: the ferns are watered on Mondays");
  return (data ?? []) as { id: string; status: string; evidence_count: number }[];
}

async function reasons(...ids: string[]) {
  const { data } = await admin.from("memories").select("id, status, archive_reason").in("id", ids);
  return ids.map(id => { const r = (data ?? []).find(x => x.id === id)!; return [r.status, r.archive_reason]; });
}

test("consolidation with Review switched on during the merge saves it staged with its sources, and approving it counts all their evidence", async () => {
  const { u, a, b, cycle_id, merge, brain } = await mergeSetUp(false);
  const app = new Brain(db, u.id, embedderThat(reviewOn(u.id)), opts);
  const r = await app.consolidate("Claude", parseConsolidationPlan({ cycle_id, merges: [merge], contradictions: [] }));
  assert.equal(r.merged[0].staged, true);
  assert.deepEqual(await reasons(a.id, b.id), [["active", null], ["active", null]], "the sources wait for the owner");
  const [staged] = await merged(u.id);
  assert.equal(staged.status, "staged");
  await brain.approve(staged.id);
  const [live] = await merged(u.id);
  assert.equal(live.status, "active");
  assert.equal(live.evidence_count, 8, "1 for the merge, 3 and 4 from its sources");
  assert.deepEqual(await reasons(a.id, b.id), [["archived", "MERGED"], ["archived", "MERGED"]]);
});

test("consolidation with Review switched off during the merge saves it active and folds its sources as MERGED", async () => {
  const { u, a, b, cycle_id, merge } = await mergeSetUp(true);
  const app = new Brain(db, u.id, embedderThat(reviewOff(u.id)), opts);
  const r = await app.consolidate("Claude", parseConsolidationPlan({ cycle_id, merges: [merge], contradictions: [] }));
  assert.equal(r.merged[0].staged, false);
  const [live] = await merged(u.id);
  assert.equal(live.status, "active");
  assert.equal(live.evidence_count, 8);
  assert.deepEqual(await reasons(a.id, b.id), [["archived", "MERGED"], ["archived", "MERGED"]]);
});

test("consolidation with Review unchanged still merges with all the evidence", async () => {
  const { u, a, b, cycle_id, merge } = await mergeSetUp(false);
  await new Brain(db, u.id, createEmbedder("hash"), opts).consolidate("Claude", parseConsolidationPlan({ cycle_id, merges: [merge], contradictions: [] }));
  const [live] = await merged(u.id);
  assert.equal(live.evidence_count, 8);
  assert.deepEqual(await reasons(a.id, b.id), [["archived", "MERGED"], ["archived", "MERGED"]]);
});

test("a contradiction is not applied once Review came on during the consolidation, and the plan finishes once it is off", async () => {
  const { u, keep, drop, cycle_id, merge } = await mergeSetUp(false);
  const plan = parseConsolidationPlan({ cycle_id, merges: [merge], contradictions: [{ keep_id: keep.id, drop_id: drop.id }] });
  const app = new Brain(db, u.id, embedderThat(reviewOn(u.id)), opts);
  await assert.rejects(app.consolidate("Claude", plan), (e: unknown) => e instanceof BrainError && e.status === 409 && /review is on/.test(e.message));
  assert.deepEqual(await reasons(drop.id), [["active", null]], "nothing an app decided archived it");
  await setSettings(u.id, { review_writes: false });
  const done = await new Brain(db, u.id, createEmbedder("hash"), opts).consolidate("Claude", plan);
  assert.equal(done.refuted.length, 1);
  assert.equal(done.merged.length, 1, "the merge made before is not made again");
  assert.deepEqual(await reasons(drop.id), [["archived", "REFUTED"]]);
});

// ---------------------------------------------------------------- re-review (84e3186)

test("a project close whose claim lapsed, taken over and finished by another close, deletes nothing when it then fails", async () => {
  const u = await signUp();
  const p = await projectWithBoard(u, true);
  const outcome = "Synthetic: fixed the roof. " + "o".repeat(1900);
  const normal = new Projects(db, u.id, new Brain(db, u.id, createEmbedder("hash"), opts), { maxActive: 0 });
  // While app A embeds its first part (the second embedding: its later parts
  // are already saved), its claim lapses, app B resumes the close, reusing
  // those parts, and finishes it; then the owner turns review on.
  const takeOver = async () => {
    const { error } = await admin.from("projects").update({ closing_at: new Date(Date.now() - 5 * 60_000).toISOString() }).eq("id", p.id);
    assert.equal(error, null);
    const b = await normal.close("Claude", p.id, { outcome, cues: ["synthetic shed"] }, { fromApp: true });
    assert.equal(b.already_closed, false);
    await setSettings(u.id, { review_writes: true });
  };
  const a = new Projects(db, u.id, new Brain(db, u.id, embedderThat(takeOver, 2), opts), { maxActive: 0 });
  const receipt = await a.close("Claude", p.id, { outcome, cues: ["synthetic shed"] }, { fromApp: true });
  assert.equal(receipt.already_closed, true, "A reports the close B finished");
  const after = await boardOf(p.id);
  assert.equal(after.status, "closed");
  assert.ok(after.outcome_memory_id);
  // Every part the surviving summary points to is still there.
  const { data: first } = await admin.from("memories").select("body").eq("id", after.outcome_memory_id).single();
  const pointed = [...String((first as any).body).matchAll(/\(memory ([0-9a-f-]{36})\)/g)].map(m => m[1]);
  assert.ok(pointed.length >= 1, "the summary names its later parts");
  const { data: parts } = await admin.from("memories").select("id, status").in("id", pointed);
  assert.deepEqual((parts ?? []).map(r => r.status).sort(), pointed.map(() => "active"), "none of them was deleted");
});

for (const setting of ["review_writes", "paused"] as const) {
  test(`a consolidation's second contradiction is not applied once the owner turns ${setting === "paused" ? "Pause" : "Review"} on after the first, and the plan finishes later`, async () => {
    const u = await signUp();
    const brain = new Brain(db, u.id, createEmbedder("hash"), opts);
    const [k1, d1, k2, d2] = await brain.write("owner", [
      { summary: "Synthetic: the train leaves at ten", cues: ["synthetic train"] },
      { summary: "Synthetic: the train leaves at nine", cues: ["synthetic train time"] },
      { summary: "Synthetic: the shop shuts at six", cues: ["synthetic shop"] },
      { summary: "Synthetic: the shop shuts at five", cues: ["synthetic shop hours"] },
    ]);
    const { cycle_id } = await brain.sleep("Claude", new Date(), { consolidate: true });
    const plan = parseConsolidationPlan({ cycle_id, merges: [], contradictions: [{ keep_id: k1.id, drop_id: d1.id }, { keep_id: k2.id, drop_id: d2.id }] });
    // The owner acts right after the first refutation is saved.
    let refutes = 0;
    const watched = {
      from: (t: string) => admin.from(t),
      rpc: async (name: string, args: unknown) => {
        const r = await admin.rpc(name, args as any);
        if (name === "memory_refute" && ++refutes === 1) await setSettings(u.id, { [setting]: true });
        return r;
      },
    };
    const status = setting === "paused" ? 423 : 409;
    await assert.rejects(new Brain(watched as any, u.id, createEmbedder("hash"), opts).consolidate("Claude", plan),
      (e: unknown) => e instanceof BrainError && e.status === status);
    assert.deepEqual(await reasons(d1.id, d2.id), [["archived", "REFUTED"], ["active", null]]);
    const { data: cyc } = await admin.from("sleep_cycles").select("consolidation, progress").eq("id", cycle_id).single();
    assert.equal((cyc as any).consolidation, "processing");
    assert.deepEqual((cyc as any).progress.refuted, [0], "the first refutation is kept as done");
    // Once the owner turns it off again, the same plan finishes the rest.
    await setSettings(u.id, { [setting]: false });
    const done = await brain.consolidate("Claude", plan);
    assert.equal(done.refuted.length, 2);
    assert.deepEqual(await reasons(d1.id, d2.id), [["archived", "REFUTED"], ["archived", "REFUTED"]]);
  });
}
