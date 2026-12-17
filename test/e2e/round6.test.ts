// PR 59, round 6. Use the disposable local Supabase e2e harness only.
import {before, test} from "node:test"
import assert from "node:assert/strict"
import {randomUUID} from "node:crypto"
import {admin, signUp} from "./harness.js"
import {Brain} from "../../src/brain.js"
import {createEmbedder} from "../../src/embeddings.js"

before(() => assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))
async function fixture() {
  const db = admin()
  const {id} = await signUp()
  const brain = new Brain(db,id,createEmbedder("hash"),{semanticThreshold:0.45,sweepLimit:5,maxMemories:10000})
  const memories = Array.from({length:3},(_,n)=>({
    id:randomUUID(), summary:"Basil watering calendar "+n, cues:["summer planting "+n]
  }))
  const [a,b,c] = memories.map(m=>m.id)
  const links = {
    memory_links:[{from_id:a,to_id:b,type:"supports",status:"active"}],
    dream_proposals:[{a_id:a,b_id:c,kind:"related",score:0.7,status:"rejected"}],
  }
  const plan = {fingerprint:"a".repeat(64),pieces:2,memory_pieces:1,memories:3}
  const run = await brain.startImportRun(plan)
  await brain.importPiece(run.id,0,{memories})
  return {db,id,brain,run,plan,links}
}

test("pause between memory and relationship pieces blocks both kinds of relationship until resume",async()=>{
  const {db,id,brain,run,links} = await fixture()
  await brain.updateSettings({paused:true})
  const pauseStatus = await brain.importPiece(run.id,1,links).then(()=>200,e=>e.status)
  async function counts() {
    return Promise.all(["memory_links","dream_proposals"].map(async table=>{
      const rows = await db.from(table).select("id").eq("owner_id",id)
      assert.ifError(rows.error)
      return rows.data?.length
    }))
  }
  const status = await brain.importRunStatus(run.id)
  assert.deepEqual({pauseStatus,counts:await counts(),done:status.done,status:status.status},
    {pauseStatus:423,counts:[0,0],done:[0],status:"running"})
  await brain.updateSettings({paused:false})
  await brain.importPiece(run.id,1,links)
  assert.deepEqual(await counts(),[1,1])
  assert.equal((await brain.importRunStatus(run.id)).status,"done")
})

test("a failed replacement start preserves the previous completed receipt",async()=>{
  const {db,brain,run,links,plan} = await fixture()
  await brain.importPiece(run.id,1,links)
  const first = await brain.importRunStatus(run.id)
  assert.equal(first.status,"done")
  // Interrupt the replacement just before INSERT. If moved into a single RPC,
  // simulate an insert failure inside that transaction instead.
  // (Cee: the start is now one RPC, import_run_start. Its insert is made to
  // fail inside the transaction with a split the table refuses, after the old
  // run was deleted there. The original interruption stays for the old code.)
  const from = db.from.bind(db) as any
  ;(db as any).from=(table:string)=>{
    const q=from(table)
    if(table==="import_runs") q.insert=()=>{throw new Error("replacement interrupted")}
    return q
  }
  const rpc = db.rpc.bind(db) as any
  ;(db as any).rpc=(name:string,args:any,...rest:any[])=>{
    if(name!=="import_run_start")return rpc(name,args,...rest)
    return Promise.resolve(rpc(name,{...args,p_memory_pieces:0},...rest)).then((r:any)=>{
      if(r.error)throw new Error("replacement interrupted: "+r.error.message)
      return r
    })
  }
  try {
    await assert.rejects(brain.startImportRun({...plan,again:true}),/replacement interrupted/)
  } finally { (db as any).from=from; (db as any).rpc=rpc }
  const next = await brain.startImportRun(plan)
  assert.deepEqual([next.id,next.status,next.totals],[first.id,first.status,first.totals])
})

test("losing the new combined link transaction's response preserves its first counts",async()=>{
  const {db,brain,run,links} = await fixture()
  const rpc = db.rpc.bind(db) as any
  ;(db as any).rpc=(name:string,...args:any[])=>{
    const work=rpc(name,...args)
    if(name!=="import_links_write")return work
    return Promise.resolve(work).then(({error})=>{
      assert.ifError(error)
      throw new Error("simulated answer lost")
    })
  }
  try {
    await assert.rejects(brain.importPiece(run.id,1,links),/simulated answer lost/)
  } finally { (db as any).rpc=rpc }
  await brain.importPiece(run.id,1,links)
  const {totals}=await brain.importRunStatus(run.id)
  assert.deepEqual([totals.links,totals.links_skipped,totals.dream_rejections],[1,0,1])
})
