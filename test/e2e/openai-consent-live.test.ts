// The real page (in a made-up browser) on the real server and local database,
// with another window's answers beside it and commits that really are held up:
// the three things the third review of the answers about OpenAI found, played
// through as they were reported. The page is watched all the while, so nothing
// it says for a moment goes unseen.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { act } from "react";
import { admin, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { fake, go, mount, startApp, stopApp, unmount, until, click, byTest, sleep, STORAGE_KEY, SUPABASE } from "./fake-app.js";
import { createApp } from "../../src/app.js";
import { OpenAILargeEmbedder, RECALL_DIM, toPgVector } from "../../src/embeddings.js";
import { OPENAI_CONSENT_VERSION as V, mayUseOpenAI } from "../../src/openai-consent.js";

const nodeFetch = globalThis.fetch;
const { STRINGS } = await import("../../web/src/i18n.ts" as string) as { STRINGS: any };
const W = STRINGS.en.openai;
const { consentClock } = await import("../../web/src/openai-state.ts" as string);
const CLOCK = { ...consentClock };
const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();
let h: Harness, stop: () => Promise<void>;
/** What happens to the page's own requests on their way: held before the server has them, or their replies held back. */
type Path = { method: string; path: string; body: any };
type Hold = ((r: Path) => Promise<void> | undefined) | null;
let hold: Hold = null, holdReply: Hold = null;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  const plain = await startServer();
  const recallEmbedder = new OpenAILargeEmbedder("synthetic", () => {}, (async () => { throw new Error("nothing here sends text"); }) as unknown as typeof fetch, 0);
  const server = createApp({ cfg: { ...plain.cfg, recall: { provider: "openai-large", floor: 0.4, top: 2, startsAt: Date.now() - 60_000 } }, recallEmbedder }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  h = { ...plain, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  psql(`drop schema if exists held_live cascade; create schema held_live; create table held_live.who (owner_id uuid, secs numeric);
    create function held_live.wait() returns trigger language plpgsql security definer as $$ begin perform pg_sleep(w.secs) from held_live.who w where w.owner_id = new.owner_id and new.state = 'agreed'; return null; end $$;
    create constraint trigger held_live after insert on public.openai_consent_log deferrable initially deferred for each row execute function held_live.wait()`);
  stop = async () => { psql("drop schema held_live cascade"); await new Promise<void>(r => server.close(() => r())); await plain.stop(); };
  fake.api = async (path, init) => {
    const r: Path = { method: init.method!, path, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
    // Once the browser has let go of a request the server may still get it: this page's time limits don't reach it.
    await hold?.(r);
    const reply = await nodeFetch(`${h.base}/api${path}`, { method: init.method, headers: init.headers, body: init.body as string });
    const text = await reply.text();
    await holdReply?.(r);
    return new Response(text, { status: reply.status, headers: { "Content-Type": "application/json" } });
  };
  await startApp({ url: "https://brain.example.test/privacy", session: null, openaiConsentVersion: V });
  fake.apiModule.apiSettings.timeoutMs = 20_000;
  // The page's requests are the page's; the server's own, and this test's, go where they always went.
  const pages = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => { const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input); return /^\/|example\.test/.test(url) || url.startsWith(SUPABASE) ? pages(input, init) : nodeFetch(input, init); }) as typeof fetch;
});
after(async () => { Object.assign(consentClock, CLOCK); await act(() => sleep(300)); await stopApp(); await stop?.(); });

