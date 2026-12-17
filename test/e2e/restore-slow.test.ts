import { before, test } from "node:test"
import assert from "node:assert/strict"
import { signUp, startServer, web } from "./harness.js"
import { restoreFile } from "../../web/src/restore.js"

before(() => assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)))
test("slow failures tell the user a restore hit the memory cap",async()=>{
  const u=await signUp()
  const h=await startServer({maxMemories:1,importAnswerMs:1})
  const file=JSON.stringify({memories:[{summary:"Morning basil watering schedule",cues:["garden watering"]},{summary:"Orchard pruning notes",cues:["apple pruning"]}]})
  const call=async(path:string,body?:unknown,method?:string)=>{
    const r=await web(h,u,path,{method,body})
    if(r.status>=300)throw Object.assign(new Error(String(r.body.error)),{status:r.status})
    return r.body
  }
  try{
    await assert.rejects(restoreFile(file,{
      start: body=>call("/import/runs",body),
      status: id=>call("/import/runs/"+id),
      piece: (id,n,body)=>call("/import/runs/"+id+"/pieces/"+n,body,"PUT"),
    },{sleep:async()=>{await new Promise(r=>setTimeout(r,20))},tries:1}),/archive|at most 1|limit|cap/i)
  }finally{await h.stop()}
})
