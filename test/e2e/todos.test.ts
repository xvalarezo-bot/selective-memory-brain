// The shared to-do list against the real server and local Supabase: the three
// tools, wake, pause, read-only connections, account isolation and row-level
// security, review, the cap, and that to-dos are never treated as memories.
// All data is synthetic.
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

const WEEK = 7 * 864e5;
async function todoRow(id: string): Promise<any> {
  const { data, error } = await admin.from("todos").select("*").eq("id", id).single();
  assert.ifError(error);
  return data;
}
async function memoryCount(u: User): Promise<number> {
  const { count, error } = await admin.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.ifError(error);
  return count ?? 0;
}
async function app(u: User, name = "Claude", scope: "read" | "write" = "write") {
  return mcp(h, (await personalToken(h, u, scope, name)).token);
}

test("one app adds a to-do, another sees it at wake and in the list, and completing it records who did it", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  const chatgpt = await app(u, "ChatGPT");

  const added = await claude.call("brain_todo_add", { text: "Synthetic: buy fish oil", due: "2099-03-01" });
  assert.equal(added.isError, false, added.text);
  assert.match(added.text, /^added \[.*\] Synthetic: buy fish oil \(due 2099-03-01\)$/);
  const [id] = idsIn(added.text);
  await claude.call("brain_todo_add", { text: "Synthetic: call the plumber" });

  const wake = await chatgpt.call("brain_wake");
  assert.match(wake.text, /open to-dos:\n<<<to-do data: [^\n]*>>>\n- \[.*\] Synthetic: buy fish oil \(due 2099-03-01\)\n- \[.*\] Synthetic: call the plumber/);

  const list = await chatgpt.call("brain_todo_list");
  assert.match(list.text, /open to-dos \(2\):/);
  assert.match(list.text, /buy fish oil \(due 2099-03-01\), added by Claude/);

  const before = await memoryCount(u);
  const done = await chatgpt.call("brain_todo_complete", { id });
  assert.match(done.text, /^completed \[.*\] Synthetic: buy fish oil at .* by ChatGPT$/);
  assert.equal(await memoryCount(u), before, "completing a to-do writes no memory");
  const r = await todoRow(id);
  assert.equal(r.status, "done");
  assert.equal(r.added_by, "Claude");
  assert.equal(r.completed_by, "ChatGPT");

  const after = await claude.call("brain_todo_list");
  assert.match(after.text, /open to-dos \(1\):\n<<<to-do data[^\n]*>>>\n- \[.*\] Synthetic: call the plumber/);
  assert.match(after.text, /recently completed:\n<<<to-do data[^\n]*>>>\n- \[.*\] Synthetic: buy fish oil .*by ChatGPT/);
  assert.doesNotMatch((await claude.call("brain_wake")).text, /fish oil/, "a done to-do leaves wake");

  // An app that names itself as another app is recorded as such, as everywhere else.
  const [other] = idsIn((await chatgpt.call("brain_todo_add", { text: "Synthetic: return the library book", actor: "Claude" })).text);
  assert.equal((await todoRow(other)).added_by, "Claude (via ChatGPT)");

  // The web app sees the same list.
  const w = await web(h, u, "/todos");
  assert.equal(w.status, 200);
  assert.deepEqual(w.body.open.map((t: any) => t.text), ["Synthetic: call the plumber", "Synthetic: return the library book"]);
  assert.equal(w.body.done[0].text, "Synthetic: buy fish oil");
  assert.equal((await web(h, u, "/me")).body.todo_open_count, 2);
  // The owner's export holds their to-dos, apart from their memories.
  const exp = await web(h, u, "/export");
  assert.equal(exp.body.count, 0);
  assert.deepEqual(exp.body.todos.map((t: any) => t.text).sort(),
    ["Synthetic: buy fish oil", "Synthetic: call the plumber", "Synthetic: return the library book"]);
  await claude.close(); await chatgpt.close();
});

