// Export holds every kind of the owner's own data, and nothing of anyone
// else's: meeting rooms and their turns, settings and the username profile
// included. Import counts those as not carried. Synthetic accounts only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mcp, personalToken, signUp, startServer, web, withUsername, handle, type Harness, type User } from "./harness.js";
import { parseImport, MANIFEST_FORMAT } from "../../src/migration.js";
import { createHash } from "node:crypto";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

const turn = (text: string) => `My turn\n${text}\nInput\nnone\nReady: no\nHandoff: none`;

/** An account with a room, a turn, settings and a username, each marked with its own word. */
async function account(): Promise<{ u: User; word: string; room: string; name: string }> {
  const u = await signUp();
  const word = `synthword${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const c = await mcp(h, (await personalToken(h, u, "write", "Claude")).token);
  const opened = await c.call("brain_room_open", { topic: `Synthetic topic ${word}` });
  const room = /room ([0-9a-f-]{36})/.exec(opened.text)![1];
  assert.match((await c.call("brain_room_post", { room_id: room, content: turn(`Synthetic turn ${word}`), prompt: "synthetic" })).text, /posted turn #1/);
  assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { paused: true } })).status, 200);
  const name = await withUsername(h, u, handle("x"));
  return { u, word, room, name };
}

test("export holds the owner's rooms, room turns, settings and profile, and none of another account's", async () => {
  const a = await account();
  const b = await account();
  for (const [me, other] of [[a, b], [b, a]]) {
    const exp = (await web(h, me.u, "/export")).body;
    assert.deepEqual(exp.rooms.map((r: any) => r.id), [me.room]);
    assert.match(exp.rooms[0].topic, new RegExp(me.word));
    assert.equal(exp.room_turns.length, 1);
    assert.equal(exp.room_turns[0].room_id, me.room);
    assert.match(exp.room_turns[0].content, new RegExp(me.word));
    assert.equal(exp.brain_settings.length, 1);
    assert.equal(exp.brain_settings[0].paused, true);
    assert.deepEqual(exp.profiles.map((p: any) => p.username), [me.name]);
    for (const k of ["rooms", "room_turns", "brain_settings", "profiles"])
      for (const row of exp[k]) assert.ok(!("owner_id" in row), `${k} rows don't need the account id`);
    const all = JSON.stringify(exp);
    for (const leak of [other.word, other.room, other.name, other.u.id]) assert.ok(!all.includes(leak), `nothing of the other account (${leak.slice(0, 12)}…)`);
  }
});

test("an account with none of them exports empty lists, not missing keys", async () => {
  const u = await signUp();
  const exp = (await web(h, u, "/export")).body;
  assert.deepEqual(exp.rooms, []);
  assert.deepEqual(exp.room_turns, []);
  assert.deepEqual(exp.profiles, []);
  assert.ok(Array.isArray(exp.brain_settings));
});

test("import knows the new sections and counts them as not carried", async () => {
  const a = await account();
  const exported = (await web(h, a.u, "/export")).body;
  const rev = "a".repeat(40);
  const manifest = JSON.stringify({ format: MANIFEST_FORMAT, source_revision: rev, entries: [] });
  const sha = createHash("sha256").update(manifest).digest("hex");
  const parsed = parseImport(JSON.stringify({ ...exported, migration: { source_revision: rev, manifest_sha256: sha } }), manifest, rev);
  const nc = Object.fromEntries(parsed.not_carried.map(n => [n.what, n.count]));
  assert.equal(nc["meeting rooms"], 1);
  assert.equal(nc["meeting room turns"], 1);
  assert.equal(nc["settings (the new account keeps its own)"], 1);
  assert.equal(nc["username profile (a username is claimed again, never copied)"], 1);
});
