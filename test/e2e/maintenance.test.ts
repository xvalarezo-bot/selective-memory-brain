// Upkeep tools against the real server and local Supabase: decay, strengthening,
// sleep and consolidation, checkpoints, timeline, deep recall, status, cue
// tools, archive with a receipt, and staged review. All data is synthetic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { parseConsolidationPlan } from "../../src/maintenance.js";

let h: Harness;
let admin: ReturnType<typeof createClient>;
before(async () => {
  h = await startServer();
  admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
});
after(async () => { await h.stop(); });

const DAY = 864e5;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function row(id: string): Promise<any> {
  const { data, error } = await admin.from("memories").select("*").eq("id", id).single();
  assert.ifError(error);
  return data;
}
async function setRow(id: string, patch: Record<string, unknown>) {
  const { error } = await (admin.from("memories") as any).update(patch).eq("id", id);
  assert.ifError(error);
}
async function lastDecay(u: User): Promise<string | null> {
  const { data } = await admin.from("brain_maintenance").select("last_decay_at").eq("owner_id", u.id).maybeSingle();
  return (data as any)?.last_decay_at ?? null;
}
async function setLastDecay(u: User, iso: string) {
  const { error } = await (admin.from("brain_maintenance") as any).update({ last_decay_at: iso }).eq("owner_id", u.id);
  assert.ifError(error);
}
async function writer(u: User) {
  return mcp(h, (await personalToken(h, u, "write", "Claude")).token);
}

test("decay runs only at sleep, weakens by the real time passed, keeps painful lessons, and never archives", async () => {
  const u = await signUp();
  const c = await writer(u);
  await c.call("brain_wake");
  assert.equal(await lastDecay(u), null, "waking the brain never runs decay");
  const first = await c.call("brain_sleep");
  assert.match(first.text, /started the clock/);
  const seeded = await lastDecay(u);
  assert.ok(seeded, "the first sleep starts the decay clock");

  const w = await c.call("brain_write", { memories: [
    { summary: "Synthetic: likes green tea in the morning", cues: ["green tea"], salience: 0.5 },
    { summary: "Synthetic: the stove burns when left on", cues: ["stove"], valence: -0.8, claim_kind: "ERROR" },
    { summary: "Synthetic: a faint memory of a rainy bus ride", cues: ["bus ride"] },
    { summary: "Synthetic: recently used memory about bicycles", cues: ["bicycle"], salience: 0.5 },
    { summary: "Synthetic: an already very weak memory about kites", cues: ["kites"] },
  ] });
  const [tea, stove, faint, bike, kite] = idsIn(w.text);
  const old = ago(30 * DAY);
  await setRow(tea, { created_at: old, strength: 0.6 });
  await setRow(stove, { created_at: old, strength: 0.41 });
  await setRow(faint, { created_at: old, strength: 0.101 });
  await setRow(bike, { created_at: old, strength: 0.6, last_fired_at: ago(DAY) });
  await setRow(kite, { created_at: old, strength: 0.05 });

  // Waking again, from any app, still changes nothing.
  await setLastDecay(u, ago(21 * DAY));
  await c.call("brain_wake");
  assert.equal((await row(tea)).strength, 0.6);

  const slept = await c.call("brain_sleep");
  assert.equal(slept.isError, false, slept.text);
  assert.match(slept.text, /sleep cycle [0-9a-f-]{36}/);
  assert.match(slept.text, /Nothing was archived/);

  assert.ok(Math.abs((await row(tea)).strength - 0.6 * 0.98 ** 3) < 0.003, "three weeks unused: 0.98 a week");
  assert.equal((await row(stove)).strength, 0.4, "a painful lesson stops at its floor");
  const f = await row(faint);
  assert.equal(f.status, "active", "decay never archives");
  assert.equal(f.archive_reason, null);
  assert.ok(Math.abs(f.strength - 0.1) < 1e-6, "an ordinary memory stops at 0.1");
  assert.equal((await row(kite)).strength, 0.05, "decay never raises a memory to its floor");
  assert.equal((await row(bike)).strength, 0.6, "a memory used this week doesn't fade");
  assert.match((await c.call("brain_sweep", { message: "remember that rainy bus ride" })).text, /rainy bus ride/, "a faded memory can still wake");
  assert.equal((await web(h, u, "/status")).body.memories.archived, 0);

  // A read-only app never runs decay either.
  const before = await lastDecay(u);
  const r = await mcp(h, (await personalToken(h, u, "read", "Reader")).token);
  await r.call("brain_wake");
  assert.equal(await lastDecay(u), before);
  const names = (await r.client.listTools()).tools.map(t => t.name);
  assert.ok(names.includes("brain_status") && !names.includes("brain_sleep"));
  await r.close();
  await c.close();
});