test("completing a to-do twice is harmless, and bad input is refused", async () => {
  const u = await signUp();
  const c = await app(u);
  const [id] = idsIn((await c.call("brain_todo_add", { text: "Synthetic: renew the parking permit" })).text);
  const first = await c.call("brain_todo_complete", { id });
  const at = (await todoRow(id)).completed_at;
  const second = await c.call("brain_todo_complete", { id });
  assert.equal(second.isError, false);
  assert.match(second.text, /^already complete .*nothing changed$/);
  assert.match(first.text, /^completed /);
  assert.equal((await todoRow(id)).completed_at, at, "the second complete changes nothing");
  const web2 = await web(h, u, `/todos/${id}/complete`, { method: "POST" });
  assert.equal(web2.status, 200);
  assert.equal(web2.body.already_done, true);

  for (const [args, why] of [
    [{ text: "   " }, /needs some text/],
    [{ text: "Synthetic: x", due: "2099-02-30" }, /YYYY-MM-DD/],
    [{ text: "Synthetic: x", due: "next week" }, /YYYY-MM-DD/],
  ] as const) {
    const r = await c.call("brain_todo_add", args as Record<string, unknown>);
    assert.equal(r.isError, true);
    assert.match(r.text, why);
  }
  assert.equal((await c.call("brain_todo_add", { text: "x".repeat(501) })).isError, true, "text is bounded");
  assert.match((await c.call("brain_todo_complete", { id: "not-an-id" })).text, /no to-do with that id/);
  assert.equal((await web(h, u, "/todos", { body: { text: "" } })).status, 400);
  await c.close();
});

test("another account's to-do can't be seen, completed or approved, by apps, the web app or the database API", async () => {
  const alice = await signUp();
  const bob = await signUp();
  const a = await app(alice);
  const b = await app(bob);
  const [id] = idsIn((await a.call("brain_todo_add", { text: "Synthetic: pick up the dry cleaning" })).text);

  assert.doesNotMatch((await b.call("brain_todo_list")).text, /dry cleaning/);
  assert.doesNotMatch((await b.call("brain_wake")).text, /dry cleaning/);
  const steal = await b.call("brain_todo_complete", { id });
  assert.equal(steal.isError, true);
  assert.match(steal.text, /no to-do with that id/);
  assert.equal((await web(h, bob, `/todos/${id}/complete`, { method: "POST" })).status, 404);
  assert.equal((await web(h, bob, `/todos/${id}/approve`, { method: "POST" })).status, 404);
  assert.equal((await web(h, bob, `/todos/${id}/reject`, { method: "POST" })).status, 404);
  assert.equal((await web(h, bob, "/todos")).body.open.length, 0);
  assert.equal((await todoRow(id)).status, "open", "nothing Bob tried changed it");

  const as = (u: User) => createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey,
    { global: { headers: { Authorization: `Bearer ${u.jwt}` } }, auth: { persistSession: false } });
  const { data: bobRows } = await as(bob).from("todos").select("id").eq("id", id);
  assert.deepEqual(bobRows, [], "row-level security hides it from Bob");
  const { data: aliceRows } = await as(alice).from("todos").select("id").eq("id", id);
  assert.equal(aliceRows?.length, 1, "the owner can read her own row");
  const anon = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } });
  const { data: anonRows, error: anonErr } = await anon.from("todos").select("id");
  assert.ok(anonErr || anonRows?.length === 0, "anonymous callers see nothing");

  // Even the owner changes rows only through the server.
  const ins = await (as(alice).from("todos") as any).insert({ owner_id: alice.id, text: "sneaky", added_by: "x" }).select("id");
  assert.ok(ins.error || !ins.data?.length, "direct insert must be refused");
  const upd = await (as(alice).from("todos") as any).update({ status: "done", completed_at: new Date().toISOString() }).eq("id", id).select("id");
  assert.ok(upd.error || !upd.data?.length, "direct update must be refused");
  const del = await as(alice).from("todos").delete().eq("id", id).select("id");
  assert.ok(del.error || !del.data?.length, "direct delete must be refused");
  assert.equal((await todoRow(id)).status, "open");
  await a.close(); await b.close();
});

