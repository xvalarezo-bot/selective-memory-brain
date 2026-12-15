// Project whiteboards against the real server and local Supabase: the five
// tools across two apps, wake, pause, read-only connections, account
// isolation and row-level security, review, the cap, closing into one summary
// memory, and that boards are never treated as memories. All data is synthetic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { Brain, BrainError } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { Projects } from "../../src/projects.js";

let h: Harness;
let admin: ReturnType<typeof createClient>;
before(async () => {
  h = await startServer();
  admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
});
after(async () => { await h.stop(); });

const WEEK = 7 * 864e5;
async function projectRow(id: string): Promise<any> {
  const { data, error } = await admin.from("projects").select("*").eq("id", id).single();
  assert.ifError(error);
  return data;
}
async function logRows(id: string): Promise<any[]> {
  const { data, error } = await admin.from("project_log").select("*").eq("project_id", id).order("created_at");
  assert.ifError(error);
  return data ?? [];
}
async function memoryCount(u: User): Promise<number> {
  const { count, error } = await admin.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.ifError(error);
  return count ?? 0;
}
async function app(u: User, name = "Claude", scope: "read" | "write" = "write") {
  return mcp(h, (await personalToken(h, u, scope, name)).token);
}
async function open(c: Awaited<ReturnType<typeof app>>, title: string, goal = "Synthetic: a finished result") {
  const r = await c.call("brain_project_open", { title, goal });
  assert.equal(r.isError, false, r.text);
  return idsIn(r.text)[0];
}

test("one app opens and works a project, another reads the board at wake and carries on, and closing saves one summary memory", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  const chatgpt = await app(u, "ChatGPT");

  const opened = await claude.call("brain_project_open", { title: "Synthetic: garden shed", goal: "Synthetic: a dry shed for the tools" });
  assert.match(opened.text, /^opened project \[.*\] Synthetic: garden shed/);
  const [id] = idsIn(opened.text);
  for (const text of ["Synthetic: pour the base", "Synthetic: raise the walls", "Synthetic: fit the roof"])
    assert.match((await claude.call("brain_project_update", { id, change: "add_step", text })).text, /added step/);
  await claude.call("brain_project_update", { id, change: "step_done", step: 1 });
  await claude.call("brain_project_update", { id, change: "next_step", text: "Synthetic: buy the timber" });
  await claude.call("brain_project_update", { id, change: "add_blocker", text: "Synthetic: waiting for dry weather" });
  await claude.call("brain_project_update", { id, change: "decision", text: "Synthetic: use a felt roof" });
  await claude.call("brain_project_update", { id, change: "note", text: "Synthetic: the base has set" });

  // A second app switches in: wake says what is in flight, the board says where it stands.
  const wake = await chatgpt.call("brain_wake");
  assert.match(wake.text, /active projects \(read one with brain_project_read before carrying on\):\n<<<project data: [^\n]*>>>\n- \[.*\] Synthetic: garden shed \| next: Synthetic: buy the timber/);
  const board = (await chatgpt.call("brain_project_read", { id })).text;
  const snapshotEnd = board.indexOf("log (newest last");
  assert.ok(snapshotEnd > 0, board);
  const snapshot = board.slice(0, snapshotEnd);
  assert.match(snapshot, /goal:\n\| Synthetic: a dry shed for the tools/);
  assert.match(snapshot, /next step: Synthetic: buy the timber/);
  assert.match(snapshot, /steps \(1 of 3 done\):\n1\. \[x\] Synthetic: pour the base \(done by Claude\)\n2\. \[ \] Synthetic: raise the walls\n3\. \[ \] Synthetic: fit the roof/);
  assert.match(snapshot, /b1\. Synthetic: waiting for dry weather \(Claude\)/);
  assert.match(snapshot, /- \(Claude, [^\n]*\):\n\| Synthetic: use a felt roof/);
  assert.match(board.slice(snapshotEnd), /Claude: opened "Synthetic: garden shed"[\s\S]*Claude: note:\n\| Synthetic: the base has set/, "the log follows the snapshot");

  await chatgpt.call("brain_project_update", { id, change: "clear_blocker", blocker: 1 });
  await chatgpt.call("brain_project_update", { id, change: "step_done", step: 2 });
  const upd = await chatgpt.call("brain_project_update", { id, change: "next_step", text: "Synthetic: fit the roof felt" });
  assert.match(upd.text, /next: Synthetic: fit the roof felt \| on step 3: Synthetic: fit the roof/);
  const row = await projectRow(id);
  assert.equal(row.opened_by, "Claude");
  assert.deepEqual(row.steps.map((s: any) => [s.n, s.done, s.done_by]), [[1, true, "Claude"], [2, true, "ChatGPT"], [3, false, null]]);
  assert.deepEqual(row.blockers, []);
  const log = await logRows(id);
  assert.deepEqual(log.map(e => [e.actor, e.kind]), [
    ["Claude", "opened"], ["Claude", "add_step"], ["Claude", "add_step"], ["Claude", "add_step"], ["Claude", "step_done"],
    ["Claude", "next_step"], ["Claude", "add_blocker"], ["Claude", "decision"], ["Claude", "note"],
    ["ChatGPT", "clear_blocker"], ["ChatGPT", "step_done"], ["ChatGPT", "next_step"],
  ]);
  assert.ok(log.every(e => e.status === "applied" && e.applied_at));
  assert.match((await claude.call("brain_project_read", { id })).text, /ChatGPT: marked step 2 done/, "the first app sees what the second did");

  // Nothing about a live board is a memory.
  assert.equal(await memoryCount(u), 0);

  const closed = await chatgpt.call("brain_project_close", { id, outcome: "Synthetic: the shed is built and dry\nTimber came late.", cues: ["garden shed build", "felt roof"] });
  assert.equal(closed.isError, false, closed.text);
  assert.match(closed.text, /^closed \[.*\] Synthetic: garden shed\. Outcome saved as memory \[.*\]\. The board and its log were cleared\.$/);
  assert.equal(await memoryCount(u), 1, "closing saves exactly one memory");
  const done = await projectRow(id);
  assert.equal(done.status, "closed");
  assert.equal(done.closed_by, "ChatGPT");
  assert.equal(done.goal, null);
  assert.deepEqual([done.steps, done.blockers, done.decisions, done.next_step], [[], [], [], null]);
  assert.deepEqual(await logRows(id), [], "the log is cleared");
  const { data: mem } = await admin.from("memories").select("id, summary, body, actor").eq("id", done.outcome_memory_id).single();
  assert.equal((mem as any).summary, 'Project "Synthetic: garden shed" closed: Synthetic: the shed is built and dry');
  assert.match((mem as any).body, /felt roof/);
  assert.equal((mem as any).actor, "ChatGPT");

  // The closed project stays listed with its outcome memory, and its board does not come back.
  const list = (await claude.call("brain_project_list")).text;
  assert.match(list, /no active projects/);
  assert.match(list, new RegExp(`recently closed:\\n<<<project data[^\\n]*>>>\\n- \\[${id}\\] Synthetic: garden shed, closed .* by ChatGPT; outcome saved as memory \\[${done.outcome_memory_id}\\]`));
  const reread = (await claude.call("brain_project_read", { id })).text;
  assert.match(reread, /Its board and log were cleared when it closed/);
  assert.doesNotMatch(reread, /timber|felt roof|dry weather/);
  assert.doesNotMatch((await claude.call("brain_wake")).text, /garden shed/, "a closed project leaves wake");
  const late = await claude.call("brain_project_update", { id, change: "note", text: "Synthetic: one more thing" });
  assert.equal(late.isError, true);
  assert.match(late.text, /that project is closed/);

  // Only the closing summary wakes, by its cues.
  assert.match((await claude.call("brain_sweep", { message: "how did the garden shed build go?" })).text, /garden shed/);
  await claude.close(); await chatgpt.close();
});