test("a consolidation that fails part-way finishes when the same plan is sent again, with nothing applied twice", async () => {
  const u = await signUp();
  const c = await writer(u);
  const w = await c.call("brain_write", { memories: [
    { summary: "Synthetic: waters the ferns on Monday", cues: ["ferns"], type: "episodic" },
    { summary: "Synthetic: ferns get water on Mondays", cues: ["fern watering"], type: "episodic" },
    { summary: "Synthetic: the bakery opens at 8", cues: ["bakery"], type: "episodic" },
    { summary: "Synthetic: bakery opening time is 8", cues: ["bakery hours"], type: "episodic" },
    { summary: "Synthetic: train leaves at 9", cues: ["train"] },
    { summary: "Synthetic: train leaves at 10", cues: ["train time"] },
  ] });
  const [f1, f2, b1, b2, t9, t10] = idsIn(w.text);
  const cycle = /sleep cycle ([0-9a-f-]{36})/.exec((await c.call("brain_sleep")).text)![1];
  const plan = { cycle_id: cycle,
    merges: [
      { ids: [f1, f2], summary: "Synthetic: the ferns are watered on Mondays", cues: ["ferns", "Monday chores"] },
      { ids: [b1, b2], summary: "Synthetic: the bakery opens at 8 FAIL-EMBED", cues: ["bakery", "opening time"] },
    ],
    contradictions: [{ keep_id: t10, drop_id: t9 }] };

  // A brain whose embedder breaks on the second merge, as a network error would.
  const hash = createEmbedder("hash");
  const flaky: Embedder = { name: "flaky", embedMany: async texts => {
    if (texts.some(t => t.includes("FAIL-EMBED"))) throw new Error("embedding service unavailable");
    return hash.embedMany(texts);
  } };
  const opts = { semanticThreshold: h.cfg.semanticThreshold, sweepLimit: h.cfg.sweepLimit };
  const broken = new Brain(admin as any, u.id, flaky, opts);
  await assert.rejects(broken.consolidate("Claude", parseConsolidationPlan(plan)), /embedding service unavailable/);

  const { data: mid } = await admin.from("sleep_cycles").select("consolidation, merged, refuted").eq("id", cycle).single();
  assert.deepEqual(mid, { consolidation: "processing", merged: 0, refuted: 0 }, "counts are recorded only once it's done");
  for (const id of [f1, f2]) assert.equal((await row(id)).archive_reason, "MERGED", "the first merge was applied");
  for (const id of [b1, b2, t9]) assert.equal((await row(id)).status, "active", "nothing after the failure was applied");
  const st = await c.call("brain_status");
  assert.match(st.text, /1 cycle\(s\) waiting for consolidation/);

  // A different plan for the half-done cycle is refused; the same plan finishes it.
  const other = await c.call("brain_consolidate_commit", { ...plan, contradictions: [] });
  assert.equal(other.isError, true);
  assert.match(other.text, /send that same plan again/);
  const fixed = await c.call("brain_consolidate_commit", plan);
  assert.equal(fixed.isError, false, fixed.text);

  const { data: done } = await admin.from("sleep_cycles").select("consolidation, merged, refuted").eq("id", cycle).single();
  assert.deepEqual(done, { consolidation: "done", merged: 2, refuted: 1 });
  const { data: fernRows } = await admin.from("memories").select("id, evidence_count, status").eq("owner_id", u.id)
    .eq("summary", "Synthetic: the ferns are watered on Mondays");
  assert.equal((fernRows as any[]).length, 1, "the first merge was not made twice");
  assert.equal((fernRows as any[])[0].evidence_count, 3, "its evidence was not counted twice");
  for (const id of [b1, b2]) assert.equal((await row(id)).archive_reason, "MERGED");
  assert.equal((await row(t9)).archive_reason, "REFUTED");
  const again = await c.call("brain_consolidate_commit", plan);
  assert.match(again.text, /already consolidated/);
  await c.close();
});

