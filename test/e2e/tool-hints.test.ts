// The hints on the tools (src/mcp-hints.ts) against what the tools really do:
// each one marked as a read is called for real, and every table that holds
// anything of the account must be the same after as before. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness } from "./harness.js";

let on: Harness, off: Harness;
before(async () => { [on, off] = await Promise.all([startServer({ sharing: true }), startServer()]); });
after(async () => { await Promise.all([on.stop(), off.stop()]); });

/** What the account holds, table by table. Counts of use (limits, last-used times, sessions) are the server's own. */
const OWNED: Record<string, string> = {
  memories: "owner_id", memory_cues: "owner_id", memory_links: "owner_id", dream_proposals: "owner_id", todos: "owner_id", projects: "owner_id", project_log: "owner_id",
  rooms: "owner_id", room_turns: "owner_id", room_presence: "owner_id", brain_settings: "owner_id", sleep_cycles: "owner_id", friend_holds: "owner_id", friend_requests: "recipient_id", memory_shares: "recipient_id",
};
async function everything(ownerId: string) {
  const out: Record<string, string[]> = {};
  for (const [table, owner] of Object.entries(OWNED)) {
    const { data, error } = await admin().from(table).select("*").eq(owner, ownerId);
    assert.equal(error, null, `${table}: ${error?.message}`);
    out[table] = data!.map(r => JSON.stringify(r)).sort();
  }
  return out;
}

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
    assert.deepEqual(await everything(ben.id), before, `${tool} changed something`);
  }

  // The three that keep track of the chat are marked as reads only where they leave all this alone too.
  const ro = await mcp(on, (await personalToken(on, ben, "read")).token);
  for (const [tool, args, found] of [["brain_wake", {}, /Synthetic trip/], ["brain_sweep", { message: "where is the kayak rental" }, /kayak rental/], ["brain_room_read", { room_id: room }, /Synthetic route/]] as const) {
    assert.equal((await ro.client.listTools()).tools.find(t => t.name === tool)!.annotations!.readOnlyHint, true, tool);
    assert.equal(tools.find(t => t.name === tool)!.annotations!.readOnlyHint, false, tool);
    const r = await ro.call(tool, args as any);
    assert.match(r.text, found, tool);
    assert.deepEqual(await everything(ben.id), before, `${tool}, read-only, changed something`);
  }
  // And where they aren't, there is a reason: a memory that wakes gets stronger.
  await call("brain_sweep", { message: "where is the kayak rental" });
  assert.notDeepEqual((await everything(ben.id)).memories, before.memories);
  await ro.close(); await c.close();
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