test("closing twice is harmless, and bad input is refused", async () => {
  const u = await signUp();
  const c = await app(u);
  const id = await open(c, "Synthetic: repaint the hallway");
  const first = await c.call("brain_project_close", { id, outcome: "Synthetic: painted", cues: ["hallway paint"] });
  assert.match(first.text, /^closed /);
  const at = (await projectRow(id)).closed_at;
  const second = await c.call("brain_project_close", { id, outcome: "Synthetic: again", cues: ["hallway again"] });
  assert.equal(second.isError, false);
  assert.match(second.text, /^already closed .*nothing changed\. Outcome saved as memory/);
  assert.equal((await projectRow(id)).closed_at, at);
  assert.equal(await memoryCount(u), 1, "the second close saves nothing");
  const viaWeb = await web(h, u, `/projects/${id}/close`, { method: "POST", body: { outcome: "Synthetic: x", cues: ["x"] } });
  assert.equal(viaWeb.status, 200);
  assert.equal(viaWeb.body.already_closed, true);
  assert.equal(await memoryCount(u), 1);

  const live = await open(c, "Synthetic: tidy the shed");
  for (const [tool, args, why] of [
    ["brain_project_open", { title: "x".repeat(121), goal: "Synthetic: x" }, /title|120/],
    ["brain_project_open", { title: "Synthetic: x", goal: "x".repeat(1001) }, /goal|1000/],
    ["brain_project_update", { id: live, change: "add_step" }, /required/],
    ["brain_project_update", { id: live, change: "add_step", text: "x".repeat(301) }, /at most 300/],
    ["brain_project_update", { id: live, change: "step_done", step: 4 }, /no step 4/],
    ["brain_project_update", { id: live, change: "clear_blocker", blocker: 9 }, /no blocker 9/],
    ["brain_project_update", { id: live, change: "step_done" }, /whole number/],
    ["brain_project_update", { id: "not-an-id", change: "note", text: "Synthetic: x" }, /no project with that id/],
    ["brain_project_close", { id: live, outcome: "x".repeat(2001), cues: ["a"] }, /outcome|2000/],
    ["brain_project_read", { id: "not-an-id" }, /no project with that id/],
  ] as const) {
    const r = await c.call(tool, args as Record<string, unknown>).catch((e: Error) => ({ isError: true, text: e.message }));
    assert.equal(r.isError, true, `${tool} ${JSON.stringify(args).slice(0, 80)}`);
    assert.match(r.text, why);
  }
  assert.deepEqual((await projectRow(live)).steps, [], "nothing bad landed");
  // A step is done once; marking it again changes nothing and logs nothing.
  await c.call("brain_project_update", { id: live, change: "add_step", text: "Synthetic: sweep the floor" });
  await c.call("brain_project_update", { id: live, change: "step_done", step: 1 });
  const again = await c.call("brain_project_update", { id: live, change: "step_done", step: 1 });
  assert.equal(again.isError, false);
  assert.match(again.text, /^nothing changed .*that step is already done/);
  assert.equal((await logRows(live)).filter(e => e.kind === "step_done").length, 1);
  assert.equal((await web(h, u, "/projects", { body: { title: "" } })).status, 400);
  await c.close();
});

