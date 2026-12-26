// The server's half of the rule, alone: an answer about OpenAI is saved only
// when it names the very account the request is signed in as. Every answer an
// app could send, crossed with every way to name an account and every answer
// already held. The real server and local database; made-up accounts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { admin, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { execFileSync } from "node:child_process";
import { createApp } from "../../src/app.js";
import { OpenAILargeEmbedder } from "../../src/embeddings.js";
import { ConsentModel } from "./consent-model.js";
import { OPENAI_CONSENT_VERSION as V, consentStatus, mayUseOpenAI } from "../../src/openai-consent.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();

let h: Harness, me: User, other: User;
let stop: () => Promise<void>;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  // The real server with OpenAI recall on, which nothing here ever reaches.
  const plain = await startServer();
  const cfg = { ...plain.cfg, recall: { provider: "openai-large" as const, floor: 0.4, top: 2, startsAt: Date.now() - 60_000 } };
  const recallEmbedder = new OpenAILargeEmbedder("synthetic", () => {}, (async () => { throw new Error("nothing here sends text"); }) as unknown as typeof fetch, 0);
  const server = createApp({ cfg, recallEmbedder }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  stop = async () => { await new Promise<void>(r => server.close(() => r())); await plain.stop(); };
  h = { ...plain, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  me = await signUp(); other = await signUp();
});
after(async () => { await stop(); });

