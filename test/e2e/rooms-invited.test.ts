// Batch E, meeting room: the chair picks which apps take part, and a
// meeting's summary links back to its meeting. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness;
let u: User, other: User;
before(async () => { h = await startServer(); [u, other] = await Promise.all([signUp(), signUp()]); });
after(async () => { await h.stop(); });

const turn = (ready: boolean) => `My turn\nInput\nSynthetic thoughts\nReady: ${ready ? "yes" : "no"}\nHandoff: none`;

test("the chair's list is checked: names trimmed and kept once, at most 8, no other fields", async () => {
  for (const [invited, status] of [
    [Array.from({ length: 9 }, (_, i) => `App ${i}`), 400],
    [["x".repeat(65)], 400],
    [["Claude", 7], 400],
    ["Claude", 400],
  ] as const) {
    const r = await web(h, u, "/rooms", { body: { topic: "Synthetic: bad list", invited } });
    assert.equal(r.status, status, JSON.stringify(invited).slice(0, 40));
  }
  assert.equal((await web(h, u, "/rooms", { body: { topic: "Synthetic: extra", chair: "me" } })).status, 403);
  assert.equal((await web(h, u, "/rooms")).body.rooms.length, 0, "nothing was opened");
});

test("with apps invited, Let them close waits for each of them; one not on the list is told so at wake", async () => {
  const claude = await mcp(h, (await personalToken(h, u, "write", "Claude")).token);
  const gpt = await mcp(h, (await personalToken(h, u, "write", "ChatGPT")).token);
  const grok = await mcp(h, (await personalToken(h, u, "write", "Grok")).token);
  try {
    const opened = await web(h, u, "/rooms", { body: { topic: "Synthetic: pick a paint colour", invited: [" Claude ", "ChatGPT", "claude"] } });
    assert.equal(opened.status, 201);
    const room = opened.body.room;
    assert.deepEqual(room.invited, ["Claude", "ChatGPT"]);

    const wake = await grok.call("brain_wake", {});
    assert.match(wake.text, /The chair invited "Claude", "ChatGPT"\. You are not on that list/);
    assert.doesNotMatch((await claude.call("brain_wake", {})).text, /not on that list/);

    await claude.call("brain_room_post", { room_id: room.id, content: turn(true) });
    let view = (await web(h, u, `/rooms/${room.id}`)).body;
    assert.equal(view.consensus.all_ready, false, "ChatGPT hasn't posted");
    assert.deepEqual(view.consensus.missing, ["ChatGPT"]);
    assert.equal((await web(h, u, `/rooms/${room.id}/approve-close`, { body: {} })).status, 409);
    assert.match((await claude.call("brain_room_read", { room_id: room.id })).text, /waiting on ChatGPT \(no TURN yet\)/);

    await gpt.call("brain_room_post", { room_id: room.id, content: turn(true) });
    view = (await web(h, u, `/rooms/${room.id}`)).body;
    assert.equal(view.consensus.all_ready, true);
    assert.deepEqual(view.consensus.missing, []);
    assert.equal((await web(h, u, `/rooms/${room.id}/approve-close`, { body: {} })).status, 200);

    // An app's close is held to the same list.
    await web(h, u, `/rooms/${room.id}/reopen`, { body: {} });
    await grok.call("brain_room_post", { room_id: room.id, content: turn(false) });
    assert.equal((await web(h, u, `/rooms/${room.id}/approve-close`, { body: {} })).status, 409, "anyone who posts still counts");
    assert.equal((await web(h, u, `/rooms/${room.id}`, { method: "DELETE" })).status, 204);
  } finally { await claude.close(); await gpt.close(); await grok.close(); }
});

test("a meeting opened with no list works as before", async () => {
  const opened = await web(h, u, "/rooms", { body: { topic: "Synthetic: no list" } });
  assert.equal(opened.status, 201);
  assert.equal(opened.body.room.invited, null);
  const view = (await web(h, u, `/rooms/${opened.body.room.id}`)).body;
  assert.deepEqual(view.consensus.missing, []);
  assert.equal((await web(h, u, `/rooms/${opened.body.room.id}`, { method: "DELETE" })).status, 204);
});

test("a meeting's summary memory links back to the meeting, for its owner only, and not once the meeting is deleted", async () => {
  const opened = await web(h, u, "/rooms", { body: { topic: "Synthetic: plan a picnic" } });
  const id = opened.body.room.id;
  const closed = await web(h, u, `/rooms/${id}/close`, { body: { summary: "Synthetic: picnic on Saturday", cues: ["picnic"] } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const room = (await web(h, u, `/rooms/${id}`)).body.room;
  const mem = room.summary_memory_id;
  assert.ok(mem);
  assert.deepEqual((await web(h, u, `/memories/${mem}/meeting`)).body.meeting, { id, topic: "Synthetic: plan a picnic", closed_at: room.closed_at });
  assert.equal((await web(h, other, `/memories/${mem}/meeting`)).body.meeting, null, "another account learns nothing");
  assert.equal((await web(h, u, `/memories/not-a-uuid/meeting`)).body.meeting, null);
  assert.equal((await web(h, u, `/rooms/${id}`, { method: "DELETE" })).status, 204);
  assert.equal((await web(h, u, `/memories/${mem}/meeting`)).body.meeting, null, "a deleted meeting leaves no link");
  assert.equal((await web(h, u, `/memories/${mem}`)).status, 200, "the summary itself stays");
});

test("review finding 3: the connections list gives the name each one posts under, and inviting that name counts its Ready turn", async () => {
  const owner = await signUp();
  const muse = await mcp(h, (await personalToken(h, owner, "write", "Muse (connector)")).token);
  await personalToken(h, owner, "read", "Reader (read only)");
  try {
    const list = (await web(h, owner, "/tokens")).body;
    const byName = new Map(list.personal.map((t: any) => [t.name, t]));
    assert.equal((byName.get("Muse (connector)") as any).actor, "Muse", "posts are recorded as Muse");
    assert.equal((byName.get("Reader (read only)") as any).scope, "read", "a read-only connection says so, and the picker leaves it out");
    const room = (await web(h, owner, "/rooms", { body: { topic: "Synthetic: review", invited: [(byName.get("Muse (connector)") as any).actor] } })).body.room;
    await muse.call("brain_room_post", { room_id: room.id, content: turn(true) });
    const view = (await web(h, owner, `/rooms/${room.id}`)).body;
    assert.deepEqual(view.consensus.missing, []);
    assert.equal(view.consensus.all_ready, true, view.consensus.detail);
    assert.equal((await web(h, owner, `/rooms/${room.id}`, { method: "DELETE" })).status, 204);
  } finally { await muse.close(); }
});

test("round 2: an invited name may be as long as a posting name, 64 characters, and is kept whole", async () => {
  const long = "M".repeat(64);
  const opened = await web(h, u, "/rooms", { body: { topic: "Synthetic: long name", invited: [long] } });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.deepEqual(opened.body.room.invited, [long]);
  assert.equal((await web(h, u, `/rooms/${opened.body.room.id}`, { method: "DELETE" })).status, 204);
});
