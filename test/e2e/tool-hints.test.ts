// The hints on the tools (src/mcp-hints.ts) against what the tools really do:
// each one marked as a read is called for real, each one marked as safe to
// repeat is called twice, each one that says it only adds may touch nothing that
// was there but its own marks, and every table that holds anything of the account
// must be the same after as before. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { admin, agreeToOpenAI, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness } from "./harness.js";

/** The larger recall model, with a made-up provider: searches run on it once an account agrees. */
const LARGER = { provider: "hash-large" as const, floor: 0.4, top: 2, startsAt: 0 };
let on: Harness, off: Harness;
before(async () => { [on, off] = await Promise.all([startServer({ sharing: true, recall: LARGER }), startServer()]); });
after(async () => { await Promise.all([on.stop(), off.stop()]); });

/** Every table, by the columns that say whose rows they are. Nothing is left
 *  out unsaid: backup/tables.txt names every table there is, and one that is in
 *  neither list here fails the test below. */
const OWNED: Record<string, string[]> = {
  memories: ["owner_id"], memory_cues: ["owner_id"], memory_links: ["owner_id"], memory_provenance: ["owner_id"], dream_proposals: ["owner_id"],
  todos: ["owner_id"], projects: ["owner_id"], project_log: ["owner_id"], rooms: ["owner_id"], room_turns: ["owner_id"], room_presence: ["owner_id"],
  brain_sessions: ["owner_id"], session_recalls: ["owner_id"], sleep_cycles: ["owner_id"], brain_maintenance: ["owner_id"], brain_settings: ["owner_id"],
  library_requests: ["owner_id"], access_tokens: ["owner_id"], profiles: ["owner_id"], username_holds: ["owner_id"], blocks: ["owner_id", "blocked_id"],
  friendships: ["owner_id", "friend_id"], friend_requests: ["sender_id", "recipient_id"], friend_holds: ["owner_id"], friend_invites: ["owner_id", "used_by"],
  friend_sent: ["sender_id", "target_id"], memory_shares: ["sender_id", "recipient_id"], social_attempts: ["owner_id"],
  import_runs: ["owner_id"], import_run_pieces: ["owner_id"], import_run_chunks: ["owner_id"],
  migration_runs: ["owner_id"], migration_map: ["owner_id"], migration_links: ["owner_id"], migration_todos: ["owner_id"],
  billing_accounts: ["owner_id"], billing_places: ["owner_id"],
  legal_acceptances: ["owner_id"], disclaimer_acceptances: ["owner_id"], openai_consent: ["owner_id"], openai_consent_log: ["owner_id"], openai_consent_nos: ["owner_id"],
  oauth_codes: ["owner_id"],
};
const NOT_COMPARED: Record<string, string> = {
  account_limits: "counts every call, so that there can't be too many", openai_spend_accounts: "counts what a search by meaning costs",
  openai_spend_daily: "the whole service's count, no account's", admin_daily: "the whole service's count, no account's", admin_embedding_daily: "the whole service's count, no account's",
  admin_recall_changes: "the service owner's own settings", oauth_clients: "the apps that registered, no account's",
};
/** Every connection notes when it was last used, whatever it calls. */
const withoutUse = ({ last_used_at: _, ...row }: Record<string, unknown>) => row;

async function everything(ownerId: string) {
  return Object.fromEntries(await Promise.all(Object.entries(OWNED).map(async ([table, owners]) => {
    const { data, error } = await admin().from(table).select("*").or(owners.map(o => `${o}.eq.${ownerId}`).join(","));
    assert.equal(error, null, `${table}: ${error?.message}`);
    return [table, data!.map(r => JSON.stringify(withoutUse(r))).sort()] as const;
  })));
}
type Held = Awaited<ReturnType<typeof everything>>;
const changed = (a: Held, b: Held) => Object.keys(OWNED).filter(t => JSON.stringify(a[t]) !== JSON.stringify(b[t])).sort();