test("recall strengthens with diminishing returns", async () => {
  const u = await signUp();
  const c = await writer(u);
  const [id] = idsIn((await c.call("brain_write", { memories: [{ summary: "Synthetic: the cat is named Pixel", cues: ["cat's name"], salience: 0 }] })).text);
  const s0 = (await row(id)).strength;
  const s1Wake = /session_id: (\S+)/.exec((await c.call("brain_wake")).text)![1];
  assert.match((await c.call("brain_sweep", { message: "what is my cat's name", session_id: s1Wake })).text, /Pixel/);
  const s1 = (await row(id)).strength;
  const s2Wake = /session_id: (\S+)/.exec((await c.call("brain_wake")).text)![1];
  await c.call("brain_sweep", { message: "remind me of the cat's name", session_id: s2Wake });
  const r2 = await row(id);
  assert.ok(Math.abs(s1 - (s0 + 0.15 * (1 - s0))) < 1e-4);
  assert.ok(Math.abs(r2.strength - (s1 + 0.15 * (1 - s1))) < 1e-4);
  assert.ok(r2.strength - s1 < s1 - s0, "each recall adds less than the one before");
  assert.equal(r2.fire_count, 2);
  // Saying the same thing again counts as evidence.
  await c.call("brain_write", { memories: [{ summary: "Synthetic: the cat is named Pixel", cues: ["pet"] }] });
  const r3 = await row(id);
  assert.equal(r3.evidence_count, 2);
  assert.ok(r3.strength > r2.strength);
  await c.close();
});

test("sleep then consolidate: merges and contradictions, once per cycle, never a decision", async () => {
  const u = await signUp();
  const c = await writer(u);
  const w = await c.call("brain_write", { memories: [
    { summary: "Synthetic: prefers window seats", cues: ["window seat"], type: "episodic" },
    { summary: "Synthetic: asked for a window seat again", cues: ["window"], type: "episodic" },
    { summary: "Synthetic: decided to fly economy plus", cues: ["economy plus"], claim_kind: "DECISION" },
    { summary: "Synthetic: the gym opens at 6", cues: ["gym hours"] },
    { summary: "Synthetic: the gym opens at 7", cues: ["gym time"] },
  ] });
  const [a, b, decision, gym6, gym7] = idsIn(w.text);
  const cycle = /sleep cycle ([0-9a-f-]{36})/.exec((await c.call("brain_sleep")).text)![1];

  const locked = await c.call("brain_consolidate_commit", { cycle_id: cycle, merges: [{ ids: [a, decision], summary: "x", cues: ["a", "b"] }] });
  assert.equal(locked.isError, true);
  assert.match(locked.text, /DECISION/);

  const done = await c.call("brain_consolidate_commit", { cycle_id: cycle,
    merges: [{ ids: [a, b], summary: "Synthetic: likes a window seat on flights", cues: ["window seat", "flights"] }],
    contradictions: [{ keep_id: gym7, drop_id: gym6 }] });
  assert.equal(done.isError, false, done.text);
  const merged = idsIn(done.text).find(id => ![a, b, gym6, gym7].includes(id))!;
  const m = await row(merged);
  assert.equal(m.status, "active");
  assert.equal(m.evidence_count, 3);
  for (const id of [a, b]) {
    const s = await row(id);
    assert.equal(s.archive_reason, "MERGED");
    assert.equal(s.superseded_by, merged);
  }
  const g = await row(gym6);
  assert.equal(g.archive_reason, "REFUTED");
  assert.equal(g.superseded_by, gym7);
  assert.equal((await row(decision)).status, "active");

  const twice = await c.call("brain_consolidate_commit", { cycle_id: cycle, merges: [], contradictions: [] });
  assert.equal(twice.isError, true);
  assert.match(twice.text, /already consolidated/);

  const deep = await c.call("brain_recall_deep", { id: merged });
  assert.match(deep.text, /replaces: \[.*\] Synthetic: prefers window seats \(merged\)/);
  await c.close();
});

