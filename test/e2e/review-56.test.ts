// Xavier's review of PR 56 (meetings and projects), his tests as he wrote them.
// Synthetic local fixtures only.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp } from "./harness.js"
import { Brain } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"
import { Rooms } from "../../src/rooms.js"
import { Projects } from "../../src/projects.js"

before(() => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))

async function fixture(cap = 10000) {
  const db = admin()
  const { id } = await signUp()
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: cap })
  return { id, db, brain, rooms: new Rooms(db, id, brain), projects: new Projects(db, id, brain, { maxActive: 20 }) }
}
const closing = { summary: "Garden quote agreed", cues: ["garden quote"] }
const basil = { summary: "Water the basil at sunrise", cues: ["herb garden"], body: "Morning" }

for (const action of ["chair note", "reopen and post"]) {
  test("56 closing cannot discard an acknowledged " + action, async () => {
    const { rooms, brain } = await fixture()
    const { room } = await rooms.open("web","Garden budget")
    await rooms.post("Alpha",room.id,"First quote","NOTE")
    const write = brain.write.bind(brain)
    let accepted = false
    brain.write = async (...args) => {
      try {
        if (action === "chair note") await rooms.chairNote(room.id,"A newer estimate")
        else {
          await rooms.chairReopen(room.id)
          await rooms.post("Beta",room.id,"A newer estimate","NOTE")
        }
        accepted = true
      } catch (e) {
        assert.match(String(e), /clos|chang|state|approved/i)
      }
      return write(...args)
    }
    const result = await rooms.close("web",room.id,closing,{chair:true}).catch(e => {
      assert.equal(e.status,409)
      return null
    })
    const turns = await rooms.turns(room.id)
    assert.ok(!accepted || (!result && turns.some(t=>t.content === "A newer estimate")), "Late write accepted then lost on close")
  })
}

test("56 multipart projects with recurring titles identify their own continuation", async () => {
  const { projects, brain, db } = await fixture()
  for (const month of ["January", "February"]) {
    const board = await projects.open("web",{title:"Monthly plan",goal:month + " planning"})
    const decisions = Array.from({length:45}, (_,i)=>({text:month + " choice " + i + " " + "k".repeat(460), by:"web", at:new Date().toISOString()}))
    assert.ifError((await db.from("projects").update({decisions}).eq("id",board.id)).error)
    const saved = await projects.close("web",board.id,{outcome:"Done",cues:["monthly planning"]})
    const primary = await brain.get(saved.memory_id!)
    const part = (await brain.list()).memories.find(m=>m.body?.includes(month+" choice 44"))
    assert.ok(part)
    assert.ok(primary?.body?.includes(part.summary) || primary?.body?.includes(part.id), "Main record must identify the actual continuation " + part.summary)
  }
})

test("56 a failed transcript read releases the room without granting close approval", async () => {
  const { rooms } = await fixture()
  const { room } = await rooms.open("web","Garden quotes")
  rooms.turns = async () => { throw new Error("transcript unavailable") }
  await assert.rejects(rooms.close("web",room.id,closing,{chair:true}), /transcript unavailable/)
  const after = await rooms.get(room.id)
  assert.equal(after?.state, "open")
  assert.equal(after?.chair_approved_at, null)
})
