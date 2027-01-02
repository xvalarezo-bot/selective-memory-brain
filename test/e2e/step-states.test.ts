// Board steps in three states against the real server and local Supabase: who
// may set what (app or owner, Review on, Pause, read-only), two writers at
// once, changes that waited for Review while the step moved on, boards from
// before there was an "in progress", and the migration forwards and back. All
// data is synthetic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
const SAID: Record<State, string> = { todo: "put step 1 back to to do", in_progress: "marked step 1 in progress", done: "marked step 1 done" };
/** What the log says of an approved change that found the step there already. */
const ALREADY: Record<State, string> = { todo: "asked to put step 1 back to to do; it was already to do",
  in_progress: "asked to mark step 1 in progress; it was already in progress", done: "asked to mark step 1 done; it was already done" };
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
/** The history as the page and the apps get it, oldest first. */
const history = async (u: User, id: string) => ((await web(h, u, `/projects/${id}`)).body.log as any[]).map(e => [e.actor, e.kind, e.n, e.text]);
/** What the history must say once these changes were put on the board in this
 *  order: that it moved where it moved, and nowhere else. */
function happened(from: State, done: [actor: string, to: State][]): { end: State; log: unknown[][] } {
  let at = from;
  const log = done.map(([actor, to]) => { const moved = at !== to; at = to; return moved ? [actor, KIND[to], 1, null] : [actor, "note", 1, ALREADY[to]]; });
  return { end: at, log };
}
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

test("the table of waiting changes: every start, every pair, every order, one by one, in two selections and in one: the last one sent is what stays, and the history says what happened", async () => {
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
    const order = how === "one selection" || !newestFirst ? [0, 1] : late ? [1] : [1, 0];
    const truth = happened(from, order.map(i => [ACTORS[i], [first, second][i]]));
    assert.deepEqual([stateOf(s), truth.end], [second, second], cell);
    assert.deepEqual(await history(u, id), truth.log, cell);
    // Who the board names is who the history says moved it, or Blue from before.
    const mover = truth.log.filter(e => e[1] !== "note").at(-1)?.[0] ?? "Blue";
    if (second !== "todo") assert.equal(s.done_by ?? s.started_by, mover, cell);
    assert.deepEqual((await waiting(id)).map(e => e.id), late ? [ids[0]] : [], `${cell}: what is refused stays, to be turned down`);
    cells++;
  }
  assert.equal(cells, 162);
});

test("three waiting changes approved in any of the six orders end on the newest one approved, with the history that happened", async () => {
  const u = await signUp();
  for (const from of STATES) for (const kinds of [["done", "todo", "in_progress"], ["in_progress", "done", "todo"], ["done", "in_progress", "done"], ["todo", "in_progress", "todo"]] as State[][])
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const { id, ids } = await queue(u, from, kinds);
      let newest = -1, state: State = from;
      const on: [string, State][] = [];
      for (const i of order) {
        const cell = `${from}: ${kinds} in order ${order}, at ${i}`, stale = i < newest && kinds[i] !== state;
        assert.equal((await approve(u, ids[i])).status, stale ? 409 : 200, cell);
        if (!stale) on.push([ACTORS[i % 2], kinds[i]]);
        if (i > newest) { newest = i; state = kinds[i]; }
        assert.equal(stateOf((await row(id)).steps[0]), state, cell);
      }
      assert.equal(state, kinds[2]);
      assert.deepEqual(await history(u, id), happened(from, on).log, `${from}: ${kinds} in order ${order}`);
    }
  // And picked together, whatever the order of picking.
  for (const from of STATES) for (const kinds of [["done", "todo", "in_progress"], ["todo", "done", "todo"], ["done", "done", "done"]] as State[][]) {
    const { id, ids } = await queue(u, from, kinds), cell = `${from}: ${kinds} together`;
    assert.equal((await together(u, [ids[2], ids[0], ids[1]])).status, 200, cell);
    assert.deepEqual(await history(u, id), happened(from, kinds.map((k, i) => [ACTORS[i % 2], k])).log, cell);
  }
});