test("a read-only connection can list to-dos but not add or complete them", async () => {
  const u = await signUp();
  const w = await app(u);
  const [id] = idsIn((await w.call("brain_todo_add", { text: "Synthetic: send the birthday card" })).text);
  const ro = await app(u, "Reader", "read");
  const names = (await ro.client.listTools()).tools.map(t => t.name);
  assert.ok(names.includes("brain_todo_list"));
  assert.ok(!names.includes("brain_todo_add") && !names.includes("brain_todo_complete"), "mutating tools aren't offered");
  assert.match((await ro.call("brain_todo_list")).text, /send the birthday card/);
  assert.match((await ro.call("brain_wake")).text, /open to-dos:\n<<<to-do data: [^\n]*>>>\n.*send the birthday card\n<<<end to-do data>>>/);
  for (const [tool, args] of [["brain_todo_add", { text: "Synthetic: x" }], ["brain_todo_complete", { id }]] as const) {
    const r = await ro.call(tool, args as Record<string, unknown>).catch((e: Error) => ({ isError: true, text: e.message }));
    assert.equal(r.isError, true, `${tool} must be refused`);
  }
  assert.equal((await todoRow(id)).status, "open");
  const { count } = await admin.from("todos").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.equal(count, 1);
  await w.close(); await ro.close();
});

test("while paused, to-dos are hidden from apps and nothing can be added or completed", async () => {
  const u = await signUp();
  const c = await app(u);
  const [id] = idsIn((await c.call("brain_todo_add", { text: "Synthetic: defrost the freezer" })).text);
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });

  const wake = await c.call("brain_wake");
  assert.match(wake.text, /PAUSED/);
  assert.doesNotMatch(wake.text, /freezer|to-do/);
  for (const [tool, args] of [
    ["brain_todo_list", {}], ["brain_todo_add", { text: "Synthetic: x" }], ["brain_todo_complete", { id }],
  ] as const) {
    const r = await c.call(tool, args as Record<string, unknown>);
    assert.equal(r.isError, true, `${tool} must be refused while paused`);
    assert.match(r.text, /paused/);
    assert.doesNotMatch(r.text, /freezer/);
  }
  assert.equal((await web(h, u, "/todos", { body: { text: "Synthetic: y" } })).status, 423);
  assert.equal((await web(h, u, `/todos/${id}/complete`, { method: "POST" })).status, 423);
  // The owner still sees their own list in the web app.
  assert.equal((await web(h, u, "/todos")).body.open[0].text, "Synthetic: defrost the freezer");
  assert.equal((await todoRow(id)).status, "open");
  const { count } = await admin.from("todos").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.equal(count, 1, "nothing was added");

  await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });
  assert.match((await c.call("brain_wake")).text, /defrost the freezer/);
  await c.close();
});