/** Cues still without their vector for the larger recall model. */
async function missing(ownerId: string) {
  const { count, error } = await admin().from("memory_cues").select("id", { count: "exact", head: true }).eq("owner_id", ownerId).eq("kind", "semantic").is("embedding_large", null);
  assert.equal(error, null, error?.message);
  return count!;
}
/** What was there before and isn't there as it was: "table: the columns that changed", or "gone". */
function touched(was: Held, is: Held): string[] {
  const out = new Set<string>();
  for (const t of Object.keys(OWNED)) {
    const now = new Set(is[t]), old = new Set(was[t]), rest = is[t].filter(r => !old.has(r)).map(r => JSON.parse(r));
    for (const r of was[t].filter(r => !now.has(r)).map(r => JSON.parse(r))) {
      // The same row after the change: by its id, or else by what a presence or a seen memory belongs to.
      const key = "id" in r ? ["id"] : Object.keys(r).filter(k => /_id$|^actor$/.test(k));
      const same = rest.find(x => key.every(k => x[k] === r[k]));
      out.add(same ? `${t}: ${Object.keys(r).filter(k => JSON.stringify(r[k]) !== JSON.stringify(same[k])).sort().join(", ")}` : `${t}: gone`);
    }
  }
  return [...out].sort();
}

test("every table is compared, or left out here with a reason", () => {
  const tables = [...readFileSync("backup/tables.txt", "utf8").matchAll(/^public\.(\w+)\s+(?:backup|skip)$/gm)].map(m => m[1]);
  assert.ok(tables.length > 40);
  assert.deepEqual([...Object.keys(OWNED), ...Object.keys(NOT_COMPARED)].sort(), tables.sort());
});

test("every tool marked as a read leaves the account exactly as it was", async () => {
  const [ana, ben] = await Promise.all([signUp(), signUp()]);
  await agreeToOpenAI(ben.id);
  const [anaName, benName] = [await withUsername(on, ana), await withUsername(on, ben)];
  // A friend's share to preview, and another person's request still waiting.
  assert.equal((await web(on, ana, "/friends/requests", { body: { username: benName } })).status, 202);
  const ask = (await web(on, ben, "/friends")).body.incoming[0];
  assert.equal((await web(on, ben, `/friends/requests/${ask.id}/accept`, { body: {} })).status, 200);
  const theirs = await web(on, ana, "/memories", { body: { summary: "Synthetic lighthouse tour", cues: ["lighthouse tour"] } });
  assert.equal((await web(on, ana, "/shares", { body: { friend: benName, memory_id: theirs.body.id } })).status, 201);

  const c = await mcp(on, (await personalToken(on, ben)).token);
  const call = async (tool: string, args: object) => { const r = await c.call(tool, args as any); assert.equal(r.isError, false, `${tool}: ${r.text}`); return r.text; };
  const [a, b] = idsIn(await call("brain_write", { memories: [{ summary: "Synthetic kayak rental", cues: ["kayak rental"] }, { summary: "Synthetic river map", cues: ["river map"] }] }));
  await call("brain_link_add", { from: a, to: b, type: "related" });
  await call("brain_todo_add", { text: "Synthetic buy rope" });
  const [project] = idsIn(await call("brain_project_open", { title: "Synthetic trip", goal: "A plan" }));
  const room = /room ([0-9a-f-]{36})/.exec(await call("brain_room_open", { topic: "Synthetic route" }))![1];
  const [share] = idsIn(await call("brain_shares_list", {}));

  const ARGS: Record<string, [object, RegExp]> = {
    brain_recall: [{ query: "kayak rental", include_linked: true }, /river map/], brain_recall_deep: [{ id: a }, /kayak rental/],
    brain_timeline: [{ around: new Date().toISOString().slice(0, 10) }, /river map/], brain_status: [{}, /active/], brain_memory_cue_audit: [{}, /cue/],
    brain_todo_list: [{}, /buy rope/], brain_project_list: [{}, /Synthetic trip/], brain_project_read: [{ id: project }, /A plan/], brain_link_list: [{ id: a }, /river map/],
    brain_friends_list: [{}, new RegExp(anaName)], brain_shares_list: [{}, new RegExp(anaName)], brain_share_preview: [{ id: share }, /lighthouse tour/],
  };
  const { tools } = await c.client.listTools();
  assert.deepEqual(tools.filter(t => t.annotations?.readOnlyHint).map(t => t.name).sort(), Object.keys(ARGS).sort());
  const before = await everything(ben.id);
  // No cue has its larger vector yet: the time a search could be tempted to fill them in.
  assert.ok((await missing(ben.id)) > 0);
  for (const [tool, [args, found]] of Object.entries(ARGS)) {
    // It has to have found something, or changing nothing would prove nothing.
    assert.match(await call(tool, args), found, tool);
    assert.deepEqual(changed(before, await everything(ben.id)), [], `${tool} changed something`);
  }

  // On a read-only connection, reading a room is a read too.
  const ro = await mcp(on, (await personalToken(on, ben, "read")).token), roTools = (await ro.client.listTools()).tools;
  assert.deepEqual(roTools.filter(t => t.annotations?.readOnlyHint).map(t => t.name).sort(), [...Object.keys(ARGS), "brain_room_read"].sort());
  const start = await everything(ben.id);
  for (const [tool, [args, found]] of Object.entries({ ...ARGS, brain_room_read: [{ room_id: room }, /Synthetic route/] as const })) {
    const r = await ro.call(tool, args as any);
    assert.match(r.text, found, tool);
    assert.deepEqual(changed(start, await everything(ben.id)), [], `${tool}, read-only, changed something`);
  }
  await ro.close(); await c.close();
});

