// Run with the repository's disposable local Supabase harness and normal 1,000 row API limit.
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
const plan = {fingerprint:"a".repeat(64),pieces:1,memory_pieces:1,memories:1}
function interruptReceipt(db: ReturnType<typeof admin>) {
  const real = db.rpc.bind(db) as any
  let first = true
  ;(db as any).rpc = (name:string,...args:any[])=>{
    if(first && name==="import_piece_finish"){
      first=false
      throw new Error("simulated receipt interruption")
    }
    return real(name,...args)
  }
}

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

test("a receipt interruption does not turn new memories into merges",async()=>{
  const {db,brain}=await fixture()
  const run=await brain.startImportRun(plan)
  interruptReceipt(db)
  await assert.rejects(brain.importPiece(run.id,0,piece),/receipt interruption/)
  await brain.importPiece(run.id,0,piece)
  const final=await brain.importRunStatus(run.id)
  assert.equal(final.status,"done")
  assert.deepEqual([final.totals.imported,final.totals.merged],[1,0])
})

test("resuming a piece after receipt interruption preserves evidence on a bodyless repeat",async()=>{
  const {db,brain}=await fixture()
  const [m]=await brain.write("Alpha",[{...herb,body:"Morning only"}],{ownerApproved:false})
  const run=await brain.startImportRun(plan)
  interruptReceipt(db)
  await assert.rejects(brain.importPiece(run.id,0,piece),/receipt interruption/)
  const first=(await brain.get(m.id))!
  await brain.importPiece(run.id,0,piece)
  assert.equal((await brain.get(m.id))!.evidence_count,first.evidence_count)
})

test("a 1001-piece restore reports all receipts and complete totals",async()=>{
  const {db,brain,id}=await fixture()
  const pieces=1001
  const run=await brain.startImportRun({...plan,pieces,memory_pieces:pieces,memories:pieces})
  const rows=Array.from({length:pieces},(_,piece)=>({owner_id:id,run_id:run.id,piece,piece_hash:"b".repeat(64),
    result:{memories:1,imported:1},committed_at:new Date().toISOString()}))
  for(let n=0;n<pieces;n+=200){
    const {error}=await db.from("import_run_pieces").insert(rows.slice(n,n+200))
    assert.ifError(error)
  }
  const {error}=await db.from("import_runs").update({status:"done"}).eq("id",run.id).eq("owner_id",id)
  assert.ifError(error)
  const final=await brain.importRunStatus(run.id)
  assert.deepEqual([final.done.length,final.totals.imported],[pieces,pieces])
})

