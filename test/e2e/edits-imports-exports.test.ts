// Edits, imports, exports and reminders that must not lose or bend data: a
// failed edit retried, an import that stops part way and is run again, an
// export brought back, more than 1,000 shared memories, expired reminders.
// Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { normalizeText } from "../../src/text.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const hash = createEmbedder("hash");

const brainOf = (u: User, embedder: Embedder = hash) =>
  new Brain(db, u.id, embedder, { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });

/** An embedder that fails while `down` says so, or on a text that has the word. */
function flaky(state: { down: boolean; failOn?: string }): Embedder {
  return { name: "flaky", embedMany: async texts => {
    if (state.down || (state.failOn && texts.some(t => t.includes(state.failOn!)))) throw new Error("synthetic embedding outage");
    return hash.embedMany(texts);
  } };
}

test("finding 7: a memory edit that failed and was retried leaves recall cues that match the new summary", async () => {
  const u = await signUp();
  const state = { down: false };
  const brain = brainOf(u, flaky(state));
  const [m] = await brain.write("Claude", [{ summary: "Synthetic: the green canoe lives in the boathouse", cues: ["green canoe"] }]);
  state.down = true;
  await assert.rejects(brain.update(m.id, { summary: "Synthetic: the red kayak lives in the garage", cues: ["red kayak"] }), /synthetic embedding outage/);
  state.down = false;
  await brain.update(m.id, { summary: "Synthetic: the red kayak lives in the garage", cues: ["red kayak"] });
  const { data: cues } = await admin.from("memory_cues").select("cue_norm, auto").eq("memory_id", m.id).eq("kind", "semantic");
  const auto = (cues ?? []).filter(c => c.auto).map(c => c.cue_norm);
  assert.deepEqual(auto, [normalizeText("Synthetic: the red kayak lives in the garage")], "the summary cue is the new summary");
  assert.deepEqual((cues ?? []).filter(c => !c.auto).map(c => c.cue_norm), ["red kayak"]);
});

test("finding 7: a failed edit changes nothing", async () => {
  const u = await signUp();
  const state = { down: false };
  const brain = brainOf(u, flaky(state));
  const [m] = await brain.write("Claude", [{ summary: "Synthetic: the blue tent is in the loft", cues: ["blue tent"] }]);
  state.down = true;
  await assert.rejects(brain.update(m.id, { summary: "Synthetic: the yellow tent is in the loft", cues: ["yellow tent"] }), /synthetic embedding outage/);
  const after = await brainOf(u).get(m.id);
  assert.equal(after!.summary, "Synthetic: the blue tent is in the loft");
  assert.deepEqual(after!.cues!.filter(c => !c.auto).map(c => c.cue_text), ["blue tent"]);
});

test("finding 8: an import that stops part way, run again, saves each memory once with no extra evidence", async () => {
  const u = await signUp();
  const file = { memories: Array.from({ length: 6 }, (_, i) => ({
    summary: `Synthetic import item ${i} ${i === 4 ? "BREAKS-HERE" : ""} about the garden shed`.replace(/\s+/g, " "),
    body: `Synthetic body ${i}`, cues: [`synthetic shed item ${i}`],
  })) };
  const state: { down: boolean; failOn?: string } = { down: false, failOn: "BREAKS-HERE" };
  await assert.rejects(brainOf(u, flaky(state)).importMemories(file), /synthetic embedding outage/);
  state.failOn = undefined;
  const r = await brainOf(u, flaky(state)).importMemories(file);
  const { data: rows } = await admin.from("memories").select("summary, evidence_count").eq("owner_id", u.id).eq("status", "active");
  assert.equal(rows?.length, 6);
  for (const row of rows ?? []) assert.equal(row.evidence_count, 1, `${row.summary} keeps evidence 1`);
  assert.equal(r.imported + r.merged, 6);
});

