// Xavier's recheck of PR 57 (stack-review.test.ts), the two PR 57 cases as he sent them.
// Synthetic local fixtures only.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp } from "./harness.js"
import { Brain } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"
before(() => assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))
async function fixture(maxMemories=10000) {
  const db = admin()
  const { id } = await signUp()
  const options = { semanticThreshold:0.45,sweepLimit:5,maxMemories }
  const brain = new Brain(db,id,createEmbedder("hash"),options)
  return { db,id,brain,options }
}
const basil = {summary:"Water the basil at sunrise",body:"Morning",cues:["herb garden"]}

test("57 retry of a file matching an owner summary with different body is evidence-neutral",async()=>{
  const {brain}=await fixture()
  const [existing]=await brain.write("web",[basil])
  const file=[{...basil,body:"Different text from an older backup"}]
  await brain.importMemories(file)
  const first=(await brain.get(existing.id))!
  assert.equal(first.body,basil.body)
  await brain.importMemories(file)
  assert.equal((await brain.get(existing.id))!.evidence_count,first.evidence_count)
})

test("57 exported user cues past twelve survive a round trip",async()=>{
  const {brain}=await fixture()
  const {brain:target}=await fixture()
  const cues=Array.from({length:12},(_,i)=>"basil garden cue "+i)
  await brain.write("web",[{...basil,cues}])
  await brain.write("web",[{...basil,cues:["irrigation schedule"]}])
  const file = await brain.exportAll()
  const userCues=(m:any)=>m.memory_cues.filter((c:any)=>!c.auto && c.kind==="semantic").map((c:any)=>c.cue_text).sort()
  const original=userCues(file.memories[0])
  assert.equal(original.length,13)
  await target.importMemories(file)
  assert.deepEqual(userCues((await target.exportAll()).memories[0]),original)
})

