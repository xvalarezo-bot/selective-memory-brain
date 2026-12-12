// Review scope (security audit M2): while the owner has review on, apps can't
// archive memories, add cues, remove links or complete to-dos. Those tools are
// refused, not staged; the owner's web paths still work. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

/** An account with two memories, a link between them and an open to-do, all made with review off. */
async function setup() {
  const u: User = await signUp();
  const c = await mcp(h, (await personalToken(h, u)).token);
  const w = await c.call("brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: the shed key hangs by the back door", cues: ["shed key"] },
    { summary: "Synthetic: the shed lock was replaced in May", cues: ["shed lock"] },
  ] });
  const [a, b] = idsIn(w.text);
  const link = idsIn((await c.call("brain_link_add", { actor: "Claude", from: a, to: b, type: "related" })).text)[0];
  const todo = idsIn((await c.call("brain_todo_add", { actor: "Claude", text: "Synthetic: oil the shed hinges" })).text)[0];
  assert.ok(a && b && link && todo);
  return { u, c, a, b, link, todo };
}

const calls = (s: { a: string; b: string; link: string; todo: string }) => [
  ["brain_memory_cues_commit", { updates: [{ memory_id: s.a, cues: ["garden shed"] }] }, /apps can't add cues to memories/],
  ["brain_link_remove", { id: s.link }, /apps can't remove links/],
  ["brain_todo_complete", { id: s.todo }, /apps can't complete to-dos/],
  ["brain_forget", { id: s.a }, /apps can't forget memories/],
  ["brain_memory_archive", { id: s.b }, /apps can't archive memories/],
] as const;

test("under review the five tools are refused and change nothing", async () => {
  const s = await setup();
  await web(h, s.u, "/settings", { method: "PATCH", body: { review_writes: true } });
  for (const [name, args, why] of calls(s)) {
    const r = await s.c.call(name, args);
    assert.equal(r.isError, true, `${name}: ${r.text}`);
    assert.match(r.text, /the owner has review on/);
    assert.match(r.text, why);
    assert.match(r.text, /in the web app/);
  }
  assert.equal((await web(h, s.u, `/memories/${s.a}`)).body.status, "active");
  assert.equal((await web(h, s.u, `/memories/${s.b}`)).body.status, "active");
  assert.ok(!(await web(h, s.u, `/memories/${s.a}`)).body.cues.some((x: any) => x.cue_text === "garden shed"));
  assert.match((await s.c.call("brain_link_list", { id: s.a })).text, /shed lock/);
  assert.match((await s.c.call("brain_todo_list")).text, /oil the shed hinges/);
  assert.doesNotMatch((await s.c.call("brain_todo_list")).text, /completed/);

  // The staged-write flow is unchanged: an app's new memory waits in Review.
  const staged = await s.c.call("brain_write", { actor: "Claude", memories: [{ summary: "Synthetic: the shed roof needs felt", cues: ["shed roof"] }] });
  assert.match(staged.text, /staged for review/);
  await s.c.close();
});

test("under review the owner's own web paths still archive, add cues, remove links and complete to-dos", async () => {
  const s = await setup();
  await web(h, s.u, "/settings", { method: "PATCH", body: { review_writes: true } });
  assert.equal((await web(h, s.u, `/memories/${s.a}/cues`, { body: { cues: ["garden shed"] } })).status, 200);
  assert.ok((await web(h, s.u, `/memories/${s.a}`)).body.cues.some((x: any) => x.cue_text === "garden shed"));
  assert.equal((await web(h, s.u, `/links/${s.link}`, { method: "DELETE" })).status < 300, true);
  assert.doesNotMatch((await s.c.call("brain_link_list", { id: s.a })).text, /shed lock/);
  assert.equal((await web(h, s.u, `/todos/${s.todo}/complete`, { method: "POST" })).status, 200);
  assert.doesNotMatch((await s.c.call("brain_todo_list")).text, /- \[[^\]]+\] Synthetic: oil the shed hinges, added/);
  assert.equal((await web(h, s.u, `/memories/${s.b}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
  assert.equal((await web(h, s.u, `/memories/${s.b}`)).body.status, "archived");
  await s.c.close();
});

test("with review off the five tools work as before", async () => {
  const s = await setup();
  for (const [name, args] of calls(s)) {
    const r = await s.c.call(name, args);
    assert.equal(r.isError, false, `${name}: ${r.text}`);
  }
  assert.equal((await web(h, s.u, `/memories/${s.a}`)).body.status, "archived");
  assert.equal((await web(h, s.u, `/memories/${s.b}`)).body.status, "archived");
  await s.c.close();
});