test("with the larger recall model on, a search saves no vector however often it runs; the next sweep does", async () => {
  const u = await signUp();
  await agreeToOpenAI(u.id);
  const c = await mcp(on, (await personalToken(on, u)).token), ro = await mcp(on, (await personalToken(on, u, "read", "Reader")).token);
  // More cues than one sweep fills in.
  for (let n = 0; n < 2; n++) {
    const r = await c.call("brain_write", { memories: Array.from({ length: 14 }, (_, i) => ({ summary: `Synthetic item ${n * 14 + i}`, cues: [`shelf number ${n * 14 + i}`] })) });
    assert.equal(r.isError, false, r.text);
  }
  const was = await everything(u.id), waiting = await missing(u.id);
  assert.ok(waiting > 50, String(waiting));
  for (const conn of [c, ro]) for (const time of ["once", "again", "a third time"]) {
    assert.match((await conn.call("brain_recall", { query: "shelf number 7" })).text, /Synthetic item 7\b/, time);
    assert.deepEqual(changed(was, await everything(u.id)), [], `brain_recall, ${time}`);
  }
  await ro.call("brain_sweep", { message: "nothing in common" });
  assert.equal(await missing(u.id), waiting - 50);
  await ro.call("brain_sweep", { message: "nothing in common" });
  assert.equal(await missing(u.id), 0);
  // Now that none is missing, a search runs on the larger model (recall-large.test.ts counts its calls), and still writes nothing.
  const full = await everything(u.id);
  assert.match((await c.call("brain_recall", { query: "shelf number 7" })).text, /Synthetic item 7\b/);
  assert.deepEqual(changed(full, await everything(u.id)), []);
  await ro.close(); await c.close();
});