test("finding 9: importing an exported brain keeps its scheduled reminders, and a spent one stays spent", async () => {
  const a = await signUp();
  const b = await signUp();
  const from = brainOf(a);
  const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const until = new Date(Date.now() + 4 * 86_400_000).toISOString();
  await from.write("Claude", [{ summary: "Synthetic: renew the library card", cues: ["library card"], remind_at: soon, remind_until: until }]);
  await from.write("Claude", [{ summary: "Synthetic: water the fern", cues: ["water the fern"], remind_at: new Date(Date.now() - 60_000).toISOString() }]);
  assert.equal((await from.sweep("synthetic unrelated words", null)).reminders.length, 1, "the fern reminder fires once at home");
  const exported = await from.exportAll();
  await brainOf(b).importMemories(JSON.parse(JSON.stringify(exported)));
  const { data: cues } = await admin.from("memory_cues").select("fires_after, fires_until, fired_at, memories!inner(summary)")
    .eq("owner_id", b.id).eq("kind", "temporal");
  const card = (cues ?? []).find((c: any) => c.memories.summary.includes("library card"));
  assert.ok(card, "the library card reminder came along");
  assert.equal(new Date(card!.fires_after as string).toISOString(), soon);
  assert.equal(new Date(card!.fires_until as string).toISOString(), until);
  assert.equal(card!.fired_at, null);
  // The fern reminder had already fired: it comes along spent and doesn't fire again.
  assert.equal((await brainOf(b).sweep("synthetic unrelated words", null)).reminders.length, 0);
  // Importing the same file again adds no second copy of a reminder.
  await brainOf(b).importMemories(JSON.parse(JSON.stringify(exported)));
  const { count } = await admin.from("memory_cues").select("id", { count: "exact", head: true }).eq("owner_id", b.id).eq("kind", "temporal");
  assert.equal(count, 2);
});

test("finding 10: expired reminders never stop a valid one from firing", async () => {
  const u = await signUp();
  const brain = brainOf(u);
  const day = 86_400_000;
  for (let i = 0; i < 25; i++)
    await brain.write("Claude", [{ summary: `Synthetic expired reminder ${i} about the old gutter`, cues: [`old gutter ${i}`],
      remind_at: new Date(Date.now() - 3 * day).toISOString(), remind_until: new Date(Date.now() - 2 * day).toISOString() }]);
  await brain.write("Claude", [{ summary: "Synthetic: call the plumber about the valve", cues: ["plumber valve"], remind_at: new Date(Date.now() - 60_000).toISOString() }]);
  const s = await brain.sweep("synthetic unrelated words", null);
  assert.deepEqual(s.reminders.map(r => r.summary), ["Synthetic: call the plumber about the valve"]);
});

test("finding 11: the app takes back its own export of 5,001 memories", { timeout: 600_000 }, async () => {
  const u = await signUp();
  const file = { format: "selective-memory-brain/v2", memories: Array.from({ length: 5001 }, (_, i) => ({
    summary: `Synthetic bulk memory ${i} about crate ${i}`, cues: [`crate ${i}`], status: "active",
  })) };
  const r = await brainOf(u).importMemories(file);
  assert.equal(r.imported, 5001);
});

test("finding 11: archived memories in an export don't count toward the import limit, and the limit still holds", async () => {
  const u = await signUp();
  const archived = Array.from({ length: 9_999 }, (_, i) => ({ summary: `Synthetic archived ${i}`, status: "archived" }));
  const r = await brainOf(u).importMemories({ memories: [...archived, { summary: "Synthetic: the one active memory about lanterns", cues: ["lanterns"] }] });
  assert.equal(r.imported, 1);
  assert.equal(r.skipped, 9_999);
  const tooMany = Array.from({ length: 10_001 }, (_, i) => ({ summary: `Synthetic over the limit ${i}` }));
  await assert.rejects(brainOf(u).importMemories({ memories: tooMany }), /import at most 10000 memories/);
});

test("finding 12: the export holds every shared memory, past 1,000", async () => {
  const u = await signUp();
  const friend = await signUp();
  const rows = Array.from({ length: 1005 }, (_, i) => ({
    owner_id: u.id, actor: "e2e", summary: `Synthetic shared memory ${i}`, summary_norm: normalizeText(`Synthetic shared memory ${i}`),
  }));
  const ids: string[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const { data, error } = await admin.from("memories").insert(rows.slice(i, i + 500)).select("id");
    assert.equal(error, null);
    ids.push(...(data ?? []).map(r => r.id as string));
  }
  const now = new Date().toISOString();
  for (let i = 0; i < ids.length; i += 500) {
    const { error } = await admin.from("memory_provenance").insert(ids.slice(i, i + 500).map(id => ({
      owner_id: u.id, memory_id: id, sender_id: friend.id, shared_at: now, accepted_by: "e2e",
    })));
    assert.equal(error, null);
  }
  const exported = await brainOf(u).exportAll();
  assert.equal(exported.shared.length, 1005);
  assert.equal(new Set(exported.shared.map(s => s.memory_id)).size, 1005);
});
