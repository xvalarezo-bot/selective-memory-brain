// Board steps in three states against the real server and local Supabase: who
// may set what (app or owner, Review on, Pause, read-only), two writers at
// once, changes that waited for Review while the step moved on, boards from
// before there was an "in progress", and the migration forwards and back. All
// data is synthetic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { admin, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

const DB = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (sql: string) => execFileSync("psql", [DB, "-X", "-qtA", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const UP = readFileSync("supabase/migrations/20270131000000_step_in_progress.sql", "utf8");
const DOWN = readFileSync("supabase/rollback/20270131000000_step_in_progress_down.sql", "utf8");
const RECORD = "insert into supabase_migrations.schema_migrations (version, name) values ('20270131000000', 'step_in_progress') on conflict do nothing;";

let h: Harness;
before(async () => {
  for (const url of [process.env.SUPABASE_URL!, DB]) assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname), "only a local database");
  h = await startServer();
});
after(async () => { await h.stop(); });

const STATES = ["todo", "in_progress", "done"] as const;
type State = typeof STATES[number];
const KIND: Record<State, string> = { todo: "reopen_step", in_progress: "step_in_progress", done: "step_done" };
const SAID: Record<State, string> = { todo: "reopened step 1", in_progress: "marked step 1 in progress", done: "marked step 1 done" };
const AT = "2026-12-02T12:00:00+00:00";
const plain = { n: 1, text: "Synthetic: pour the base", done: false, done_by: null, done_at: null };
/** A step as the server stores it, set by Blue. */
const STORED: Record<State, Record<string, unknown>> = {
  todo: plain, in_progress: { ...plain, started_by: "Blue", started_at: AT }, done: { ...plain, done: true, done_by: "Blue", done_at: AT },
};
const stateOf = (s: any): State => s.done ? "done" : s.started_at ? "in_progress" : "todo";

async function put(u: User, state: State = "todo"): Promise<string> {
  const { data, error } = await admin().from("projects").insert({ owner_id: u.id, title: "Synthetic: garden shed", goal: "Synthetic: a dry shed",
    steps: [STORED[state]], last_step_n: 1, opened_by: "web" }).select("id").single();
  assert.ifError(error);
  return data!.id as string;
}
const row = async (id: string) => (await admin().from("projects").select("*").eq("id", id).single()).data as any;
const logs = async (id: string) => (await admin().from("project_log").select("*").eq("project_id", id).order("created_at").order("id")).data as any[];
const app = async (u: User, name = "Claude", scope: "read" | "write" = "write") => mcp(h, (await personalToken(h, u, scope, name)).token);
const tap = (u: User, id: string, to: State, expect?: unknown) => web(h, u, `/projects/${id}/update`, { body: { kind: KIND[to], text: null, n: 1, expect } });
const set = (u: User, body: object) => web(h, u, "/settings", { method: "PATCH", body });
const approve = (u: User, logId: string) => web(h, u, `/projects/changes/${logId}/approve`, { method: "POST" });
const waiting = async (id: string) => (await logs(id)).filter(e => e.status === "staged");

test("the table: each state by each change, by an app and by the owner, straight on, with Review on and while paused", async () => {
  const u = await signUp(), c = await app(u);
  for (const mode of ["straight", "review", "paused"] as const) {
    for (const from of STATES) for (const to of STATES) for (const who of ["app", "owner"] as const) {
      const cell = `${mode}: ${who} ${from} -> ${to}`, id = await put(u, from);
      await set(u, { paused: mode === "paused", review_writes: mode === "review" });
      const app = who === "app" ? await c.call("brain_project_update", { id, change: KIND[to], step: 1 }) : null;
      const own = who === "owner" ? await tap(u, id, to) : null;
      const after = await row(id), log = await logs(id);
      if (mode === "paused") {
        if (app) assert.match(app.text, /paused/, cell); else assert.equal(own!.status, 423, cell);
      } else if (from === to) {
        if (app) assert.match(app.text, /^nothing changed/, cell); else assert.deepEqual([own!.status, own!.body.entry], [200, null], cell);
      } else if (mode === "review" && app) {
        assert.ok(app.text.startsWith(`staged for review: ${SAID[to]}\n`), `${cell}: ${app.text}`);
        assert.deepEqual(log.map(e => [e.kind, e.n, e.text, e.status, e.actor]), [[KIND[to], 1, null, "staged", "Claude"]], cell);
      }
      const moves = from !== to && mode !== "paused" && !(mode === "review" && app);
      if (!moves) {
        assert.deepEqual([after.steps, after.version], [[STORED[from]], 0], cell);
        if (!(mode === "review" && app && from !== to)) assert.deepEqual(log, [], cell);
        continue;
      }
      if (app) assert.match(app.text, new RegExp(`^updated .*: ${SAID[to]}\\n`), cell); else assert.equal(own!.status, 200, cell);
      const by = app ? "Claude" : "web", [s] = after.steps, when = s.done_at ?? s.started_at;
      assert.deepEqual(s, to === "todo" ? plain : to === "done" ? { ...plain, done: true, done_by: by, done_at: when } : { ...plain, started_by: by, started_at: when }, cell);
      if (to !== "todo") assert.ok(Math.abs(Date.now() - Date.parse(when)) < 60_000, `${cell}: ${when}`);
      assert.equal(after.version, 1, cell);
      assert.deepEqual(log.map(e => [e.kind, e.n, e.text, e.status, e.actor]), [[KIND[to], 1, null, "applied", by]], cell);
    }
  }
  await set(u, { paused: false, review_writes: false });
  await c.close();
});