test("several projects stay active at once, each with its own board", async () => {
  const u = await signUp();
  const c = await app(u);
  const a = await open(c, "Synthetic: plan the bike tour");
  const b = await open(c, "Synthetic: sort the attic");
  const d = await open(c, "Synthetic: learn the ukulele chords");
  await c.call("brain_project_update", { id: a, change: "next_step", text: "Synthetic: book the ferry" });
  await c.call("brain_project_update", { id: b, change: "add_step", text: "Synthetic: empty the boxes" });
  await c.call("brain_project_update", { id: d, change: "add_blocker", text: "Synthetic: the ukulele needs strings" });

  const list = (await c.call("brain_project_list")).text;
  assert.match(list, /active projects \(3\):/);
  assert.match(list, /Synthetic: plan the bike tour \| next: Synthetic: book the ferry \| no steps yet/);
  assert.match(list, /Synthetic: sort the attic \| next: \(not set\) \| on step 1: Synthetic: empty the boxes/);
  assert.match(list, /Synthetic: learn the ukulele chords \| next: \(not set\) \| no steps yet \| 1 blocker/);
  const wake = (await c.call("brain_wake")).text;
  for (const title of ["bike tour", "sort the attic", "ukulele chords"]) assert.match(wake, new RegExp(title));
  assert.deepEqual((await projectRow(a)).steps, []);
  assert.deepEqual((await projectRow(b)).blockers, []);

  await c.call("brain_project_close", { id: b, outcome: "Synthetic: attic sorted", cues: ["attic sort"] });
  const after = (await c.call("brain_project_list")).text;
  assert.match(after, /active projects \(2\):/);
  assert.match(after, /recently closed:\n<<<project data[^\n]*>>>\n.*sort the attic/);
  assert.equal((await projectRow(a)).next_step, "Synthetic: book the ferry", "closing one leaves the others alone");
  const w = await web(h, u, "/projects");
  assert.equal(w.body.active.length, 2);
  assert.equal((await web(h, u, "/me")).body.project_active_count, 2);
  await c.close();
});

test("wake lists at most ten active projects, newest change first, and says how many more", async () => {
  const u = await signUp();
  const c = await app(u);
  const ids: string[] = [];
  for (let i = 1; i <= 12; i++) ids.push(await open(c, `Synthetic: project ${String(i).padStart(2, "0")}`));
  await c.call("brain_project_update", { id: ids[0], change: "next_step", text: "Synthetic: start here" });
  const lines = (await c.call("brain_wake")).text.split("\n");
  const start = lines.findIndex(l => l.startsWith("active projects"));
  assert.match(lines[start + 1], /^<<<project data: /);
  assert.match(lines[start + 2], /Synthetic: project 01 \| next: Synthetic: start here/, "the most recently changed comes first");
  assert.equal(lines.slice(start + 1).filter(l => l.startsWith("- [")).length, 10);
  assert.equal(lines[start + 12], "<<<end project data>>>");
  assert.equal(lines[start + 13], "(2 more active; brain_project_list shows them)");
  await c.close();
});

test("each account has a cap on active projects; closing one makes room", async () => {
  const capped = await startServer({ maxActiveProjects: 2 });
  try {
    const u = await signUp();
    const c = await mcp(capped, (await personalToken(capped, u, "write", "Claude")).token);
    const [first] = idsIn((await c.call("brain_project_open", { title: "Synthetic: one", goal: "Synthetic: x" })).text);
    await c.call("brain_project_open", { title: "Synthetic: two", goal: "Synthetic: x" });
    const third = await c.call("brain_project_open", { title: "Synthetic: three", goal: "Synthetic: x" });
    assert.equal(third.isError, true);
    assert.match(third.text, /at most 2 active projects/);
    assert.equal((await web(capped, u, "/projects", { body: { title: "Synthetic: three", goal: "Synthetic: x" } })).status, 403);
    await c.call("brain_project_close", { id: first, outcome: "Synthetic: done", cues: ["first one"] });
    assert.match((await c.call("brain_project_open", { title: "Synthetic: three", goal: "Synthetic: x" })).text, /^opened /);
    await c.close();
  } finally { await capped.stop(); }
});