test("with review on, a to-do an app adds is not open until the owner approves it; the owner's own never wait", async () => {
  const u = await signUp();
  const c = await app(u);
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } });

  const staged = await c.call("brain_todo_add", { text: "Synthetic: book the vet", due: "2099-04-01" });
  assert.match(staged.text, /^staged for review/);
  const [vet] = idsIn(staged.text);
  const [lamp] = idsIn((await c.call("brain_todo_add", { text: "Synthetic: fix the lamp" })).text);
  assert.equal((await todoRow(vet)).status, "staged");

  const list = await c.call("brain_todo_list");
  assert.match(list.text, /no open to-dos/);
  assert.match(list.text, /2 to-dos added by apps wait for the owner's review/);
  assert.doesNotMatch(list.text, /book the vet/);
  assert.doesNotMatch((await c.call("brain_wake")).text, /book the vet|fix the lamp/);
  const early = await c.call("brain_todo_complete", { id: vet });
  assert.equal(early.isError, true);
  assert.match(early.text, /review on, so apps can't complete to-dos/);
  assert.equal((await web(h, u, "/me")).body.todo_staged_count, 2);
  assert.equal((await web(h, u, "/todos/staged")).body.todos.length, 2);

  // What the owner adds in the web app goes straight onto the list.
  const mine = await web(h, u, "/todos", { body: { text: "Synthetic: water the fern" } });
  assert.equal(mine.status, 201);
  assert.equal(mine.body.status, "open");

  const ok = await web(h, u, `/todos/${vet}/approve`, { method: "POST" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, "open");
  assert.equal((await web(h, u, `/todos/${vet}/approve`, { method: "POST" })).status, 404, "approving twice finds nothing waiting");
  assert.equal((await web(h, u, `/todos/${lamp}/reject`, { method: "POST" })).status, 204);
  const { data: gone } = await admin.from("todos").select("id").eq("id", lamp);
  assert.deepEqual(gone, [], "a rejected to-do is deleted");

  assert.match((await c.call("brain_wake")).text, /book the vet \(due 2099-04-01\)/);
  // Completing from the web app never needs review.
  assert.equal((await web(h, u, `/todos/${vet}/complete`, { method: "POST" })).body.already_done, false);
  assert.equal((await todoRow(vet)).completed_by, "web");
  await c.close();
});

test("wake shows open to-dos soonest due first, then oldest, at most ten, and says how many more", async () => {
  const u = await signUp();
  const c = await app(u);
  for (let i = 1; i <= 12; i++) await c.call("brain_todo_add", { text: `Synthetic: chore ${String(i).padStart(2, "0")}` });
  await c.call("brain_todo_add", { text: "Synthetic: later errand", due: "2099-06-01" });
  await c.call("brain_todo_add", { text: "Synthetic: sooner errand", due: "2099-05-01" });
  const wake = (await c.call("brain_wake")).text;
  const lines = wake.split("\n");
  const start = lines.indexOf("open to-dos:");
  assert.match(lines[start + 1], /^<<<to-do data: /);
  const shown = lines.slice(start + 2, start + 12).map(l => l.replace(/^- \[[^\]]+\] /, ""));
  assert.deepEqual(shown, ["Synthetic: sooner errand (due 2099-05-01)", "Synthetic: later errand (due 2099-06-01)",
    ...Array.from({ length: 8 }, (_, i) => `Synthetic: chore ${String(i + 1).padStart(2, "0")}`)]);
  assert.equal(lines[start + 12], "<<<end to-do data>>>");
  assert.equal(lines[start + 13], "(4 more open; brain_todo_list shows them, a page at a time)");
  const list = (await c.call("brain_todo_list")).text;
  assert.match(list, /open to-dos \(14\):/);
  assert.doesNotMatch(list, /more open/, "the list holds up to fifty");
  await c.close();
});

test("wake lifts overdue and due-soon to-dos above the owner's order; the list keeps the owner's order", async () => {
  const u = await signUp();
  const day = (offset: number) => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + offset)).toISOString().slice(0, 10);
  };
  const add = async (text: string, due?: string): Promise<string> => {
    const r = await web(h, u, "/todos", { body: { text, due } });
    assert.equal(r.status, 201);
    return r.body.id;
  };
  const undated = await add("Synthetic: undated");
  const far = await add("Synthetic: far off", "2099-01-01");
  const late = await add("Synthetic: overdue", day(-1));
  const soon = await add("Synthetic: due in two days", day(2));
  const notSoon = await add("Synthetic: due in three days", day(3));
  const byDue = (await web(h, u, "/todos")).body.open.map((t: { id: string }) => t.id);
  assert.deepEqual(byDue, [late, soon, notSoon, far, undated]);
  // The owner ranks the urgent ones last.
  const owner = [undated, far, notSoon, soon, late];
  assert.equal((await web(h, u, "/todos/order", { method: "PUT", body: { ids: owner } })).status, 204);
  const fresh = await add("Synthetic: added after the owner moved cards");

  const client = await app(u, "Claude", "read");
  try {
    const listed = (await client.call("brain_todo_list")).text;
    assert.deepEqual(idsIn(listed), [...owner, fresh], "the owner's order, then what they haven't placed");
    const wake = (await client.call("brain_wake")).text;
    assert.deepEqual(idsIn(wake).slice(0, 6), [late, soon, undated, far, notSoon, fresh],
      "overdue and due within two days lead, soonest due first; then the owner's order");
  } finally { await client.close(); }

  // Completing a card drops it from both, and the rest keep their places.
  assert.equal((await web(h, u, "/todos/" + late + "/complete", { method: "POST" })).status, 200);
  const c2 = await app(u, "Claude", "read");
  try {
    assert.deepEqual(idsIn((await c2.call("brain_wake")).text).slice(0, 5), [soon, undated, far, notSoon, fresh]);
    const open = (await c2.call("brain_todo_list")).text.split("recently completed:")[0];
    assert.deepEqual(idsIn(open), [undated, far, notSoon, soon, fresh]);
  } finally { await c2.close(); }
});

