// Batch E, whiteboard: the owner reopens, edits and deletes steps and renames
// a project in the web app, against the real server and local Supabase. Apps
// get no new changes: these are web-only. All data is synthetic.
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

async function logRows(id: string): Promise<any[]> {
  const { data, error } = await admin.from("project_log").select("*").eq("project_id", id).order("created_at").order("id");
  assert.ifError(error);
  return data ?? [];
}
async function openWeb(u: User, title = "Synthetic: garden shed"): Promise<string> {
  const r = await web(h, u, "/projects", { body: { title, goal: "Synthetic: a dry shed for the tools" } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}
async function change(u: User, id: string, body: Record<string, unknown>) {
  return web(h, u, `/projects/${id}/update`, { body });
}

test("the owner reopens, edits and deletes steps and renames the project, and each lands in the log once", async () => {
  const u = await signUp();
  const id = await openWeb(u);
  for (const text of ["Synthetic: pour the base", "Synthetic: build the frame", "Synthetic: fit the roof"])
    assert.equal((await change(u, id, { kind: "add_step", text })).status, 200);
  await change(u, id, { kind: "step_done", n: 1 });
  await change(u, id, { kind: "step_done", n: 2 });

  const reopened = await change(u, id, { kind: "reopen_step", n: 2 });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  const s2 = reopened.body.project.steps.find((s: any) => s.n === 2);
  assert.deepEqual([s2.done, s2.done_by, s2.done_at], [false, null, null]);

  const edited = await change(u, id, { kind: "edit_step", n: 3, text: "  Synthetic:  fit the   felt roof " });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.project.steps.find((s: any) => s.n === 3).text, "Synthetic: fit the felt roof");

  const deleted = await change(u, id, { kind: "delete_step", n: 1 });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body.project.steps.map((s: any) => s.n), [2, 3]);
  const added = await change(u, id, { kind: "add_step", text: "Synthetic: paint it" });
  assert.deepEqual(added.body.project.steps.map((s: any) => s.n), [2, 3, 4], "a deleted step's number is not given out again");

  const renamed = await change(u, id, { kind: "rename", text: "Synthetic: tool shed" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.project.title, "Synthetic: tool shed");

  // Fixes that change nothing are not logged.
  const before = (await logRows(id)).length;
  for (const body of [{ kind: "reopen_step", n: 2 }, { kind: "edit_step", n: 3, text: "Synthetic: fit the felt roof" }, { kind: "rename", text: "Synthetic: tool shed" }]) {
    const r = await change(u, id, body);
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(r.body.entry, null, JSON.stringify(body));
  }
  assert.equal((await logRows(id)).length, before);

  const kinds = (await logRows(id)).map(l => [l.kind, l.n, l.text, l.actor]);
  assert.deepEqual(kinds.filter(k => ["reopen_step", "edit_step", "delete_step", "rename"].includes(k[0])), [
    ["reopen_step", 2, null, "web"],
    ["edit_step", 3, "Synthetic: fit the felt roof", "web"],
    ["delete_step", 1, null, "web"],
    ["rename", null, "Synthetic: tool shed", "web"],
  ]);

  // An app reading the board sees the fixes, worded for it.
  const c = await mcp(h, (await personalToken(h, u, "read", "Claude")).token);
  const board = (await c.call("brain_project_read", { id })).text;
  assert.match(board, /Synthetic: tool shed/);
  assert.match(board, /web: reopened step 2/);
  assert.match(board, /web: changed step 3 to: Synthetic: fit the felt roof/);
  assert.match(board, /web: deleted step 1/);
  assert.match(board, /web: renamed the project to "Synthetic: tool shed"/);
  assert.doesNotMatch(board, /pour the base \|/, "the deleted step is off the board");
});

test("bad fixes are refused and leave the board as it was", async () => {
  const u = await signUp();
  const id = await openWeb(u);
  await change(u, id, { kind: "add_step", text: "Synthetic: pour the base" });
  for (const [body, status] of [
    [{ kind: "edit_step", n: 1 }, 400],
    [{ kind: "edit_step", n: 1, text: "   " }, 400],
    [{ kind: "edit_step", n: 1, text: "x".repeat(301) }, 400],
    [{ kind: "edit_step", text: "Synthetic: x" }, 400],
    [{ kind: "edit_step", n: 9, text: "Synthetic: x" }, 404],
    [{ kind: "reopen_step", n: 9 }, 404],
    [{ kind: "delete_step", n: 9 }, 404],
    [{ kind: "delete_step", n: "one" }, 400],
    [{ kind: "rename", text: "" }, 400],
    [{ kind: "rename", text: "x".repeat(121) }, 400],
  ] as const) {
    const r = await change(u, id, body);
    assert.equal(r.status, status, JSON.stringify(body) + " " + JSON.stringify(r.body));
  }
  const after = (await web(h, u, `/projects/${id}`)).body;
  assert.equal(after.project.title, "Synthetic: garden shed");
  assert.deepEqual(after.project.steps.map((s: any) => s.text), ["Synthetic: pour the base"]);

  // Another account can't touch this board.
  const other = await signUp();
  assert.equal((await change(other, id, { kind: "rename", text: "Synthetic: mine now" })).status, 404);

  // While paused nothing changes.
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });
  assert.equal((await change(u, id, { kind: "delete_step", n: 1 })).status, 423);
  await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });

  // A closed board can't be fixed.
  await web(h, u, `/projects/${id}/close`, { body: { outcome: "Synthetic: done", cues: ["synthetic shed"] } });
  assert.equal((await change(u, id, { kind: "rename", text: "Synthetic: later" })).status, 409);
});

