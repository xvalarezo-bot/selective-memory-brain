// Omega commit 4: sharing a memory with a friend, through the web API.
// AI-app sharing (review staging, read-only refusal, consent) is covered with
// the MCP tools and wake in omega-share-tools.test.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { admin, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";
import { SHARE_NOT_FOUND, SHARE_SALIENCE_CAP, SHARES_PER_DAY, SHARING_OFF } from "../../src/shares.js";

let h: Harness;
before(async () => { h = await startServer({ sharing: true }); });
after(async () => { await h.stop(); });

type Who = { u: User; name: string };
const named = async (): Promise<Who> => { const u = await signUp(); return { u, name: await withUsername(h, u) }; };
async function befriend(a: Who, b: Who) {
  assert.equal((await web(h, a.u, "/friends/requests", { body: { username: b.name } })).status, 202);
  const req = ((await web(h, b.u, "/friends")).body.incoming as { id: string; from: { username: string } }[]).find(r => r.from.username === a.name)!;
  assert.equal((await web(h, b.u, `/friends/requests/${req.id}/accept`, { body: {} })).status, 200);
}
async function pair(): Promise<[Who, Who]> { const [a, b] = await Promise.all([named(), named()]); await befriend(a, b); return [a, b]; }
let n = 0;
/** A synthetic memory with a distinctive word, so leaks are easy to spot. */
async function remember(u: User, extra: Record<string, unknown> = {}) {
  const word = `kestrel${++n}${Math.random().toString(36).slice(2, 7)}`;
  const r = await web(h, u, "/memories", { body: { summary: `Synthetic ${word} plan`, cues: [`${word} plan`, `${word} notes`], salience: 0.9, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { id: r.body.id as string, word, summary: `Synthetic ${word} plan` };
}
const share = (from: User, to: string, memory_id: string) => web(h, from, "/shares", { body: { friend: to, memory_id } });
const lists = async (u: User) => (await web(h, u, "/shares")).body as {
  incoming: { id: string; from: { username: string; nickname: string | null }; type: string; status: string }[];
  outgoing: { id: string; to: { username: string }; summary: string; status: string }[];
  accepted: { id: string; memory_id: string | null }[];
};
const copiesOf = async (u: User, summary: string) => {
  const { data } = await admin().from("memories").select("id, summary, body, salience, owner_approved, actor, status").eq("owner_id", u.id).eq("summary", summary);
  return data ?? [];
};

test("sharing is off unless the server turns it on", async () => {
  const off = await startServer();
  try {
    const u = await signUp();
    const r = await web(off, u, "/shares");
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { error: SHARING_OFF });
    assert.equal((await web(off, u, "/shares", { body: { friend: "x", memory_id: "y" } })).status, 404);
    // Wake still says a friend request waits, and nothing about shares.
    const name = await withUsername(off, u);
    const asker = await signUp();
    const askerName = await withUsername(off, asker);
    assert.equal((await web(off, asker, "/friends/requests", { body: { username: name } })).status, 202);
    const c = await mcp(off, (await personalToken(off, u, "write", "Claude")).token);
    const wake = (await c.call("brain_wake")).text;
    assert.match(wake, new RegExp(`friend request from "@${askerName}"`));
    assert.ok(!/shared memor|brain_share/.test(wake), wake);
    await c.close();
  } finally { await off.stop(); }
});

test("no cold shares: only a friend can be sent a memory", async () => {
  const [ana, ben] = await Promise.all([named(), named()]);
  const m = await remember(ana.u);
  assert.equal((await share(ana.u, ben.name, m.id)).status, 404);
  assert.equal((await share(ana.u, ben.u.id, m.id)).status, 404);
  assert.equal((await lists(ben.u)).incoming.length, 0);
});

test("a share shows who, what kind and until when; its text only in a preview; snapshotted at send", async () => {
  const [ana, ben] = await pair();
  await web(h, ben.u, `/friends/${ana.u.id}`, { method: "PATCH", body: { nickname: "Sis" } });
  const m = await remember(ana.u, { body: "The original body." });
  const sent = await share(ana.u, ben.name, m.id);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.status, "pending");
  assert.equal((await share(ana.u, ben.name, m.id)).status, 409, "the same memory waits only once");

  const inbox = await lists(ben.u);
  assert.equal(inbox.incoming.length, 1);
  assert.deepEqual(Object.keys(inbox.incoming[0]).sort(), ["accepted_by", "created_at", "expires_at", "from", "id", "status", "type"]);
  assert.equal(inbox.incoming[0].from.username, ana.name);
  assert.equal(inbox.incoming[0].from.nickname, "Sis");
  assert.ok(!JSON.stringify(inbox).includes(m.word), "the inbox never shows the text");

  // Ana changes her memory after sending: Ben still gets what was sent.
  await web(h, ana.u, `/memories/${m.id}`, { method: "PATCH", body: { body: "Changed later." } });
  const p = await web(h, ben.u, `/shares/${sent.body.id}/preview`);
  assert.equal(p.status, 200);
  assert.equal(p.body.summary, m.summary);
  assert.equal(p.body.body, "The original body.");
  assert.deepEqual(p.body.cues.sort(), [`${m.word} notes`, `${m.word} plan`]);
  assert.equal((await lists(ana.u)).outgoing[0].status, "waiting");
});

test("accepting makes a new memory: fresh id, not owner-approved, importance capped, with who shared it", async () => {
  const [ana, ben] = await pair();
  const m = await remember(ana.u);
  const id = (await share(ana.u, ben.name, m.id)).body.id;
  // Hidden characters slipped into the snapshot come out on accept.
  await admin().from("memory_shares").update({ body: "Line one​‮ here.\nLine two." }).eq("id", id);
  const r = await web(h, ben.u, `/shares/${id}/accept`, { body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result, "accepted");
  assert.notEqual(r.body.memory_id, m.id);

  const [copy] = await copiesOf(ben.u, m.summary);
  assert.equal(copy.id, r.body.memory_id);
  assert.equal(copy.owner_approved, false);
  assert.ok(Number(copy.salience) <= SHARE_SALIENCE_CAP, `importance capped, got ${copy.salience}`);
  assert.equal(copy.status, "active");
  assert.equal(copy.body, "Line one here.\nLine two.");
  assert.equal(copy.actor, "web app");

  const prov = (await web(h, ben.u, `/memories/${copy.id}/provenance`)).body.provenance;
  assert.equal(prov.shared_by.username, ana.name);
  assert.ok(prov.shared_at && prov.accepted_at);
  // The copy wakes in Ben's brain by the shared cue; Ana's memory is untouched.
  const sweep = (await web(h, ben.u, "/sweep", { body: { message: `remember the ${m.word} plan` } })).body;
  assert.ok(sweep.hits.some((x: { id: string }) => x.id === copy.id));
  assert.equal((await web(h, ana.u, `/memories/${m.id}`)).body.status, "active");
  assert.equal((await lists(ana.u)).outgoing[0].status, "accepted");
});

test("accept never merges into an existing memory", async () => {
  const [ana, ben] = await pair();
  const m = await remember(ana.u);
  const mine = await web(h, ben.u, "/memories", { body: { summary: m.summary, body: "Ben's own words.", cues: [`${m.word} plan`] } });
  assert.equal(mine.status, 201);
  const id = (await share(ana.u, ben.name, m.id)).body.id;
  const r = await web(h, ben.u, `/shares/${id}/accept`, { body: {} });
  assert.equal(r.status, 409);
  const rows = await copiesOf(ben.u, m.summary);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, mine.body.id);
  assert.equal(rows[0].body, "Ben's own words.");
  assert.equal(rows[0].owner_approved, true, "nothing about Ben's memory changed");
  assert.equal((await lists(ben.u)).incoming.length, 1, "the share still waits for a decision");
});

test("accepting twice, even at once, gives exactly one copy", async () => {
  const [ana, ben] = await pair();
  const m = await remember(ana.u);
  const id = (await share(ana.u, ben.name, m.id)).body.id;
  const results = await Promise.all([1, 2, 3].map(() => web(h, ben.u, `/shares/${id}/accept`, { body: {} })));
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(new Set(results.map(r => r.body.memory_id)).size, 1);
  assert.equal((await copiesOf(ben.u, m.summary)).length, 1);
  assert.equal((await web(h, ben.u, `/shares/${id}/accept`, { body: {} })).body.memory_id, results[0].body.memory_id);
});

test("a block committed before accepting stops the accept; a race leaves no half state", async () => {
  const [ana, ben] = await pair();
  const m = await remember(ana.u);
  const id = (await share(ana.u, ben.name, m.id)).body.id;
  assert.equal((await web(h, ana.u, `/friends/${ben.u.id}/block`, { body: {} })).status, 204);
  const r = await web(h, ben.u, `/shares/${id}/accept`, { body: {} });
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { error: SHARE_NOT_FOUND });
  assert.equal((await copiesOf(ben.u, m.summary)).length, 0);

  for (let i = 0; i < 4; i++) {
    const [c, d] = await pair();
    const mm = await remember(c.u);
    const sid = (await share(c.u, d.name, mm.id)).body.id;
    const [acc] = await Promise.all([
      web(h, d.u, `/shares/${sid}/accept`, { body: {} }),
      web(h, c.u, `/friends/${d.u.id}/block`, { body: {} }),
    ]);
    const copies = await copiesOf(d.u, mm.summary);
    const { data: row } = await admin().from("memory_shares").select("status, copy_memory_id").eq("id", sid).single();
    if (acc.status === 200) {
      assert.equal(copies.length, 1); assert.equal(row!.status, "accepted"); assert.equal(row!.copy_memory_id, copies[0].id);
    } else {
      assert.equal(acc.status, 404); assert.equal(copies.length, 0); assert.equal(row!.status, "closed");
    }
  }
});

