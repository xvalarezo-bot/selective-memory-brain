// Run under the project's disposable local Supabase harness, on PR 59.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp } from "./harness.js"
import { Brain } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"

before(() => assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))
test("a pause confirmed before import_chunk_write stops a memory piece and leaves it resumable",async()=>{
  const db = admin()
  const {id} = await signUp()
  const brain = new Brain(db,id,createEmbedder("hash"),{semanticThreshold:0.45,sweepLimit:5,maxMemories:10000})
  const run = await brain.startImportRun({fingerprint:"e".repeat(64),pieces:1,memory_pieces:1,memories:1})
  const body = {memories:[{summary:"Water the balcony basil",cues:["herb watering"]}]}
  const rpc = db.rpc.bind(db) as any
  let paused = false
  ;(db as any).rpc = async (name:string,...args:any[])=>{
    if(name==="import_chunk_write" && !paused){
      const state = await brain.updateSettings({paused:true})
      paused=state.paused
    }
    return rpc(name,...args)
  }
  let code: number
  try {
    code = await brain.importPiece(run.id,0,body).then(()=>200,e=>e.status)
  } finally { (db as any).rpc=rpc }
  assert.equal(paused,true)
  const s = await brain.importRunStatus(run.id)
  const rows = await db.from("memories").select("id").eq("owner_id",id)
  assert.ifError(rows.error)
  assert.deepEqual({code,rows:rows.data?.length,done:s.done,state:s.status,reason:s.failed?.[0]?.code},
    {code:423,rows:0,done:[],state:"running",reason:"paused"})
  await brain.updateSettings({paused:false})
  assert.equal((await brain.importPiece(run.id,0,body)).state,"done")
  assert.equal((await brain.importRunStatus(run.id)).totals.imported,1)
})