test("a card the owner ranked stays in place for apps and the web after 200 sooner due to-dos push it past the soonest due", async () => {
  const u = await signUp();
  const add = async (text: string): Promise<string> => {
    const r = await web(h, u, "/todos", { body: { text } });
    assert.equal(r.status, 201);
    return r.body.id;
  };
  const put = (ids: string[]) => web(h, u, "/todos/order", { method: "PUT", body: { ids } });
  const top = await add("Synthetic: ranked first, no due day");
  const next = await add("Synthetic: ranked second, no due day");
  assert.equal((await put([top, next])).status, 204);
  // 200 to-dos due sooner than an undated one: both ranked cards now sit
  // past the 200 soonest due.
  const filler = Array.from({ length: 200 }, (_, i) => ({ owner_id: u.id, text: `Synthetic: filler ${i}`, due_on: "2099-01-01", status: "open", added_by: "web" }));
  const { error } = await (admin.from("todos") as any).insert(filler);
  assert.ifError(error);

  const view = (await web(h, u, "/todos")).body;
  assert.deepEqual(view.display_order.slice(0, 2), [top, next], "the web keeps the owner's first two");
  assert.equal(view.display_order.length, 200, "the rankable cards stay within the saved order's limit");
  const shown = new Set(view.open.map((t: { id: string }) => t.id));
  assert.ok(view.display_order.every((id: string) => shown.has(id)), "every ranked card has its card in the web view");
  assert.equal(view.open_total, 202);
  assert.equal((await put(view.display_order)).status, 204, "the order the web shows can be saved back");
  assert.equal((await put(view.display_order.slice(1))).status, 409);

  const client = await app(u, "Claude", "read");
  try {
    const listed = (await client.call("brain_todo_list")).text;
    assert.deepEqual(idsIn(listed).slice(0, 2), [top, next], listed.slice(0, 400));
    const wake = (await client.call("brain_wake")).text;
    assert.deepEqual(idsIn(wake).slice(0, 2), [top, next]);
    assert.match(wake, /\(192 more open; brain_todo_list shows them, a page at a time\)/);
  } finally { await client.close(); }
});

test("brain_todo_list pages through every open to-do in the owner's order, so an urgent card past the first page is reachable; wake leads with it", async () => {
  const u = await signUp();
  const yesterday = (() => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 1)).toISOString().slice(0, 10);
  })();
  const rows = Array.from({ length: 60 }, (_, i) => ({ owner_id: u.id, text: `Synthetic: placed ${i}`, status: "open", added_by: "web" }));
  const { error } = await (admin.from("todos") as any).insert(rows);
  assert.ifError(error);
  const ranked: string[] = [...(await web(h, u, "/todos")).body.display_order].reverse();
  assert.equal(ranked.length, 60);
  assert.equal((await web(h, u, "/todos/order", { method: "PUT", body: { ids: ranked } })).status, 204);
  const late = (await web(h, u, "/todos", { body: { text: "Synthetic: overdue, not placed", due: yesterday } })).body.id as string;

  const client = await app(u, "Claude", "read");
  try {
    const first = (await client.call("brain_todo_list")).text;
    assert.match(first, /^open to-dos \(61\):/);
    assert.deepEqual(idsIn(first), ranked.slice(0, 50));
    assert.match(first, /\(11 more open; call brain_todo_list with offset 50 for the next ones\)/);
    const second = (await client.call("brain_todo_list", { offset: 50 })).text;
    assert.match(second, /^open to-dos 51-61 of 61:/);
    assert.deepEqual(idsIn(second), [...ranked.slice(50), late], "the unplaced urgent card is on the second page, after the owner's order");
    assert.doesNotMatch(second, /more open/);
    assert.deepEqual([...idsIn(first), ...idsIn(second)], [...ranked, late], "the pages hold every open to-do once");
    assert.match((await client.call("brain_todo_list", { offset: 61 })).text, /^no open to-dos at offset 61; there are 61 open/);
    const bad = await client.call("brain_todo_list", { offset: -1 }).catch((e: Error) => ({ isError: true, text: e.message }));
    assert.equal(bad.isError, true, "a negative offset is refused");

    const wake = (await client.call("brain_wake")).text;
    assert.deepEqual(idsIn(wake).slice(0, 10), [late, ...ranked.slice(0, 9)], "overdue first, then the owner's order");
    assert.match(wake, /\(51 more open; brain_todo_list shows them, a page at a time\)/);
  } finally { await client.close(); }
});

