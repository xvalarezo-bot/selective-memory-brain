// Xavier's recheck of PR 56 (stack-review.test.ts), the three PR 56 cases as he sent them.
// Synthetic local fixtures only.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp } from "./harness.js"
import { Brain } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"
import { Rooms } from "../../src/rooms.js"
import { Projects } from "../../src/projects.js"
before(() => assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))
async function fixture(maxMemories=10000) {
  const db = admin()
  const { id } = await signUp()
  const options = { semanticThreshold:0.45,sweepLimit:5,maxMemories }
  const brain = new Brain(db,id,createEmbedder("hash"),options)
  return { db,id,brain,options,rooms:new Rooms(db,id,brain),projects:new Projects(db,id,brain,{maxActive:20}) }
}
const meeting = {summary:"Garden price approved", cues:["garden quote"]}
const chair = {chair:true}
const basil = {summary:"Water the basil at sunrise",body:"Morning",cues:["herb garden"]}

test("56 two identical chair closes cannot erase the winner's memory",async()=>{
  const {brain,rooms,db,id,options}=await fixture()
  const {room}=await rooms.open("web","Kitchen garden")
  await rooms.post("Alpha",room.id,"Final quote","NOTE")
  const other = new Rooms(db,id,new Brain(db,id,createEmbedder("hash"),options))
  const write = brain.write.bind(brain)
  let secondId: string | undefined
  brain.write = async (...args)=>{
    const saved = await write(...args)
    // The second chair submits after the first has saved but before it finalizes.
    try { secondId=(await other.close("web",room.id,meeting,chair)).memory_id }
    catch (e:any) { assert.equal(e.status,409) }
    return saved
  }
  const first = await rooms.close("web",room.id,meeting,chair).catch(e=>{assert.equal(e.status,409);return null})
  const winner = secondId ?? first?.memory_id
  assert.ok(winner)
  const final = await rooms.get(room.id)
  assert.equal(final?.state,"closed")
  assert.equal(final?.summary_memory_id,winner,"closed room lost its summary pointer")
  assert.ok(await brain.get(winner))
})

test("56 a lost response after room_finish_close commits cannot destroy the only record",async()=>{
  const {brain,rooms,db}=await fixture()
  const {room}=await rooms.open("web","Kitchen planning")
  await rooms.post("Alpha",room.id,"Revised quote","NOTE")
  const original = db.rpc.bind(db) as any
  let committed=false
  ;(db as any).rpc = (...args:any[])=>{
    if(args[0]!=="room_finish_close")return original(...args)
    return Promise.resolve(original(...args)).then((r:any)=>{
      assert.equal(r.data,"closed")
      committed=true
      throw new Error("response lost after commit")
    })
  }
  await rooms.close("web",room.id,meeting,chair).catch(()=>{})
  assert.ok(committed)
  const final = await rooms.get(room.id)
  assert.equal(final?.state,"closed")
  assert.equal((await rooms.turns(room.id)).length,0)
  assert.ok(final?.summary_memory_id && await brain.get(final.summary_memory_id),"no transcript or summary survived")
})

test("56 a two-part close with one slot available leaves no orphaned continuation",async()=>{
  const {projects,brain,db}=await fixture(1)
  const board=await projects.open("web",{title:"Monthly plan",goal:"Garden planning"})
  const decisions=Array.from({length:45},(_,i)=>({text:"Garden choice "+i+" "+"g".repeat(460),by:"web",at:new Date().toISOString()}))
  assert.ifError((await db.from("projects").update({decisions}).eq("id",board.id)).error)
  await assert.rejects(projects.close("web",board.id,{outcome:"Done",cues:["monthly planning"]}),/at most|cap|full/i)
  assert.equal((await projects.read(board.id)).project.status,"active")
  assert.deepEqual((await brain.list()).memories.map(m=>m.summary),[])
})