test("an approved change that changes nothing says so to apps and in the answer, and still keeps an older one off the board", async () => {
  const u = await signUp(), [blue, red] = [await app(u, "Blue"), await app(u, "Red")];
  await set(u, { review_writes: true });
  const ask = (c: typeof blue, id: string, to: State) => c.call("brain_project_update", { id, change: KIND[to], step: 1 });
  for (const from of STATES) for (const to of STATES) {
    if (from === to) continue;
    const id = await put(u, from), cell = `${from}: Blue asks for ${to}, Red takes it back`;
    await ask(blue, id, to); await ask(red, id, from);
    const [first, back] = (await waiting(id)).map(e => e.id);
    const r = await approve(u, back);
    assert.deepEqual([r.status, r.body.entry.kind, r.body.entry.n, r.body.entry.text, r.body.entry.status], [200, "note", 1, ALREADY[from], "applied"], cell);
    assert.deepEqual((await row(id)).steps, [STORED[from]], `${cell}: the step is as it was, and whose it was`);
    const text = (await blue.call("brain_project_read", { id })).text;
    assert.match(text, new RegExp(`Red: ${ALREADY[from]}$`, "m"), cell);
    assert.ok(!text.includes(`: ${SAID[from]}`) && !text.includes(`: ${SAID[to]}`), `${cell}: ${text}`);
    assert.equal((await approve(u, first)).status, 409, cell);
    assert.equal((await together(u, [first])).status, 409, cell);
    assert.deepEqual(await history(u, id), [["Red", "note", 1, ALREADY[from]]], cell);
    // What is sent after it goes on as usual.
    await web(h, u, `/projects/changes/${first}/reject`, { method: "POST" });
    await ask(blue, id, to);
    assert.equal((await approve(u, (await waiting(id))[0].id)).status, 200, cell);
    assert.deepEqual((await history(u, id)).at(-1), ["Blue", KIND[to], 1, null], cell);
  }
  // An app's own note is no such line, whatever it says: it names no step and holds nothing back.
  const id = await put(u), one = ALREADY.todo;
  await ask(blue, id, "done");
  await red.call("brain_project_update", { id, change: "note", text: one, step: 1 });
  const [done, note] = (await waiting(id)).map(e => e.id);
  assert.equal((await approve(u, note)).status, 200);
  assert.equal((await approve(u, done)).status, 200);
  assert.deepEqual(await history(u, id), [["Red", "note", null, one], ["Blue", "step_done", 1, null]]);
  assert.match((await blue.call("brain_project_read", { id })).text, /Red: note:\n\| asked to put step 1/);
  await set(u, { review_writes: false });
  await blue.close(); await red.close();
});