test("checkpoints replace what they correct, deep recall shows the history, timeline finds the day", async () => {
  const u = await signUp();
  const c = await writer(u);
  const [oldId] = idsIn((await c.call("brain_write", { memories: [{ summary: "Synthetic: dentist is on Mondays", cues: ["dentist"] }] })).text);
  const cp = await c.call("brain_checkpoint", { memories: [{
    summary: "Synthetic: dentist moved to Thursdays", cues: ["dentist day"], claim_kind: "FACT", supersedes: [oldId],
  }] });
  assert.equal(cp.isError, false, cp.text);
  assert.match(cp.text, /checkpointed/);
  assert.match(cp.text, /replaced and archived/);
  const newId = idsIn(cp.text)[0];
  const o = await row(oldId);
  assert.equal(o.archive_reason, "SUPERSEDED");
  assert.equal(o.superseded_by, newId);
  assert.match((await c.call("brain_recall_deep", { id: oldId })).text, /replaced by: \[.*\] Synthetic: dentist moved to Thursdays/);

  // The first version is kept when the owner edits a memory.
  await web(h, u, `/memories/${newId}`, { method: "PATCH", body: { body: "Edited by the owner." } });
  await setRow(newId, { origin_body: "Written by the app." });
  const deep = await c.call("brain_recall_deep", { id: newId });
  assert.match(deep.text, /first version \(kept as written\):\n\| Written by the app\./);
  assert.equal((await web(h, u, `/memories/${newId}/deep`)).body.replaces[0].id, oldId);

  await setRow(newId, { created_at: "2026-03-10T12:00:00Z" });
  assert.match((await c.call("brain_timeline", { around: "2026-03-12", window_days: 3 })).text, /2026-03-10 \[semantic\] Synthetic: dentist moved to Thursdays/);
  assert.match((await c.call("brain_timeline", { around: "2026-05-12", window_days: 3 })).text, /empty window/);
  const t = await web(h, u, "/timeline?around=2026-03-12&days=3");
  assert.deepEqual(t.body.rows.map((r: any) => r.id), [newId]);
  assert.equal(t.body.total, 1, "the window's own count, apart from the rows listed");
  await c.close();
});