test("with write access a wake and a sweep use up a due reminder, and say they change things; a read-only connection leaves it, and only adds", async () => {
  const u = await signUp();
  const c = await mcp(off, (await personalToken(off, u)).token), ro = await mcp(off, (await personalToken(off, u, "read", "Reader")).token);
  const destructive = async (conn: typeof c, tool: string) => (await conn.client.listTools()).tools.find(t => t.name === tool)!.annotations!.destructiveHint;
  const due = async (what: string) => assert.equal((await c.call("brain_write", { memories: [{ summary: `Synthetic ${what}`, cues: [what], remind_at: new Date(Date.now() - 60_000).toISOString() }] })).isError, false);
  const DO = { brain_wake: {}, brain_sweep: { message: "nothing in common" } };
  for (const [tool, args] of Object.entries(DO)) {
    const what = `${tool.slice(6)} the ferns`;
    await due(what);
    // Read-only: shown, and still there for the next chat. Nothing that was there has changed.
    assert.equal(await destructive(ro, tool), false, tool);
    for (const time of ["once", "again"]) {
      const was = await everything(u.id);
      assert.match((await ro.call(tool, args as any)).text, new RegExp(what), `${tool}, read-only, ${time}`);
      assert.deepEqual(touched(was, await everything(u.id)), [], `${tool}, read-only, ${time}`);
    }
    // With write access: shown once, marked as given, and gone from the next chat.
    assert.equal(await destructive(c, tool), true, tool);
    const was = await everything(u.id);
    assert.match((await c.call(tool, args as any)).text, new RegExp(what), tool);
    assert.ok(touched(was, await everything(u.id)).some(t => /^memory_cues: .*fired_at/.test(t)), tool);
    for (const next of ["brain_wake", "brain_sweep"] as const) assert.doesNotMatch((await c.call(next, DO[next] as any)).text, new RegExp(what), `${next} after ${tool}`);
  }
  await ro.close(); await c.close();
});