const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
const state = () => byTest("openai-state")?.textContent ?? null;
const button = (id: string) => { const b = byTest(id) as HTMLButtonElement | null; return b && !b.disabled && b; };
/** Another window or browser of the same person. */
const other = {
  check: async (u: User) => (await web(h, u, "/openai-consent/check", { body: { account: u.id } })).body,
  yes: (u: User, ticket: string) => web(h, u, "/openai-consent", { body: { account: u.id, agree: true, version: V, source: "settings", lang: "en", ticket } }),
};
const slowCommits = (u: User, secs: number) => psql(`delete from held_live.who where owner_id = '${u.id}'; insert into held_live.who values ('${u.id}', ${secs})`);
/** Returns once the yes has the account's lock: it is being saved. */
const saving = async (u: User) => {
  for (let i = 0; i < 300; i++, await sleep(10)) if (psql(`select count(*) from pg_locks, (select hashtextextended('openai_consent:${u.id}', 0) k) x
    where locktype = 'advisory' and ((classid::bigint << 32) | objid::bigint) = k and granted`) !== "0") return;
  assert.fail("the yes never got to the database");
};
/** Someone past the introduction. */
const person = async () => { const u = await signUp(); assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { onboarded: true } })).status, 200); return u; };
/** Signed in as `u`, at Privacy & data. */
async function open(u: User) {
  hold = holdReply = null; Object.assign(consentClock, CLOCK, { pollMs: 1e9 });
  const session = { access_token: u.jwt, refresh_token: "none", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: u.id, aud: "authenticated", role: "authenticated", email: u.email, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() } };
  await unmount(); sessionStorage.clear(); fake.apiModule.supabase.auth.storage.setItem(STORAGE_KEY, JSON.stringify(session));
  window.history.replaceState(null, "", "/privacy"); await mount();
}
/** Watches the page while `fn` runs: everything the card said, and whether it ever said off while text could be sent. */
async function watched(u: User, fn: (said: { at: number; text: string | null }[]) => Promise<void>) {
  const said: { at: number; text: string | null }[] = [], from = Date.now(), wrong: string[] = [];
  let over = false;
  const eyes = (async () => { while (!over) { const text = state(); if (said.at(-1)?.text !== text) said.push({ at: Date.now() - from, text }); await sleep(5); } })();
  // Off here, then on in the database, then still off here: said over a yes that counts. One look at each could just miss the change.
  const check = (async () => { while (!over) { if (state() === W.isOff && await mayUseOpenAI(admin(), u.id)) { await act(() => sleep(60)); if (state() === W.isOff && await mayUseOpenAI(admin(), u.id)) wrong.push(`off at ${Date.now() - from} ms, and it is on`); } await sleep(25); } })();
  try { await fn(said); } finally { over = true; await eyes; await check; }
  assert.deepEqual(wrong, [], JSON.stringify(said));
}
/** One of its cues, with a vector as OpenAI would send it back now. */
const vectorsTaken = async (u: User) => {
  const cue = (await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id).limit(1).single()).data!;
  return (await admin().rpc("brain_cue_large_set", { p_owner: u.id, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: toPgVector([1, ...Array(RECALL_DIM - 1).fill(0)]) }], p_version: V })).data;
};

for (const [secs, longer] of [[1.5, false], [5.8, true]] as const) test(`two windows open Privacy at once, and the other one's yes is held up at its commit for ${secs} s: this one never says off over it`, async () => {
  const u = await person(); await web(h, u, "/openai-consent", { body: { account: u.id, agree: false, version: V, source: "settings", lang: "en", id: "0b9f0d54-3c0e-4a34-9a53-0c1f6f0c7a11" } });
  await open(u); await until("off", () => state() === W.isOff && button("openai-agree"));
  // It opens again: its check is done, and the reply is slow. Meanwhile the other window looks, and its owner says yes there.
  await go("/todos"); await until("another screen", () => !byTest("openai-card"));
  await other.check(u);
  const reply = gate(); let checked = false;
  holdReply = r => { if (r.path === "/openai-consent/check") { checked = true; return reply.p; } };
  await go("/privacy"); await until("its check to be done", () => checked);
  slowCommits(u, secs);
  const { ticket } = await other.check(u), yes = other.yes(u, ticket); await saving(u);
  await watched(u, async said => {
    holdReply = null; await act(async () => { reply.open(); await sleep(1); });
    if (longer) {
      // Nobody can say yet, and it says that. The card looks again by itself.
      await until("can't tell", () => state() === W.unknown, 9000);
      Object.assign(consentClock, { pollMs: 200 }); await go("/todos"); await go("/privacy");
    }
    await until("on", () => state() === W.isOn, 15_000); await yes;
    assert.ok(!said.some(s => s.text === W.isOff), `it said off over a yes that was being saved: ${JSON.stringify(said)}`);
  });
  assert.equal(await mayUseOpenAI(admin(), u.id), true);
});

test("a yes held up at its commit for 5.8 s, the page loaded again, and a stop: it counts at once, and the yes never lands", async () => {
  const u = await person(); assert.equal((await web(h, u, "/memories", { body: { summary: "Synthetic: the copper kettle", cues: ["copper kettle"], type: "semantic" } })).status, 201);
  await open(u);
  // The first answer, given where the question is; then the page is loaded again before the reply.
  await click(await until("the question", () => button("openai-agree") || null).then(async b => { slowCommits(u, 5.8); return b; }));
  await saving(u); await unmount(); await mount();
  await until("can't tell", () => state() === W.unknown, 9000);
  await watched(u, async () => {
    const from = Date.now(); await click(byTest("openai-stop")); await until("off", () => state() === W.isOff);
    assert.equal(psql(`select count(*) from public.openai_consent_log where owner_id = '${u.id}' and state = 'agreed'`), "0", "it had to wait for the yes");
    assert.deepEqual([await mayUseOpenAI(admin(), u.id), await vectorsTaken(u)], [false, 0]);
    while (psql(`select count(*) from public.openai_consent_log where owner_id = '${u.id}' and state = 'agreed'`) === "0") await act(() => sleep(100));
    await act(() => sleep(200));
    assert.deepEqual([await mayUseOpenAI(admin(), u.id), await vectorsTaken(u), state()], [false, 0, W.isOff], "the yes is saved by now, and doesn't count");
  });
});

