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
const tap = (u: User, id: string, to: State, expect?: unknown, n = 1) => web(h, u, `/projects/${id}/update`, { body: { kind: KIND[to], text: null, n, expect } });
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
      const own = who === "owner" ? await tap(u, id, to, from) : null;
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

const ACTORS = ["Claude", "Blue"];
/** Two changes of step 1 that wait for review, sent in this order. */
async function queue(u: User, from: State, kinds: State[]): Promise<{ id: string; ids: string[] }> {
  const id = await put(u, from), ids: string[] = [];
  for (const [i, k] of kinds.entries()) {
    const { data, error } = await admin().from("project_log").insert({ owner_id: u.id, project_id: id, actor: ACTORS[i % 2], kind: KIND[k], n: 1, status: "staged" }).select("id").single();
    assert.ifError(error);
    ids.push(data!.id);
  }
  return { id, ids };
}
const together = (u: User, ids: string[]) => web(h, u, "/review/bulk", { body: { action: "approve", items: ids.map(id => ({ kind: "change", id })) } });

test("the table of waiting changes: every start, every pair, every order, one by one, in two selections and in one: the last one sent is what stays", async () => {
  let u = await signUp(), cells = 0, selections = 0;
  for (const from of STATES) for (const first of STATES) for (const second of STATES) for (const newestFirst of [false, true]) for (const how of ["one by one", "two selections", "one selection"] as const) {
    const cell = `${from}: ${first}, then ${second}, ${newestFirst ? "newest first" : "in order"}, ${how}`;
    // An account may send 30 selections a minute.
    if ((selections += how === "one selection" ? 1 : how === "two selections" ? 2 : 0) > 28) { u = await signUp(); selections = 2; }
    const { id, ids } = await queue(u, from, [first, second]), picked = newestFirst ? [ids[1], ids[0]] : ids;
    const answers = how === "one selection" ? [await together(u, picked)] : [];
    if (!answers.length) for (const e of picked) answers.push(how === "one by one" ? await approve(u, e) : await together(u, [e]));
    // Only the older one of two that differ, approved after the newer, is refused.
    const late = how !== "one selection" && newestFirst && first !== second;
    assert.deepEqual(answers.map(r => r.status), how === "one selection" ? [200] : [200, late ? 409 : 200], `${cell} ${JSON.stringify(answers.at(-1)!.body)}`);
    if (late) assert.match(answers[1].body.error, how === "one by one" ? /no longer fits the board \(step 1 was changed again after this was sent\); turn it down instead/
      : /^nothing was approved: step 1 of "Synthetic: garden shed" was changed again after a change you picked was sent\. Turn that one down/, cell);
    const [s] = (await row(id)).steps;
    assert.equal(stateOf(s), second, cell);
    assert.deepEqual((await waiting(id)).map(e => e.id), late ? [ids[0]] : [], `${cell}: what is refused stays, to be turned down`);
    cells++;
  }
  assert.equal(cells, 162);
});

test("three waiting changes approved in any of the six orders end on the newest one approved", async () => {
  const u = await signUp();
  for (const from of STATES) for (const kinds of [["done", "todo", "in_progress"], ["in_progress", "done", "todo"], ["done", "in_progress", "done"], ["todo", "in_progress", "todo"]] as State[][])
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const { id, ids } = await queue(u, from, kinds);
      let newest = -1, state: State = from;
      for (const i of order) {
        const cell = `${from}: ${kinds} in order ${order}, at ${i}`, stale = i < newest && kinds[i] !== state;
        assert.equal((await approve(u, ids[i])).status, stale ? 409 : 200, cell);
        if (i > newest) { newest = i; state = kinds[i]; }
        assert.equal(stateOf((await row(id)).steps[0]), state, cell);
      }
      assert.equal(state, kinds[2]);
    }
});

