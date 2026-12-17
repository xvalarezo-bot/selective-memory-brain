// Xavier's round 5 review of PR 57: an import refused because memory is
// paused must change nothing, not even the cues of a memory already here.
// Synthetic local fixtures only.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp } from "./harness.js"
import { Brain, BrainError } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"

before(() => assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))

test("a paused import is refused with 423 and adds no cue to a matching memory", async () => {
  const db = admin()
  const { id } = await signUp()
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 10000 })
  const [m] = await brain.write("Alpha", [{ summary: "Basil watering schedule", body: "Morning only", cues: ["summer planting"] }], { ownerApproved: true })
  const before = (await brain.get(m.id))!
  await brain.updateSettings({ paused: true })
  await assert.rejects(
    brain.importMemories([{ summary: "Basil watering schedule", cues: ["summer planting", "herb watering"] }]),
    (e: unknown) => e instanceof BrainError && e.status === 423,
  )
  await brain.updateSettings({ paused: false })
  const after = (await brain.get(m.id))!
  assert.deepEqual((after.cues ?? []).map(c => c.cue_text).sort(), (before.cues ?? []).map(c => c.cue_text).sort())
  assert.equal(after.evidence_count, before.evidence_count)
  const { count } = await db.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", id)
  assert.equal(count, 1)
})
