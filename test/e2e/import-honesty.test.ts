// Batch E: the Privacy page lists what an import does not bring back
// (archived memories, cues the app made itself, to-dos, projects, meeting
// rooms, a memory's strength). This pins that list to what the importer
// really does, so the copy can't drift from it. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const brainOf = (id: string) => new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });

test("an export brought into a new account restores active memories and hand-added cues, and nothing the Privacy page says it skips", async () => {
  const a = await signUp(), b = await signUp();
  const src = brainOf(a.id);
  const [kept, gone] = await src.write("Claude", [
    { summary: "Synthetic: the spare key is under the blue pot", cues: ["spare key", "blue pot"] },
    { summary: "Synthetic: the old bike lock code was changed", cues: ["bike lock"] },
  ]);
  assert.ok(await src.archive(gone.id));
  await db.from("memories").update({ strength: 0.95 }).eq("id", kept.id);
  const ins = async (table: string, row: Record<string, unknown>) => {
    const { error } = await db.from(table).insert({ owner_id: a.id, ...row });
    assert.equal(error, null, `${table}: ${error?.message}`);
  };
  await ins("todos", { text: "Synthetic: water the fern", added_by: "Claude" });
  await ins("projects", { title: "Synthetic: garden shed", goal: "Synthetic goal", opened_by: "Claude" });
  await ins("rooms", { topic: "Synthetic: pick a paint colour", opened_by: "chair" });

  const file = JSON.parse(JSON.stringify(await src.exportAll()));
  assert.ok(file.todos.length && file.projects.length && file.rooms.length, "the export holds them");

  const r = await brainOf(b.id).importMemories(file);
  assert.equal(r.imported, 1, "only the active memory comes back");
  assert.equal(r.skipped, 1, "the archived one is skipped");
  const { data: mems } = await db.from("memories").select("id, summary, strength, status").eq("owner_id", b.id);
  assert.equal(mems.length, 1);
  assert.equal(mems[0].summary, "Synthetic: the spare key is under the blue pot");
  assert.notEqual(mems[0].strength, 0.95, "strength starts fresh");
  const { data: cues } = await db.from("memory_cues").select("cue_text, auto, kind").eq("memory_id", mems[0].id);
  const hand = cues.filter((c: any) => !c.auto && c.kind !== "temporal").map((c: any) => c.cue_text).sort();
  assert.deepEqual(hand, ["blue pot", "spare key"], "the cues you added come back");
  for (const t of ["todos", "projects", "rooms"]) {
    const { count } = await db.from(t).select("id", { count: "exact", head: true }).eq("owner_id", b.id);
    assert.equal(count, 0, `${t} are not restored`);
  }
});

test("review finding 5: the export leaves out friends, blocks and the to-do order, and import keeps the new account's own settings and username", async () => {
  const a = await signUp(), b = await signUp();
  const src = brainOf(a.id);
  await src.write("Claude", [{ summary: "Synthetic: the plant needs water on Fridays", cues: ["plant"] }]);
  const { data: todo } = await db.from("todos").insert({ owner_id: a.id, text: "Synthetic: buy soil", added_by: "web" }).select("id").single();
  await db.from("brain_settings").upsert({ owner_id: a.id, paused: false, review_writes: true, todo_display_order: [todo.id] }, { onConflict: "owner_id" });
  const file = JSON.parse(JSON.stringify(await src.exportAll()));
  // What the Privacy page says the export holds, and what it leaves out.
  for (const k of ["memories", "todos", "projects", "rooms", "memory_links", "brain_settings", "profiles"]) assert.ok(k in file, `the export holds ${k}`);
  for (const k of Object.keys(file)) assert.ok(!/friend|block/i.test(k), `no friends or blocks in the export (${k})`);
  assert.ok(!JSON.stringify(file.brain_settings).includes("todo_display_order"), "the to-do order isn't exported");
  assert.ok(file.todos.some((t: any) => t.id === todo.id), "the to-do itself is there");

  const before = (await db.from("brain_settings").select("review_writes, paused").eq("owner_id", b.id).maybeSingle()).data;
  await brainOf(b.id).importMemories(file);
  const after = (await db.from("brain_settings").select("review_writes, paused").eq("owner_id", b.id).maybeSingle()).data;
  assert.deepEqual(after, before, "import keeps the new account's own settings");
  const { data: prof } = await db.from("profiles").select("username").eq("owner_id", b.id).maybeSingle();
  assert.equal(prof?.username ?? null, null, "import never copies a username");
});