test("a tap made on an older view of the step changes nothing, and the same tap sent again is fine", async () => {
  const u = await signUp();
  for (const now of STATES) for (const saw of STATES) for (const to of STATES) {
    if (saw === to) continue;
    const id = await put(u, now), r = await tap(u, id, to, saw), cell = `${now}, seen as ${saw}, tapped to ${to}`;
    assert.equal(r.status, now === to || now === saw ? 200 : 409, `${cell} ${JSON.stringify(r.body)}`);
    assert.equal(stateOf((await row(id)).steps[0]), now === saw ? to : now, cell);
    assert.equal((await logs(id)).length, now === saw ? 1 : 0, cell);
  }
  const id = await put(u);
  assert.equal((await tap(u, id, "done", "next")).status, 400);
  assert.equal((await web(h, u, `/projects/${id}/update`, { body: { kind: "step_in_progress", n: 9, expect: "todo" } })).status, 404);
  // The answer was lost and the same tap goes out again: it doesn't move on to done.
  for (let i = 0; i < 3; i++) assert.equal((await tap(u, id, "in_progress", "todo")).status, 200);
  assert.equal(stateOf((await row(id)).steps[0]), "in_progress");
  assert.equal((await logs(id)).length, 1);
});

test("two writers at once: one starts the step, the other is told who has it, and no state is skipped", async () => {
  const u = await signUp(), names = ["Claude", "Blue", "Grok", "Gemini"];
  const apps = await Promise.all(names.map(n => app(u, n)));
  for (let round = 0; round < 4; round++) {
    const id = await put(u);
    const said = await Promise.all(apps.map(c => c.call("brain_project_update", { id, change: "step_in_progress", step: 1 })));
    const [s] = (await row(id)).steps, entries = await logs(id);
    assert.equal(entries.length, 1, "one line in the log");
    assert.equal(s.started_by, entries[0].actor);
    said.forEach((r, i) => assert.match(r.text, names[i] === s.started_by ? /^updated / : new RegExp(`^nothing changed .*already in progress, marked by ${s.started_by} at `), `${names[i]}: ${r.text}`));
    // Two tabs tap the same orange step: done once, never on to to do.
    const taps = await Promise.all([1, 2, 3].map(() => tap(u, id, "done", "in_progress")));
    assert.deepEqual(taps.map(r => r.status), [200, 200, 200]);
    assert.equal(stateOf((await row(id)).steps[0]), "done");
    assert.equal((await logs(id)).length, 2);
    // An app reopens it as the owner taps it: whichever lands first, the tap never undoes the app's change.
    const [, owner] = await Promise.all([apps[0].call("brain_project_update", { id, change: "step_in_progress", step: 1 }), tap(u, id, "todo", "done")]);
    const end = stateOf((await row(id)).steps[0]);
    assert.equal(end, "in_progress", `the owner's tap answered ${owner.status}`);
  }
  await Promise.all(apps.map(c => c.close()));
});