test("what's waiting dies both ways on block and on unfriend", async () => {
  for (const end of ["block", "remove"] as const) {
    const [ana, ben] = await pair();
    const a = await remember(ana.u); const b = await remember(ben.u);
    await share(ana.u, ben.name, a.id); await share(ben.u, ana.name, b.id);
    if (end === "block") assert.equal((await web(h, ben.u, `/friends/${ana.u.id}/block`, { body: {} })).status, 204);
    else assert.equal((await web(h, ben.u, `/friends/${ana.u.id}`, { method: "DELETE" })).status, 204);
    for (const u of [ana.u, ben.u]) {
      const l = await lists(u);
      assert.equal(l.incoming.length, 0, `${end}: nothing waits`);
      assert.deepEqual(l.outgoing.map(o => o.status), ["not accepted"]);
    }
  }
});

test("an accepted copy survives unfriending and the sender deleting their account", async () => {
  const [ana, ben] = await pair();
  const m = await remember(ana.u);
  const id = (await share(ana.u, ben.name, m.id)).body.id;
  const copyId = (await web(h, ben.u, `/shares/${id}/accept`, { body: {} })).body.memory_id;
  assert.equal((await web(h, ben.u, `/friends/${ana.u.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await web(h, ben.u, `/memories/${copyId}`)).body.status, "active");
  assert.equal((await web(h, ana.u, "/account", { method: "DELETE", body: { confirm: "delete my brain" } })).status, 204);
  assert.equal((await web(h, ben.u, `/memories/${copyId}`)).body.status, "active");
  assert.equal((await web(h, ben.u, `/memories/${copyId}/provenance`)).body.provenance.shared_by, null, "shows as a deleted account");
  const exp = (await web(h, ben.u, "/export")).body;
  assert.deepEqual(exp.shared.map((s: { memory_id: string; shared_by: string }) => [s.memory_id, s.shared_by]), [[copyId, "deleted account"]]);
});

test("decline, take back and undo", async () => {
  const [ana, ben] = await pair();
  const [m1, m2, m3] = [await remember(ana.u), await remember(ana.u), await remember(ana.u)];
  const s1 = (await share(ana.u, ben.name, m1.id)).body.id;
  const s2 = (await share(ana.u, ben.name, m2.id)).body.id;
  const s3 = (await share(ana.u, ben.name, m3.id)).body.id;
  assert.equal((await web(h, ben.u, `/shares/${s1}/decline`, { body: {} })).status, 204);
  assert.equal((await web(h, ana.u, `/shares/${s2}/cancel`, { body: {} })).status, 204);
  assert.equal((await web(h, ben.u, `/shares/${s2}/accept`, { body: {} })).status, 404, "taken back");
  assert.equal((await web(h, ben.u, `/shares/${s1}/accept`, { body: {} })).status, 404, "declined");
  const copy = (await web(h, ben.u, `/shares/${s3}/accept`, { body: {} })).body.memory_id;
  assert.equal((await web(h, ana.u, `/shares/${s3}/undo`, { body: {} })).status, 404, "only the recipient can undo");
  assert.equal((await web(h, ben.u, `/shares/${s3}/undo`, { body: {} })).status, 204);
  assert.equal((await web(h, ben.u, `/memories/${copy}`)).status, 404, "the copy is gone");
  assert.equal((await web(h, ana.u, `/memories/${m3.id}`)).body.status, "active", "the sender's memory is untouched");
  const out = (await lists(ana.u)).outgoing;
  assert.equal(out.find(o => o.id === s1)!.status, "not accepted", "a decline reads like running out");
  assert.ok(!out.some(o => o.id === s2), "a taken-back share leaves the list");
});

test("nobody else can see, preview, accept or decline a share, and nothing leaks before acceptance", async () => {
  const [ana, ben] = await pair();
  const cal = await named();
  await befriend(cal, ben);
  const m = await remember(ana.u);
  const id = (await share(ana.u, ben.name, m.id)).body.id;
  for (const u of [cal.u, ana.u]) {
    assert.equal((await web(h, u, `/shares/${id}/preview`)).status, 404);
    assert.equal((await web(h, u, `/shares/${id}/accept`, { body: {} })).status, 404);
    assert.equal((await web(h, u, `/shares/${id}/decline`, { body: {} })).status, 404);
  }
  assert.equal((await lists(cal.u)).incoming.length, 0);
  // Before Ben accepts, nothing of it is in his brain.
  const ben1 = JSON.stringify([
    (await web(h, ben.u, "/memories")).body, (await web(h, ben.u, `/search?q=${m.word}`)).body,
    (await web(h, ben.u, "/sweep", { body: { message: `${m.word} plan` } })).body, (await web(h, ben.u, "/export")).body,
  ]);
  assert.ok(!ben1.includes(m.word));
  // After he accepts, his copy is his: none of it shows up as Ana's or Cal's.
  await web(h, ben.u, `/shares/${id}/accept`, { body: {} });
  const calSees = JSON.stringify([(await web(h, cal.u, `/search?q=${m.word}`)).body, (await web(h, cal.u, "/export")).body]);
  assert.ok(!calSees.includes(m.word));
  assert.equal((await web(h, ana.u, "/export")).body.shared.length, 0, "Ana's export holds no copy of Ben's");
});

test("an imported file can't claim a memory was shared by someone", async () => {
  const u = await signUp();
  const r = await web(h, u, "/import", { body: {
    memories: [{ summary: "Synthetic marmoset import note", cues: ["marmoset import"], shared_by: "@someone" }],
    shared: [{ memory_id: "00000000-0000-0000-0000-000000000000", shared_by: "@someone" }],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { data } = await admin().from("memory_provenance").select("memory_id").eq("owner_id", u.id);
  assert.equal(data!.length, 0);
});

test("shares are limited per day, and forgetting the original doesn't take a share back", async () => {
  const [ana, ben] = await pair();
  const m = await remember(ana.u);
  const id = (await share(ana.u, ben.name, m.id)).body.id;
  assert.equal((await web(h, ana.u, `/memories/${m.id}`, { method: "DELETE" })).status < 300, true);
  assert.equal((await web(h, ben.u, `/shares/${id}/preview`)).body.summary, m.summary);
  await admin().from("social_attempts").insert(Array.from({ length: SHARES_PER_DAY }, () => ({ owner_id: ana.u.id, kind: "share" })));
  const m2 = await remember(ana.u);
  assert.equal((await share(ana.u, ben.name, m2.id)).status, 429);
});