test("status, cue audit, idempotent cue commits and an archive receipt", async () => {
  const u = await signUp();
  const c = await writer(u);
  const w = await c.call("brain_write", { memories: [
    { summary: "Synthetic: the plant needs water on Sundays", cues: ["plant"] },
    { summary: "Synthetic: the plant food is in the shed", cues: ["plant food", "shed"] },
  ] });
  const [water] = idsIn(w.text);
  const audit = await c.call("brain_memory_cue_audit");
  assert.match(audit.text, /hand-picked cues per memory: 0:0 1:1 2:1/);
  assert.match(audit.text, /1 more has only one hand-picked cue/);

  const add = { updates: [{ memory_id: water, cues: ["watering", "Sunday chores"] }] };
  assert.match((await c.call("brain_memory_cues_commit", add)).text, /2 added, 0 already there/);
  assert.match((await c.call("brain_memory_cues_commit", add)).text, /0 added, 2 already there/);

  await c.call("brain_sleep");
  const status = await c.call("brain_status");
  assert.match(status.text, /memories: 2 active, 0 archived/);
  assert.match(status.text, /decay: OK/);
  assert.match(status.text, /1 cycle\(s\) waiting for consolidation/);

  const ambiguous = await c.call("brain_memory_archive", { summary_prefix: "Synthetic: the plant" });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.text, /more than one/);
  const receipt = JSON.parse((await c.call("brain_memory_archive", { summary_prefix: "synthetic the plant food" })).text);
  assert.equal(receipt.reason, "RETIRED");
  assert.equal(receipt.verified_absent_from_recall, true);
  assert.doesNotMatch((await c.call("brain_sweep", { message: "where is the plant food" })).text, /shed/);

  // The web app sees the same, and can run sleep by hand (decay only).
  const s = (await web(h, u, "/status")).body;
  assert.equal(s.memories.archived_by_reason.RETIRED, 1);
  const manual = await web(h, u, "/sleep", { method: "POST" });
  assert.equal(manual.status, 200);
  assert.equal((await web(h, u, "/status")).body.sleep.last_cycle.consolidation, "skipped");
  const added = await web(h, u, `/memories/${water}/cues`, { body: { cues: ["houseplant"] } });
  assert.equal(added.body.added, 1);
  assert.equal((await web(h, u, "/cue-audit")).body.without_cues_total, 0);
  await c.close();
});