type Held = "none" | "agreed" | "declined" | "withdrawn";
/** The mark a page would show now. */
const mark = async (u: User) => (await consentStatus(admin(), u.id)).mark;
const set = async (u: User, agree: boolean) => assert.equal((await web(h, u, "/openai-consent", { body: { account: u.id, agree, version: V, source: "settings", lang: "en", mark: await mark(u) } })).status, 200);
/** Everything kept about the account's answers. */
const kept = async (u: User) => {
  const [now, log] = await Promise.all([admin().from("openai_consent").select("*").eq("owner_id", u.id), admin().from("openai_consent_log").select("*").eq("owner_id", u.id).order("decided_at").order("id")]);
  assert.ifError(now.error); assert.ifError(log.error);
  return { now: now.data!, log: log.data! };
};
const ANSWERS = [
  { name: "the question, yes", agree: true, source: "notice" },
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
      const r = await web(h, me, "/openai-consent", { body: { account: account(), agree: a.agree, version: V, source: a.source, lang: "en", mark: await mark(me) } });
      if (r.status !== status || (status === 409) !== (r.body.code === "account_changed")) bad.push(`${a.name}, account ${how}: ${r.status} ${r.body.code}`);
      if (typeof r.body.error !== "string" || "state" in r.body) bad.push(`${a.name}, account ${how}: the refusal reads like an answer`);
      try { assert.deepEqual([await kept(me), await kept(other)], before); } catch { bad.push(`${a.name}, account ${how}: something was written`); }
    }
    assert.deepEqual(bad, []);
    for (const a of ANSWERS) {
      cells++;
      const had = await kept(me), was = had.now[0]?.state as Held | undefined;
      const r = await web(h, me, "/openai-consent", { body: { account: me.id, agree: a.agree, version: V, source: a.source, lang: "en", mark: await mark(me) } });
      assert.equal(r.status, 200, a.name);
      const want = a.agree ? "agreed" : was === "agreed" || was === "withdrawn" ? "withdrawn" : "declined";
      // Exactly one answer is kept, and the record gains exactly this one, or nothing when nothing changed.
      const has = await kept(me), changed = want !== was;
      assert.deepEqual(r.body, { state: want, version: V, allowed: want === "agreed", ask: false, clearing: false, mark: (await kept(me)).now[0].mark }, a.name);
      const row = (x: any) => ({ owner_id: x.owner_id, state: x.state, version: x.version, source: x.source, lang: x.lang });
      assert.deepEqual(has.now.map(row), [changed ? { owner_id: me.id, state: want, version: V, source: a.source, lang: "en" } : row(had.now[0])], a.name);
      assert.equal(has.now[0].clearing, false, a.name);
      const news = has.log.filter(x => !had.log.some(y => y.id === x.id));
      assert.equal(has.log.length, had.log.length + (changed ? 1 : 0), a.name);
      assert.deepEqual(news.map(row), changed ? [{ owner_id: me.id, state: want, version: V, source: a.source, lang: "en" }] : [], a.name);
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
    const r = await web(h, { ...u, jwt }, "/openai-consent", { body: { account: jwt === ended.jwt ? ended.id : u.id, agree: a.agree, version: V, source: a.source, lang: "en", mark: null } });
    assert.equal(r.status, 401, a.name);
    assert.equal(r.body.state, undefined, a.name);
  }
  for (const x of [u, ended]) assert.deepEqual(await kept(x), { now: [], log: [] });
});
// A database rebuilt from a backup has the record of every answer and no row
// that counts (backup/tables.txt). Everyone is asked again, and only an answer
// given after that lets text go. The browser tables' made-up server
// (consent-model.ts) is held to the same outcomes here.
const NEXT = [null, ...ANSWERS, { name: "carried over", agree: true, source: "carried_over" }] as const;
for (const held of ["none", "agreed", "declined", "withdrawn"] as Held[]) for (const rebuilt of [false, true])
  test(`with "${held}" held${rebuilt ? " and the database rebuilt" : ""}: every next answer, its row, its record and what may be sent`, async () => {
    const bad: string[] = [];
    const users = await Promise.all(NEXT.map(() => signUp()));
    psql(`update auth.users set created_at = '2026-12-01T00:00:00Z' where id in (${users.map(u => `'${u.id}'`).join(",")})`);
    for (const [i, next] of NEXT.entries()) {
      cells++;
      const u = users[i], model = new ConsentModel(V), say = (what: string) => bad.push(`${next?.name ?? "no answer"}: ${what}`);
      /** Marks are random: only whether there is one can be the same. */
      const unmarked = (v: any) => ({ ...v, mark: !!v.mark });
      const same = async (when: string) => {
        const k = await kept(u), row = (x: any) => ({ owner: x.owner_id, state: x.state, version: x.version, source: x.source, lang: x.lang });
        for (const [what, is, want] of [["the row", k.now.map(row), [...model.rows.values()]], ["the record", k.log.map(row), model.log],
          ["what /me says", unmarked((await web(h, u, "/me")).body.openai), unmarked(model.view(u.id))], ["what may be sent", await mayUseOpenAI(admin(), u.id), model.may(u.id)]] as const)
          try { assert.deepEqual(is, want); } catch { say(`${when}, ${what}: ${JSON.stringify(is)}`); }
      };
      const answer = async (agree: boolean, source: "notice" | "settings") => {
        const r = await web(h, u, "/openai-consent", { body: { account: u.id, agree, version: V, source, lang: "en", mark: await mark(u) } });
        const want = model.answer(u.id, { agree, source, lang: "en" });
        try { assert.deepEqual([r.status, unmarked(r.body)], [200, unmarked(want)]); } catch { say(`answered ${r.status} ${JSON.stringify(r.body)}`); }
      };
      if (held === "agreed" || held === "withdrawn") await answer(true, "settings");
      if (held === "declined" || held === "withdrawn") await answer(false, "settings");
      if (rebuilt) { psql(`delete from public.openai_consent where owner_id = '${u.id}'`); model.rebuilt(); }
      await same("before");
      if (!next) continue;
      if (next.source === "carried_over") {
        // Only for someone who never answered: neither a row nor a record of an answer.
        const got = psql(`select public.openai_consent_carry_over('${u.id}', '${V}')`);
        const want = held === "none" ? "carried_over" : "already_answered";
        if (got !== want) say(`carrying over said ${got}`);
        if (held === "none") model.answer(u.id, { agree: true, source: "carried_over", lang: null });
      } else await answer(next.agree, next.source);
      await same("after");
    }
    assert.deepEqual(bad, []);
  });
test("the table is complete", () => { assert.equal(cells, 4 * 4 * 11 + 5 * 4 + 4 * 2 * 6); });
