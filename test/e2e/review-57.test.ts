// Xavier's review of PR 57 (imports, exports and reminders), his tests as he wrote them.
// Synthetic local fixtures only.
import { before, test } from "node:test"
import assert from "node:assert/strict"
import { admin, signUp, startServer, web } from "./harness.js"
import { Brain } from "../../src/brain.js"
import { createEmbedder } from "../../src/embeddings.js"
import { Rooms } from "../../src/rooms.js"
import { Projects } from "../../src/projects.js"
import { restoreFile } from "../../web/src/restore.js"

before(() => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))

async function fixture(cap = 10000) {
  const db = admin()
  const { id } = await signUp()
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: cap })
  return { id, db, brain, rooms: new Rooms(db, id, brain), projects: new Projects(db, id, brain, { maxActive: 20 }) }
}
const closing = { summary: "Garden quote agreed", cues: ["garden quote"] }
const basil = { summary: "Water the basil at sunrise", cues: ["herb garden"], body: "Morning" }

test("57 a mid-batch failure reports the committed count", async () => {
  const { brain } = await fixture()
  const rows = Array.from({length:6},(_,i)=>({...basil,summary:"Garden notes for planter " + i,body:i===4?"x".repeat(20001):"Notes"}))
  const err = await brain.importMemories(rows).then(()=>"",e=>String(e))
  const saved = (await brain.list()).total
  assert.ok(err)
  assert.ok(!saved || err.includes("after "+saved+" of 6"),"Stored "+saved+" rows. "+err)
})

test("57 retry of an import with surrounding whitespace does not increase evidence", async () => {
  const { brain } = await fixture()
  const data = [{...basil,body:"  Morning  "}]
  await brain.importMemories(data)
  await brain.importMemories(data)
  assert.equal((await brain.list()).memories[0].evidence_count,1)
})

test("57 same summary and body with a different cue preserves that cue", async () => {
  const { brain } = await fixture()
  const [m] = await brain.write("web",[basil])
  await brain.importMemories([{...basil,cues:["summer irrigation"]}])
  assert.ok((await brain.get(m.id))?.cues?.some(c=>c.cue_text==="summer irrigation"))
})

test("57 all 21 reminders saved on a memory survive export and import", async () => {
  const { brain } = await fixture()
  const target = await fixture()
  for (let i=1;i<=21;i++) await brain.write("web",[{...basil,remind_at:new Date(Date.UTC(2050,0,i)).toISOString()}])
  const file = await brain.exportAll()
  assert.equal((file.memories[0].memory_cues as any[]).filter(c=>c.kind==="temporal").length,21)
  await target.brain.importMemories(file)
  const roundTrip = await target.brain.exportAll()
  assert.equal((roundTrip.memories[0].memory_cues as any[]).filter(c=>c.kind==="temporal").length,21)
})

test("57 spent windows do not count as waiting after the due reminder fires", async () => {
  const { brain } = await fixture()
  await brain.write("web",[{...basil,remind_at:"2020-01-01",remind_until:"2020-01-02"},{...basil,summary:"Check rosemary in the afternoon",remind_at:"2020-01-05"}])
  const now = new Date("2020-02-02")
  assert.equal((await brain.wake("Alpha",now)).reminders.length,1)
  assert.equal((await brain.status(now)).reminders_waiting,0)
})
// The TODO is now the restore in pieces the web app uses: the same 530 long
// records, too large for one request, come back in pieces of at most 4 MB.
test("57 the web API accepts its own export with 530 long bodies", { timeout: 180000 }, async () => {
  const source = await signUp(), target = await signUp()
  const h = await startServer()
  try {
    const rows = Array.from({length:530},(_,i)=>({owner_id:source.id,summary:"garden record "+i,summary_norm:"garden record "+i,body:"x".repeat(20000)}))
    for(let i=0;i<rows.length;i+=50) assert.ifError((await admin().from("memories").insert(rows.slice(i,i+50))).error)
    const file = await web(h,source,"/export")
    assert.equal(file.status,200)
    assert.equal(file.body.memories.length,530)
    const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
      const r = await web(h,target,path,init)
      if (r.status >= 300) throw Object.assign(new Error(String(r.body?.error ?? r.status)), { status: r.status })
      return r.body
    }
    const progress: string[] = []
    const result = await restoreFile(JSON.stringify(file.body), {
      start: body => call("/import/runs", { body }),
      piece: (id, n, body) => call(`/import/runs/${id}/pieces/${n}`, { method: "PUT", body }),
      status: id => call(`/import/runs/${id}`),
    }, { onProgress: (k, n) => progress.push(k+" of "+n) })
    assert.ok(progress.length > 3, progress.join(", "))
    assert.equal(result.imported,530)
    assert.equal((await admin().from("memories").select("id",{count:"exact",head:true}).eq("owner_id",target.id).eq("evidence_count",1)).count,530)
  } finally { await h.stop() }
})

// A single request over the limit is still refused in plain words, with
// nothing saved, rather than with a bare 500.
test("57 an import over 10 MB is refused in plain words", { timeout: 60000 }, async () => {
  const user = await signUp()
  const h = await startServer()
  try {
    const memories = Array.from({length:600},(_,i)=>({summary:"garden record "+i,body:"x".repeat(19000),cues:["garden record "+i]}))
    const result = await web(h,user,"/import",{body:{memories}})
    assert.equal(result.status,413)
    assert.match(String(result.body.error),/larger than 10 MB/)
    assert.equal((await admin().from("memories").select("id",{count:"exact",head:true}).eq("owner_id",user.id)).count,0)
  } finally { await h.stop() }
})