test("changes that waited: approved in any order, one by one or together, the last one sent is what stays", async () => {
  const u = await signUp(), c = await app(u);
  await set(u, { review_writes: true });
  const send = async (id: string, to: State) => {
    const r = await c.call("brain_project_update", { id, change: KIND[to], step: 1 });
    assert.match(r.text, /^staged for review/);
    return (await waiting(id)).at(-1)!.id as string;
  };
  for (const how of ["in order", "newest first", "together", "together, newest first"]) {
    const id = await put(u), started = await send(id, "in_progress"), finished = await send(id, "done");
    if (how === "in order") for (const e of [started, finished]) assert.equal((await approve(u, e)).status, 200, how);
    if (how === "newest first") {
      assert.equal((await approve(u, finished)).status, 200, how);
      const late = await approve(u, started);
      assert.equal(late.status, 409, how);
      assert.match(late.body.error, /no longer fits the board \(step 1 was changed again after this was sent\); turn it down/);
      assert.deepEqual((await waiting(id)).map(e => e.id), [started], "it stays waiting, to be turned down");
    }
    if (how.startsWith("together")) {
      // With another kind of change between them.
      assert.match((await c.call("brain_project_update", { id, change: "next_step", text: "Synthetic: paint it" })).text, /^staged/);
      const note = (await waiting(id)).at(-1)!.id, picked = how === "together" ? [started, note, finished] : [finished, note, started];
      const r = await web(h, u, "/review/bulk", { body: { action: "approve", items: picked.map(id => ({ kind: "change", id })) } });
      assert.deepEqual([r.status, r.body], [200, { count: 3 }], how);
      assert.equal((await row(id)).next_step, "Synthetic: paint it");
    }
    const [s] = (await row(id)).steps;
    assert.deepEqual([stateOf(s), s.done_by, s.started_by], ["done", "Claude", undefined], how);
  }

  // The owner finished the step by hand after the app sent "in progress".
  const id = await put(u), started = await send(id, "in_progress");
  assert.equal((await tap(u, id, "done", "todo")).status, 200, "the owner's tap never waits");
  assert.equal((await approve(u, started)).status, 409);
  const bulk = await web(h, u, "/review/bulk", { body: { action: "approve", items: [{ kind: "change", id: started }] } });
  assert.equal(bulk.status, 409, JSON.stringify(bulk.body));
  assert.deepEqual([stateOf((await row(id)).steps[0]), (await row(id)).steps[0].done_by], ["done", "web"]);
  assert.equal((await web(h, u, `/projects/changes/${started}/reject`, { method: "POST" })).status, 204);

  // Nothing newer: what an app sent goes back a step when the owner says so, and who and when are its own.
  for (const [from, to] of [["done", "in_progress"], ["done", "todo"], ["in_progress", "todo"]] as const) {
    const back = await put(u, from), e = await send(back, to);
    assert.equal((await approve(u, e)).status, 200, `${from} to ${to}`);
    assert.equal(stateOf((await row(back)).steps[0]), to);
  }
  // What was there before it was sent is not newer than it.
  const since = await put(u);
  await tap(u, since, "done", "todo");
  const redo = await send(since, "in_progress");
  assert.equal((await approve(u, redo)).status, 200);
  assert.equal(stateOf((await row(since)).steps[0]), "in_progress");
  // Both already say done: approving is harmless, as it always was.
  const twice = await put(u), again = await send(twice, "done");
  await tap(u, twice, "done", "todo");
  assert.equal((await approve(u, again)).status, 200);
  assert.equal((await row(twice)).steps[0].done_by, "web", "the one that did it stays");
  // What is newer but still waits, is another step's or is another board's doesn't count.
  const free = await put(u, "done"), first = await send(free, "in_progress"), elsewhere = await put(u);
  await send(free, "todo");
  await web(h, u, `/projects/${free}/update`, { body: { kind: "add_step", text: "Synthetic: build the frame" } });
  await web(h, u, `/projects/${free}/update`, { body: { kind: "step_done", n: 2 } });
  await tap(u, elsewhere, "done", "todo");
  assert.equal((await approve(u, first)).status, 200);
  // A blocker's number is not a step's.
  const both = await put(u, "done");
  await web(h, u, `/projects/${both}/update`, { body: { kind: "add_blocker", text: "Synthetic: rain" } });
  const e = await send(both, "in_progress");
  await web(h, u, `/projects/${both}/update`, { body: { kind: "clear_blocker", n: 1 } });
  assert.equal((await approve(u, e)).status, 200);
  await set(u, { review_writes: false });
  await c.close();
});

