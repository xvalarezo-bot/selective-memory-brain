import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { admin, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness; let u: User;
before(async () => { h = await startServer(); u = await signUp(); });
after(async () => { await h.stop(); });

const turn = (text: string, ready: boolean, handoff = "none") => `My turn\n${text}\nInput\nnone\nReady: ${ready ? "yes" : "no"}\nHandoff: ${handoff}`;
const roomIdOf = (text: string) => /room ([0-9a-f-]{36})/.exec(text)![1];

test("two AI apps meet, agree, close, and the outcome becomes a memory", async () => {
  const claude = await mcp(h, (await personalToken(h, u, "write", "Claude")).token);
  const gpt = await mcp(h, (await personalToken(h, u, "write", "ChatGPT")).token);

  const opened = await claude.call("brain_room_open", { topic: "Pick a launch date" });
  assert.match(opened.text, /opened a new room/);
  const roomId = roomIdOf(opened.text);
  const joined = await gpt.call("brain_room_open", { topic: "something else" });
  assert.match(joined.text, /joined the room that is already open/);
  assert.equal(roomIdOf(joined.text), roomId, "only one live room");

  const sweep = await gpt.call("brain_sweep", { message: "hello" });
  assert.match(sweep.text, /meeting room/i, "sweep mentions the live room");

  const bad = await claude.call("brain_room_post", { room_id: roomId, content: "## My turn\nlet's ship" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /TURN rejected/);

  assert.match((await claude.call("brain_room_post", { room_id: roomId, content: turn("March 3 works for me.", false, "ChatGPT"), prompt: "pick a date" })).text, /posted turn #1/);
  const g = await gpt.call("brain_room_post", { room_id: roomId, content: turn("March 3 is fine, ready.", true, "Claude") });
  assert.match(g.text, /posted turn #2/);
  assert.match(g.text, /March 3 works for me/, "a post returns what's new since the last visit");

  const early = await gpt.call("brain_room_close", { room_id: roomId, summary: "Launch on March 3", cues: ["launch date"] });
  assert.equal(early.isError, true);
  assert.match(early.text, /not ready|read every turn/);

  await claude.call("brain_room_post", { room_id: roomId, content: "typo: I meant Tuesday March 3", post_type: "NOTE" });
  await claude.call("brain_room_post", { room_id: roomId, content: turn("Agreed.", true), });
  const read = await gpt.call("brain_room_read", { room_id: roomId });
  assert.match(read.text, /ready: everyone is ready/);
  assert.match(read.text, /presence: .*Claude/);

  const view = await web(h, u, `/rooms/${roomId}`);
  assert.equal(view.body.turns.length, 4);
  assert.equal(view.body.consensus.all_ready, true);

  const unapproved = await gpt.call("brain_room_close", { room_id: roomId, summary: "Too soon", cues: ["launch date"] });
  assert.equal(unapproved.isError, true);
  assert.match(unapproved.text, /chair approval/);
  assert.equal((await web(h, u, `/rooms/${roomId}/approve-close`, { body: {} })).body.state, "closing");
  const closed = await gpt.call("brain_room_close", { room_id: roomId, summary: "Launch on March 3", body: "Both agreed.", cues: ["launch date", "march launch"] });
  assert.equal(closed.isError, false, closed.text);
  const memId = /memory \[([0-9a-f-]{36})\]/.exec(closed.text)![1];

  const after = await web(h, u, `/rooms/${roomId}`);
  assert.equal(after.body.room.state, "closed");
  assert.equal(after.body.turns.length, 0, "turns are cleared after closing");
  assert.equal(after.body.room.summary_memory_id, memId);
  const closedRead = (await claude.call("brain_room_read", { room_id: roomId })).text;
  assert.match(closedRead, /turns were cleared when it closed/);
  assert.ok(closedRead.includes(`saved as memory ${memId}`), closedRead);
  assert.doesNotMatch(closedRead, /no turns yet|no TURN has been posted/);

  const recall = await claude.call("brain_sweep", { message: "what was our launch date again?" });
  assert.match(recall.text, /Meeting "Pick a launch date": Launch on March 3/);
  assert.equal((await claude.call("brain_room_post", { room_id: roomId, content: turn("late", true) })).isError, true);
  assert.equal((await web(h, await signUp(), `/rooms/${roomId}`, { method: "DELETE" })).status, 404);
  assert.equal((await web(h, u, `/rooms/${roomId}`, { method: "DELETE" })).status, 204);
  assert.equal((await web(h, u, `/memories/${memId}`)).status, 200, "deleting a card preserves its memory");
  await claude.close(); await gpt.close();
});

test("the chair runs the room from the web app", async () => {
  const claude = await mcp(h, (await personalToken(h, u, "write", "Claude")).token);
  const roomId = roomIdOf((await claude.call("brain_room_open", { topic: "Weekend plan" })).text);
  await claude.call("brain_room_post", { room_id: roomId, content: turn("Hike on Saturday?", false) });

  assert.equal((await web(h, u, `/rooms/${roomId}/note`, { body: { content: "Keep it under 3 hours" } })).status, 201);
  assert.match((await claude.call("brain_room_read", { room_id: roomId })).text, /CHAIR.*Keep it under 3 hours|Keep it under 3 hours/s);

  assert.equal((await web(h, u, `/rooms/${roomId}/approve-close`, { body: {} })).status, 409);
  // Simulate a room approved under the old rule.
  const { error } = await admin().from("rooms").update({ state: "closing", chair_approved_at: new Date().toISOString() })
    .eq("owner_id", u.id).eq("id", roomId);
  assert.ifError(error);
  const refused = await claude.call("brain_room_close", { room_id: roomId, summary: "Too soon", cues: ["hike"] });
  assert.match(refused.text, /not ready/);
  assert.equal((await web(h, u, `/rooms/${roomId}/reopen`, { body: {} })).body.state, "open");
  await claude.call("brain_room_post", { room_id: roomId, content: turn("Short hike agreed", true) });
  assert.equal((await web(h, u, `/rooms/${roomId}/approve-close`, { body: {} })).body.state, "closing");
  assert.equal((await claude.call("brain_room_post", { room_id: roomId, content: turn("more", false) })).isError, true, "posts pause while closing");
  const closed = await claude.call("brain_room_close", { room_id: roomId, summary: "Short hike Saturday", cues: ["weekend plan"] });
  assert.equal(closed.isError, false, "ready and approved");

  // Chair closes or discards a room directly.
  const second = roomIdOf((await claude.call("brain_room_open", { topic: "Gift ideas" })).text);
  assert.equal((await web(h, u, `/rooms/${second}/approve-close`, { body: {} })).status, 409);
  const chairClose = await web(h, u, `/rooms/${second}/close`, { body: { summary: "Get a book", cues: ["gift ideas"] } });
  assert.equal(chairClose.status, 200);
  const third = roomIdOf((await claude.call("brain_room_open", { topic: "Scratch" })).text);
  assert.equal((await web(h, u, `/rooms/${third}`, { method: "DELETE" })).status, 204);
  assert.equal((await web(h, u, "/rooms")).body.rooms.filter((r: any) => r.state !== "closed").length, 0);
  await claude.close();
});

test("under review an app can't close the room, so a rejected summary can't lose the turns; the chair still can", async () => {
  const owner = await signUp();
  await web(h, owner, "/settings", { method: "PATCH", body: { review_writes: true } });
  const claude = await mcp(h, (await personalToken(h, owner, "write", "Claude")).token);
  const roomId = roomIdOf((await claude.call("brain_room_open", { topic: "Synthetic: paint colour" })).text);
  await claude.call("brain_room_post", { room_id: roomId, content: turn("Synthetic: sage green.", true) });
  await claude.call("brain_room_read", { room_id: roomId });

  const refused = await claude.call("brain_room_close", { room_id: roomId, summary: "Synthetic: sage green", cues: ["paint colour"] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /review on, so apps can't close the meeting room/);
  const still = await web(h, owner, `/rooms/${roomId}`);
  assert.equal(still.body.room.state, "open");
  assert.equal(still.body.turns.length, 1, "the turns are still there");
  assert.equal((await web(h, owner, "/memories?status=staged")).body.memories.filter((m: any) => /sage green/i.test(m.summary)).length, 0, "no summary was staged");

  // Even after the chair approves closing, the app still can't close it.
  await web(h, owner, `/rooms/${roomId}/approve-close`, { body: {} });
  assert.equal((await claude.call("brain_room_close", { room_id: roomId, summary: "Synthetic: sage green", cues: ["paint colour"] })).isError, true);

  const chair = await web(h, owner, `/rooms/${roomId}/close`, { body: { summary: "Synthetic: sage green", cues: ["paint colour"] } });
  assert.equal(chair.status, 200);
  assert.equal((await web(h, owner, `/rooms/${roomId}`)).body.room.state, "closed");
  const desc = (await claude.client.listTools()).tools.find(t => t.name === "brain_room_close")!.description!;
  assert.match(desc, /review on, apps can't close the meeting room/);
  await claude.close();
});

test("other accounts can't see or touch the room", async () => {
  const claude = await mcp(h, (await personalToken(h, u)).token);
  const roomId = roomIdOf((await claude.call("brain_room_open", { topic: "Private meeting" })).text);
  const other = await signUp();
  const o = await mcp(h, (await personalToken(h, other)).token);
  assert.equal((await o.call("brain_room_read", { room_id: roomId })).isError, true);
  assert.equal((await o.call("brain_room_post", { room_id: roomId, content: turn("hi", true) })).isError, true);
  assert.equal((await web(h, other, `/rooms/${roomId}`)).status, 404);
  const asOther = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { global: { headers: { Authorization: `Bearer ${other.jwt}` } }, auth: { persistSession: false } });
  assert.deepEqual((await asOther.from("rooms").select("id").eq("id", roomId)).data, []);
  await web(h, u, `/rooms/${roomId}`, { method: "DELETE" });
  await claude.close(); await o.close();
});

test("the web chair opens one owner-scoped meeting that apps see on wake", async () => {
  const a = await signUp(), b = await signUp();
  const body = { topic: "Synthetic: plan the workshop" };
  assert.equal((await web(h, null, "/rooms", { body })).status, 401);
  assert.equal((await web(h, a, "/rooms", { body: { topic: "  " } })).status, 400);
  const first = await web(h, a, "/rooms", { body });
  assert.equal(first.status, 201);
  const room = first.body.room;
  assert.equal(room.opened_by, "chair");
  const again = await web(h, a, "/rooms", { body: { topic: "Another topic" } });
  assert.equal(again.status, 200);
  assert.equal(again.body.room.id, room.id);
  assert.equal((await web(h, b, "/rooms", { body: { ...body, owner_id: a.id } })).status, 403);
  assert.equal((await web(h, b, "/rooms/" + room.id)).status, 404);
  assert.deepEqual((await web(h, b, "/rooms")).body.rooms, []);
  const app = await mcp(h, (await personalToken(h, a)).token);
  try {
    const wake = await app.call("brain_wake", {});
    assert.ok(wake.text.includes(body.topic) && wake.text.includes(room.id), wake.text);
  } finally { await app.close(); }
  for (let i = 0; i < 7; i++) assert.equal((await web(h, a, "/rooms", { body })).status, 200);
  assert.equal((await web(h, a, "/rooms", { body })).status, 429);
  assert.equal((await web(h, b, "/rooms", { body })).status, 201);
});