test("every tool that says it only adds leaves what was there as it was, but for the app's own marks", async () => {
  const [ana, ben, eva] = await Promise.all([signUp(), signUp(), signUp()]);
  await agreeToOpenAI(ben.id);
  const [anaName, benName, evaName] = [await withUsername(on, ana), await withUsername(on, ben), await withUsername(on, eva)];
  assert.equal((await web(on, ana, "/friends/requests", { body: { username: benName } })).status, 202);
  const ask = (await web(on, ben, "/friends")).body.incoming[0];
  assert.equal((await web(on, ben, `/friends/requests/${ask.id}/accept`, { body: {} })).status, 200);
  const theirs = await web(on, ana, "/memories", { body: { summary: "Synthetic lighthouse tour", cues: ["lighthouse tour"] } });
  assert.equal((await web(on, ana, "/shares", { body: { friend: benName, memory_id: theirs.body.id } })).status, 201);
  const c = await mcp(on, (await personalToken(on, ben)).token), ro = await mcp(on, (await personalToken(on, ben, "read", "Reader")).token);
  const ok = async (conn: typeof c, tool: string, args: object = {}) => { const r = await conn.call(tool, args as any); assert.equal(r.isError, false, `${tool}: ${r.text}`); return r.text; };
  // A due reminder, a to-do, a board, a link and close pairs to dream of are there already.
  const ids = idsIn(await ok(c, "brain_write", { memories: ["kayak rental", "river map", "blue tent", "blue tents", "camp stove", "camp stoves"].map((n, i) => ({ summary: `Synthetic ${n}`, cues: [n], ...(i ? {} : { remind_at: new Date(Date.now() - 60_000).toISOString() }) })) }));
  await ok(c, "brain_todo_add", { text: "Synthetic buy rope" }); await ok(c, "brain_project_open", { title: "Synthetic trip", goal: "A plan" });
  await ok(c, "brain_link_add", { from: ids[2], to: ids[4], type: "related" });
  const yes = { user_confirmed: true }, message = "where is the kayak rental", topic = "Synthetic route";
  let room_id = "", request_id = "";
  const DO: [string, () => object][] = [
    ["brain_room_open", () => ({ topic })], ["brain_room_open", () => ({ topic })], ["brain_room_read", () => ({ room_id })],
    ["brain_room_post", () => ({ room_id, content: "My turn\nThe river.\n\nInput\nNone.\n\nReady: yes\nHandoff: none" })],
    ["brain_todo_add", () => ({ text: "Synthetic buy tape" })], ["brain_project_open", () => ({ title: "Synthetic move", goal: "Boxes" })],
    ["brain_link_add", () => ({ from: ids[0], to: ids[1], type: "related" })], ["brain_link_add", () => ({ from: ids[1], to: ids[2], type: "replaced_by" })],
    ["brain_memory_cues_commit", () => ({ updates: [{ memory_id: ids[0], cues: ["paddle place"] }] })], ["brain_dream", () => ({})],
    ["brain_friend_request", () => ({ username: evaName, ...yes })], ["brain_share_send", () => ({ friend: anaName, memory_id: ids[1], ...yes })],
    ["brain_library_list", () => ({})], ["brain_library_list", () => ({ request_id, page: 1 })],
  ];
  const READER: [string, () => object][] = [["brain_wake", () => ({})], ["brain_sweep", () => ({ message })], ["brain_library_list", () => ({})]];
  const marks: Record<string, string[]> = {};
  for (const [conn, calls] of [[c, DO], [ro, READER]] as const) {
    const { tools } = await conn.client.listTools();
    assert.deepEqual(tools.filter(t => !t.annotations!.readOnlyHint && !t.annotations!.destructiveHint).map(t => t.name).sort(), [...new Set(calls.map(d => d[0]))].sort());
    for (const [tool, args] of calls) {
      const was = await everything(ben.id), text = await ok(conn, tool, args());
      if (tool === "brain_room_open") room_id = /room ([0-9a-f-]{36})/.exec(text)![1];
      const is = await everything(ben.id);
      assert.notDeepEqual(changed(was, is), [], `${tool} did nothing`);
      for (const t of touched(was, is)) (marks[tool] ??= []).push(t);
      if (tool === "brain_library_list" && conn === c && !request_id) {
        request_id = idsIn(text)[0];
        assert.equal((await web(on, ben, `/library/${request_id}/approve`, { body: {} })).status, 204);
      }
    }
  }
  // All that moved of what was there. Anything else, a reminder used up above all, makes the tool a change.
  assert.deepEqual(marks, {
    // How far this app has read the room, and when it was last there.
    brain_room_open: ["room_presence: last_seen_at"], brain_room_read: ["room_presence: last_seen_at"], brain_room_post: ["room_presence: last_seen_at, last_seen_seq"],
    // How far this app's own request has got.
    brain_library_list: ["library_requests: pages_read, status"],
    // The stamp of a memory that gained a cue.
    brain_memory_cues_commit: ["memories: updated_at, version"],
    // A cue that had no vector for the larger model gets its first.
    brain_sweep: ["memory_cues: embedding_large"],
  });
  await ro.close(); await c.close();
});