test("apps can't send the owner's fixes, through the tool or around it", async () => {
  const u = await signUp();
  const id = await openWeb(u);
  await change(u, id, { kind: "add_step", text: "Synthetic: pour the base" });
  await change(u, id, { kind: "step_done", n: 1 });
  const c = await mcp(h, (await personalToken(h, u, "write", "Claude")).token);
  for (const args of [
    { id, change: "reopen_step", step: 1 },
    { id, change: "delete_step", step: 1 },
    { id, change: "edit_step", step: 1, text: "Synthetic: x" },
    { id, change: "rename", text: "Synthetic: x" },
  ]) {
    const r = await c.call("brain_project_update", args).catch((e: Error) => ({ isError: true, text: e.message }));
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  const board = (await web(h, u, `/projects/${id}`)).body;
  assert.equal(board.project.title, "Synthetic: garden shed");
  assert.equal(board.project.steps[0].done, true);
  assert.deepEqual((await logRows(id)).map(l => l.kind), ["opened", "add_step", "step_done"]);
});

test("a change an app sent for review on a step the owner then deleted can't be approved onto the board", async () => {
  const u = await signUp();
  const id = await openWeb(u);
  await change(u, id, { kind: "add_step", text: "Synthetic: pour the base" });
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } });
  const c = await mcp(h, (await personalToken(h, u, "write", "Claude")).token);
  const sent = await c.call("brain_project_update", { id, change: "step_done", step: 1 });
  assert.equal(sent.isError, false, sent.text);
  const staged = (await web(h, u, "/projects/staged")).body.changes;
  assert.equal(staged.length, 1);
  await change(u, id, { kind: "delete_step", n: 1 });
  const approve = await web(h, u, `/projects/changes/${staged[0].id}/approve`, { body: {} });
  assert.ok(approve.status >= 400, JSON.stringify(approve.body));
  assert.deepEqual((await web(h, u, `/projects/${id}`)).body.project.steps, []);
  assert.equal((await web(h, u, `/projects/changes/${staged[0].id}/reject`, { body: {} })).status, 204, "the owner can still turn it down");
  void idsIn;
});

test("review finding 4: a delete or edit confirmed against an older step text is refused, and the newer step stays", async () => {
  const u = await signUp();
  const id = await openWeb(u);
  for (const text of ["Synthetic: pour the base", "Synthetic: build the frame"])
    assert.equal((await change(u, id, { kind: "add_step", text })).status, 200);
  // Tab B changes step 2 while tab A still shows the old text.
  assert.equal((await change(u, id, { kind: "edit_step", n: 2, text: "Synthetic: update the blueprint", expect: "Synthetic: build the frame" })).status, 200);
  const before = (await logRows(id)).length;
  // Tab A confirms Delete for the text it saw.
  const del = await change(u, id, { kind: "delete_step", n: 2, expect: "Synthetic: build the frame" });
  assert.equal(del.status, 409, JSON.stringify(del.body));
  assert.match(del.body.error, /changed somewhere else/);
  const edit = await change(u, id, { kind: "edit_step", n: 2, text: "Synthetic: mine", expect: "Synthetic: build the frame" });
  assert.equal(edit.status, 409, JSON.stringify(edit.body));
  const board = (await web(h, u, `/projects/${id}`)).body.project;
  assert.equal(board.steps.find((s: any) => s.n === 2)?.text, "Synthetic: update the blueprint", "the newer step is still there");
  assert.equal((await logRows(id)).length, before, "a refused change logs nothing");
  // With the text it sees now, the delete goes through.
  const ok = await change(u, id, { kind: "delete_step", n: 2, expect: "Synthetic: update the blueprint" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.project.steps.some((s: any) => s.n === 2), false);
  // expect must be text.
  assert.equal((await change(u, id, { kind: "delete_step", n: 1, expect: 5 })).status, 400);
});

test("a decision and a note keep 4,000 characters, written, read back, approved after review, and closed", async () => {
  const u = await signUp();
  const id = await openWeb(u, "Synthetic: long handover");
  const long = (mark: string) => mark + "x".repeat(4000 - mark.length);
  for (const [kind, text] of [["decision", long("D1 ")], ["note", long("N1 ")]]) {
    assert.equal((await change(u, id, { kind, text })).status, 200);
    assert.equal((await change(u, id, { kind, text: `${text}x` })).status, 400);
  }
  const c = await mcp(h, (await personalToken(h, u)).token);
  try {
    assert.equal((await c.call("brain_project_update", { id, change: "note", text: long("N2 "), actor: "Synthetic" })).isError, false);
    const board = (await c.call("brain_project_read", { id })).text;
    for (const mark of ["D1 ", "N1 ", "N2 "]) assert.ok(board.includes(long(mark)), `${mark}reads back whole`);
    // With review on, the app's change waits, whole, and lands on approval.
    assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } })).status, 200);
    await c.call("brain_project_update", { id, change: "decision", text: long("D2 "), actor: "Synthetic" });
  } finally { await c.close(); }
  const waiting = (await logRows(id)).filter(r => r.status === "staged");
  assert.deepEqual(waiting.map(r => r.text), [long("D2 ")]);
  assert.equal((await web(h, u, `/projects/changes/${waiting[0].id}/approve`, { method: "POST" })).status, 200);
  const closed = await web(h, u, `/projects/${id}/close`, { body: { outcome: "Synthetic: handed over", cues: ["long handover"] } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const { data } = await admin.from("memories").select("body").eq("owner_id", u.id);
  const kept = (data as any[]).map(m => m.body).join("\n");
  assert.ok(kept.includes(long("D1 ")) && kept.includes(long("D2 ")));
});
