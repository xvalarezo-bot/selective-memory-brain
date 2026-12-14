// Caps that hold under concurrency, and child rows that the database itself
// keeps with their parent's account. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp, type User } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { TodoList } from "../../src/todos.js";
import { Projects } from "../../src/projects.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;

const brainOf = (u: User, maxMemories = 0) =>
  new Brain(db, u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories });

async function count(table: string, owner: string, statuses: string[]) {
  const { count: n, error } = await admin.from(table).select("id", { count: "exact", head: true })
    .eq("owner_id", owner).in("status", statuses);
  assert.equal(error, null);
  return n ?? 0;
}

/** Runs every call at once; returns how many succeeded and checks that each
 *  failure is the cap's 403, not some other error. */
async function race(calls: (() => Promise<unknown>)[], cap: RegExp) {
  const results = await Promise.allSettled(calls.map(f => f()));
  for (const r of results) if (r.status === "rejected") {
    assert.ok(r.reason instanceof BrainError, String(r.reason));
    assert.equal(r.reason.status, 403);
    assert.match(r.reason.message, cap);
  }
  return results.filter(r => r.status === "fulfilled").length;
}

// -------------------------------------------------------------------- caps

test("parallel memory writes at the cap boundary never go past the cap", async () => {
  const u = await signUp();
  const brain = brainOf(u, 3);
  await brain.write("e2e", [{ summary: "Synthetic cap seed memory", cues: ["seed cue"] }]);
  // Each call passes the quick count on its own (1 + 1 <= 3); together they
  // would make twelve.
  const ok = await race(Array.from({ length: 12 }, (_, i) => () =>
    brain.write("e2e", [{ summary: `Synthetic parallel memory ${i}`, cues: [`parallel cue ${i}`] }])), /at most 3 active memories/);
  assert.equal(ok, 2);
  assert.equal(await count("memories", u.id, ["active", "staged"]), 3);
});

test("parallel batches of memories stop at the cap too", async () => {
  const u = await signUp();
  const brain = brainOf(u, 4);
  // Two at a time: each batch alone fits (0 + 2 <= 4), six batches don't.
  await race(Array.from({ length: 6 }, (_, i) => () => brain.write("e2e", [
    { summary: `Synthetic batch ${i} first`, cues: [`batch ${i} a`] },
    { summary: `Synthetic batch ${i} second`, cues: [`batch ${i} b`] },
  ])), /at most 4 active memories/);
  assert.equal(await count("memories", u.id, ["active", "staged"]), 4);
  // A memory refused at the cap leaves no cues behind.
  const { data: cues } = await admin.from("memory_cues").select("memory_id").eq("owner_id", u.id);
  assert.equal(new Set((cues ?? []).map(c => c.memory_id)).size, 4);
});

test("parallel to-do adds at the cap boundary never go past the cap", async () => {
  const u = await signUp();
  const list = new TodoList(db, u.id, brainOf(u), { maxOpen: 3 });
  await list.add("e2e", { text: "Synthetic: seed to-do" });
  const ok = await race(Array.from({ length: 12 }, (_, i) => () =>
    list.add("e2e", { text: `Synthetic: parallel to-do ${i}` })), /at most 3 open to-dos/);
  assert.equal(ok, 2);
  assert.equal(await count("todos", u.id, ["open", "staged"]), 3);
});

test("parallel project opens at the cap boundary never go past the cap", async () => {
  const u = await signUp();
  const brain = brainOf(u);
  const projects = new Projects(db, u.id, brain, { maxActive: 3 });
  await projects.open("e2e", { title: "Synthetic: seed project", goal: "Synthetic: x" });
  const ok = await race(Array.from({ length: 12 }, (_, i) => () =>
    projects.open("e2e", { title: `Synthetic: parallel project ${i}`, goal: "Synthetic: x" })), /at most 3 active projects/);
  assert.equal(ok, 2);
  assert.equal(await count("projects", u.id, ["active", "closing", "staged"]), 3);
  // Every project that was opened has its "opened" log entry.
  const { data: logs } = await admin.from("project_log").select("project_id").eq("owner_id", u.id).eq("kind", "opened");
  assert.equal(logs?.length, 3);
});

