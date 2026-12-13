// Omega commit 3: in-person QR codes and share links.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { admin, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";
import { INVITE_INVALID, REQUEST_FLOOR_MS } from "../../src/social.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

const named = async () => { const u = await signUp(); return { u, name: await withUsername(h, u) }; };
const make = (u: User, kind: string, days?: number) => web(h, u, "/invites", { body: days === undefined ? { kind } : { kind, days } });
const redeem = (u: User, token: string) => web(h, u, "/invites/redeem", { body: { token } });
const peek = (u: User, token: string) => web(h, u, "/invites/peek", { body: { token } });
const lists = async (u: User) => (await web(h, u, "/friends")).body as {
  friends: { id: string; username: string }[]; incoming: { from: { username: string } }[];
};
/** Moves a code into the past so it has run out. */
async function age(id: string, minutes: number) {
  const { error } = await admin().from("friend_invites").update({
    created_at: new Date(Date.now() - (minutes + 10) * 60_000).toISOString(),
    expires_at: new Date(Date.now() - minutes * 60_000).toISOString(),
  }).eq("id", id);
  assert.ifError(error);
}

test("an in-person code makes friends at once, works once, and its token is never stored", async () => {
  const [ana, ben, cal] = await Promise.all([named(), named(), named()]);
  const made = await make(ana.u, "in_person");
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.match(made.body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(made.body.url.endsWith(`/add#i=${made.body.token}`), "the token travels in the fragment, never the query");
  assert.ok(!made.body.url.includes(ana.u.email));
  const mins = (Date.parse(made.body.expires_at) - Date.now()) / 60_000;
  assert.ok(mins > 14 && mins <= 15, `lives 15 minutes, got ${mins}`);

  const { data: rows } = await admin().from("friend_invites").select("token_hash").eq("id", made.body.id);
  assert.notEqual(rows![0].token_hash, made.body.token, "only a hash is kept");
  assert.match(rows![0].token_hash, /^[0-9a-f]{64}$/);

  const p = await peek(ben.u, made.body.token);
  assert.equal(p.status, 200);
  assert.deepEqual(p.body, { kind: "in_person", owner: { id: ana.u.id, username: ana.name, previous_username: null } });
  assert.equal((await lists(ben.u)).friends.length, 0, "looking changes nothing");

  const r = await redeem(ben.u, made.body.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result, "friends");
  assert.equal(r.body.with.username, ana.name);
  assert.equal((await lists(ana.u)).friends[0].username, ben.name);
  assert.equal((await lists(ben.u)).friends[0].username, ana.name);

  // Used once, it's gone, for everyone.
  const again = await redeem(cal.u, made.body.token);
  assert.equal(again.status, 404);
  assert.deepEqual(again.body, { error: INVITE_INVALID });
  assert.equal((await web(h, ana.u, "/invites")).body.invites.length, 0);
});

test("an expired, revoked, used or made-up code gets the same answer", async () => {
  const [ana, ben] = await Promise.all([named(), named()]);
  const answers: unknown[] = [];
  const expired = (await make(ana.u, "in_person")).body;
  await age(expired.id, 1);
  answers.push((await redeem(ben.u, expired.token)).body, (await peek(ben.u, expired.token)).body);

  const revoked = (await make(ana.u, "link")).body;
  assert.equal((await web(h, ana.u, `/invites/${revoked.id}`, { method: "DELETE" })).status, 204);
  answers.push((await redeem(ben.u, revoked.token)).body, (await peek(ben.u, revoked.token)).body);

  const madeUp = "A".repeat(43);
  answers.push((await redeem(ben.u, madeUp)).body, (await peek(ben.u, madeUp)).body);
  answers.push((await redeem(ben.u, "not a code")).body, (await redeem(ben.u, "")).body);
  for (const a of answers) assert.deepEqual(a, { error: INVITE_INVALID });

  // A blocked person's scan looks the same too. Ana blocks Ben from a request he sent.
  assert.equal((await web(h, ben.u, "/friends/requests", { body: { username: ana.name } })).status, 202);
  const req = ((await web(h, ana.u, "/friends")).body.incoming as { id: string }[])[0];
  assert.equal((await web(h, ana.u, `/friends/requests/${req.id}/block`, { body: {} })).status, 204);
  const fresh = (await make(ana.u, "in_person")).body;
  assert.deepEqual((await redeem(ben.u, fresh.token)).body, { error: INVITE_INVALID });
  assert.equal((await lists(ana.u)).friends.length, 0);
});

test("a share link only sends a request, which the owner accepts in the web app", async () => {
  const [ana, ben, cal] = await Promise.all([named(), named(), named()]);
  const link = await make(ana.u, "link", 3);
  assert.equal(link.status, 201);
  const days = (Date.parse(link.body.expires_at) - Date.now()) / 86_400_000;
  assert.ok(days > 2.9 && days <= 3, `lives 3 days, got ${days}`);
  assert.equal((await make(ana.u, "link", 8)).status, 400, "a link lives 7 days at most");

  const r = await redeem(ben.u, link.body.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result, "requested");
  assert.equal((await lists(ana.u)).friends.length, 0, "no friendship until the owner accepts");
  assert.equal((await lists(ana.u)).incoming[0].from.username, ben.name);
  // A link can be used by more than one person, each sending a request.
  assert.equal((await redeem(cal.u, link.body.token)).body.result, "requested");
  assert.equal((await lists(ana.u)).incoming.length, 2);
});

test("a link still reaches an owner who takes requests only through their codes", async () => {
  const [ana, ben] = await Promise.all([named(), named()]);
  await web(h, ana.u, "/profile", { method: "PATCH", body: { requests_qr_only: true } });
  const link = (await make(ana.u, "link")).body;
  assert.equal((await redeem(ben.u, link.token)).body.result, "requested");
  assert.equal((await lists(ana.u)).incoming.length, 1);
});

test("a share link looks and acts the same to someone the owner blocked", async () => {
  const [ana, ben, cal] = await Promise.all([named(), named(), named()]);
  // ana blocks ben (from his request); cal is a stranger.
  assert.equal((await web(h, ben.u, "/friends/requests", { body: { username: ana.name } })).status, 202);
  const req = (await web(h, ana.u, "/friends")).body.incoming[0];
  assert.equal((await web(h, ana.u, `/friends/requests/${req.id}/block`, { body: {} })).status, 204);
  const link = (await make(ana.u, "link")).body;
  const [pb, pc] = [await peek(ben.u, link.token), await peek(cal.u, link.token)];
  assert.deepEqual({ status: pb.status, body: pb.body }, { status: pc.status, body: pc.body }, "the same preview");
  const [rb, rc] = [await redeem(ben.u, link.token), await redeem(cal.u, link.token)];
  assert.deepEqual({ status: rb.status, body: rb.body }, { status: rc.status, body: rc.body }, "the same answer");
  assert.equal(rb.body.result, "requested");
  // Ben's own list shows his one row either way; only cal's request reaches ana.
  assert.equal((await web(h, ben.u, "/friends")).body.outgoing.length, 1);
  assert.deepEqual((await lists(ana.u)).incoming.map(r => r.from.username), [cal.name]);
});

test("making a new code retires the last one of that kind, and both kinds can be revoked at once", async () => {
  const [ana, ben] = await Promise.all([named(), named()]);
  const first = (await make(ana.u, "in_person")).body;
  const second = (await make(ana.u, "in_person")).body;
  const link = (await make(ana.u, "link")).body;
  assert.deepEqual((await redeem(ben.u, first.token)).body, { error: INVITE_INVALID });
  const live = (await web(h, ana.u, "/invites")).body.invites as { id: string; token?: string }[];
  assert.deepEqual(live.map(i => i.id).sort(), [second.id, link.id].sort());
  assert.ok(live.every(i => !("token" in i)), "the list never shows a token");

  assert.equal((await web(h, ana.u, "/invites/revoke", { body: { kind: "link" } })).status, 204);
  assert.deepEqual((await redeem(ben.u, link.token)).body, { error: INVITE_INVALID });
  assert.equal((await redeem(ben.u, second.token)).body.result, "friends");
});

test("someone else can't revoke, list or use your own code on you", async () => {
  const [ana, ben] = await Promise.all([named(), named()]);
  const code = (await make(ana.u, "in_person")).body;
  assert.equal((await web(h, ben.u, `/invites/${code.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await web(h, ben.u, "/invites")).body.invites.length, 0);
  assert.equal((await redeem(ana.u, code.token)).status, 400);
  assert.equal((await redeem(ben.u, code.token)).body.result, "friends", "the owner's own try didn't use it up");
});

test("codes are only used by POST with a session, and need a username on both sides", async () => {
  const [ana] = await Promise.all([named()]);
  const code = (await make(ana.u, "in_person")).body;
  const getTry = await web(h, null, `/invites/redeem?token=${code.token}`);
  assert.ok(getTry.status === 401 || getTry.status === 404, `GET never acts: ${getTry.status}`);
  assert.equal((await web(h, null, "/invites/redeem", { body: { token: code.token } })).status, 401);

  const noName = await signUp();
  assert.equal((await make(noName, "link")).status, 409, "a code needs a handle to show");
  assert.equal((await redeem(noName, code.token)).status, 409, "pick a username before using a code");
  assert.equal((await web(h, ana.u, "/invites")).body.invites.length, 1, "the code wasn't used up");
});

test("someone who signs up after scanning still gets in, as long as the code is still good", async () => {
  const ana = await named();
  const code = (await make(ana.u, "in_person")).body;
  const late = (await make(ana.u, "link")).body;
  // The new account is made after the code; the app keeps the token on the
  // device through sign-up and redeems it with the new session.
  const newcomer = await named();
  assert.equal((await redeem(newcomer.u, code.token)).body.result, "friends");
  // A code revoked while they were signing up no longer works.
  await web(h, ana.u, `/invites/${late.id}`, { method: "DELETE" });
  const other = await named();
  assert.deepEqual((await redeem(other.u, late.token)).body, { error: INVITE_INVALID });
});

test("scans count toward the friend-request limit", async () => {
  const ben = await named();
  await admin().from("social_attempts").insert(Array.from({ length: 20 }, () => ({ owner_id: ben.u.id, kind: "friend" })));
  const ana = await named();
  const code = (await make(ana.u, "in_person")).body;
  assert.equal((await redeem(ben.u, code.token)).status, 429);
  assert.equal((await lists(ana.u)).friends.length, 0);
  // Made-up codes count too, so guessing is slow.
  assert.equal((await redeem(ben.u, "B".repeat(43))).status, 429);
});

test("a link row shows the owner's name as it was when used, and joins a row for that same name", async () => {
  const ana = await named();
  const ghost = `ghost${Date.now().toString(36)}`;
  assert.equal((await web(h, ana.u, "/friends/requests", { body: { username: ghost } })).status, 202);
  const ben = { u: await signUp(), name: "" };
  ben.name = await withUsername(h, ben.u, ghost);
  const link = (await make(ben.u, "link")).body;
  assert.equal((await redeem(ana.u, link.token)).body.result, "requested");
  const out = () => web(h, ana.u, "/friends").then(r => r.body.outgoing as { to: { username: string } }[]);
  assert.deepEqual((await out()).map(o => o.to.username), [ghost], "one row for one name");
  // ben renames: ana's row keeps the name she knew.
  await admin().from("profiles").update({ username_changed_at: new Date(Date.now() - 31 * 86_400_000).toISOString() }).eq("owner_id", ben.u.id);
  await withUsername(h, ben.u);
  assert.deepEqual((await out()).map(o => o.to.username), [ghost]);
  assert.equal((await lists(ben.u)).incoming.length, 1);
});

test(`looking at or using a code takes at least ${REQUEST_FLOOR_MS} ms, good code or not`, async () => {
  const [ana, ben] = await Promise.all([named(), named()]);
  const link = (await make(ana.u, "link")).body;
  for (const [what, f] of [
    ["peek good", () => peek(ben.u, link.token)],
    ["peek bad", () => peek(ben.u, "B".repeat(43))],
    ["redeem good", () => redeem(ben.u, link.token)],
    ["redeem bad", () => redeem(ben.u, "B".repeat(43))],
  ] as const) {
    const t0 = Date.now();
    await f();
    const ms = Date.now() - t0;
    assert.ok(ms >= REQUEST_FLOOR_MS - 5, `${what} took ${ms} ms`);
  }
});