test("waiting changes and the owner's own: what the owner did after a change was sent stays, and the rest of a selection waits with a refused one", async () => {
  const u = await signUp(), c = await app(u);
  await set(u, { review_writes: true });
  const send = async (id: string, to: State, n = 1) => {
    const r = await c.call("brain_project_update", { id, change: KIND[to], step: n });
    assert.match(r.text, /^staged for review/);
    return (await waiting(id)).at(-1)!.id as string;
  };
  // Every waiting change against every way the owner moved the step meanwhile.
  for (const from of STATES) for (const sent of STATES) for (const end of STATES) {
    if (from === sent) continue;
    const id = await put(u, from), e = await send(id, sent), cell = `${from}: ${sent} waits, the owner ends on ${end}`;
    // All the way round to the same state counts too: the owner looked and chose it.
    const path: State[] = from === end ? [STATES[(STATES.indexOf(from) + 1) % 3], STATES[(STATES.indexOf(from) + 2) % 3], from] : [end];
    let at: State = from;
    for (const next of path) { assert.equal((await tap(u, id, next, at)).status, 200, cell); at = next; }
    assert.equal((await approve(u, e)).status, sent === end ? 200 : 409, cell);
    const [s] = (await row(id)).steps;
    assert.equal(stateOf(s), end, cell);
    if (end !== "todo") assert.equal(s.done_by ?? s.started_by, "web", `${cell}: the one that did it stays`);
    if (sent !== end) assert.equal((await web(h, u, `/projects/changes/${e}/reject`, { method: "POST" })).status, 204, cell);
  }

  // One refused in a selection: nothing of it happens, and the message says which to turn down.
  const id = await put(u), old = await send(id, "in_progress");
  assert.match((await c.call("brain_project_update", { id, change: "next_step", text: "Synthetic: paint it" })).text, /^staged/);
  const note = (await waiting(id)).at(-1)!.id;
  await tap(u, id, "done", "todo");
  const before = await row(id);
  const all = await together(u, [note, old]);
  assert.equal(all.status, 409);
  assert.match(all.body.error, /^nothing was approved: step 1 of "Synthetic: garden shed"/);
  assert.deepEqual([await row(id), (await waiting(id)).length], [before, 2]);
  assert.equal((await web(h, u, `/projects/changes/${old}/reject`, { method: "POST" })).status, 204);
  assert.deepEqual((await together(u, [note])).body, { count: 1 });
  assert.equal((await row(id)).next_step, "Synthetic: paint it");

  // What is newer but still waits, was there before, is another step's, another board's or a blocker's doesn't count.
  const free = await put(u), elsewhere = await put(u);
  await tap(u, free, "done", "todo");
  await web(h, u, `/projects/${free}/update`, { body: { kind: "add_blocker", text: "Synthetic: rain" } });
  const first = await send(free, "in_progress");
  await send(free, "todo");
  await web(h, u, `/projects/${free}/update`, { body: { kind: "add_step", text: "Synthetic: build the frame" } });
  await tap(u, free, "done", undefined, 2);
  await web(h, u, `/projects/${free}/update`, { body: { kind: "clear_blocker", n: 1 } });
  await tap(u, elsewhere, "done", "todo");
  assert.equal((await approve(u, first)).status, 200);
  assert.equal(stateOf((await row(free)).steps[0]), "in_progress");

  // Sent in the same instant: the ids settle which is newer, the same way one by one and together.
  const same = await queue(u, "todo", ["in_progress", "done"]);
  await admin().from("project_log").update({ created_at: AT }).in("id", same.ids);
  const [lo, hi] = [...same.ids].sort(), kindOf = new Map(same.ids.map((e, i) => [e, (["in_progress", "done"] as const)[i]]));
  assert.equal((await approve(u, hi)).status, 200);
  assert.equal((await approve(u, lo)).status, 409);
  const again = await queue(u, "todo", ["in_progress", "done"]);
  await admin().from("project_log").update({ created_at: AT }).in("id", again.ids);
  const [lo2, hi2] = [...again.ids].sort(), last = (["in_progress", "done"] as const)[again.ids.indexOf(hi2)];
  assert.equal((await together(u, [hi2, lo2])).status, 200);
  assert.deepEqual([stateOf((await row(same.id)).steps[0]), stateOf((await row(again.id)).steps[0])], [kindOf.get(hi), last]);
  await set(u, { review_writes: false });
  await c.close();
});

test("an app can take back a change that still waits, and sending the same again adds nothing", async () => {
  const u = await signUp(), c = await app(u);
  await set(u, { review_writes: true });
  for (const from of STATES) for (const to of STATES) {
    if (from === to) continue;
    const cell = `${from}: ${to}, then back`, id = await put(u, from), ask = (s: State) => c.call("brain_project_update", { id, change: KIND[s], step: 1 });
    assert.match((await ask(from)).text, /^nothing changed/, cell);
    assert.match((await ask(to)).text, /^staged/, cell);
    assert.match((await ask(from)).text, /^staged/, `${cell}: the board is there already, but the change before still waits`);
    assert.match((await ask(from)).text, /^nothing changed/, `${cell}: once`);
    const ids = (await waiting(id)).map(e => e.id);
    assert.equal(ids.length, 2, cell);
    assert.equal((await together(u, ids)).status, 200, cell);
    assert.equal(stateOf((await row(id)).steps[0]), from, cell);
    assert.match((await ask(from)).text, /^nothing changed/, `${cell}: nothing waits any more`);
  }
  await set(u, { review_writes: false });
  await c.close();
});

