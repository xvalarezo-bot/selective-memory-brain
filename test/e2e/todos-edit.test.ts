// Batch E, to-dos: the owner edits, deletes and reopens to-dos in the web app,
// against the real server and local Supabase. Apps get no new tools: these are
// web-only. All data is synthetic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness;
let admin: ReturnType<typeof createClient>;
before(async () => {
  h = await startServer();
  admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
});
after(async () => { await h.stop(); });

async function row(id: string): Promise<any> {
  const { data, error } = await admin.from("todos").select("*").eq("id", id).maybeSingle();
  assert.ifError(error);
  return data;
}
async function add(u: User, text: string, due: string | null = null): Promise<string> {
  const r = await web(h, u, "/todos", { body: { text, due } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

test("the owner edits a to-do's text and due day, clears the due day, and bad input changes nothing", async () => {
  const u = await signUp();
  const id = await add(u, "Synthetic: buy fish oil", "2099-03-01");

  const both = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { text: "  Synthetic:   buy   fish oil and eggs ", due: "2099-04-02" } });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.equal(both.body.text, "Synthetic: buy fish oil and eggs", "spaces are tidied as on add");
  assert.equal(both.body.due_on, "2099-04-02");

  const onlyText = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { text: "Synthetic: buy eggs" } });
  assert.equal(onlyText.body.due_on, "2099-04-02", "leaving due out keeps the day");
  const cleared = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { due: null } });
  assert.equal(cleared.body.due_on, null);
  assert.equal(cleared.body.text, "Synthetic: buy eggs", "leaving text out keeps it");

  for (const body of [{ text: "   " }, { due: "2099-02-30" }, {}, { text: "x".repeat(501) }]) {
    const bad = await web(h, u, `/todos/${id}`, { method: "PATCH", body });
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  const r = await row(id);
  assert.equal(r.text, "Synthetic: buy eggs");
  assert.equal(r.due_on, null);
  assert.equal(r.status, "open");
  assert.equal(r.added_by, "web", "who added it stays");
});

test("Done, then Reopen puts it back as it was, and its saved priority comes back with it", async () => {
  const u = await signUp();
  const a = await add(u, "Synthetic: first");
  const b = await add(u, "Synthetic: second");
  const c = await add(u, "Synthetic: third");
  assert.equal((await web(h, u, "/todos/order", { method: "PUT", body: { ids: [c, a, b] } })).status, 204);

  await web(h, u, `/todos/${a}/complete`, { method: "POST" });
  assert.equal((await row(a)).status, "done");
  const back = await web(h, u, `/todos/${a}/reopen`, { method: "POST" });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.status, "open");
  assert.equal(back.body.completed_at, null);
  assert.equal(back.body.completed_by, null);
  assert.equal(back.body.text, "Synthetic: first");

  const list = await web(h, u, "/todos");
  assert.deepEqual(list.body.display_order, [c, a, b], "it goes back to the place it had");
  assert.ok(!list.body.done.some((t: any) => t.id === a), "it leaves the completed list");

  const twice = await web(h, u, `/todos/${a}/reopen`, { method: "POST" });
  assert.equal(twice.status, 200, "reopening an open one changes nothing");
  assert.equal(twice.body.status, "open");
});

test("Delete removes an open or completed to-do for good; the order and the list stay whole", async () => {
  const u = await signUp();
  const a = await add(u, "Synthetic: keep");
  const b = await add(u, "Synthetic: drop open");
  const c = await add(u, "Synthetic: drop done");
  await web(h, u, "/todos/order", { method: "PUT", body: { ids: [b, a, c] } });
  await web(h, u, `/todos/${c}/complete`, { method: "POST" });

  assert.equal((await web(h, u, `/todos/${b}`, { method: "DELETE" })).status, 204);
  assert.equal((await web(h, u, `/todos/${c}`, { method: "DELETE" })).status, 204);
  assert.equal(await row(b), null);
  assert.equal(await row(c), null);
  assert.equal((await web(h, u, `/todos/${b}`, { method: "DELETE" })).status, 404, "a second delete is not found");

  const list = await web(h, u, "/todos");
  assert.deepEqual(list.body.open.map((t: any) => t.id), [a]);
  assert.deepEqual(list.body.display_order, [a]);
  assert.deepEqual(list.body.done, []);
  // The order can still be saved: the deleted card isn't asked for.
  assert.equal((await web(h, u, "/todos/order", { method: "PUT", body: { ids: [a] } })).status, 204);
});