test("with no cap the capped inserts take no limit, and one account's cap doesn't touch another's", async () => {
  const a = await signUp();
  const b = await signUp();
  const listA = new TodoList(db, a.id, brainOf(a), { maxOpen: 0 });
  await Promise.all(Array.from({ length: 6 }, (_, i) => listA.add("e2e", { text: `Synthetic: unlimited ${i}` })));
  assert.equal(await count("todos", a.id, ["open"]), 6);
  const listB = new TodoList(db, b.id, brainOf(b), { maxOpen: 1 });
  await listB.add("e2e", { text: "Synthetic: b's only one" });
  await assert.rejects(listB.add("e2e", { text: "Synthetic: b's second" }), /at most 1 open to-dos/);
});

test("the capped insert functions are for the server only", async () => {
  const u = await signUp();
  const anon = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
  const asUser = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
    auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${u.jwt}` } },
  });
  for (const client of [anon, asUser]) {
    const { error } = await client.rpc("todo_add_capped", {
      p_owner: u.id, p_max: 0, p_text: "Synthetic: sneaked in", p_due_on: null, p_status: "open", p_added_by: "e2e",
    });
    assert.ok(error, "refused");
  }
  assert.equal(await count("todos", u.id, ["open", "staged"]), 0);
});

// ------------------------------------------------------- composite keys

/** One account's worth of parent rows, made directly with the service role. */
async function parents(u: User, tag: string) {
  const one = async (table: string, row: Record<string, unknown>) => {
    const { data, error } = await admin.from(table).insert(row).select("id").single();
    assert.equal(error, null, `${table}: ${error?.message}`);
    return (data as { id: string }).id;
  };
  const memory = await one("memories", { owner_id: u.id, actor: "e2e", summary: `Synthetic ${tag} one`, summary_norm: `synthetic ${tag} one` });
  const memory2 = await one("memories", { owner_id: u.id, actor: "e2e", summary: `Synthetic ${tag} two`, summary_norm: `synthetic ${tag} two` });
  const [lo, hi] = [memory, memory2].sort();
  const session = await one("brain_sessions", { owner_id: u.id, actor: "e2e" });
  const room = await one("rooms", { owner_id: u.id, topic: `Synthetic ${tag} room`, opened_by: "e2e" });
  const project = await one("projects", { owner_id: u.id, title: `Synthetic ${tag} project`, goal: "Synthetic: x", opened_by: "e2e" });
  const link = await one("memory_links", { owner_id: u.id, from_id: lo, to_id: hi, type: "related", created_by: "e2e" });
  const dream = await one("dream_proposals", { owner_id: u.id, a_id: lo, b_id: hi, kind: "related", score: 0.7, reason: "Synthetic reason", created_by: "e2e" });
  return { memory, memory2, session, room, project, link, dream };
}

const refused = (error: { code?: string; message?: string } | null, what: string) => {
  assert.ok(error, `${what}: the database accepted another account's parent`);
  assert.equal(error!.code, "23503", `${what}: ${error!.message}`);
};

test("the database refuses a child row that points at another account's parent, for every linked table", async () => {
  const alice = await signUp();
  const bob = await signUp();
  const a = await parents(alice, "alice");
  const b = await parents(bob, "bob");

  refused((await admin.from("memory_cues").insert({ owner_id: alice.id, memory_id: b.memory, cue_text: "Synthetic cue", cue_norm: "synthetic cue" })).error, "memory_cues");
  refused((await admin.from("session_recalls").insert({ owner_id: alice.id, session_id: b.session, memory_id: a.memory })).error, "session_recalls.session_id");
  refused((await admin.from("session_recalls").insert({ owner_id: alice.id, session_id: a.session, memory_id: b.memory })).error, "session_recalls.memory_id");
  refused((await admin.from("room_turns").insert({ owner_id: alice.id, room_id: b.room, seq: 1, actor: "e2e", post_type: "NOTE", content: "Synthetic" })).error, "room_turns");
  refused((await admin.from("room_presence").insert({ owner_id: alice.id, room_id: b.room, actor: "e2e" })).error, "room_presence");
  refused((await admin.from("project_log").insert({ owner_id: alice.id, project_id: b.project, actor: "e2e", kind: "note", text: "Synthetic", applied_at: new Date().toISOString() })).error, "project_log");
  refused((await admin.from("memories").update({ superseded_by: b.memory }).eq("id", a.memory)).error, "memories.superseded_by");
  refused((await admin.from("rooms").update({ summary_memory_id: b.memory }).eq("id", a.room)).error, "rooms.summary_memory_id");
  refused((await admin.from("projects").update({ outcome_memory_id: b.memory }).eq("id", a.project)).error, "projects.outcome_memory_id");
  refused((await admin.from("dream_proposals").update({ link_id: b.link }).eq("id", a.dream)).error, "dream_proposals.link_id");

  // Moving a child row to another account without its parent is refused too.
  const { data: cue } = await admin.from("memory_cues").insert({ owner_id: alice.id, memory_id: a.memory, cue_text: "Synthetic own cue", cue_norm: "synthetic own cue" }).select("id").single();
  refused((await admin.from("memory_cues").update({ owner_id: bob.id }).eq("id", (cue as { id: string }).id)).error, "memory_cues owner change");
});

test("the same links within one account still work, and deleting a parent clears only the link", async () => {
  const u = await signUp();
  const p = await parents(u, "own");
  const ok = (error: { message?: string } | null, what: string) => assert.equal(error, null, `${what}: ${error?.message}`);

  ok((await admin.from("memory_cues").insert({ owner_id: u.id, memory_id: p.memory, cue_text: "Synthetic cue", cue_norm: "synthetic cue" })).error, "memory_cues");
  ok((await admin.from("session_recalls").insert({ owner_id: u.id, session_id: p.session, memory_id: p.memory })).error, "session_recalls");
  ok((await admin.from("room_turns").insert({ owner_id: u.id, room_id: p.room, seq: 1, actor: "e2e", post_type: "NOTE", content: "Synthetic" })).error, "room_turns");
  ok((await admin.from("room_presence").insert({ owner_id: u.id, room_id: p.room, actor: "e2e" })).error, "room_presence");
  ok((await admin.from("project_log").insert({ owner_id: u.id, project_id: p.project, actor: "e2e", kind: "note", text: "Synthetic", applied_at: new Date().toISOString() })).error, "project_log");
  ok((await admin.from("memories").update({ superseded_by: p.memory2 }).eq("id", p.memory)).error, "memories.superseded_by");
  ok((await admin.from("rooms").update({ summary_memory_id: p.memory2 }).eq("id", p.room)).error, "rooms.summary_memory_id");
  ok((await admin.from("projects").update({ outcome_memory_id: p.memory2 }).eq("id", p.project)).error, "projects.outcome_memory_id");
  ok((await admin.from("dream_proposals").update({ link_id: p.link }).eq("id", p.dream)).error, "dream_proposals.link_id");

  // Deleting the link clears the proposal's link_id and nothing else.
  ok((await admin.from("memory_links").delete().eq("id", p.link)).error, "delete link");
  const { data: dream } = await admin.from("dream_proposals").select("owner_id, link_id").eq("id", p.dream).single();
  assert.deepEqual(dream, { owner_id: u.id, link_id: null });

  // Deleting memory2 clears the three links to it and keeps each row's owner.
  ok((await admin.from("dream_proposals").delete().eq("id", p.dream)).error, "delete dream");
  ok((await admin.from("memories").delete().eq("id", p.memory2)).error, "delete memory2");
  const { data: mem } = await admin.from("memories").select("owner_id, superseded_by").eq("id", p.memory).single();
  assert.deepEqual(mem, { owner_id: u.id, superseded_by: null });
  const { data: room } = await admin.from("rooms").select("owner_id, summary_memory_id").eq("id", p.room).single();
  assert.deepEqual(room, { owner_id: u.id, summary_memory_id: null });
  const { data: project } = await admin.from("projects").select("owner_id, outcome_memory_id").eq("id", p.project).single();
  assert.deepEqual(project, { owner_id: u.id, outcome_memory_id: null });

  // Deleting a parent still takes its owned children with it.
  ok((await admin.from("rooms").delete().eq("id", p.room)).error, "delete room");
  ok((await admin.from("projects").delete().eq("id", p.project)).error, "delete project");
  ok((await admin.from("brain_sessions").delete().eq("id", p.session)).error, "delete session");
  ok((await admin.from("memories").delete().eq("id", p.memory)).error, "delete memory");
  for (const t of ["memory_cues", "session_recalls", "room_turns", "room_presence", "project_log"]) {
    const { count: n } = await admin.from(t).select("*", { count: "exact", head: true }).eq("owner_id", u.id);
    assert.equal(n, 0, `${t} rows left behind`);
  }
});

// -------------------------------------------------------- saves with cues

test("a save whose cues can't be embedded leaves no cue-less memory and no half-merged one", async () => {
  const u = await signUp();
  const good = brainOf(u);
  const hash = createEmbedder("hash");
  const failing: Embedder = { name: "failing", embedMany: async texts => {
    if (texts.some(t => t.includes("FAIL-EMBED"))) throw new Error("embedding service unavailable");
    return hash.embedMany(texts);
  } };
  const broken = new Brain(db, u.id, failing, { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });

  const memoryCols = "id, status, body, salience, strength, evidence_count, valence, claim_kind, owner_approved";
  const cuesOf = async (id: string) => {
    const { data, error } = await admin.from("memory_cues").select("id, cue_norm, kind").eq("memory_id", id).order("id");
    assert.equal(error, null);
    return data;
  };

  // A new memory: nothing of it remains when its cues can't be embedded.
  await assert.rejects(broken.write("Claude", [{ summary: "Synthetic: FAIL-EMBED kayak paddles hang in the shed", cues: ["kayak paddles"] }]),
    /embedding service unavailable/);
  const { data: orphans } = await admin.from("memories").select("id").eq("owner_id", u.id).ilike("summary", "%kayak paddles%");
  assert.deepEqual(orphans, [], "no memory was left behind without cues");

  // A merge into an existing memory: the memory and its cues stay exactly as they were.
  const [saved] = await good.write("Claude", [{ summary: "Synthetic: the canoe is stored in the boathouse", cues: ["canoe storage"], salience: 0.5 }]);
  const { data: before } = await admin.from("memories").select(memoryCols).eq("id", saved.id).single();
  const cuesBefore = await cuesOf(saved.id);
  await assert.rejects(broken.write("Claude", [{ summary: "Synthetic: the canoe is stored in the boathouse",
    body: "changed body", salience: 0.95, cues: ["FAIL-EMBED canoe cue"] }]), /embedding service unavailable/);
  const { data: after } = await admin.from("memories").select(memoryCols).eq("id", saved.id).single();
  assert.deepEqual(after, before, "a failed merge changes nothing on the memory");
  assert.deepEqual(await cuesOf(saved.id), cuesBefore, "a failed merge adds no cues");

  // The same merge that can embed adds its cue and one piece of evidence.
  const [again] = await good.write("Claude", [{ summary: "Synthetic: the canoe is stored in the boathouse", cues: ["boathouse key"] }]);
  assert.equal(again.id, saved.id);
  assert.equal(again.merged, true);
  const { data: merged } = await admin.from("memories").select(memoryCols).eq("id", saved.id).single();
  assert.equal((merged as any).evidence_count, (before as any).evidence_count + 1);
  assert.ok((await cuesOf(saved.id))!.some(c => c.cue_norm === "boathouse key"));
});