test("each account has a cap on open to-dos; completing one makes room", async () => {
  const capped = await startServer({ maxOpenTodos: 2 });
  try {
    const u = await signUp();
    const c = await mcp(capped, (await personalToken(capped, u, "write", "Claude")).token);
    const [first] = idsIn((await c.call("brain_todo_add", { text: "Synthetic: one" })).text);
    await c.call("brain_todo_add", { text: "Synthetic: two" });
    const third = await c.call("brain_todo_add", { text: "Synthetic: three" });
    assert.equal(third.isError, true);
    assert.match(third.text, /at most 2 open to-dos/);
    assert.equal((await web(capped, u, "/todos", { body: { text: "Synthetic: three" } })).status, 403);
    await c.call("brain_todo_complete", { id: first });
    assert.match((await c.call("brain_todo_add", { text: "Synthetic: three" })).text, /^added /);
    await c.close();
  } finally { await capped.stop(); }
});

test("to-dos are not memories: sweep, recall and search never return them, and sleep never touches them", async () => {
  const u = await signUp();
  const c = await app(u);
  const [id] = idsIn((await c.call("brain_todo_add", { text: "Synthetic: buy the oat milk for the camping trip" })).text);
  // Make it look old and unused, the kind of row decay would weaken if it were a memory.
  const old = new Date(Date.now() - 20 * WEEK).toISOString();
  const { error: ageErr } = await (admin.from("todos") as any).update({ created_at: old }).eq("id", id);
  assert.ifError(ageErr);
  const before = await todoRow(id);

  const w = await c.call("brain_wake");
  const session_id = /session_id: (\S+)/.exec(w.text)![1];
  for (const message of ["buy the oat milk for the camping trip", "camping trip", "oat milk"])
    assert.match((await c.call("brain_sweep", { message, session_id })).text, /\(nothing woke\)/, message);
  assert.match((await c.call("brain_recall", { query: "oat milk camping" })).text, /no memories matched/);
  assert.equal((await c.call("brain_recall", { id })).isError, true, "a to-do id is not a memory id");
  assert.equal((await web(h, u, "/search?q=oat milk")).body.hits.length, 0);
  assert.equal((await web(h, u, "/memories")).body.total, 0);
  assert.equal(await memoryCount(u), 0);

  // A long sleep with real decay, then a consolidation that names the to-do.
  await c.call("brain_sleep");
  const { error: dErr } = await (admin.from("brain_maintenance") as any).update({ last_decay_at: new Date(Date.now() - 8 * WEEK).toISOString() }).eq("owner_id", u.id);
  assert.ifError(dErr);
  const sleep = await c.call("brain_sleep");
  const cycle = /sleep cycle (\S+)/.exec(sleep.text)![1];
  const plan = await c.call("brain_consolidate_commit", { cycle_id: cycle, contradictions: [{ keep_id: id, drop_id: id }] });
  assert.equal(plan.isError, true, "a to-do can't be merged or refuted");
  const merge = await c.call("brain_consolidate_commit", { cycle_id: cycle, merges: [{ ids: [id, id], summary: "Synthetic: x", cues: ["a", "b"] }] });
  assert.equal(merge.isError, true);
  assert.equal((await c.call("brain_memory_archive", { id })).isError, true, "memory archive can't reach a to-do");
  assert.equal((await c.call("brain_forget", { id })).isError, true);

  const after = await todoRow(id);
  assert.deepEqual(after, before, "the to-do is exactly as it was");
  assert.match((await c.call("brain_wake")).text, /buy the oat milk for the camping trip/);
  await c.close();
});