test("a stop that gets stuck on its way, is finished by the page, and arrives after a newer yes: the yes stays", async () => {
  const u = await person(); await other.yes(u, (await other.check(u)).ticket);
  await open(u); await until("on", () => state() === W.isOn);
  const stuck = gate(); let ids: string[] = [], arrived: Promise<void> | null = null;
  hold = r => { if (r.path === "/openai-consent" && r.body?.agree === false) { ids.push(r.body.id); if (ids.length === 1) { arrived = stuck.p; return stuck.p; } } };
  consentClock.answerMs = 300;
  await click(byTest("openai-stop"));
  await until("off, finished by the page", () => state() === W.isOff && button("openai-agree"));
  consentClock.answerMs = CLOCK.answerMs;
  assert.deepEqual([ids.length, new Set(ids).size, await mayUseOpenAI(admin(), u.id)], [2, 1, false], "the very same stop, sent again");
  await click(byTest("openai-agree")); await until("on again", () => state() === W.isOn);
  assert.ok(arrived); stuck.open(); await act(() => sleep(600));
  await go("/todos"); await go("/privacy"); await until("the card", () => state() && state() !== W.checking);
  assert.deepEqual([state(), await mayUseOpenAI(admin(), u.id)], [W.isOn, true]);
  // A new stop still counts.
  await click(byTest("openai-stop")); await until("off", () => state() === W.isOff);
  assert.equal(await mayUseOpenAI(admin(), u.id), false);
});

for (const slow of [false, true]) test(`this window's number is older than the yes another one gave, and then its no gets stuck${slow ? ", with that yes held up at its commit for 5.8 s and the page's own 20 seconds" : ""}: the no counts, finished by the page and arriving late`, async () => {
  const u = await person(); assert.equal((await web(h, u, "/memories", { body: { summary: "Synthetic: the copper kettle", cues: ["copper kettle"], type: "semantic" } })).status, 201);
  const kept = () => psql(`select count(*) from public.memory_cues where owner_id = '${u.id}' and embedding_large is not null`);
  // It shows the question, with the first ticket. Then the other window looks, and its owner agrees there.
  await open(u); await until("the question", () => button("openai-agree"));
  assert.equal(psql(`select rev from public.openai_consent where owner_id = '${u.id}'`), "1");
  const { ticket, rev } = await other.check(u); assert.equal(rev, 2);
  if (slow) slowCommits(u, 5.8);
  const yes = other.yes(u, ticket);
  if (slow) await saving(u); else { assert.equal((await yes).body.allowed, true); assert.equal(await vectorsTaken(u), 1); }
  // Only now the no, here, where nothing tells of that yes yet.
  const stuck = gate(), sent: any[] = [];
  hold = r => { if (r.path === "/openai-consent" && r.body?.agree === false) { sent.push(r.body); if (sent.length === 1) return stuck.p; } };
  if (!slow) consentClock.answerMs = 300;
  await click(byTest("openai-decline"));
  await until("the page to finish it", () => sent.length === 2, slow ? 25_000 : 5000);
  // Its own window may have given up on that yes, and still it is saved by now.
  await yes; assert.equal(psql(`select count(*) from public.openai_consent_log where owner_id = '${u.id}' and state = 'agreed'`), "1");
  assert.equal(new Set(sent.map(b => b.id)).size, 1, "the very same no");
  const off = async (when: string) => { await until(`off, ${when}`, () => state() === W.isOff && button("openai-agree"), 9000); assert.deepEqual([await mayUseOpenAI(admin(), u.id), await vectorsTaken(u), kept(), state()], [false, 0, "0", W.isOff], when); };
  await off("finished"); stuck.open(); await act(() => sleep(600)); await off("and arrived late");
});

test("what that costs: a no that gets nowhere until its owner has agreed in another window since turns it off, both windows are told, and agreeing again holds", async () => {
  const u = await person(); await other.yes(u, (await other.check(u)).ticket);
  await open(u); await until("on", () => state() === W.isOn);
  const stuck = gate(), sent: string[] = [];
  hold = r => { if (r.path === "/openai-consent" && r.body?.agree === false) { sent.push(r.body.id); return stuck.p; } };
  // Off in the other window too, and then a new yes there, all before this window's no gets through.
  await click(byTest("openai-stop"));
  await web(h, u, "/openai-consent", { body: { account: u.id, agree: false, version: V, source: "settings", lang: "en", id: "5d0f6a52-9d6a-4f0e-8a51-6d2b7c1e9f03" } });
  assert.equal((await other.yes(u, (await other.check(u)).ticket)).body.allowed, true);
  await act(async () => { stuck.open(); await sleep(1); });
  await until("off here", () => state() === W.isOff && button("openai-agree"));
  assert.deepEqual([sent.length, await mayUseOpenAI(admin(), u.id), (await web(h, u, "/openai-consent")).body.state], [1, false, "withdrawn"]);
  await click(byTest("openai-agree")); await until("on again", () => state() === W.isOn);
  assert.equal(await mayUseOpenAI(admin(), u.id), true);
});
