// PR 63 review tests. The synthetic fixture is adapted from test-account-gaps.test.ts.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession, whoSent, STORAGE_KEY, OTHER_USER_ID, fakeMe } from "./fake-app.js";

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
  window.confirm = () => true;
});
after(async () => { await stopApp(); });

// ------------------------------------------------------------------ a made-up social backend
interface Social { friends: string[]; blocked: string[]; qrOnly: boolean; sent: string[]; failNextRead: boolean; holdBlock: Promise<void> | null }
let social: Social;
const friend = (u: string) => ({ username: u, previous_username: null, nickname: null, since: "2026-12-01T12:00:00Z" });
function socialApi(path: string, init: RequestInit & { method: string }): Response | Promise<Response> | undefined {
  const p = path.split("?")[0];
  const body = () => (typeof init.body === "string" ? JSON.parse(init.body) : {});
  if (p === "/profile" && init.method === "GET")
    return json({ username: "pat_example", previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: social.qrOnly });
  if (p === "/profile" && init.method === "PATCH") {
    social.qrOnly = !!body().requests_qr_only;
    return json({ username: "pat_example", previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: social.qrOnly });
  }
  if (p === "/friends") {
    if (social.failNextRead) { social.failNextRead = false; return json({ error: "The server had a problem reading your friends." }, 500); }
    return json({ friends: social.friends.map(friend), incoming: [], outgoing: [], held: [] });
  }
  if (p === "/blocks" && init.method === "GET") return json({ blocked: social.blocked.map(u => ({ username: u, previous_username: null })) });
  if (p.startsWith("/blocks/") && init.method === "DELETE") {
    const u = decodeURIComponent(p.slice("/blocks/".length));
    social.blocked = social.blocked.filter(x => x !== u);
    return new Response(null, { status: 204 });
  }
  const m = /^\/friends\/([^/]+)\/block$/.exec(p);
  if (m && init.method === "POST") {
    const u = decodeURIComponent(m[1]);
    const done = () => { social.friends = social.friends.filter(x => x !== u); social.blocked = [u, ...social.blocked]; return new Response(null, { status: 204 }); };
    return social.holdBlock ? social.holdBlock.then(done) : done();
  }
  if (p === "/friends/requests" && init.method === "POST") { social.sent.push(body().username ?? body().email); return json({ sent: true }, 202); }
  if (p === "/invites") return json({ invites: [] });
  return undefined;
}
beforeEach(() => {
  social = { friends: ["robin_madeup", "kai_madeup"], blocked: [], qrOnly: false, sent: [], failNextRead: false, holdBlock: null };
  fake.api = socialApi;
});

const text = () => document.body.textContent ?? "";
const settle = async () => { await act(async () => { await sleep(60); }); };
async function open(path: string) { await go("/todos"); await settle(); await go(path); }
const friendNames = () => [...document.querySelectorAll('[data-testid="friend-name"]')].map(e => e.textContent);
const blockedNames = () => [...document.querySelectorAll('[data-testid="blocked-person"] .row-title')].map(e => e.textContent);
const blockButtonFor = (u: string) => [...document.querySelectorAll('[data-testid="friend"]')]
  .find(r => r.querySelector('[data-testid="friend-name"]')?.textContent === `@${u}`)?.querySelector('[data-testid="friend-block"]') as HTMLButtonElement | undefined;