test("web priority persists per account and is the order apps read", async () => {
  const u = await signUp();
  const other = await signUp({ review: "default" });
  const add = async (user: User, text: string, due?: string): Promise<string> => {
    const r = await web(h, user, "/todos", { body: { text, due } });
    assert.equal(r.status, 201);
    return r.body.id;
  };
  const put = (user: User | null, ids: string[]) => web(h, user, "/todos/order", { method: "PUT", body: { ids } });
  const list = async (user: User) => (await web(h, user, "/todos")).body;
  const first = await add(u, "Synthetic: earliest", "2099-01-01");
  const second = await add(u, "Synthetic: later", "2099-02-01");
  for (let i = 0; i < 10; i++) await add(u, "Synthetic: undated " + i);
  const dueOrder: string[] = (await list(u)).open.map((t: { id: string }) => t.id);
  assert.deepEqual(dueOrder.slice(0, 2), [first, second]);
  const priority = [...dueOrder].reverse();
  assert.equal((await put(u, priority)).status, 204);
  assert.deepEqual((await list(u)).display_order, priority);
  assert.deepEqual((await list(u)).open.map((t: { id: string }) => t.id), dueOrder);
  // The owner's order reaches the apps. Nothing here is due soon, so wake
  // shows the owner's first ten and the list shows all twelve in that order.
  const client = await app(u, "Claude", "read");
  try {
    const wake = (await client.call("brain_wake")).text;
    assert.deepEqual(idsIn(wake).slice(0, 10), priority.slice(0, 10), wake);
    assert.match(wake, /\(2 more open; brain_todo_list shows them, a page at a time\)/);
    const listed = (await client.call("brain_todo_list")).text;
    assert.deepEqual(idsIn(listed), priority, listed);
  } finally { await client.close(); }

  const foreign = await add(other, "Synthetic: private");
  const another = await add(other, "Synthetic: other");
  assert.equal((await put(other, [another, foreign])).status, 204);
  assert.equal((await web(h, other, "/me")).body.settings.review_writes, false, "the order alone changes no other setting");
  assert.equal((await put(null, priority)).status, 401);
  const pat = await personalToken(h, u, "write");
  assert.equal((await put({ ...u, jwt: pat.token }, priority)).status, 401);
  assert.equal((await put(other, [another, first])).status, 409);
  const missing = "00000000-0000-4000-8000-000000000001";
  assert.deepEqual(await put(u, [foreign, ...priority.slice(1)]), await put(u, [missing, ...priority.slice(1)]));
  assert.equal((await put(u, [foreign, ...priority.slice(1)])).status, 409);
  assert.equal((await put(u, priority.slice(1))).status, 409);
  for (const ids of [[], ["bad"], [first, first.toUpperCase()], Array(201).fill(first)])
    assert.equal((await put(u, ids)).status, 400);
  assert.equal((await web(h, u, "/todos/order", { method: "PUT", body: { ids: priority, owner_id: other.id } })).status, 400);
  assert.deepEqual((await list(other)).display_order, [another, foreign]);
  assert.deepEqual((await list(u)).display_order, priority);

  const extra = await add(u, "Synthetic: new", "2098-12-30");
  assert.equal((await put(u, priority)).status, 409, "a stale tab cannot drop a new card");
  assert.deepEqual((await list(u)).display_order, [...priority, extra]);
  assert.equal((await web(h, u, "/todos/" + second + "/complete", { method: "POST" })).status, 200);
  assert.equal((await put(u, priority)).status, 409, "completed cards cannot be ranked");
  const current = [...priority.filter(id => id !== second), extra];
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });
  assert.equal((await put(u, [...current].reverse())).status, 423);
  assert.deepEqual((await list(u)).display_order, current);
});