test("another account's project can't be seen, changed, closed or approved, by apps, the web app or the database API", async () => {
  const alice = await signUp();
  const bob = await signUp();
  const a = await app(alice);
  const b = await app(bob);
  const id = await open(a, "Synthetic: fix the gate latch");
  await a.call("brain_project_update", { id, change: "add_step", text: "Synthetic: buy a latch" });

  assert.doesNotMatch((await b.call("brain_project_list")).text, /gate latch/);
  assert.doesNotMatch((await b.call("brain_wake")).text, /gate latch/);
  for (const [tool, args] of [
    ["brain_project_read", { id }],
    ["brain_project_update", { id, change: "step_done", step: 1 }],
    ["brain_project_close", { id, outcome: "Synthetic: stolen", cues: ["x"] }],
  ] as const) {
    const r = await b.call(tool, args as Record<string, unknown>);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /no project with that id/);
    assert.doesNotMatch(r.text, /gate latch/);
  }
  assert.equal((await web(h, bob, `/projects/${id}`)).status, 404);
  assert.equal((await web(h, bob, `/projects/${id}/update`, { body: { kind: "note", text: "Synthetic: x" } })).status, 404);
  assert.equal((await web(h, bob, `/projects/${id}/close`, { body: { outcome: "Synthetic: x", cues: ["x"] } })).status, 404);
  assert.equal((await web(h, bob, `/projects/${id}/approve`, { method: "POST" })).status, 404);
  assert.equal((await web(h, bob, `/projects/${id}/reject`, { method: "POST" })).status, 404);
  const [logId] = (await logRows(id)).map(e => e.id);
  assert.equal((await web(h, bob, `/projects/changes/${logId}/approve`, { method: "POST" })).status, 404);
  assert.equal((await web(h, bob, `/projects/changes/${logId}/reject`, { method: "POST" })).status, 404);
  assert.equal((await web(h, bob, "/projects")).body.active.length, 0);
  const row = await projectRow(id);
  assert.equal(row.status, "active");
  assert.equal(row.steps[0].done, false, "nothing Bob tried changed it");
  assert.equal(await memoryCount(bob), 0);

  const as = (u: User) => createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey,
    { global: { headers: { Authorization: `Bearer ${u.jwt}` } }, auth: { persistSession: false } });
  for (const table of ["projects", "project_log"]) {
    const col = table === "projects" ? "id" : "project_id";
    const { data: bobRows } = await as(bob).from(table).select("id").eq(col, id);
    assert.deepEqual(bobRows, [], `row-level security hides ${table} from Bob`);
    const { data: aliceRows } = await as(alice).from(table).select("id").eq(col, id);
    assert.ok((aliceRows?.length ?? 0) >= 1, `the owner can read her own ${table}`);
    const anon = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } });
    const { data: anonRows, error: anonErr } = await anon.from(table).select("id");
    assert.ok(anonErr || anonRows?.length === 0, `anonymous callers see no ${table}`);
  }
  // Even the owner changes rows only through the server.
  const ins = await (as(alice).from("projects") as any).insert({ owner_id: alice.id, title: "sneaky", opened_by: "x" }).select("id");
  assert.ok(ins.error || !ins.data?.length, "direct insert must be refused");
  const upd = await (as(alice).from("projects") as any).update({ next_step: "sneaky" }).eq("id", id).select("id");
  assert.ok(upd.error || !upd.data?.length, "direct update must be refused");
  const del = await as(alice).from("projects").delete().eq("id", id).select("id");
  assert.ok(del.error || !del.data?.length, "direct delete must be refused");
  const logIns = await (as(alice).from("project_log") as any).insert({ project_id: id, owner_id: alice.id, actor: "x", kind: "note", text: "sneaky" }).select("id");
  assert.ok(logIns.error || !logIns.data?.length, "direct log insert must be refused");
  assert.equal((await projectRow(id)).next_step, null);
  assert.equal((await logRows(id)).length, 2);
  await a.close(); await b.close();
});

test("a read-only connection can list and read boards but not open, change or close them", async () => {
  const u = await signUp();
  const w = await app(u);
  const id = await open(w, "Synthetic: build a bird box");
  await w.call("brain_project_update", { id, change: "next_step", text: "Synthetic: cut the panels" });
  const ro = await app(u, "Reader", "read");
  const names = (await ro.client.listTools()).tools.map(t => t.name);
  assert.ok(names.includes("brain_project_list") && names.includes("brain_project_read"));
  for (const n of ["brain_project_open", "brain_project_update", "brain_project_close"]) assert.ok(!names.includes(n), `${n} isn't offered`);
  assert.match((await ro.call("brain_project_list")).text, /bird box \| next: Synthetic: cut the panels/);
  assert.match((await ro.call("brain_project_read", { id })).text, /next step: Synthetic: cut the panels/);
  assert.match((await ro.call("brain_wake")).text, /active projects .*\n<<<project data: [^\n]*>>>\n.*bird box.*\n<<<end project data>>>/);
  for (const [tool, args] of [
    ["brain_project_open", { title: "Synthetic: x", goal: "Synthetic: x" }],
    ["brain_project_update", { id, change: "note", text: "Synthetic: x" }],
    ["brain_project_close", { id, outcome: "Synthetic: x", cues: ["x"] }],
  ] as const) {
    const r = await ro.call(tool, args as Record<string, unknown>).catch((e: Error) => ({ isError: true, text: e.message }));
    assert.equal(r.isError, true, `${tool} must be refused`);
  }
  assert.equal((await projectRow(id)).status, "active");
  assert.equal((await logRows(id)).length, 2);
  assert.equal(await memoryCount(u), 0);
  await w.close(); await ro.close();
});

