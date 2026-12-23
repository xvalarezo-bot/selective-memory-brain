// An app's write must not land after the owner pauses memory or switches
// Review on while it is saving. The server reads the settings, embeds the
// write's cues, then saves; these tests change the setting during that
// embedding, as the owner would from the web app, and check the save itself
// refuses: nothing is saved and nothing is archived when memory was paused,
// and the write waits for review, replacing nothing yet, when Review came
// on. Before migration 20270112000000 both writes saved the new memory as
// active and archived the one it replaces. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };

/** The hash embedder, which changes the owner's settings the first time it
 *  is asked: the owner acting while an app's cues are being embedded. */
function embedderThat(change: () => Promise<void>): Embedder {
  const base = createEmbedder("hash");
  let done = false;
  return {
    ...base,
    async embedMany(texts: string[]) {
      if (!done) { done = true; await change(); }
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