test("a page from before says only done or not done: unticking never clears a step it didn't show as done", async () => {
  const u = await signUp();
  for (const now of STATES) for (const to of ["todo", "done"] as const) {
    const id = await put(u, now), cell = `${now}, ${to === "done" ? "ticked" : "unticked"}`;
    const r = await web(h, u, `/projects/${id}/update`, { body: { kind: KIND[to], text: null, n: 1 } });
    const refused = now === "in_progress" && to === "todo";
    assert.equal(r.status, refused ? 409 : 200, `${cell} ${JSON.stringify(r.body)}`);
    if (refused) assert.match(r.body.error, /nothing was changed\. Reload the page/);
    assert.deepEqual([stateOf((await row(id)).steps[0]), (await logs(id)).length], refused ? ["in_progress", 0] : [to, now === to ? 0 : 1], cell);
  }
  // An app isn't a page: it names the state it wants, and may say so for a step in progress.
  const c = await app(u), id = await put(u, "in_progress");
  assert.match((await c.call("brain_project_update", { id, change: "reopen_step", step: 1 })).text, /^updated .*: reopened step 1/);
  await c.close();
});

test("the older server on this database: what it can't put on the board is refused whole, and it leaves nothing of in progress on a step it marks done", async () => {
  const u = await signUp();
  // What that server sends: the whole list of steps for a change it knows, nothing for one it doesn't.
  const old = (id: string, version: number, kind: string, fields: object, log: string | null) =>
    admin().rpc("project_apply", { p_owner: u.id, p_id: id, p_version: version, p_fields: fields, p_actor: "Claude", p_kind: kind, p_text: null, p_n: 1, p_log_id: log });
  for (const from of STATES) for (const to of STATES) {
    const { id, ids: [e] } = await queue(u, from, [to]), cell = `${from} to ${to}, no fields`;
    const r = await old(id, 0, KIND[to], {}, e);
    if (from === to) { assert.ifError(r.error); continue; }
    assert.equal(r.error?.code, "PT409", cell);
    assert.deepEqual([(await row(id)).steps, (await row(id)).version, (await logs(id)).map(l => l.status)], [[STORED[from]], 0, ["staged"]], cell);
    // Straight on is no different.
    assert.equal((await old(id, 0, KIND[to], {}, null)).error?.code, "PT409", cell);
    assert.equal((await logs(id)).length, 1, cell);
    // The server that knows it can still approve it.
    assert.equal((await approve(u, e)).status, 200, cell);
  }
  assert.equal((await old(await put(u), 0, "step_done", {}, null)).error?.code, "PT409");
  // Its "done" keeps the two fields it doesn't know; its "reopen" then clears only its own.
  const id = await put(u, "in_progress"), done = { ...STORED.in_progress, done: true, done_by: "web", done_at: AT };
  assert.ifError((await old(id, 0, "step_done", { steps: [done, { ...STORED.in_progress, n: 2 }], last_step_n: 2 }, null)).error);
  assert.deepEqual((await row(id)).steps, [{ ...plain, done: true, done_by: "web", done_at: AT }, { ...STORED.in_progress, n: 2 }], "only the step that is done");
  // A change of a step that isn't there can't be logged either, and the other kinds are as before.
  assert.equal((await old(id, 1, "reopen_step", { steps: [] }, null)).error?.code, "PT409");
  assert.ifError((await old(id, 1, "delete_step", { steps: [] }, null)).error);
  assert.deepEqual((await row(id)).steps, []);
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
  const BEFORE = readFileSync("supabase/migrations/20270106000000_project_owner_edits.sql", "utf8");
  const body = () => psql("select prosrc from pg_proc where oid = 'public.project_apply(uuid, uuid, integer, jsonb, text, text, text, integer, uuid)'::regprocedure");
  const may = () => psql("select string_agg(grantee || ' ' || privilege_type, ',' order by grantee) from information_schema.routine_privileges where routine_schema = 'public' and routine_name in ('project_apply', 'project_step_state')");
  const constraint = () => psql("select pg_get_constraintdef(oid), convalidated from pg_constraint where conname = 'project_log_kind_check'");
  const before = await snapshot(), now = constraint(), ours = body(), rights = may();
  assert.doesNotMatch(rights, /anon|authenticated|PUBLIC/);
  try {
    psql(DOWN);
    assert.doesNotMatch(constraint(), /in_progress/);
    assert.match(constraint(), /\|t$/, "every row was checked against it");
    assert.equal(body(), BEFORE.split("as $$")[1].split("$$;")[0].trim(), "project_apply is the one from before, word for word");
    assert.equal(psql("select to_regprocedure('public.project_step_state(jsonb, integer)') is null"), "t");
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
  assert.deepEqual([constraint(), body(), may()], [now, ours, rights]);
  assert.equal(psql("select count(*) from pg_trigger where tgrelid = 'public.projects'::regclass and tgname = 'projects_updated_at' and tgenabled = 'O'"), "1");
  assert.equal((await tap(u, ids.todo, "in_progress", "todo")).status, 200);
});
