// Xavier's recheck of PR 58 (stack-review.test.ts), the reviewed-write cases at caps 1 and 2, as he sent them.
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

for (const cap of [1, 2]) test(`58 concurrent reviewed writes share one staged slot with cap ${cap}`,async()=>{
  const {brain,id,db,options}=await fixture(cap)
  await brain.updateSettings({review_writes:true})
  const hash=createEmbedder("hash")
  let interleaved=false
  const other=new Brain(db,id,{name:"controlled",async embedMany(texts){
    if(!interleaved){interleaved=true;await brain.write("Alpha",[basil],{fromApp:true})}
    return hash.embedMany(texts)
  }},options)
  const [repeat]=await other.write("Beta",[{...basil,cues:["morning schedule"]}],{fromApp:true})
  assert.equal((await brain.list({status:"staged"})).total,1)
  assert.ok(repeat.merged && repeat.staged)
})