test("while paused, projects are hidden from apps and nothing can be opened, changed or closed", async () => {
  const u = await signUp();
  const c = await app(u);
  const id = await open(c, "Synthetic: service the boiler");
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });

  const wake = await c.call("brain_wake");
  assert.match(wake.text, /PAUSED/);
  assert.doesNotMatch(wake.text, /boiler|active projects/);
  for (const [tool, args] of [
    ["brain_project_list", {}], ["brain_project_read", { id }],
    ["brain_project_open", { title: "Synthetic: x", goal: "Synthetic: x" }],
    ["brain_project_update", { id, change: "note", text: "Synthetic: x" }],
    ["brain_project_close", { id, outcome: "Synthetic: x", cues: ["x"] }],
  ] as const) {
    const r = await c.call(tool, args as Record<string, unknown>);
    assert.equal(r.isError, true, `${tool} must be refused while paused`);
    assert.match(r.text, /paused/);
    assert.doesNotMatch(r.text, /boiler/);
  }
  assert.equal((await web(h, u, "/projects", { body: { title: "Synthetic: y", goal: "Synthetic: y" } })).status, 423);
  assert.equal((await web(h, u, `/projects/${id}/update`, { body: { kind: "note", text: "Synthetic: y" } })).status, 423);
  assert.equal((await web(h, u, `/projects/${id}/close`, { body: { outcome: "Synthetic: y", cues: ["y"] } })).status, 423);
  // The owner still sees their own boards in the web app.
  assert.equal((await web(h, u, "/projects")).body.active[0].title, "Synthetic: service the boiler");
  assert.equal((await web(h, u, `/projects/${id}`)).body.project.title, "Synthetic: service the boiler");
  assert.equal((await projectRow(id)).status, "active");
  assert.equal((await logRows(id)).length, 1);
  assert.equal(await memoryCount(u), 0);

  await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });
  assert.match((await c.call("brain_wake")).text, /service the boiler/);
  await c.close();
});

