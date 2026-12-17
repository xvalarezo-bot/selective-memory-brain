// Synthetic UI only. The restore must stop when the original sign-in changes.
import { test } from "node:test"
import assert from "node:assert/strict"
import { act } from "react"
import { fake, startApp, stopApp, until, fakeSession, json, STORAGE_KEY, USER_ID, whoSent, sleep } from "./fake-app.js"

test("a pending restore is cancelled if its initiating account changes", async () => {
  const pending: string[] = []
  let switched=false
  fake.api=(path,init)=>{
    const sub=whoSent(new Headers(init.headers).get("Authorization"))?.sub
    if(!path.startsWith("/import/runs"))return undefined
    if (sub!==USER_ID) pending.push(path)
    if(path==="/import/runs")return json({id:sub===USER_ID?"first":"second",status:"running",done:[],pieces:2})
    if(path==="/import/runs/first/pieces/0") {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({other:true})))
      switched=true
      return json({state:"done",result:{}})
    }
    if(path.startsWith("/import/runs/first/"))return json({error:"Run unavailable"},404)
    if(path.includes("/pieces/"))return json({state:"done",result:{}})
    return json({status:"done",done:[0,1],totals:{imported:201,merged:0,skipped:0}})
  }
  await startApp({url:"https://brain.example.test/privacy",session:fakeSession()})
  try {
    const input=await until("file input",()=>document.querySelector<HTMLInputElement>('input[type=file]'))
    const file=new window.File([JSON.stringify({memories:Array.from({length:201},(_,i)=>({summary:"Garden schedule "+i,cues:["garden planning"]}))})],"garden.json",{type:"application/json"})
    Object.defineProperty(input,"files",{configurable:true,value:[file]})
    await act(async()=>{input.dispatchEvent(new window.Event("change",{bubbles:true}))})
    await until("initial part",()=>switched)
    await act(async()=>{await sleep(300)})
    assert.deepEqual(pending,[],"Restore requests must stay bound to the initiating account")
  }finally{await stopApp()}
})
