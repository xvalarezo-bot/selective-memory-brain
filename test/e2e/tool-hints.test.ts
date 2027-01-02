// The hints on the tools (src/mcp-hints.ts) against what the tools really do:
// each one marked as a read is called for real, each one marked as safe to
// repeat is called twice, and every table that holds anything of the account
// must be the same after as before. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness } from "./harness.js";

let on: Harness, off: Harness;
before(async () => { [on, off] = await Promise.all([startServer({ sharing: true }), startServer()]); });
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

test("every table is compared, or left out here with a reason", () => {
  const tables = [...readFileSync("backup/tables.txt", "utf8").matchAll(/^public\.(\w+)\s+(?:backup|skip)$/gm)].map(m => m[1]);
  assert.ok(tables.length > 40);
  assert.deepEqual([...Object.keys(OWNED), ...Object.keys(NOT_COMPARED)].sort(), tables.sort());
});

test("every tool marked as a read leaves the account exactly as it was", async () => {
  const [ana, ben] = await Promise.all([signUp(), signUp()]);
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
