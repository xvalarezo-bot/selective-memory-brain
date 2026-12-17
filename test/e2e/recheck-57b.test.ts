// Xavier's round 4 review of PR 57: a memory said again with no text keeps
// its evidence. His test as he wrote it. Synthetic local fixtures only.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp } from "./harness.js"
import { Brain } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"

before(() => assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))
async function fixture() {
  const db = admin()
  const { id } = await signUp()
  const brain = new Brain(db,id,createEmbedder("hash"),{semanticThreshold:0.45,sweepLimit:5,maxMemories:10000})
  return {db,id,brain}
}
const herb = {summary:"Basil watering schedule",cues:["summer planting"]}
const piece = {memories:[herb]}

test("a repeated import without a body leaves evidence stable on an existing unapproved memory with text",async()=>{
  const {brain}=await fixture()
  const [m]=await brain.write("Alpha",[{...herb,body:"Morning only"}],{ownerApproved:false})
  await brain.importMemories(piece)
  const first=(await brain.get(m.id))!
  await brain.importMemories(piece)
  const second=(await brain.get(m.id))!
  assert.equal(second.body,"Morning only")
  assert.equal(second.evidence_count,first.evidence_count)
})

test("a bodyless repeat still adds its new cues, and a different text is still a write", async () => {
  const {brain}=await fixture()
  const [m]=await brain.write("Alpha",[{...herb,body:"Morning only"}],{ownerApproved:false})
  await brain.importMemories([{...herb,cues:["summer planting","herb watering"]}])
  const after=(await brain.get(m.id))!
  assert.equal(after.evidence_count,1)
  assert.ok((after.cues ?? []).some(c=>c.cue_text==="herb watering"))
  const r=await brain.importMemories([{...herb,body:"Evening too"}])
  assert.equal(r.merged,1)
  assert.equal((await brain.get(m.id))!.evidence_count,2,"a new text is a new statement")
})