test("with review on, what an app writes waits for the owner: approve, edit, reject", async () => {
  const u = await signUp();
  const bob = await signUp();
  const c = await writer(u);
  const [keep] = idsIn((await c.call("brain_write", { memories: [{ summary: "Synthetic: library card expires in May", cues: ["library card"] }] })).text);
  assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } })).body.review_writes, true);

  const w = await c.call("brain_checkpoint", { memories: [
    { summary: "Synthetic: library card now expires in June", cues: ["library card renewal"], supersedes: [keep] },
    { summary: "Synthetic: favourite colour is teal", cues: ["favourite colour"] },
  ] });
  assert.match(w.text, /staged for review/);
  const [june, teal] = idsIn(w.text).filter(id => id !== keep);
  assert.equal((await row(keep)).status, "active", "what a staged memory replaces stays until approval");
  assert.equal((await c.call("brain_recall", { id: june })).isError, true, "a staged memory can't be recalled");
  assert.doesNotMatch((await c.call("brain_sweep", { message: "what's my favourite colour" })).text, /teal/);
  assert.equal((await web(h, u, "/me")).body.staged_count, 2);
  assert.equal((await web(h, u, "/memories?status=staged")).body.total, 2);

  // Someone else can't review them.
  assert.equal((await web(h, bob, `/memories/${june}/approve`, { method: "POST" })).status, 404);
  // Approving lets it wake and archives what it replaces.
  const ok = await web(h, u, `/memories/${june}/approve`, { method: "POST" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, "active");
  const k = await row(keep);
  assert.equal(k.archive_reason, "SUPERSEDED");
  assert.equal(k.superseded_by, june);
  // Edit while waiting, then reject: it never woke, so it's gone.
  const edited = await web(h, u, `/memories/${teal}`, { method: "PATCH", body: { summary: "Synthetic: favourite colour is navy" } });
  assert.equal(edited.body.status, "staged");
  assert.equal((await web(h, u, `/memories/${teal}`, { method: "PATCH", body: { status: "active" } })).status, 409);
  assert.equal((await web(h, u, `/memories/${teal}/reject`, { method: "POST" })).status, 204);
  assert.equal((await web(h, u, `/memories/${teal}`)).status, 404);

  // Consolidation under review: the merge waits and its sources stay active.
  const two = await c.call("brain_write", { memories: [
    { summary: "Synthetic: walks the dog at 7", cues: ["dog walk"], type: "episodic" },
    { summary: "Synthetic: dog walk happens at seven", cues: ["walk"], type: "episodic" },
  ] });
  const staged = idsIn(two.text);
  for (const id of staged) await web(h, u, `/memories/${id}/approve`, { method: "POST" });
  const cycle = /sleep cycle ([0-9a-f-]{36})/.exec((await c.call("brain_sleep")).text)![1];
  const cons = await c.call("brain_consolidate_commit", { cycle_id: cycle,
    merges: [{ ids: staged, summary: "Synthetic: the dog is walked at 7", cues: ["dog walk", "morning"] }] });
  assert.match(cons.text, /waits for the owner's review/);
  // With review on, an AI can't archive a memory through a contradiction.
  const cyc2 = /sleep cycle ([0-9a-f-]{36})/.exec((await c.call("brain_sleep")).text)![1];
  const refused = await c.call("brain_consolidate_commit", { cycle_id: cyc2, contradictions: [{ keep_id: staged[0], drop_id: staged[1] }] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /review is on/);
  for (const id of staged) assert.equal((await row(id)).status, "active");
  assert.equal(((await admin.from("sleep_cycles").select("consolidation").eq("id", cyc2).single()).data as any).consolidation, "pending");
  const mergedId = idsIn(cons.text).find(id => !staged.includes(id))!;
  for (const id of staged) assert.equal((await row(id)).status, "active");
  await web(h, u, `/memories/${mergedId}/approve`, { method: "POST" });
  for (const id of staged) assert.equal((await row(id)).archive_reason, "MERGED");
  assert.equal((await row(mergedId)).evidence_count, 3);

  // Approving a memory that says the same as an active one folds it in.
  const again = idsIn((await c.call("brain_write", { memories: [{ summary: "Synthetic: the dog is walked at 7", cues: ["leash"] }] })).text)[0];
  assert.notEqual(again, mergedId);
  const folded = await web(h, u, `/memories/${again}/approve`, { method: "POST" });
  assert.equal(folded.body.id, mergedId);
  assert.ok(folded.body.cues.some((x: any) => x.cue_text === "leash"));
  assert.equal((await web(h, u, `/memories/${again}`)).status, 404);

  // With review off, writes go straight in again.
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: false } });
  assert.match((await c.call("brain_write", { memories: [{ summary: "Synthetic: plain write", cues: ["plain"] }] })).text, /^saved/);
  await c.close();
});

test("while paused, upkeep neither runs nor reveals anything", async () => {
  const u = await signUp();
  const c = await writer(u);
  const [id] = idsIn((await c.call("brain_write", { memories: [{ summary: "Synthetic: umbrella is by the door", cues: ["umbrella"] }] })).text);
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });
  for (const [tool, args] of [
    ["brain_sleep", {}],
    ["brain_checkpoint", { memories: [{ summary: "x", cues: ["y"] }] }],
    ["brain_recall_deep", { id }],
    ["brain_timeline", { around: "2026-12-01" }],
    ["brain_memory_cue_audit", {}],
    ["brain_memory_cues_commit", { updates: [{ memory_id: id, cues: ["rain"] }] }],
    ["brain_memory_archive", { id }],
    ["brain_consolidate_commit", { cycle_id: "00000000-0000-0000-0000-000000000000" }],
  ] as const) {
    const r = await c.call(tool, args as Record<string, unknown>);
    assert.equal(r.isError, true, `${tool} must be refused while paused`);
    assert.match(r.text, /paused/);
    assert.doesNotMatch(r.text, /umbrella/);
  }
  const status = await c.call("brain_status");
  assert.match(status.text, /PAUSED/);
  assert.doesNotMatch(status.text, /memories:/);
  assert.equal((await web(h, u, "/sleep", { method: "POST" })).status, 423);
  assert.equal((await row(id)).status, "active");
  await c.close();
});