test("changes approved together are in the history in the order they went on, each at its own time", async () => {
  const u = await signUp(), id = await put(u), ids: string[] = [], texts = [..."abcdefgh"].map(x => `Synthetic: next ${x}`);
  for (const text of texts) {
    const { data, error } = await admin().from("project_log").insert({ owner_id: u.id, project_id: id, actor: "Blue", kind: "next_step", text, status: "staged" }).select("id").single();
    assert.ifError(error);
    ids.push(data!.id);
  }
  assert.equal((await together(u, ids)).status, 200);
  assert.deepEqual((await history(u, id)).map(e => e[3]), texts);
  assert.equal((await row(id)).next_step, texts.at(-1));
  assert.equal(new Set((await logs(id)).map(e => e.applied_at)).size, texts.length);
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

  // Only what waited can come too late: a tap goes on, even if the database gave a change it waited behind a later time.
  const ahead = await put(u, "in_progress");
  await admin().from("project_log").insert({ owner_id: u.id, project_id: ahead, actor: "Blue", kind: "step_in_progress", n: 1, status: "applied", applied_at: AT, created_at: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await tap(u, ahead, "done", "in_progress")).status, 200);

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
  assert.match((await c.call("brain_project_update", { id, change: "reopen_step", step: 1 })).text, /^updated .*: put step 1 back to to do/);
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
    if (from === to) {
      assert.ifError(r.error);
      assert.deepEqual(await history(u, id), [["Claude", "note", 1, ALREADY[to]]], cell);
      // Straight on, when two of them do the same at once, is no different.
      assert.ifError((await old(id, 1, KIND[to], {}, null)).error);
      assert.deepEqual((await history(u, id))[1], ["Claude", "note", 1, ALREADY[to]], cell);
      continue;
    }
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

const ASKED = (n = 1): Record<string, string> => ({ reopen_step: `asked to put step ${n} back to to do`, step_in_progress: `asked to mark step ${n} in progress`, step_done: `asked to mark step ${n} done` });
const DONE_AGAIN = `begin;\n${UP}\n${RECORD}\ncommit;`;
/** The server before this one on the database before this one: what it sends to
 *  approve a change, or for a tap, and how it words a line of the log. */
const older = {
  /** What it works out from the board as it reads it. */
  async fields(id: string, kind: string, actor: string) {
    const p = await row(id), [s] = p.steps;
    const moves = kind === "step_done" ? !s.done : kind === "reopen_step" ? s.done : false;
    const steps = [{ ...s, ...(kind === "step_done" ? { done: true, done_by: actor, done_at: new Date().toISOString() } : { done: false, done_by: null, done_at: null }) }];
    return { version: p.version as number, fields: moves ? { steps } : {} };
  },
  /** Ready to send. Like that server, it works the change out again when the board's version has changed. */
  async prepare(u: User, id: string, kind: string, text: string | null, log: string | null, actor: string) {
    let now = await older.fields(id, kind, actor);
    return async (): Promise<string> => {
      for (;;) {
        const { data, error } = await admin().rpc("project_apply", { p_owner: u.id, p_id: id, p_version: now.version, p_fields: now.fields, p_actor: actor, p_kind: kind, p_text: text, p_n: 1, p_log_id: log });
        if (error) return error.code;
        if (data) return "went on";
        now = await older.fields(id, kind, actor);
      }
    };
  },
  async put(u: User, id: string, kind: string, text: string | null, log: string | null, actor: string) {
    assert.equal(await (await older.prepare(u, id, kind, text, log, actor))(), "went on");
  },
  says: (e: any) => e.kind === "note" ? `note: ${e.text}` : e.kind === "step_done" ? "marked step 1 done" : e.kind === "reopen_step" ? "reopened step 1" : `?? ${e.kind}`,
};
const applied = async (id: string) => (await logs(id)).filter(e => e.status === "applied").sort((a, b) => a.applied_at < b.applied_at ? -1 : 1);

test("undone, and put in again: no request from before goes on any more, what was refused stays off, and every line is true on both servers", async () => {
  const orders: Record<number, number[][]> = { 2: [[], [0], [1], [0, 1], [1, 0]],
    3: [[], [0], [1], [2], [0, 1], [0, 2], [1, 0], [1, 2], [2, 0], [2, 1], [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] };
  interface Board { u: User; id: string; ids: string[]; kinds: State[]; cell: string; approve: number[]; state: State; old: [string, string][]; now: [string, string][]; between: number; left: number[]; grok?: string }
  const boards: Board[] = [];
  let u = await signUp();
  for (const again of [false, true]) for (const from of STATES) for (const a of STATES) for (const b of STATES) {
    const pairs = orders[2].map(o => [[a, b], o] as const), i = boards.length;
    // Every pair with every way of approving some of it before, and every three with a few.
    const threes = STATES.map((c, k) => [[a, b, c], orders[3][(i * 7 + k * 5 + (again ? 3 : 0)) % 16]] as const);
    for (const [kinds, approve] of [...pairs, ...threes]) {
      if (boards.length % 60 === 59) u = await signUp();
      boards.push({ u, id: "", ids: [], kinds: [...kinds], approve, cell: `${again ? "in again" : "undone"}: ${from}: ${kinds}, approved ${approve.join() || "none"} before`, state: from, old: [], now: [], left: [], between: again ? boards.length % 4 : -1 });
    }
  }
  const each = async (f: (b: Board, i: number) => Promise<void>, some = boards) => {
    const left = [...some.entries()];
    await Promise.all(Array.from({ length: 8 }, async () => { for (let x = left.shift(); x; x = left.shift()) await f(x[1], x[0]); }));
  };
  const say = (b: Board, actor: string, to: State) => {
    const was = b.state;
    b.state = to;
    b.old.push([actor, was === to ? `note: ${ALREADY[to]}` : to === "done" ? "marked step 1 done" : to === "in_progress" ? "note: marked step 1 in progress" : was === "done" ? "reopened step 1" : "note: put step 1 back to to do"]);
    b.now.push([actor, was === to ? ALREADY[to] : to === "done" ? "marked step 1 done" : to === "in_progress" ? "note: marked step 1 in progress" : was === "done" ? "put step 1 back to to do" : "note: put step 1 back to to do"]);
  };
  const check = async (b: Board, on: "old" | "now") => {
    const lines = (await applied(b.id)).map(e => [e.actor, on === "old" ? older.says(e) : e.kind === "note" ? (e.n ? e.text : `note: ${e.text}`) : SAID[STATES.find(s => KIND[s] === e.kind)!]]);
    assert.deepEqual([stateOf((await row(b.id)).steps[0]), lines], [b.state, b[on]], `${b.cell}, read by the ${on === "old" ? "older" : "new"} server`);
  };
  await each(async b => {
    const q = await queue(b.u, b.state, b.kinds), newest: number[] = [];
    Object.assign(b, q);
    // How it came to be in progress or done is in the log, as it is for every real board.
    if (b.state !== "todo") {
      const { error } = await admin().from("project_log").insert({ owner_id: b.u.id, project_id: b.id, actor: "Blue", kind: KIND[b.state], n: 1, status: "applied", applied_at: AT, created_at: AT });
      assert.ifError(error);
      const at = b.state;
      b.state = "todo"; say(b, "Blue", at);
    }
    for (const k of b.approve) {
      const late: boolean = newest.some(x => x > k) && b.kinds[k] !== b.state;
      assert.equal((await approve(b.u, b.ids[k])).status, late ? 409 : 200, b.cell);
      if (!late) { say(b, ACTORS[k % 2], b.kinds[k]); newest.push(k); }
    }
    b.left = b.ids.map((_, k) => k).filter(k => !newest.includes(k));
  });
  /** What still waits, approved in an order that differs from board to board. Nothing moves. */
  const rest = async (b: Board, i: number, go: (e: any) => Promise<void>) => {
    const left = (await waiting(b.id)).filter(e => e.id !== b.grok).map((e, k) => [e, b.left[k]] as const);
    assert.equal(left.length, b.left.length, b.cell);
    for (const [e, k] of i % 2 ? left.reverse() : [...left.slice(1), ...left.slice(0, 1)]) {
      assert.ok(!b.ids.includes(e.id), `${b.cell}: an id of its own`);
      assert.deepEqual([e.kind, e.n], ["note", null], b.cell);
      assert.equal(e.text, ASKED()[KIND[b.kinds[k]]], b.cell);
      await go(e);
      b.old.push([e.actor, `note: ${e.text}`]); b.now.push([e.actor, `note: ${e.text}`]);
    }
  };
  const again = boards.filter(b => b.between >= 0), undone = boards.filter(b => b.between < 0);
  try {
    psql(DOWN);
    for (const b of boards) if (b.state === "in_progress") b.state = "todo";
    await each(b => check(b, "old"));
    await each(async (b, i) => { await rest(b, i, e => older.put(b.u, b.id, e.kind, e.text, e.id, e.actor)); await check(b, "old"); }, undone);
    // Meanwhile: an app asks the older server for "done", and the owner taps there.
    await each(async b => {
      if (b.between === 0) return;
      const { data, error } = await admin().from("project_log").insert({ owner_id: b.u.id, project_id: b.id, actor: "Grok", kind: "step_done", n: 1, status: "staged" }).select("id").single();
      assert.ifError(error);
      b.grok = data!.id;
      for (const to of b.between === 1 ? [] : b.state === "done" ? ["todo"] as const : b.between === 2 ? ["done"] as const : ["done", "todo"] as const) {
        await older.put(b.u, b.id, KIND[to], null, null, "web");
        say(b, "web", to);
      }
    }, again);
    await each(b => check(b, "old"), again);
    psql(DONE_AGAIN);
    await each(b => check(b, "now"));
    await each(async (b, i) => {
      await rest(b, i, async e => assert.equal((await approve(b.u, e.id)).status, 200, b.cell));
      if (b.grok) {
        // Sent before the owner's taps: refused if it would undo them.
        const late: boolean = b.between > 1 && b.state !== "done";
        assert.equal((await approve(b.u, b.grok)).status, late ? 409 : 200, b.cell);
        if (!late) say(b, "Grok", "done");
      }
      await check(b, "now");
    }, again);
    // Twice round: what was noted stays as it is, and what waits by now is noted too.
    psql(DOWN);
    await each(b => check(b, "old"));
    const grok = again.filter(b => b.grok && b.between > 1 && b.state !== "done");
    assert.ok(grok.length);
    await each(async b => {
      const [e] = await waiting(b.id);
      assert.deepEqual([e.kind, e.text], ["note", ASKED().step_done], b.cell);
      await older.put(b.u, b.id, e.kind, e.text, e.id, e.actor);
      b.old.push(["Grok", `note: ${e.text}`]);
      await check(b, "old");
    }, grok);
  } finally { psql(DONE_AGAIN); }
});

/** A way to the database that holds back every write to a board, an approval or a request until it is opened. */
async function gate() {
  let open = () => {}, held = 0;
  const opened = new Promise<void>(r => { open = r; });
  const server = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const part of req) body.push(part as Buffer);
    if (/\/rpc\/(project_apply|review_bulk)/.test(req.url!) || (/\/project_log/.test(req.url!) && ["POST", "DELETE"].includes(req.method!))) { held++; await opened; }
    const { host: _, connection: __, "content-length": ___, ...headers } = req.headers as Record<string, string>;
    const r = await fetch(process.env.SUPABASE_URL + req.url!, { method: req.method, headers, body: body.length ? Buffer.concat(body) : undefined });
    const { "content-encoding": ____, "content-length": _____, "transfer-encoding": ______, ...back } = Object.fromEntries(r.headers);
    res.writeHead(r.status, back).end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, open, held: () => held, stop: () => new Promise(r => server.close(r)) };
}

for (const again of [false, true]) test(`what either server had prepared before the undo and the database gets after it${again ? ", with the migration in again" : ""}: no request moves a step, and a step moves only with its line`, async () => {
  const g = await gate(), slow = await startServer({ supabaseUrl: g.url });
  const quiet = await signUp(), asks = await signUp({ review: "on" });
  const [straight, staged] = await Promise.all([quiet, asks].map(async (u, i) => mcp(slow, (await personalToken(h, u, "write", i ? "Red" : "Blue")).token)));
  interface Held { cell: string; u: User; id: string; from: State; go: () => Promise<number | string>; answer: number | RegExp | string; moved?: State; by?: string; asked?: State; before?: any; log?: any[]; wait?: any[] }
  const cases: Held[] = [];
  const add = async (u: User, from: State, cell: string, make: (id: string) => Promise<Pick<Held, "go" | "answer" | "moved" | "by" | "asked">>) => {
    const id = await put(u, from);
    cases.push({ cell: `${from}: ${cell}`, u, id, from, ...await make(id) });
  };
  /** A request that waits, and one in the same project that has nothing to do with a step. */
  const ask = async (u: User, id: string, kind: State) => {
    const { data, error } = await admin().from("project_log").insert([{ owner_id: u.id, project_id: id, actor: "Blue", kind: KIND[kind], n: 1, text: null, status: "staged" },
      { owner_id: u.id, project_id: id, actor: "Blue", kind: "next_step", n: null, text: "Synthetic: paint it", status: "staged" }]).select("id");
    assert.ifError(error);
    return data!.map(e => e.id as string);
  };
  const change = (id: string) => ({ kind: "change", id });
  for (const from of STATES) {
    for (const to of STATES) {
      await add(asks, from, `the newer server approves ${to}`, async id => { const [e] = await ask(asks, id, to); return { go: async () => (await web(slow, asks, `/projects/changes/${e}/approve`, { method: "POST" })).status, answer: 404 }; });
      await add(asks, from, `the newer server approves a selection with ${to}`, async id => { const es = await ask(asks, id, to); return { go: async () => (await web(slow, asks, "/review/bulk", { body: { action: "approve", items: es.map(change) } })).status, answer: 404 }; });
      // The older server works out the board first, and again when the board's version has changed.
      for (const bumped of [false, true]) await add(asks, from, `the older server approves ${to}${bumped ? ", and the board changes too" : ""}`, async id => {
        const [e] = await ask(asks, id, to), send = await older.prepare(asks, id, KIND[to], null, e, "Blue");
        return { go: async () => { if (bumped) await admin().from("projects").update({ version: (await row(id)).version + 1 }).eq("id", id); return send(); }, answer: "P0002" };
      });
      await add(asks, from, `the older server approves a selection with ${to}`, async id => {
        const es = await ask(asks, id, to), args = await older.fields(id, KIND[to], "Blue");
        const items = [{ ...change(es[0]), version: args.version, fields: args.fields }, { ...change(es[1]), version: args.version + 1, fields: { next_step: "Synthetic: paint it" } }];
        return { go: async () => (await admin().rpc("review_bulk_rules", { p_rules: false, p_owner: asks.id, p_action: "approve", p_items: items, p_max_per_memory: 20, p_max_links: 0 })).error?.code ?? "went on", answer: "P0002" };
      });
      await add(asks, from, `turning ${to} down`, async id => { const [e] = await ask(asks, id, to); return { go: async () => (await web(slow, asks, `/projects/changes/${e}/reject`, { method: "POST" })).status, answer: 404 }; });
      await add(asks, from, `turning a selection with ${to} down`, async id => { const es = await ask(asks, id, to); return { go: async () => (await web(slow, asks, "/review/bulk", { body: { action: "reject", items: es.map(change) } })).status, answer: 404 }; });
      if (from === to) continue;
      // What the undone database can't hold is refused whole. A step that was in progress has moved meanwhile, so its tap is made on an older view.
      const fits = again || to !== "in_progress", fresh = from !== "in_progress";
      await add(quiet, from, `the owner taps to ${to}`, async id => ({ go: async () => (await web(slow, quiet, `/projects/${id}/update`, { body: { kind: KIND[to], text: null, n: 1, expect: from } })).status,
        ...(!fresh ? { answer: to === "todo" ? 200 : 409 } : fits ? { answer: 200, moved: to, by: "web" } : { answer: 500 }) }));
      await add(quiet, from, `an app sets ${to}`, async id => ({ go: async () => (await straight.call("brain_project_update", { id, change: KIND[to], step: 1 })).text,
        ...(!fresh && to === "todo" ? { answer: /^nothing changed/ } : fits ? { answer: /^updated /, moved: to, by: "Blue" } : { answer: /error/i }) }));
      await add(asks, from, `an app asks for ${to}`, async id => ({ go: async () => (await staged.call("brain_project_update", { id, change: KIND[to], step: 1 })).text,
        ...(again || to === "done" ? { answer: /^staged for review/, asked: to } : { answer: /error/i }) }));
      if (to !== "in_progress") await add(quiet, from, `the owner taps to ${to} on the older server`, async id => {
        const send = await older.prepare(quiet, id, KIND[to], null, null, "web"), moves = (to === "done") !== (from === "done");
        // That server sends nothing for a tap that changes nothing on its board.
        return moves ? { go: send, answer: "went on", moved: to, by: "web" } : { go: async () => "went on", answer: "went on" };
      });
    }
  }
  try {
    const sent = cases.map(c => /newer server|turning|taps to \w+$|an app/.test(c.cell) ? c.go().catch((e: Error) => e.message) : null);
    for (let i = 0; g.held() < sent.filter(Boolean).length; i++) { assert.ok(i < 600, `${g.held()} held`); await new Promise(r => setTimeout(r, 25)); }
    psql(DOWN);
    if (again) psql(DONE_AGAIN);
    await Promise.all(cases.map(async c => { c.before = await row(c.id); c.log = await applied(c.id); c.wait = await waiting(c.id); }));
    for (const c of cases) assert.equal(stateOf(c.before.steps[0]), c.from === "in_progress" ? "todo" : c.from, c.cell);
    g.open();
    await Promise.all(cases.map(async (c, i) => {
      const said = await (sent[i] ?? c.go()), after = await row(c.id), log = await applied(c.id), wait = await waiting(c.id);
      if (c.answer instanceof RegExp) assert.match(String(said), c.answer, c.cell); else assert.equal(said, c.answer, c.cell);
      assert.equal(stateOf(after.steps[0]), c.moved ?? stateOf(c.before.steps[0]), c.cell);
      assert.deepEqual(log.slice(c.log!.length).map(e => [e.actor, e.kind, e.n, e.text]), c.moved ? [[c.by, KIND[c.moved], 1, null]] : [], `${c.cell}: the history`);
      assert.deepEqual(log.slice(0, c.log!.length), c.log, c.cell);
      assert.equal(after.next_step, null, `${c.cell}: the rest of a selection stays with it`);
      assert.deepEqual(wait.filter(e => c.wait!.some(w => w.id === e.id)), c.wait, `${c.cell}: what waits still waits`);
      assert.deepEqual(wait.slice(c.wait!.length).map(e => [e.actor, e.kind, e.n]), c.asked ? [["Red", KIND[c.asked], 1]] : [], c.cell);
    }));
  } finally {
    g.open(); psql(DONE_AGAIN);
    await Promise.all([straight.close(), staged.close()]);
    await slow.stop(); await g.stop();
  }
});

test("changes the database was in the middle of when the undo ran: it waits for them, they wait for it, and too long a wait undoes nothing", async () => {
  const u = await signUp(), call = (a: Record<string, unknown>) => `select public.project_apply('${u.id}', '${a.p_id}', ${a.p_version}, '${JSON.stringify(a.p_fields)}'::jsonb, '${a.p_actor}', '${a.p_kind}', null, 1, ${a.p_log_id ? `'${a.p_log_id}'` : "null"});`;
  const session = (sql: string) => new Promise<string>(done => {
    const p = spawn("psql", [DB, "-X", "-qtA", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", d => { out += d; }); p.stderr.on("data", d => { out += d; }); p.on("close", code => done(code ? out : ""));
    p.stdin.end(sql);
  });
  const nap = (ms: number) => new Promise(r => setTimeout(r, ms));
  const sleeping = async (n: number) => { while (psql("select count(*) from pg_stat_activity where wait_event = 'PgSleep'") !== String(n)) await nap(20); };
  try {
    // Saved but not committed: an approval, a tap, and a request.
    const approved = await queue(u, "todo", ["done", "todo"]), tapped = await put(u, "done"), asked = await put(u);
    const args = { p_id: approved.id, p_actor: "Claude", p_kind: "step_done", p_version: 0, p_fields: (await older.fields(approved.id, "step_done", "Claude")).fields, p_log_id: approved.ids[0] };
    const under = [session(`begin; ${call(args)} select pg_sleep(1); commit;`),
      session(`begin; ${call({ p_id: tapped, p_actor: "web", p_kind: "reopen_step", p_version: 0, p_fields: (await older.fields(tapped, "reopen_step", "web")).fields })} select pg_sleep(1); commit;`),
      session(`begin; insert into public.project_log (project_id, owner_id, actor, kind, n, status) values ('${asked}', '${u.id}', 'Red', 'step_in_progress', 1, 'staged'); select pg_sleep(1); commit;`)];
    await sleeping(3);
    assert.equal(await session(DOWN), "");
    assert.deepEqual(await Promise.all(under), ["", "", ""]);
    const lines = async (id: string) => (await logs(id)).map(e => [e.status, e.kind, e.text]);
    assert.deepEqual([stateOf((await row(approved.id)).steps[0]), (await lines(approved.id)).sort()], ["done", [["applied", "step_done", null], ["staged", "note", ASKED().reopen_step]]]);
    assert.deepEqual([stateOf((await row(tapped)).steps[0]), await lines(tapped)], ["todo", [["applied", "note", "put step 1 back to to do"]]], "its line of done is from before the log of this board");
    assert.deepEqual([stateOf((await row(asked)).steps[0]), await lines(asked)], ["todo", [["staged", "note", ASKED().step_in_progress]]]);
    psql(DONE_AGAIN);

    // Requests that are saved but not committed, with nothing else under way: of each state.
    const unseen = await Promise.all(STATES.map(async to => ({ to, id: await put(u) })));
    const inserts = unseen.map(a => session(`begin; insert into public.project_log (project_id, owner_id, actor, kind, n, status) values ('${a.id}', '${u.id}', 'Red', '${KIND[a.to]}', 1, 'staged'); select pg_sleep(0.6); commit;`));
    await sleeping(3);
    assert.equal(await session(DOWN), "");
    assert.deepEqual(await Promise.all(inserts), ["", "", ""]);
    for (const a of unseen) assert.deepEqual(await lines(a.id), [["staged", "note", ASKED()[KIND[a.to]]]], a.to);
    psql(DONE_AGAIN);

    // Halfway: an approval holds the board and wants the log, one in a selection holds its line and wants the board.
    for (const first of ["select 1 from public.projects where id = '$1' for update", "select 1 from public.project_log where id = '$2' for update"]) {
      const half = await queue(u, "in_progress", ["done", "todo"]);
      const rest = { ...args, p_id: half.id, p_log_id: half.ids[0], p_fields: (await older.fields(half.id, "step_done", "Claude")).fields };
      const going = session(`begin; ${first.replace("$1", half.id).replace("$2", half.ids[0])}; select pg_sleep(0.6); ${call(rest)} commit;`);
      await sleeping(1);
      assert.deepEqual([await session(DOWN), await going], ["", ""], first);
      assert.deepEqual([stateOf((await row(half.id)).steps[0]), (await lines(half.id)).sort()], ["done", [["applied", "step_done", null], ["staged", "note", ASKED().reopen_step]]], first);
      psql(DONE_AGAIN);
    }

    // Called while the undo runs: an approval and a tap of each state.
    const late = await queue(u, "todo", ["done"]), taps = await Promise.all(STATES.map(async from => ({ from, id: await put(u, from) })));
    const one = { ...args, p_id: late.id, p_log_id: late.ids[0], p_fields: (await older.fields(late.id, "step_done", "Claude")).fields };
    const undo = session(DOWN.replace(/commit;\s*$/, "select pg_sleep(1); commit;"));
    await sleeping(1);
    const answers = await Promise.all([session(call(one)), ...taps.map(async t => {
      const kind = t.from === "done" ? "reopen_step" : "step_done";
      return session(call({ p_id: t.id, p_actor: "web", p_kind: kind, p_version: 0, p_fields: { steps: [{ ...plain, done: kind === "step_done", done_by: kind === "step_done" ? "web" : null, done_at: kind === "step_done" ? AT : null }] } }));
    })]);
    assert.equal(await undo, "");
    assert.match(answers[0], /no change waiting/);
    assert.deepEqual([stateOf((await row(late.id)).steps[0]), await lines(late.id)], ["todo", [["staged", "note", ASKED().step_done]]]);
    for (const [i, t] of taps.entries()) {
      const was = t.from === "in_progress" ? "todo" : t.from, now = stateOf((await row(t.id)).steps[0]);
      // It goes on with its line, or finds that the board or the function changed and does nothing.
      if (now === was) { assert.deepEqual(await lines(t.id), [], t.from); assert.ok(t.from === "in_progress" || answers[i + 1], t.from); }
      else assert.deepEqual([answers[i + 1], await lines(t.id)], ["", [["applied", KIND[now], null]]], t.from);
    }
    psql(DONE_AGAIN);

    // Something holds a board for longer than the undo waits.
    assert.match(DOWN, /for i in 1\.\.100 loop[\s\S]*pg_sleep\(0\.05\)/, "5 seconds");
    const busy = await queue(u, "in_progress", ["done"]), was = [await row(busy.id), await logs(busy.id)];
    const hold = session(`begin; select 1 from public.projects where id = '${busy.id}' for update; select pg_sleep(1); commit;`);
    await sleeping(1);
    assert.match(await session(DOWN.replace("1..100", "1..4")), /nothing was undone\. Run this again/);
    await hold;
    assert.deepEqual([await row(busy.id), await logs(busy.id)], was);
    assert.equal((await approve(u, busy.ids[0])).status, 200, "and everything works as before");
  } finally { psql(DONE_AGAIN); }
});

test("the migration: nothing on a board or in its log changes going forward, and going back keeps what the older server can hold", async () => {
  const u = await signUp();
  const ids = { todo: await put(u), in_progress: await put(u, "in_progress"), done: await put(u, "done") };
  const two = { ...STORED.in_progress, n: 2, text: "Synthetic: build the frame" };
  await admin().from("projects").update({ steps: [STORED.done, two, { ...plain, n: 3 }], last_step_n: 3 }).eq("id", ids.in_progress);
  let at = 0;
  const line = (kind: string, n: number | null, status: string) => ({ owner_id: u.id, project_id: ids.in_progress, actor: "Blue", kind, n, status, applied_at: status === "applied" ? new Date(Date.parse(AT) + 1000 * at++).toISOString() : null });
  const { error } = await admin().from("project_log").insert([line("step_in_progress", 2, "applied"), line("step_in_progress", 3, "staged"), line("step_done", 1, "applied"),
    line("reopen_step", 2, "applied"), line("reopen_step", 1, "applied"), line("reopen_step", 3, "applied"), line("reopen_step", 1, "staged"), line("step_done", 3, "staged"), line("step_done", 1, "staged"),
    { ...line("note", 1, "applied"), text: ALREADY.todo }, { ...line("note", null, "staged"), text: "Synthetic: a note" }]);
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
    // What happened stays said, in words the older server can't turn into more: steps 2 and 3 were never done that it
    // knows of, so they were never "reopened". What only waits becomes a note of what was asked, which changes no step.
    const noted = (e: any) => !Object.values(KIND).includes(e.kind) ? e
      : e.status === "staged" ? { ...e, kind: "note", n: null, text: ASKED(e.n)[e.kind] }
      : e.kind === "step_in_progress" ? { ...e, kind: "note", n: null, text: `marked step ${e.n} in progress` }
      : e.kind === "reopen_step" && e.n !== 1 ? { ...e, kind: "note", n: null, text: `put step ${e.n} back to to do` } : e;
    // The waiting ones get ids of their own; nothing else points at them.
    const ids_ = (log: any[], staged: boolean) => log.filter(e => (e.status === "staged" && e.kind !== "note") === staged).map(e => e.id);
    const plainly = (log: any[]) => log.map(({ id: _, ...e }) => JSON.stringify(e)).sort();
    assert.deepEqual(plainly(back.log), plainly(before.log.map(noted)));
    const kept = new Set(back.log.map(e => e.id));
    assert.deepEqual([ids_(before.log, false).every(e => kept.has(e)), ids_(before.log, true).some(e => kept.has(e))], [true, false]);
    // A backup from before the undo doesn't fit a database without the migration.
    assert.match((await admin().from("project_log").insert(before.log.filter(e => e.kind === "step_in_progress").map(({ id: _, ...e }) => e))).error!.code, /23514/);
    // That server sends no fields for a note; the board stays, and the log says no more than was asked.
    for (const e of back.log.filter(e => e.status === "staged" && e.kind === "note")) {
      const steps = (await row(ids.in_progress)).steps, { error } = await admin().rpc("project_apply", { p_owner: u.id, p_id: ids.in_progress,
        p_version: (await row(ids.in_progress)).version, p_fields: {}, p_actor: "Blue", p_kind: "note", p_text: e.text, p_n: null, p_log_id: e.id });
      assert.ifError(error);
      assert.deepEqual([(await row(ids.in_progress)).steps, (await logs(ids.in_progress)).find(l => l.id === e.id).text], [steps, e.text]);
      assert.match(e.text, /^asked to|^Synthetic/);
    }
    const old = await snapshot();
    // The new server on the older database: that one change fails whole, and the other two work.
    const failed = await tap(u, ids.todo, "in_progress", "todo");
    assert.equal(failed.status, 500);
    assert.deepEqual([(await row(ids.todo)).steps, await logs(ids.todo)], [[plain], []]);
    assert.equal((await tap(u, ids.todo, "done", "todo")).status, 200);
    assert.equal((await tap(u, ids.todo, "todo", "done")).status, 200);
    psql(`begin;\n${UP}\ncommit;`);
    assert.deepEqual(await snapshot().then(s => [s.rows[1], s.rows[2], s.log]), [old.rows[1], old.rows[2], old.log], "forwards changes no row");
    // With the migration in, that backup goes in, and the undo script leaves what it left the first time.
    await admin().from("project_log").delete().eq("project_id", ids.in_progress);
    assert.ifError((await admin().from("project_log").insert(before.log)).error);
    assert.ifError((await admin().from("projects").update({ steps: before.rows[1].steps }).eq("id", ids.in_progress)).error);
    psql(DOWN);
    assert.deepEqual([(await row(ids.in_progress)).steps, plainly(await logs(ids.in_progress))], [back.rows[1].steps, plainly(back.log)]);
  } finally {
    // Whatever failed above, the next file finds the database as the migrations leave it.
    psql(`begin;\n${UP}\n${RECORD}\ncommit;`);
  }
  assert.deepEqual([constraint(), body(), may()], [now, ours, rights]);
  assert.equal(psql("select count(*) from pg_trigger where tgrelid = 'public.projects'::regclass and tgname = 'projects_updated_at' and tgenabled = 'O'"), "1");
  assert.equal((await tap(u, ids.todo, "in_progress", "todo")).status, 200);
});