test("another account's to-do, a made-up id, and one waiting for review can't be edited, deleted or reopened here", async () => {
  const owner = await signUp();
  const other = await signUp();
  const theirs = await add(owner, "Synthetic: not yours");
  for (const [method, path, body] of [["PATCH", `/todos/${theirs}`, { text: "taken" }], ["DELETE", `/todos/${theirs}`, undefined],
    ["POST", `/todos/${theirs}/reopen`, undefined]] as const) {
    const r = await web(h, other, path, { method, body });
    assert.equal(r.status, 404, `${method} ${path}`);
  }
  for (const id of ["not-a-uuid", "00000000-0000-4000-8000-000000000999"]) {
    assert.equal((await web(h, owner, `/todos/${id}`, { method: "PATCH", body: { text: "x" } })).status, 404);
    assert.equal((await web(h, owner, `/todos/${id}`, { method: "DELETE" })).status, 404);
    assert.equal((await web(h, owner, `/todos/${id}/reopen`, { method: "POST" })).status, 404);
  }
  const r = await row(theirs);
  assert.equal(r.text, "Synthetic: not yours");

  // With review on, an app's to-do waits; it is changed in Review, not here.
  const reviewed = await signUp({ review: "default" });
  const app = await mcp(h, (await personalToken(h, reviewed, "write", "ChatGPT")).token);
  const [staged] = idsIn((await app.call("brain_todo_add", { text: "Synthetic: book the vet" })).text);
  assert.equal((await row(staged)).status, "staged");
  assert.equal((await web(h, reviewed, `/todos/${staged}`, { method: "PATCH", body: { text: "x" } })).status, 409);
  assert.equal((await web(h, reviewed, `/todos/${staged}/reopen`, { method: "POST" })).status, 409);
  assert.equal((await web(h, reviewed, `/todos/${staged}`, { method: "DELETE" })).status, 404);
  assert.equal((await row(staged)).text, "Synthetic: book the vet");
  assert.equal((await row(staged)).status, "staged");
});

test("while memory is paused, edit, delete and reopen change nothing and say why", async () => {
  const u = await signUp();
  const open = await add(u, "Synthetic: water the fern");
  const done = await add(u, "Synthetic: renew the permit");
  await web(h, u, `/todos/${done}/complete`, { method: "POST" });
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });
  try {
    const edit = await web(h, u, `/todos/${open}`, { method: "PATCH", body: { text: "changed" } });
    assert.equal(edit.status, 423);
    assert.match(edit.body.error, /paused/);
    assert.equal((await web(h, u, `/todos/${open}`, { method: "DELETE" })).status, 423);
    assert.equal((await web(h, u, `/todos/${done}/reopen`, { method: "POST" })).status, 423);
    assert.equal((await row(open)).text, "Synthetic: water the fern");
    assert.equal((await row(done)).status, "done");
  } finally { await web(h, u, "/settings", { method: "PATCH", body: { paused: false } }); }
});

test("reopening past the open cap is refused and leaves the to-do completed", async () => {
  const capped = await startServer({ maxOpenTodos: 2 });
  try {
    const u = await signUp();
    const call = (path: string, init: any = {}) => web(capped, u, path, init);
    const a = (await call("/todos", { body: { text: "Synthetic: one" } })).body.id;
    await call("/todos", { body: { text: "Synthetic: two" } });
    await call(`/todos/${a}/complete`, { method: "POST" });
    await call("/todos", { body: { text: "Synthetic: three" } });
    const r = await call(`/todos/${a}/reopen`, { method: "POST" });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /at most 2 open/);
    assert.equal((await row(a)).status, "done");
  } finally { await capped.stop(); }
});

