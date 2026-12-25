// The server's half of the rule, alone: an answer about OpenAI is saved only
// when it names the very account the request is signed in as. Every answer an
// app could send, crossed with every way to name an account and every answer
// already held. The real server and local database; made-up accounts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { admin, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { OPENAI_CONSENT_VERSION as V } from "../../src/openai-consent.js";

let h: Harness, me: User, other: User;
before(async () => { h = await startServer(); me = await signUp(); other = await signUp(); });
after(async () => { await h.stop(); });

type Held = "none" | "agreed" | "declined" | "withdrawn";
const set = async (u: User, agree: boolean) => assert.ifError((await admin().rpc("openai_consent_set", { p_owner: u.id, p_agree: agree, p_version: V, p_source: "settings", p_lang: "en" })).error);
/** Everything kept about the account's answers. */
const kept = async (u: User) => {
  const [now, log] = await Promise.all([admin().from("openai_consent").select("*").eq("owner_id", u.id), admin().from("openai_consent_log").select("*").eq("owner_id", u.id).order("decided_at").order("id")]);
  assert.ifError(now.error); assert.ifError(log.error);
  return { now: now.data!, log: log.data! };
};
const ANSWERS = [
  { name: "the box at sign-up", agree: true, source: "signup" }, { name: "the question, yes", agree: true, source: "notice" },
  { name: "the question, no", agree: false, source: "notice" }, { name: "settings, yes", agree: true, source: "settings" }, { name: "settings, stop", agree: false, source: "settings" },
] as const;
/** Ways to name an account that isn't the one signed in, or no account at all. */
const WRONG: [string, () => unknown, 400 | 409][] = [
  ["another account", () => other.id, 409], ["an account that doesn't exist", () => randomUUID(), 409], ["left out", () => undefined, 400], ["null", () => null, 400], ["empty", () => "", 400],
  ["a list with the right one", () => [me.id], 400], ["an object with the right one", () => ({ id: me.id }), 400], ["true", () => true, 400],
  ["the right one with a space", () => `${me.id} `, 409], ["the email", () => me.email, 409],
];
let cells = 0;
for (const held of ["none", "agreed", "declined", "withdrawn"] as Held[])
  test(`with "${held}" held: only an answer naming the signed-in account is saved`, async () => {
    // Accounts of their own, so each state is reached the way a person reaches it.
    [me, other] = [await signUp(), await signUp()];
    for (const u of [me, other]) { if (held === "agreed" || held === "withdrawn") await set(u, true); if (held === "declined" || held === "withdrawn") await set(u, false); }
    const before = [await kept(me), await kept(other)];
    const bad: string[] = [];
    for (const a of ANSWERS) for (const [how, account, status] of WRONG) {
      cells++;
      const r = await web(h, me, "/openai-consent", { body: { account: account(), agree: a.agree, version: V, source: a.source, lang: "en" } });
      if (r.status !== status) bad.push(`${a.name}, account ${how}: ${r.status}`);
      try { assert.deepEqual([await kept(me), await kept(other)], before); } catch { bad.push(`${a.name}, account ${how}: something was written`); }
    }
    assert.deepEqual(bad, []);
    for (const a of ANSWERS) {
      cells++;
      const was = (await kept(me)).now[0]?.state as Held | undefined;
      const r = await web(h, me, "/openai-consent", { body: { account: me.id, agree: a.agree, version: V, source: a.source, lang: "en" } });
      assert.equal(r.status, 200, a.name);
      const want = a.source === "signup" && was ? was : a.agree ? "agreed" : was === "agreed" || was === "withdrawn" ? "withdrawn" : "declined";
      assert.deepEqual([r.body.state, (await kept(me)).now[0].state], [want, want], a.name);
      assert.deepEqual(await kept(other), before[1], a.name);
    }
  });

test("no sign-in, a broken or ended one, or an app's token never answers, however it names the account", async () => {
  const u = await signUp();
  const { token } = await personalToken(h, u);
  // A sign-in that has ended: signed out on the auth server.
  const ended = await signUp();
  assert.ifError((await admin().auth.admin.signOut(ended.jwt, "global")).error);
  for (const jwt of ["", "not-a-token", `${u.jwt.slice(0, -6)}AAAAAA`, token, ended.jwt]) for (const a of ANSWERS) {
    cells++;
    const r = await web(h, { ...u, jwt }, "/openai-consent", { body: { account: jwt === ended.jwt ? ended.id : u.id, agree: a.agree, version: V, source: a.source, lang: "en" } });
    assert.equal(r.status, 401, a.name);
  }
  for (const x of [u, ended]) assert.deepEqual(await kept(x), { now: [], log: [] });
});
test("the table is complete", () => { assert.equal(cells, 4 * 5 * 11 + 5 * 5); });
