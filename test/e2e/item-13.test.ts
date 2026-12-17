// Item 13: a write counts only the memories it adds, and is saved whole or
// not at all. The first test is Xavier's, as he sent it (review-races.test.ts).
// Synthetic local fixtures only.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp } from "./harness.js"
import { Brain } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"

before(() => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))

async function fixture(cap = 10000) {
  const db = admin()
  const { id } = await signUp()
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: cap })
  return { id, db, brain }
}
const basil = { summary: "Water the basil at sunrise", cues: ["herb garden"], body: "Morning" }

test("13 a competing save cannot split a batch at the cap", async () => {
  const { brain, id, db } = await fixture(2)
  const hash = createEmbedder("hash")
  const batch = new Brain(db, id, {name:"controlled", async embedMany(texts) {
    if (texts.includes("Final garden task")) await brain.write("web",[{...basil,summary:"Competing garden task"}])
    return hash.embedMany(texts)
  }}, {semanticThreshold:0.45,sweepLimit:5,maxMemories:2})
  await batch.write("web",[basil,{...basil,summary:"Final garden task"}]).catch(e=>assert.match(String(e),/at most/))
  const rows = (await brain.list()).memories.map(m=>m.summary)
  assert.equal(rows.includes(basil.summary),rows.includes("Final garden task"), "Partial batch " + JSON.stringify(rows))
})

test("13 a full brain still takes a repeat, and counts it once", async () => {
  const { brain } = await fixture(2)
  await brain.write("web", [basil, { summary: "Prune the roses in March", cues: ["rose pruning"] }])
  // Full: a repeat merges into the memory already here and needs no new slot.
  const [again] = await brain.write("web", [{ ...basil, cues: ["basil watering"] }])
  assert.equal(again.merged, true)
  const rows = (await brain.list()).memories
  assert.equal(rows.length, 2)
  const kept = rows.find(m => m.summary === basil.summary)!
  assert.equal(kept.evidence_count, 2)
  // A new memory is still refused, and nothing of its write is saved.
  await assert.rejects(brain.write("web", [{ ...basil, cues: ["sunrise"] }, { summary: "Mulch the beds", cues: ["mulch"] }]), /at most 2/)
  const after = (await brain.list()).memories
  assert.equal(after.length, 2)
  assert.equal(after.find(m => m.summary === basil.summary)!.evidence_count, 2, "the refused write left its repeat's evidence behind")
})

test("13 a write that repeats itself needs one slot, not two", async () => {
  const { brain } = await fixture(1)
  const saved = await brain.write("web", [basil, { ...basil, cues: ["sunrise watering"] }])
  assert.equal(saved[0].id, saved[1].id)
  assert.deepEqual(saved.map(s => s.merged), [false, true])
  const rows = (await brain.list()).memories
  assert.equal(rows.length, 1)
  assert.equal(rows[0].evidence_count, 2)
})

test("13 a write that fails part way saves none of it", async () => {
  const { brain, id, db } = await fixture()
  const hash = createEmbedder("hash")
  // The last cue's embedding has the wrong size, so the database refuses the
  // second memory's cues after the first memory went in.
  const flaky = new Brain(db, id, { name: "flaky", async embedMany(texts) {
    const v = await hash.embedMany(texts)
    return v.map((x, i) => texts[i] === "mulch" ? x.slice(0, 10) : x)
  } }, { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 100 })
  await assert.rejects(flaky.write("web", [basil, { summary: "Mulch the beds", cues: ["mulch"] }]))
  assert.equal((await brain.list()).memories.length, 0)
})