test("review finding 2: a save from one tab sends only what it changed, and never puts back another tab's change", async () => {
  const u = await signUp();
  const id = await add(u, "Synthetic: book the dentist", "2099-05-01");
  // Tab B changes the due day.
  const b = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { due: "2099-06-15", was: { due: "2099-05-01" } } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  // Tab A, opened before that, changes only the text: the new day stays.
  const a = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { text: "Synthetic: book the dentist for Ana", was: { text: "Synthetic: book the dentist" } } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.due_on, "2099-06-15", "tab B's due day survives tab A's save");
  assert.equal(a.body.text, "Synthetic: book the dentist for Ana");

  // Both tabs change the same field: the second save is refused and changes nothing.
  const clashDue = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { due: "2099-07-01", was: { due: "2099-05-01" } } });
  assert.equal(clashDue.status, 409, JSON.stringify(clashDue.body));
  assert.match(clashDue.body.error, /changed somewhere else/);
  const clashText = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { text: "Synthetic: other", due: "2099-08-01", was: { text: "Synthetic: book the dentist", due: "2099-06-15" } } });
  assert.equal(clashText.status, 409, "a stale field refuses the whole save");
  const r = await row(id);
  assert.equal(r.text, "Synthetic: book the dentist for Ana");
  assert.equal(r.due_on, "2099-06-15", "a refused save changed nothing");
  // A day that was empty is matched as empty.
  const cleared = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { due: null, was: { due: "2099-06-15" } } });
  assert.equal(cleared.body.due_on, null);
  const fromEmpty = await web(h, u, `/todos/${id}`, { method: "PATCH", body: { due: "2099-09-09", was: { due: null } } });
  assert.equal(fromEmpty.status, 200, JSON.stringify(fromEmpty.body));
  assert.equal(fromEmpty.body.due_on, "2099-09-09");
});

test("review finding 3: parallel reopens with one free slot reopen exactly one, under the same lock as adding", async () => {
  const capped = await startServer({ maxOpenTodos: 2 });
  try {
    const u = await signUp();
    const call = (path: string, init: any = {}) => web(capped, u, path, init);
    const add2 = async (text: string) => (await call("/todos", { body: { text } })).body.id as string;
    const [c1, c2] = [await add2("Synthetic: chore 1"), await add2("Synthetic: chore 2")];
    await call(`/todos/${c1}/complete`, { method: "POST" });
    await call(`/todos/${c2}/complete`, { method: "POST" });
    await add2("Synthetic: chore 3");
    const c4 = await add2("Synthetic: chore 4");
    await call(`/todos/${c4}/complete`, { method: "POST" });
    // One open, cap 2: one free slot, three completed.
    const completed = [c1, c2, c4];
    assert.equal((await call("/todos")).body.open.length, 1);
    for (let round = 0; round < 5; round++) {
      const results = await Promise.all(completed.map(id => call(`/todos/${id}/reopen`, { method: "POST" })));
      const ok = results.filter(r => r.status === 200).length;
      assert.equal(ok, 1, `round ${round}: one slot, one reopen (${results.map(r => r.status).join(",")})`);
      assert.ok(results.every(r => r.status === 200 || r.status === 403));
      assert.equal((await call("/todos")).body.open.length, 2, "never past the cap");
      // Free the slot again for the next round.
      const back = results.findIndex(r => r.status === 200);
      await call(`/todos/${completed[back]}/complete`, { method: "POST" });
    }
    // A reopen beside an add, with one slot: only one gets it.
    const [re, ad] = await Promise.all([call(`/todos/${completed[0]}/reopen`, { method: "POST" }), call("/todos", { body: { text: "Synthetic: racing add" } })]);
    assert.equal([re.status, ad.status].filter(s => s === 200 || s === 201).length, 1, `${re.status} ${ad.status}`);
    assert.equal((await call("/todos")).body.open.length, 2);
  } finally { await capped.stop(); }
});