test("what isn't marked as a read, or as safe to repeat, has a reason the database shows", async () => {
  const u = await signUp();
  const c = await mcp(off, (await personalToken(off, u)).token), ro = await mcp(off, (await personalToken(off, u, "read", "Reader")).token);
  const hints = async (conn: typeof c, tool: string) => { const a = (await conn.client.listTools()).tools.find(t => t.name === tool)!.annotations!; return [a.readOnlyHint, a.idempotentHint]; };
  /** The tables one call changes. */
  const does = async (conn: typeof c, tool: string, args: object) => {
    const was = await everything(u.id), r = await conn.call(tool, args as any);
    assert.equal(r.isError, false, `${tool}: ${r.text}`);
    return { tables: changed(was, await everything(u.id)), text: r.text };
  };
  const [kayak] = idsIn((await c.call("brain_write", { memories: [{ summary: "Synthetic kayak rental", cues: ["kayak rental"] }] })).text);

  // A wake starts a chat, and the next app is told of it, from a read-only connection too.
  assert.deepEqual(await hints(ro, "brain_wake"), [false, false]);
  const wake = await does(ro, "brain_wake", {});
  assert.deepEqual(wake.tables, ["brain_sessions"]);
  assert.match((await c.call("brain_wake")).text, /last session: .*Reader/);
  assert.deepEqual((await does(ro, "brain_wake", {})).tables, ["brain_sessions"], "and another wake starts another");

  // A sweep notes what the chat was shown, so the same one again answers less.
  const session_id = /session_id: ([0-9a-f-]{36})/.exec(wake.text)![1], message = "where is the kayak rental";
  assert.deepEqual(await hints(ro, "brain_sweep"), [false, false]);
  const sweep = await does(ro, "brain_sweep", { message, session_id });
  assert.deepEqual(sweep.tables, ["session_recalls"]);
  assert.match(sweep.text, /kayak rental/);
  assert.doesNotMatch((await ro.call("brain_sweep", { message, session_id })).text, /kayak rental/);
  // With write access, a memory that wakes gets stronger as well.
  assert.deepEqual(await hints(c, "brain_sweep"), [false, false]);
  assert.deepEqual((await does(c, "brain_sweep", { message })).tables, ["memories"]);

  // Opening the room that is open, or reading it, notes again when this app was last there.
  const room_id = /room ([0-9a-f-]{36})/.exec((await c.call("brain_room_open", { topic: "Synthetic route" })).text)![1];
  for (const [tool, args] of [["brain_room_open", { topic: "Synthetic route" }], ["brain_room_read", { room_id }]] as const) {
    assert.deepEqual(await hints(c, tool), [false, false], tool);
    for (const time of ["once", "again"]) assert.deepEqual((await does(c, tool, args)).tables, ["room_presence"], `${tool} ${time}`);
  }

  // Forgetting what is forgotten writes a new archive time.
  assert.deepEqual(await hints(c, "brain_forget"), [false, false]);
  for (const time of ["once", "again"]) assert.deepEqual((await does(c, "brain_forget", { id: kayak })).tables, ["memories"], time);
  await ro.close(); await c.close();
});