test("Profile refresh after block", async () => {
 await open("/profile")
 await until("friends",()=>friendNames().length===2)
 let fail=true
 fake.api=(path,init)=>{
   if(path==='/blocks'&&fail){fail=false;return json({error:"List unavailable"},500)}
   return socialApi(path,init)
 }
 await click(blockButtonFor("robin_madeup"))
 await until("blocked",()=>byTest("social-blocked"))
 await settle()
 assert.ok(byTest("social-undo-block"))
 assert.ok(button("Try again"), "a failed /blocks refresh on Profile needs a retry")
 await click(button("Try again"))
 await until("fresh lists",()=>blockedNames().length===1 && friendNames().length===1)
})
test("delayed list refresh after QR change and block",async()=>{
 await open("/friends")
 await until("friends",()=>friendNames().length===2)
 let resolve!:()=>void,delay=false,held=0
 const release=new Promise<void>(r=>{resolve=r})
 fake.api=(path,init)=>{
  const response=socialApi(path,init)
  if(delay&&init.method==="GET"&&["/friends","/blocks"].includes(path)){
    held++
    return release.then(()=>response)
  }
  return response
 }
 delay=true
 await click(byTest("qr-only"))
 await until("delayed",()=>held===2)
 delay=false
 if(blockButtonFor("robin_madeup")?.disabled){
   resolve()
   await settle()
   return
 }
 await click(blockButtonFor("robin_madeup"))
 await until("fresh",()=>blockedNames().length===1)
 assert.equal(friendNames().length,1)
 await act(async()=>{resolve();await sleep(20)})
 await settle()
 assert.deepEqual(friendNames(),["@kai_madeup"])
 assert.deepEqual(blockedNames(),["@robin_madeup"])
})
test("QR toggle rejects save",async()=>{
 await open("/friends")
 await until("friends",()=>friendNames().length===2)
 fake.api=(path,init)=>path==="/profile"&&init.method==="PATCH"?json({error:"Setting failed"},500):socialApi(path,init)
 await click(byTest("qr-only"))
 await settle()
 assert.equal((byTest("qr-only") as HTMLInputElement).checked,false)
 assert.ok(!byTest("qr-only-on"))
 assert.match(text(),/Setting failed/)
})
test("An old profile read cannot claim QR-only is active after it was switched off", async () => {
  social.qrOnly = true;
  await open("/friends");
  await until("friends", () => friendNames().length === 2 && byTest("qr-only-on"));
  await settle();
  let release!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  fake.api = (path, init) => {
    const response = socialApi(path, init);
    if (path === "/profile" && init.method === "GET" && !held && social.blocked.length) {
      held = true;
      return gate.then(() => response);
    }
    return response;
  };
  await click(blockButtonFor("robin_madeup"));
  await until("old read", () => held);
  const field = byTest("qr-only") as HTMLInputElement;
  if (field.disabled) {
    release();
    await settle();
    return;
  }
  await click(field);
  await until("QR disabled", () => !social.qrOnly && !byTest("qr-only-on"));
  await settle();
  await act(async () => { release(); await sleep(25); });
  await settle();
  assert.equal(social.qrOnly, false);
  assert.equal((byTest("qr-only") as HTMLInputElement).checked, false, "the page still claims QR-only is on");
  assert.ok(!byTest("qr-only-on"));
});

test("new sign-in before account deletion responds",async()=>{
 let release!:()=>void, sent=false
 const gate=new Promise<void>(r=>{release=r})
 fake.api=(path,init)=>{
   if(path==="/account"&&init.method==="DELETE"){sent=true;return gate.then(()=>new Response(null,{status:204}))}
   if(path==="/me"&&whoSent(new Headers(init.headers).get('Authorization'))?.sub===OTHER_USER_ID)return json(fakeMe({id:OTHER_USER_ID,email:fakeSession({other:true}).user.email}))
   return socialApi(path,init)
 }
 await open('/privacy')
 const box = await until("confirm box", () => document.querySelector('[aria-label="Confirm delete"]') as HTMLInputElement | null);
 await act(async () => {
   Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(box, "delete my brain");
   box.dispatchEvent(new window.Event("input", { bubbles: true }));
 });
 await click(await until("delete button", () => { const b = button("Delete everything"); return b && !b.disabled ? b : null; }));
 await until("sent",()=>sent)
 const s=fakeSession({other:true})
 await act(async()=>{
   window.localStorage.setItem(STORAGE_KEY,JSON.stringify(s))
   await fake.apiModule.supabase.auth._notifyAllSubscribers("SIGNED_IN",s)
 })
 await settle()
 assert.equal(JSON.parse(window.localStorage.getItem(STORAGE_KEY)??'null')?.user.id,OTHER_USER_ID)
 await act(async()=>{ release();await sleep(30) })
 await settle()
 assert.deepEqual({
   signedIn:JSON.parse(window.localStorage.getItem(STORAGE_KEY)??'null')?.user.id===OTHER_USER_ID,
   revokedB:fake.logoutCalls.some(c=>whoSent(c.auth)?.sub===OTHER_USER_ID),
   falseDeletionNotice:!!byTest("auth-waiting")?.textContent?.includes("account is deleted")
 }, {signedIn:true,revokedB:false,falseDeletionNotice:false})
})