test("a read-only app reads the three states and can't set them; another account can't either", async () => {
  const u = await signUp(), other = await signUp(), id = await put(u, "in_progress");
  const c = await app(u, "Claude", "read");
  assert.match((await c.call("brain_project_read", { id })).text, /1\. \[~\] Synthetic: pour the base \(in progress, Blue since 2026-12-02/);
  const r = await c.call("brain_project_update", { id, change: "step_done", step: 1 }).catch((e: Error) => ({ isError: true, text: e.message }));
  assert.equal(r.isError, true);
  assert.equal((await tap(other, id, "done")).status, 404);
  const o = await app(other);
  assert.equal((await o.call("brain_project_update", { id, change: "reopen_step", step: 1 })).isError, true);
  assert.deepEqual((await row(id)).steps, [STORED.in_progress]);
  await c.close(); await o.close();
});

test("the export carries who started a step and when, and the closing summary says which were in progress", async () => {
  const u = await signUp(), id = await put(u, "in_progress");
  const exp = (await web(h, u, "/export")).body;
  assert.deepEqual(exp.projects[0].steps, [STORED.in_progress]);
  const into = await signUp(), imp = await web(h, into, "/import", { body: { ...exp, memories: [{ summary: "Synthetic: the shed is green", cues: ["green shed"] }] } });
  assert.ok(imp.status < 300, JSON.stringify(imp.body));
  const closed = await web(h, u, `/projects/${id}/close`, { body: { outcome: "Synthetic: stopped early", cues: ["synthetic shed"] } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const { data } = await admin().from("memories").select("body").eq("id", closed.body.memory_id).single();
  assert.match(data!.body, /1\. \[~\] Synthetic: pour the base \(in progress\)/);
});

test("the migration: nothing on a board or in its log changes going forward, and going back keeps what the older server can hold", async () => {
  const u = await signUp();
  const ids = { todo: await put(u), in_progress: await put(u, "in_progress"), done: await put(u, "done") };
  const two = { ...STORED.in_progress, n: 2, text: "Synthetic: build the frame" };
  await admin().from("projects").update({ steps: [STORED.done, two, { ...plain, n: 3 }], last_step_n: 3 }).eq("id", ids.in_progress);
  const line = (kind: string, n: number | null, status: string) => ({ owner_id: u.id, project_id: ids.in_progress, actor: "Blue", kind, n, status, applied_at: status === "applied" ? AT : null });
  const { error } = await admin().from("project_log").insert([line("step_in_progress", 2, "applied"), line("step_in_progress", 3, "staged"), line("step_done", 1, "applied"), line("reopen_step", 1, "staged")]);
  assert.ifError(error);
  const snapshot = async () => ({ rows: await Promise.all(Object.values(ids).map(row)), log: await logs(ids.in_progress) });
  const constraint = () => psql("select pg_get_constraintdef(oid), convalidated from pg_constraint where conname = 'project_log_kind_check'");
  const before = await snapshot(), now = constraint();
  try {
    psql(DOWN);
    assert.doesNotMatch(constraint(), /in_progress/);
    assert.match(constraint(), /\|t$/, "every row was checked against it");
    const back = await snapshot();
    assert.deepEqual([back.rows[0], back.rows[2]], [before.rows[0], before.rows[2]], "boards with no step in progress are untouched");
    assert.deepEqual(back.rows[1], { ...before.rows[1], version: before.rows[1].version + 1, steps: [STORED.done, { ...plain, n: 2, text: two.text }, { ...plain, n: 3 }] }, "in order, back to to do, not moved up the list");
    const noted = (e: any) => e.kind === "step_in_progress" ? { ...e, kind: "note", n: null, text: `marked step ${e.n} in progress` } : e;
    assert.deepEqual(back.log, before.log.map(noted));
    // The new server on the older database: that one change fails whole, and the other two work.
    const failed = await tap(u, ids.todo, "in_progress", "todo");
    assert.equal(failed.status, 500);
    assert.deepEqual([(await row(ids.todo)).steps, await logs(ids.todo)], [[plain], []]);
    assert.equal((await tap(u, ids.todo, "done", "todo")).status, 200);
    assert.equal((await tap(u, ids.todo, "todo", "done")).status, 200);
    psql(`begin;\n${UP}\ncommit;`);
    assert.deepEqual(await snapshot().then(s => [s.rows[1], s.rows[2], s.log]), [back.rows[1], back.rows[2], back.log], "forwards changes no row");
  } finally {
    // Whatever failed above, the next file finds the database as the migrations leave it.
    psql(`begin;\n${UP}\n${RECORD}\ncommit;`);
  }
  assert.equal(constraint(), now);
  assert.equal(psql("select count(*) from pg_trigger where tgrelid = 'public.projects'::regclass and tgname = 'projects_updated_at' and tgenabled = 'O'"), "1");
  assert.equal((await tap(u, ids.todo, "in_progress", "todo")).status, 200);
});