test("with review on, what apps open or change waits for the owner, apps can't close, and the owner's own changes never wait", async () => {
  const u = await signUp();
  const c = await app(u);
  const live = await open(c, "Synthetic: plan the reunion");
  await c.call("brain_project_update", { id: live, change: "add_step", text: "Synthetic: pick a date" });
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } });

  // A project an app opens is not on the board until approved.
  const staged = await c.call("brain_project_open", { title: "Synthetic: fix the fence", goal: "Synthetic: a fence that stands" });
  assert.match(staged.text, /^staged for review/);
  const [fence] = idsIn(staged.text);
  assert.equal((await projectRow(fence)).status, "staged");
  const list = (await c.call("brain_project_list")).text;
  assert.doesNotMatch(list, /fix the fence/);
  assert.match(list, /1 project opened by apps waits for the owner's review/);
  assert.doesNotMatch((await c.call("brain_wake")).text, /fix the fence/);
  assert.match((await c.call("brain_project_read", { id: fence })).text, /no project with that id/);
  assert.match((await c.call("brain_project_update", { id: fence, change: "note", text: "Synthetic: x" })).text, /waits for the owner's review/);

  // A change an app makes waits too; the board stays as it is.
  const change = await c.call("brain_project_update", { id: live, change: "step_done", step: 1 });
  assert.match(change.text, /^staged for review: marked step 1 done/);
  const note = await c.call("brain_project_update", { id: live, change: "note", text: "Synthetic: ask the cousins" });
  assert.match(note.text, /^staged for review/);
  assert.equal((await projectRow(live)).steps[0].done, false);
  const board = (await c.call("brain_project_read", { id: live })).text;
  assert.match(board, /1\. \[ \] Synthetic: pick a date/);
  assert.doesNotMatch(board, /ask the cousins/);
  assert.match(board, /2 changes from apps wait for the owner's review/);
  assert.equal((await web(h, u, "/me")).body.project_staged_count, 3);
  const queue = (await web(h, u, "/projects/staged")).body;
  assert.deepEqual(queue.projects.map((p: any) => p.title), ["Synthetic: fix the fence"]);
  assert.deepEqual(queue.changes.map((e: any) => [e.kind, e.project_title]), [["step_done", "Synthetic: plan the reunion"], ["note", "Synthetic: plan the reunion"]]);

  // Apps can't close while review is on: the summary memory would skip review.
  const before = await memoryCount(u);
  const refused = await c.call("brain_project_close", { id: live, outcome: "Synthetic: done", cues: ["reunion"] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /review on, so apps can't close projects/);
  assert.equal((await projectRow(live)).status, "active");
  assert.equal(await memoryCount(u), before);

  // The owner approves one change, turns down the other, and approves the project.
  const [stepChange, noteChange] = queue.changes.map((e: any) => e.id);
  const ok = await web(h, u, `/projects/changes/${stepChange}/approve`, { method: "POST" });
  assert.equal(ok.status, 200);
  assert.equal((await projectRow(live)).steps[0].done, true);
  assert.equal((await projectRow(live)).steps[0].done_by, "Claude");
  assert.equal((await web(h, u, `/projects/changes/${stepChange}/approve`, { method: "POST" })).status, 404, "approving twice finds nothing waiting");
  assert.equal((await web(h, u, `/projects/changes/${noteChange}/reject`, { method: "POST" })).status, 204);
  assert.deepEqual((await logRows(live)).map(e => [e.kind, e.status]), [["opened", "applied"], ["add_step", "applied"], ["step_done", "applied"]]);
  assert.equal((await web(h, u, `/projects/${fence}/approve`, { method: "POST" })).body.status, "active");
  assert.match((await c.call("brain_wake")).text, /fix the fence/);

  // A change still waiting when the owner closes the project goes with the log.
  assert.match((await c.call("brain_project_update", { id: live, change: "note", text: "Synthetic: book the hall" })).text, /^staged/);

  // The owner's own changes in the web app go straight onto the board, and the owner can close.
  const mine = await web(h, u, "/projects", { body: { title: "Synthetic: clean the gutters", goal: "Synthetic: clear gutters" } });
  assert.equal(mine.status, 201);
  assert.equal(mine.body.status, "active");
  const step = await web(h, u, `/projects/${live}/update`, { body: { kind: "add_step", text: "Synthetic: send invites" } });
  assert.equal(step.status, 200);
  assert.equal(step.body.staged, false);
  const close = await web(h, u, `/projects/${live}/close`, { body: { outcome: "Synthetic: the reunion is planned", cues: ["family reunion plan"] } });
  assert.equal(close.status, 200);
  assert.ok(close.body.memory_id);
  const { data: mem } = await admin.from("memories").select("status, actor").eq("id", close.body.memory_id).single();
  assert.deepEqual(mem, { status: "active", actor: "web" }, "the owner's closing summary does not wait");
  const { data: leftovers } = await admin.from("project_log").select("id").eq("project_id", live);
  assert.deepEqual(leftovers, [], "closing clears staged changes with the log");
  await c.close();
});

test("projects are not memories: sweep, recall and search never return them, and sleep never touches them", async () => {
  const u = await signUp();
  const c = await app(u);
  const id = await open(c, "Synthetic: restore the rowing boat", "Synthetic: a rowing boat that floats");
  await c.call("brain_project_update", { id, change: "add_step", text: "Synthetic: sand the rowing boat hull" });
  await c.call("brain_project_update", { id, change: "decision", text: "Synthetic: varnish the rowing boat" });
  // Make it look old and unused, the kind of row decay would weaken if it were a memory.
  const old = new Date(Date.now() - 20 * WEEK).toISOString();
  const { error: ageErr } = await (admin.from("projects") as any).update({ created_at: old }).eq("id", id);
  assert.ifError(ageErr);
  const before = await projectRow(id);
  const beforeLog = await logRows(id);

  const w = await c.call("brain_wake");
  const session_id = /session_id: (\S+)/.exec(w.text)![1];
  for (const message of ["restore the rowing boat", "rowing boat hull", "varnish the rowing boat"])
    assert.match((await c.call("brain_sweep", { message, session_id })).text, /\(nothing woke\)/, message);
  assert.match((await c.call("brain_recall", { query: "rowing boat varnish" })).text, /no memories matched/);
  assert.equal((await c.call("brain_recall", { id })).isError, true, "a project id is not a memory id");
  assert.equal((await web(h, u, "/search?q=rowing boat")).body.hits.length, 0);
  assert.equal((await web(h, u, "/memories")).body.total, 0);
  assert.equal(await memoryCount(u), 0);

  // A long sleep with real decay, then a consolidation that names the project.
  await c.call("brain_sleep");
  const { error: dErr } = await (admin.from("brain_maintenance") as any).update({ last_decay_at: new Date(Date.now() - 8 * WEEK).toISOString() }).eq("owner_id", u.id);
  assert.ifError(dErr);
  const sleep = await c.call("brain_sleep");
  const cycle = /sleep cycle (\S+)/.exec(sleep.text)![1];
  assert.equal((await c.call("brain_consolidate_commit", { cycle_id: cycle, contradictions: [{ keep_id: id, drop_id: id }] })).isError, true);
  assert.equal((await c.call("brain_consolidate_commit", { cycle_id: cycle, merges: [{ ids: [id, id], summary: "Synthetic: x", cues: ["a", "b"] }] })).isError, true);
  assert.equal((await c.call("brain_memory_archive", { id })).isError, true, "memory archive can't reach a project");
  assert.equal((await c.call("brain_forget", { id })).isError, true);

  assert.deepEqual(await projectRow(id), before, "the board is exactly as it was");
  assert.deepEqual(await logRows(id), beforeLog, "the log is exactly as it was");
  assert.match((await c.call("brain_wake")).text, /restore the rowing boat/);

  // Once closed, only the summary wakes, and only by the cues given at close.
  await c.call("brain_project_close", { id, outcome: "Synthetic: the boat floats again", cues: ["boat restoration", "lake outing"] });
  assert.match((await c.call("brain_sweep", { message: "planning a lake outing", session_id })).text, /the boat floats again/);
  assert.equal(await memoryCount(u), 1);
  await c.close();
});

test("the owner's export includes projects and their logs; import does not restore them", async () => {
  const u = await signUp();
  const c = await app(u);
  const id = await open(c, "Synthetic: write the club newsletter");
  await c.call("brain_project_update", { id, change: "add_step", text: "Synthetic: gather the photos" });
  const wrote = await c.call("brain_write", { memories: [{ summary: "Synthetic: the club meets on Tuesdays", cues: ["club meeting day"] }] });
  assert.equal(wrote.isError, false, wrote.text);
  const exp = await web(h, u, "/export");
  assert.equal(exp.status, 200);
  assert.deepEqual(exp.body.projects.map((p: any) => p.title), ["Synthetic: write the club newsletter"]);
  assert.deepEqual(exp.body.project_log.map((e: any) => e.kind).sort(), ["add_step", "opened"]);

  const other = await signUp();
  const imp = await web(h, other, "/import", { body: exp.body });
  assert.ok(imp.status < 300, JSON.stringify(imp.body));
  assert.equal(imp.body.imported, 1, "the memory comes across");
  assert.equal((await web(h, other, "/projects")).body.active.length, 0, "import leaves projects out");
  await c.close();
});

// ------------------------------------------------- failures part way through

function brainOf(u: User) {
  return new Brain(admin as any, u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });
}
/** The server's database client, with one function made to fail. */
function failingRpc(name: string) {
  return new Proxy(admin as any, {
    get(target, prop) {
      if (prop === "rpc") return (fn: string, args: unknown) =>
        fn === name ? Promise.resolve({ data: null, error: { message: "injected failure" } }) : target.rpc(fn, args);
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

test("a close that fails part way is put back or finished later, and always saves exactly one memory", async () => {
  const u = await signUp();
  const c = await app(u);
  const id = await open(c, "Synthetic: mend the bike");
  await c.call("brain_project_update", { id, change: "add_step", text: "Synthetic: patch the tube" });
  await c.call("brain_project_update", { id, change: "decision", text: "Synthetic: keep the old saddle" });
  const outcome = "Synthetic: the bike rides again";

  // 1. The summary memory can't be saved: the board goes back to active, as it was.
  const brain = brainOf(u);
  const noWrite = { settings: () => brain.settings(), write: async () => { throw new BrainError("injected failure", 500); } };
  await assert.rejects(new Projects(admin as any, u.id, noWrite as any, { maxActive: 20 }).close("Claude", id, { outcome, cues: ["bike mend"] }), /injected/);
  let row = await projectRow(id);
  assert.equal(row.status, "active");
  assert.deepEqual([row.closing_at, row.closing_outcome, row.closing_cues, row.closed_by], [null, null, null, null]);
  assert.equal(row.steps.length, 1);
  assert.equal((await logRows(id)).length, 3);
  assert.equal(await memoryCount(u), 0);

  // 2. The memory is saved but clearing the board fails: the close stays claimed.
  await assert.rejects(new Projects(failingRpc("project_finish_close"), u.id, brain, { maxActive: 20 })
    .close("Claude", id, { outcome, cues: ["bike mend"] }), /injected/);
  row = await projectRow(id);
  assert.equal(row.status, "closing");
  assert.equal(row.closing_outcome, outcome);
  assert.equal(await memoryCount(u), 1);
  const { data: firstMem } = await admin.from("memories").select("id").eq("owner_id", u.id).single();
  // Another close right away is told to wait, never told it is already closed.
  const busy = await c.call("brain_project_close", { id, outcome: "Synthetic: different words", cues: ["other cue"] });
  assert.equal(busy.isError, true);
  assert.match(busy.text, /being closed right now; try again in a minute/);
  assert.match((await c.call("brain_project_update", { id, change: "note", text: "Synthetic: x" })).text, /being closed/);

  // 3. Once the claim is old, the next close finishes it with the outcome it started with.
  const { error: ageErr } = await (admin.from("projects") as any).update({ closing_at: new Date(Date.now() - 120_000).toISOString() }).eq("id", id);
  assert.ifError(ageErr);
  const done = await c.call("brain_project_close", { id, outcome: "Synthetic: different words", cues: ["other cue"] });
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, new RegExp(`^closed \\[${id}\\] Synthetic: mend the bike\\. Outcome saved as memory \\[${(firstMem as any).id}\\]`));
  assert.equal(await memoryCount(u), 1, "finishing the close merges into the memory it already saved");
  row = await projectRow(id);
  assert.equal(row.status, "closed");
  assert.equal(row.outcome_memory_id, (firstMem as any).id);
  assert.deepEqual([row.goal, row.steps, row.decisions, row.closing_at, row.closing_outcome], [null, [], [], null, null]);
  assert.deepEqual(await logRows(id), []);
  const { data: mem } = await admin.from("memories").select("summary").eq("id", row.outcome_memory_id).single();
  assert.equal((mem as any).summary, 'Project "Synthetic: mend the bike" closed: Synthetic: the bike rides again');

  // 4. Closing again is harmless and clears any log left behind.
  const { error: insErr } = await (admin.from("project_log") as any).insert({ project_id: id, owner_id: u.id, actor: "x", kind: "note", text: "Synthetic: left behind", status: "applied", applied_at: new Date().toISOString() });
  assert.ifError(insErr);
  assert.match((await c.call("brain_project_close", { id, outcome, cues: ["bike mend"] })).text, /^already closed /);
  assert.deepEqual(await logRows(id), []);
  assert.equal(await memoryCount(u), 1);
  await c.close();
});

test("two apps closing the same project at once save one memory, and neither gets a false receipt", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  const gpt = await app(u, "ChatGPT");
  const id = await open(claude, "Synthetic: frame the poster");
  const results = await Promise.all([
    claude.call("brain_project_close", { id, outcome: "Synthetic: framed by Claude", cues: ["poster frame"] }),
    gpt.call("brain_project_close", { id, outcome: "Synthetic: framed by ChatGPT", cues: ["poster frame"] }),
  ]);
  const row = await projectRow(id);
  assert.equal(row.status, "closed");
  assert.equal(await memoryCount(u), 1);
  assert.equal(results.filter(r => /^closed /.test(r.text)).length, 1, results.map(r => r.text).join(" / "));
  for (const r of results.filter(x => !/^closed /.test(x.text))) {
    if (r.isError) assert.match(r.text, /being closed right now/);
    else assert.match(r.text, new RegExp(`^already closed .*memory \\[${row.outcome_memory_id}\\]`));
  }
  await claude.close(); await gpt.close();
});

test("a board change and its log entry land together or not at all", async () => {
  const u = await signUp();
  const c = await app(u);
  const id = await open(c, "Synthetic: tune the piano");
  const before = await projectRow(id);
  const step = [{ n: 1, text: "Synthetic: call the tuner", done: false, done_by: null, done_at: null }];
  const call = (over: Record<string, unknown>) => admin.rpc("project_apply" as any, {
    p_owner: u.id, p_id: id, p_version: before.version, p_fields: { steps: step, last_step_n: 1 },
    p_actor: "Claude", p_kind: "add_step", p_text: "Synthetic: call the tuner", p_n: null, p_log_id: null, ...over,
  } as any);
  // The log entry can't be written (a kind the log refuses): the board doesn't change either.
  const bad = await call({ p_kind: "not_a_kind" });
  assert.ok(bad.error, "the log insert must fail");
  assert.deepEqual(await projectRow(id), before);
  assert.equal((await logRows(id)).length, 1);
  // Against an old copy of the board: nothing is written.
  const stale = await call({ p_version: before.version + 5 });
  assert.ifError(stale.error);
  assert.equal(stale.data, null);
  assert.deepEqual(await projectRow(id), before);
  // A staged change that isn't waiting can't be applied through the function.
  const ghost = await call({ p_log_id: "00000000-0000-4000-8000-000000000001" });
  assert.ok(ghost.error);
  assert.deepEqual(await projectRow(id), before);
  // The real path: both land together.
  assert.match((await c.call("brain_project_update", { id, change: "add_step", text: "Synthetic: call the tuner" })).text, /^updated /);
  const after = await projectRow(id);
  assert.equal(after.version, before.version + 1);
  assert.deepEqual((await logRows(id)).map(e => e.kind), ["opened", "add_step"]);
  await c.close();
});

test("approving the same staged change twice at once applies it once", async () => {
  const u = await signUp();
  const c = await app(u);
  const id = await open(c, "Synthetic: plant the bulbs");
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } });
  assert.match((await c.call("brain_project_update", { id, change: "add_step", text: "Synthetic: dig the bed" })).text, /^staged/);
  const [logId] = (await logRows(id)).filter(e => e.status === "staged").map(e => e.id);
  const res = await Promise.all([1, 2, 3].map(() => web(h, u, `/projects/changes/${logId}/approve`, { method: "POST" })));
  assert.deepEqual(res.map(r => r.status).sort(), [200, 404, 404]);
  const row = await projectRow(id);
  assert.deepEqual(row.steps.map((st: any) => st.text), ["Synthetic: dig the bed"]);
  assert.deepEqual((await logRows(id)).map(e => [e.kind, e.status]), [["opened", "applied"], ["add_step", "applied"]]);
  // While paused, nothing waiting can be approved.
  assert.match((await c.call("brain_project_open", { title: "Synthetic: buy compost", goal: "Synthetic: x" })).text, /^staged/);
  const { data: waiting } = await admin.from("projects").select("id").eq("owner_id", u.id).eq("status", "staged").single();
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });
  assert.equal((await web(h, u, `/projects/${(waiting as any).id}/approve`, { method: "POST" })).status, 423);
  await web(h, u, "/settings", { method: "PATCH", body: { paused: false, review_writes: false } });
  await c.close();
});