test("every tool marked as safe to repeat writes nothing the second time", async () => {
  const [ana, ben, eva] = await Promise.all([signUp(), signUp(), signUp()]);
  const [, benName, evaName] = [await withUsername(on, ana), await withUsername(on, ben), await withUsername(on, eva)];
  assert.equal((await web(on, ana, "/friends/requests", { body: { username: benName } })).status, 202);
  const ask = (await web(on, ben, "/friends")).body.incoming[0];
  assert.equal((await web(on, ben, `/friends/requests/${ask.id}/accept`, { body: {} })).status, 200);
  for (const name of ["lighthouse tour", "harbor walk"]) {
    const m = await web(on, ana, "/memories", { body: { summary: `Synthetic ${name}`, cues: [name] } });
    assert.equal((await web(on, ana, "/shares", { body: { friend: benName, memory_id: m.body.id } })).status, 201);
  }
  const c = await mcp(on, (await personalToken(on, ben)).token);
  const ok = async (tool: string, args: object = {}) => { const r = await c.call(tool, args as any); assert.equal(r.isError, false, `${tool}: ${r.text}`); return r.text; };
  const [a, b, old, now] = idsIn(await ok("brain_write", { memories: ["kayak rental", "river map", "train at nine", "train at ten"].map(n => ({ summary: `Synthetic ${n}`, cues: [n] })) }));
  const cycle_id = /sleep cycle ([0-9a-f-]{36})/.exec(await ok("brain_sleep"))![1];
  const [todo] = idsIn(await ok("brain_todo_add", { text: "Synthetic buy rope" }));
  const [project] = idsIn(await ok("brain_project_open", { title: "Synthetic trip", goal: "A plan" }));
  const shares = idsIn(await ok("brain_shares_list"));
  const room_id = /room ([0-9a-f-]{36})/.exec(await ok("brain_room_open", { topic: "Synthetic route" }))![1];
  await ok("brain_room_post", { room_id, content: "My turn\nThe river.\n\nInput\nNone.\n\nReady: yes\nHandoff: none" });
  await ok("brain_room_read", { room_id });
  assert.equal((await web(on, ben, `/rooms/${room_id}/approve-close`, { body: {} })).body.state, "closing");

  const link = { from: a, to: b, type: "related" }, yes = { user_confirmed: true };
  const DO: [string, () => object][] = [
    ["brain_consolidate_commit", () => ({ cycle_id, merges: [], contradictions: [{ keep_id: now, drop_id: old }] })],
    ["brain_memory_cues_commit", () => ({ updates: [{ memory_id: a, cues: ["paddle place"] }] })],
    ["brain_link_add", () => link], ["brain_link_remove", () => ({ id: linkId })],
    ["brain_memory_archive", () => ({ id: b })], ["brain_todo_complete", () => ({ id: todo })],
    ["brain_project_close", () => ({ id: project, outcome: "Synthetic trip planned", cues: ["trip plan"] })],
    ["brain_room_close", () => ({ room_id, summary: "Synthetic route picked", cues: ["route pick"] })],
    ["brain_friend_request", () => ({ username: evaName, ...yes })],
    ["brain_share_accept", () => ({ id: shares[0], ...yes })], ["brain_share_undo", () => ({ id: shares[0], ...yes })], ["brain_share_decline", () => ({ id: shares[1], ...yes })],
  ];
  let linkId = "";
  const { tools } = await c.client.listTools();
  assert.deepEqual(tools.filter(t => t.annotations?.idempotentHint && !t.annotations.readOnlyHint).map(t => t.name).sort(), DO.map(d => d[0]).sort());
  for (const [tool, args] of DO) {
    const was = await everything(ben.id), input = args();
    const text = await ok(tool, input);
    if (tool === "brain_link_add") linkId = idsIn(text)[0];
    const once = await everything(ben.id);
    // The first call has to have done something, or the second would prove nothing.
    assert.notDeepEqual(changed(was, once), [], `${tool} did nothing`);
    // The second may say that it is done already, or refuse. Either way nothing moves.
    await c.call(tool, input as any);
    assert.deepEqual(changed(once, await everything(ben.id)), [], `${tool} wrote again`);
  }
  await c.close();
});

test("with sharing off, an app gets no friend tool, can't call one, and is sent to the web app for what waits", async () => {
  const ben = await signUp(), benName = await withUsername(off, ben);
  for (const s of await Promise.all([1, 2, 3, 4].map(() => signUp()))) {
    await withUsername(off, s);
    assert.equal((await web(off, s, "/friends/requests", { body: { username: benName } })).status, 202);
  }
  const c = await mcp(off, (await personalToken(off, ben)).token);
  assert.deepEqual((await c.client.listTools()).tools.filter(t => /friend|share/.test(t.name)), []);
  for (const [tool, args] of [["brain_friends_list", {}], ["brain_friend_request", { username: benName, user_confirmed: true }], ["brain_share_send", { friend: benName, memory_id: "x", user_confirmed: true }]] as const) {
    const said = await c.call(tool, args as any).then(r => { assert.ok(r.isError, tool); return r.text; }, String);
    assert.match(said, /not found/i, tool);
  }
  const wake = (await c.call("brain_wake")).text;
  assert.equal(wake.split("\n").filter(l => l.startsWith("- friend request from")).length, 3);
  assert.match(wake, /- and 1 more \(on the Friends screen of the web app\)/);
  assert.doesNotMatch(wake + c.client.getInstructions(), /brain_(friend|share)/);
  // The Friends screen itself works as before.
  assert.equal((await web(off, ben, "/friends")).body.incoming.length, 4);
  const info = c.client.getServerVersion()!;
  assert.deepEqual([info.title, info.websiteUrl, info.icons?.[0].src], ["Selective Memory Brain", off.cfg.publicUrl, `${off.cfg.publicUrl}/icon-512.png`]);
  await c.close();
});
