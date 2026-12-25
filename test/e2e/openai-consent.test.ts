// No yes, nothing to OpenAI: every way text could reach it, for an account
// that never answered, said no, took it back, or whose answer can't be read.
// The real server, client and local database; OpenAI itself is a stand-in that
// records every text it is given. All accounts and memories are made up.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { admin, agreeToOpenAI, freshSignIn, idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { createApp } from "../../src/app.js";
import { OpenAILargeEmbedder, RECALL_DIM, toPgVector } from "../../src/embeddings.js";
import { ANSWER_MS, OPENAI_CONSENT_VERSION, answerBy, clearOpenAIVectors, consentStatus, mayUseOpenAI, recordAnswer } from "../../src/openai-consent.js";
import { carryOver, clearWithoutYes, listAccounts, maskEmail } from "../../src/openai-carry-over.js";
import { planReembed, runReembed } from "../../src/reembed.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();

const vectorOf = (text: string) => {
  const v = new Array(RECALL_DIM).fill(0);
  v[createHash("sha1").update(text).digest().readUInt32BE(0) % RECALL_DIM] = 1;
  return v;
};
/** OpenAI's stand-in: every text it was ever sent, and a hook that can answer first. */
const sent: string[] = [];
let hook: ((texts: string[]) => Promise<Response | void> | Response | void) | null = null;
const openai = () => new OpenAILargeEmbedder("synthetic", () => {}, (async (_: unknown, init?: RequestInit) => {
  const texts: string[] = JSON.parse(String(init?.body)).input;
  sent.push(...texts);
  const first = await hook?.(texts);
  if (first) return first;
  return Response.json({ data: texts.map((t, index) => ({ index, embedding: vectorOf(t) })), usage: { prompt_tokens: texts.length } });
}) as unknown as typeof fetch, 0);
const reset = () => { sent.length = 0; hook = null; };

let h: Harness;
const stops: (() => Promise<void>)[] = [];
/** The real server with OpenAI recall on, over `db` when a test needs its own. */
async function serve(over: Partial<Harness["cfg"]> = {}, db?: SupabaseClient): Promise<Harness> {
  const cfg = { ...h.cfg, recall: { provider: "openai-large" as const, floor: 0.4, top: 2, startsAt: Date.now() - 60_000 }, ...over };
  const server = createApp({ cfg, recallEmbedder: openai(), ...(db ? { db } : {}) }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const stop = () => new Promise<void>(r => server.close(() => r()));
  stops.push(stop);
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, cfg, stop };
}
let s: Harness;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer();
  s = await serve();
});
after(async () => { for (const stop of stops) await stop(); await h.stop(); });

const vectors = async (u: User) => {
  const { count, error } = await admin().from("memory_cues").select("id", { count: "exact", head: true }).eq("owner_id", u.id).not("embedding_large", "is", null);
  assert.ifError(error);
  return count ?? 0;
};
const answer = (u: User, agree: boolean, over: Record<string, unknown> = {}, on = s) =>
  web(on, u, "/openai-consent", { body: { account: u.id, agree, version: OPENAI_CONSENT_VERSION, source: "settings", lang: "en", by: answerBy(), ...over } });
const remember = async (u: User, summary: string, cues: string[], on = s) => {
  const r = await web(on, u, "/memories", { body: { summary, cues, type: "semantic" } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id as string;
};
const search = (u: User, q: string, on = s) => web(on, u, `/search?q=${encodeURIComponent(q)}`);

test("an account that never answered: no path sends any of its text, and all of them work", async () => {
  reset();
  const u = await signUp({ review: "default" });
  // The web app: save, edit, sweep, search.
  const id = await remember(u, "Synthetic: the harbor key hangs by the door", ["harbor key"]);
  assert.equal((await web(s, u, `/memories/${id}`, { method: "PATCH", body: { summary: "Synthetic: the harbor key hangs by the window", cues: ["harbor key", "window hook"] } })).status, 200);
  assert.equal((await web(s, u, "/sweep", { body: { message: "where is the harbor key" } })).body.hits.length, 1, "recall works on the built-in vectors");
  assert.ok((await search(u, "harbor key")).body.hits.length >= 1);
  // A connected app, with nothing of the web app's opened: wake, sweep, recall, save.
  const c = await mcp(s, (await personalToken(s, u, "write")).token);
  try {
    const session = /session_id: (\S+)/.exec((await c.call("brain_wake", { actor: "Claude" })).text)![1];
    assert.match((await c.call("brain_sweep", { message: "where is the harbor key", session_id: session })).text, /harbor key/);
    assert.match((await c.call("brain_recall", { query: "harbor key" })).text, /harbor key/);
    const staged = await c.call("brain_write", { memories: [{ summary: "Synthetic: the spare harbor key is with Ana", cues: ["spare key"] }] });
    assert.equal(staged.isError, false, staged.text);
    // Approving what the app saved, and a sleep that merges.
    const [waiting] = idsIn(staged.text);
    assert.equal((await web(s, u, `/memories/${waiting}/approve`, { body: {} })).status, 200);
    assert.equal((await c.call("brain_sleep", {})).isError, false);
  } finally { await c.close(); }
  // An import, archive and restore, then the bulk re-embed.
  const file = { memories: [{ summary: "Synthetic: imported lighthouse plan", cues: ["lighthouse plan"], type: "semantic" }] };
  assert.equal((await web(s, u, "/import", { body: file })).status, 200);
  assert.equal((await search(u, "lighthouse plan")).body.hits.length >= 1, true);
  assert.deepEqual(sent, [], "not one text left the server");
  const run = await runReembed(admin(), openai(), { maxUsd: 1, owner: u.id });
  assert.deepEqual([run.calls, run.saved, run.reservedTokens], [0, 0, 0]);
  assert.equal((await planReembed(admin(), u.id)).accounts, 0);
  assert.deepEqual(sent, [], "nor in the bulk re-embed");
  assert.equal(await vectors(u), 0);
  assert.equal((await web(s, u, "/me")).body.openai.state, "none");
  assert.equal((await web(s, u, "/me")).body.recall_notice, undefined, "it isn't told its text is sent, because it isn't");
});

test("once the owner agrees, messages, searches and active cues go to OpenAI, and nothing a waiting or archived memory says", async () => {
  reset();
  const u = await signUp();
  await remember(u, "Synthetic: violin on Tuesdays", ["violin lesson"]);
  const old = await remember(u, "Synthetic: an archived tuba plan", ["tuba plan"]);
  assert.equal((await web(s, u, `/memories/${old}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
  assert.equal((await answer(u, true, { source: "notice" })).status, 200);
  const me = (await web(s, u, "/me")).body;
  assert.deepEqual(me.openai, { state: "agreed", version: OPENAI_CONSENT_VERSION, allowed: true, ask: false, clearing: false });
  assert.equal(me.recall_notice.provider, "openai");
  assert.equal((await web(s, u, "/sweep", { body: { message: "when is violin" } })).status, 200);
  assert.ok(sent.includes("when is violin"));
  assert.ok(sent.includes("violin lesson") && sent.includes("Synthetic: violin on Tuesdays"), "cues, the summary's own one too");
  assert.ok(!sent.some(t => /tuba/.test(t)));
  assert.equal(await vectors(u), 2);
  // It covers this account alone.
  const other = await signUp();
  sent.length = 0;
  await web(s, other, "/sweep", { body: { message: "someone else's words" } });
  assert.deepEqual(sent, []);
});

test("an answer that can't be read, is slow, or is to an older wording is a no", async () => {
  const u = await signUp();
  await remember(u, "Synthetic: the blue canoe is patched", ["blue canoe"]);
  await agreeToOpenAI(u.id);
  assert.equal(await mayUseOpenAI(admin(), u.id), true);
  const other = await signUp();
  assert.equal(await mayUseOpenAI(admin(), [u.id, other.id]), false, "one yes among two is not a yes for both");
  assert.equal(await mayUseOpenAI(admin(), []), false);

  const broken: Record<string, () => Promise<Response>> = {
    "an error": async () => Response.json({ message: "down" }, { status: 500 }),
    "a missing table": async () => Response.json({ code: "PGRST205", message: "no such table" }, { status: 404 }),
    "not a list": async () => Response.json({ state: "agreed" }),
    "another account's yes": async () => Response.json([{ owner_id: other.id, state: "agreed", version: OPENAI_CONSENT_VERSION }]),
    "no answer at all": () => new Promise(() => {}),
  };
  for (const [what, reply] of Object.entries(broken)) {
    reset();
    const db = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false }, global: {
      fetch: (input: any, init?: any) => {
        if (!/\/rest\/v1\/openai_consent(\?|$)/.test(String(input))) return fetch(input, init);
        return Promise.race([reply(), new Promise<Response>((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))))]);
      },
    } });
    const on = await serve({}, db);
    const r = await web(on, u, "/sweep", { body: { message: "is the blue canoe patched" } });
    assert.equal(r.status, 200, what);
    assert.equal(r.body.hits.length, 1, `${what}: recall still works`);
    assert.deepEqual(sent, [], `${what}: nothing is sent`);
    assert.equal((await web(on, u, "/me")).body.openai.allowed, false, what);
    // A deploy that ran ahead of the migration is visible.
    if (what === "a missing table") assert.equal((await (await fetch(`${on.base}/health`)).json() as any).recall_ready, false);
  }

  reset();
  psql(`update public.openai_consent set version = '2026-01-01' where owner_id = '${u.id}'`);
  await web(s, u, "/sweep", { body: { message: "is the blue canoe patched" } });
  assert.deepEqual(sent, []);
  assert.deepEqual((await web(s, u, "/me")).body.openai, { state: "agreed", version: OPENAI_CONSENT_VERSION, allowed: false, ask: true, clearing: false }, "and the app asks again");
});

test("declining locks nothing, and withdrawing stops everything and deletes what OpenAI made", async () => {
  reset();
  const u = await signUp();
  await remember(u, "Synthetic: rosemary by the shed", ["rosemary bed"]);
  assert.equal((await answer(u, false, { source: "notice" })).body.state, "declined");
  assert.equal((await web(s, u, "/me")).body.openai.ask, false, "it isn't asked over and over");
  assert.equal((await web(s, u, "/sweep", { body: { message: "where is the rosemary bed" } })).body.hits.length, 1);
  assert.deepEqual(sent, []);

  await answer(u, true);
  await web(s, u, "/sweep", { body: { message: "rosemary" } });
  assert.equal(await vectors(u), 2);
  // Cues come out in no set order, so they are compared as a set.
  const exported = async () => {
    const m = (await web(s, u, "/export")).body.memories[0];
    return { ...m, memory_cues: [...m.memory_cues].sort((x: any, y: any) => x.cue_text.localeCompare(y.cue_text)) };
  };
  const before = await exported();
  const back = await answer(u, false);
  assert.equal(back.status, 200);
  assert.deepEqual([back.body.state, back.body.allowed, back.body.clearing], ["withdrawn", false, false]);
  assert.equal(await vectors(u), 0, "the vectors OpenAI made are gone");
  reset();
  assert.equal((await web(s, u, "/sweep", { body: { message: "where is the rosemary bed" } })).body.hits.length, 1, "recall works at once");
  await search(u, "rosemary");
  assert.deepEqual(sent, []);
  assert.deepEqual(await exported(), before, "the memory itself is as it was");
  // Changing one's mind again works, and the record keeps every step.
  await answer(u, true);
  await web(s, u, "/sweep", { body: { message: "rosemary" } });
  assert.equal(await vectors(u), 2);
  const log = (await web(s, u, "/export")).body.openai_consent_log;
  assert.deepEqual(log.map((r: any) => [r.state, r.source]), [["declined", "notice"], ["agreed", "settings"], ["withdrawn", "settings"], ["agreed", "settings"]]);
  assert.ok(!("owner_id" in log[0]));
});

test("a withdrawal while OpenAI is answering: no retry is sent, and vectors that come back late are dropped", async () => {
  const u = await signUp();
  await remember(u, "Synthetic: the green tent leaks", ["green tent"]);
  await agreeToOpenAI(u.id);
  // OpenAI is busy, and the owner says no before the second try.
  reset();
  let first = true;
  hook = async () => { if (first) { first = false; await answer(u, false); } return new Response("busy", { status: 429 }); };
  const r = await web(s, u, "/sweep", { body: { message: "does the green tent leak" } });
  assert.equal(r.body.hits.length, 1);
  assert.ok(sent.length <= 3, "the message and the two cues once each at most");
  assert.equal(new Set(sent).size, sent.length, "nothing went out a second time");
  // Vectors on their way when the owner says no are not kept.
  await agreeToOpenAI(u.id);
  reset();
  hook = async texts => { if (texts.includes("green tent")) await answer(u, false); };
  assert.equal((await web(s, u, "/sweep", { body: { message: "does the green tent leak" } })).body.hits.length, 1);
  assert.equal(await vectors(u), 0);
  // Nor when the yes that counts by then is to other words than this server's.
  await agreeToOpenAI(u.id);
  reset();
  hook = texts => { if (texts.includes("green tent")) psql(`update public.openai_consent set version = 'other words' where owner_id = '${u.id}'`); };
  await web(s, u, "/sweep", { body: { message: "does the green tent leak" } });
  assert.ok(sent.includes("green tent"), "it was on its way");
  assert.equal(await vectors(u), 0);
  // The bulk re-embed stops between batches too.
  await agreeToOpenAI(u.id);
  const many = Array.from({ length: 6 }, (_, k) => ({ summary: `Synthetic: tent note ${k}`, cues: Array.from({ length: 10 }, (_, i) => `tent note ${k} part ${i}`), type: "semantic" }));
  assert.equal((await web(s, u, "/import", { body: { memories: many } })).status, 200);
  reset();
  let calls = 0;
  hook = async () => { if (++calls === 1) await answer(u, false); };
  const run = await runReembed(admin(), openai(), { maxUsd: 1, owner: u.id });
  assert.equal(calls, 1);
  assert.ok(run.withheld > 0);
  assert.equal(run.calls, 1, "a batch that was never sent isn't counted as a request");
  assert.equal(run.saved, 0);
  assert.equal(await vectors(u), 0);
});

test("the database refuses OpenAI's vectors for an account without a yes, whoever asks", async () => {
  const u = await signUp();
  await remember(u, "Synthetic: the copper kettle", ["copper kettle"]);
  const { data: cue } = await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id).limit(1).single();
  const row = { id: cue!.id, text: cue!.cue_text, embedding: toPgVector(vectorOf("x")) };
  const save = async (p_version?: string) => { const r = await admin().rpc("brain_cue_large_set", { p_owner: u.id, p_rows: [row], ...(p_version ? { p_version } : {}) }); assert.ifError(r.error); return r.data; };
  assert.deepEqual([await save(), await save(OPENAI_CONSENT_VERSION)], [0, 0]);
  await agreeToOpenAI(u.id);
  assert.equal(await save("another wording"), 0, "a yes to other words is no yes to these");
  assert.equal(await save(OPENAI_CONSENT_VERSION), 1);
  // The server from before this migration names no wording: it keeps working until the new one is up.
  psql(`update public.memory_cues set embedding_large = null where id = '${cue!.id}'`);
  assert.equal(await save(), 1);
});

test("an answer the database is slow to take is saved within 5 seconds or never", async () => {
  const u = await signUp();
  // A database that never answers at all, meanwhile.
  const silent = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false }, global: { fetch: ((_: unknown, init?: RequestInit) => new Promise((_ok, no) => { init?.signal?.addEventListener("abort", () => no(init.signal!.reason)); })) as unknown as typeof fetch } });
  const never = assert.rejects(Promise.race([recordAnswer(silent, u.id, { agree: true, source: "settings", lang: "en", by: answerBy() }), new Promise((_, no) => setTimeout(() => no(new Error("still waiting")), 5_500))]), (e: Error) => !/still waiting/.test(e.message));
  // Another answer of the same account holds the lock for longer than that.
  const busy = spawn("psql", [dbUrl, "-X", "-q", "-c", `begin; select pg_advisory_xact_lock(hashtextextended('openai_consent:${u.id}', 0)); select pg_sleep(6); commit`], { stdio: "ignore" });
  const done = new Promise(r => busy.once("exit", r));
  while (psql(`select count(*) from pg_stat_activity where query like '%${u.id}%pg_sleep(6)%' and query not like '%pg_stat_activity%' and wait_event = 'PgSleep'`) === "0") await new Promise(r => setTimeout(r, 50));
  const from = Date.now(), r = await answer(u, true);
  assert.equal(r.status, 500);
  assert.ok(Date.now() - from < 5_500, "it gave up in time");
  await done;
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual([psql(`select count(*) from public.openai_consent_log where owner_id = '${u.id}'`), await mayUseOpenAI(admin(), u.id)], ["0", false], "and saved nothing later");
  await never;
});

test("an answer that comes after its time is refused wherever it was held up, yes or no, and changes nothing", async () => {
  const at = Date.now(), given = (await web(s, await signUp(), "/openai-consent/by")).body.by;
  assert.ok(given >= at + ANSWER_MS && given <= Date.now() + ANSWER_MS, "the server says by when");
  const kept = (u: User) => psql(`select coalesce((select state from public.openai_consent where owner_id = '${u.id}'), 'none') || ' ' || (select count(*) from public.openai_consent_log where owner_id = '${u.id}')`);
  /** The whole request leaves in time; its body ends only once the time is over. */
  const slowBody = (u: User, body: object, ms: number) => new Promise<{ status: number; body: any }>((ok, no) => {
    const text = JSON.stringify(body), r = httpRequest(`${s.base}/api/openai-consent`, { method: "POST", headers: { Authorization: `Bearer ${u.jwt}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } }, res => {
      let got = ""; res.on("data", x => { got += x; }); res.on("end", () => ok({ status: res.statusCode!, body: JSON.parse(got) }));
    });
    r.on("error", no); r.write(text.slice(0, 20)); setTimeout(() => r.end(text.slice(20)), ms);
  });
  for (const held of ["none", "agreed", "declined"]) for (const agree of [true, false]) {
    if ((held === "agreed") === agree && held !== "none") continue;
    const u = await signUp(), name = `${held}, then ${agree ? "yes" : "no"}`;
    if (held !== "none") await answer(u, held === "agreed");
    const before = kept(u), body = (by: number) => ({ account: u.id, agree, version: OPENAI_CONSENT_VERSION, source: "settings", lang: "en", by });
    const late = (r: { status: number; body: any }, how: string) => assert.deepEqual([r.status, r.body.code, kept(u)], [409, "answer_late", before], `${name}: ${how}`);
    late(await answer(u, agree, { by: Date.now() - 1 }), "sent too late");
    late(await slowBody(u, body(Date.now() + 150), 250), "held up while it was sent");
    // In time at the server, and then held up in the database behind another answer.
    const lock = spawn("psql", [dbUrl, "-X", "-q", "-c", `begin; select pg_advisory_xact_lock(hashtextextended('openai_consent:${u.id}', 0)); select pg_sleep(1.2); commit`], { stdio: "ignore" });
    while (psql(`select count(*) from pg_stat_activity where query like '%${u.id}%pg_sleep(1.2)%' and query not like '%pg_stat_activity%' and wait_event = 'PgSleep'`) === "0") await new Promise(r => setTimeout(r, 20));
    late(await answer(u, agree, { by: Date.now() + 400 }), "held up in the database");
    await new Promise(r => (lock.exitCode === null ? lock.once("exit", r) : r(0)));
    // The same answer, in time, is saved.
    assert.equal((await answer(u, agree)).status, 200, name);
    assert.notEqual(kept(u), before);
  }
});

test("only the signed-in owner can answer: not an app, not a browser key, not a file", async () => {
  const u = await signUp();
  for (const body of [{ agree: "yes" }, { agree: true, version: "2026-01-01" }, { agree: true, source: "carried_over" }, { agree: true, lang: "fr" }])
    assert.equal((await answer(u, true, body)).status, 400, JSON.stringify(body));
  const token = (await personalToken(s, u, "write")).token;
  assert.equal((await answer({ ...u, jwt: token }, true)).status, 401, "an app's token is no sign-in");
  const browser = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${u.jwt}` } } });
  for (const t of ["openai_consent", "openai_consent_log"]) {
    assert.ok((await browser.from(t).insert({ owner_id: u.id, state: "agreed", version: OPENAI_CONSENT_VERSION, source: "settings" })).error, t);
    assert.ok((await browser.from(t).select("*")).error, t);
    // Not even the server's own key writes them past the functions.
    assert.ok((await admin().from(t).insert({ owner_id: u.id, state: "agreed", version: OPENAI_CONSENT_VERSION, source: "settings" })).error, t);
  }
  assert.ok((await browser.rpc("openai_consent_set", { p_owner: u.id, p_agree: true, p_version: OPENAI_CONSENT_VERSION, p_source: "settings", p_lang: "en", p_by: new Date(answerBy()).toISOString() })).error);
  assert.ok((await browser.rpc("openai_consent_carry_over", { p_owner: u.id, p_version: OPENAI_CONSENT_VERSION })).error);
  assert.ok((await browser.rpc("openai_consent_clear", { p_owner: u.id })).error);
  assert.equal((await consentStatus(admin(), u.id)).state, "none");

  // A file exported by someone who agreed says nothing for whoever imports it.
  const yes = await signUp();
  await remember(yes, "Synthetic: a kite in the attic", ["attic kite"]);
  await answer(yes, true);
  const file = (await web(s, yes, "/export")).body;
  assert.equal(file.openai_consent_log.length, 1);
  assert.equal((await web(s, u, "/import", { body: file })).status, 200);
  assert.equal((await consentStatus(admin(), u.id)).state, "none");
  reset();
  await search(u, "attic kite");
  assert.deepEqual(sent, []);
});

test("signing up and using the app record nothing about OpenAI: only an answer does", async () => {
  const u = await signUp({ review: "default" });
  const kept = async () => [psql(`select count(*) from public.openai_consent where owner_id = '${u.id}'`), psql(`select count(*) from public.openai_consent_log where owner_id = '${u.id}'`)];
  assert.deepEqual(await kept(), ["0", "0"]);
  assert.deepEqual((await web(s, u, "/me")).body.openai, { state: "none", version: OPENAI_CONSENT_VERSION, allowed: false, ask: true, clearing: false });
  await remember(u, "Synthetic: the walnut desk", ["walnut desk"]);
  await web(s, u, "/settings", { method: "PATCH", body: { onboarded: true } });
  reset(); await search(u, "walnut desk");
  assert.deepEqual([await kept(), sent, await mayUseOpenAI(admin(), u.id)], [["0", "0"], [], false]);
  assert.equal((await answer(u, true, { source: "signup" })).status, 400, "there is no answering while signing up");
  assert.deepEqual(await kept(), ["0", "0"]);
  assert.equal((await answer(u, false, { source: "notice" })).body.state, "declined");
  assert.deepEqual(await kept(), ["1", "1"]);
});

test("carrying over takes only the accounts named, made before the rule, that never answered", async () => {
  const [family, stranger, late, said] = await Promise.all([signUp(), signUp(), signUp(), signUp()]);
  for (const u of [family, stranger, said]) psql(`update auth.users set created_at = '2026-12-01T00:00:00Z' where id = '${u.id}'`);
  psql(`update auth.users set created_at = '2026-12-25T12:32:39Z' where id = '${late.id}'`);
  await answer(said, false);
  // Vectors made for a stranger before anyone was asked.
  await remember(stranger, "Synthetic: a stranger's plan", ["stranger plan"]);
  psql(`update public.memory_cues set embedding_large = ('[' || repeat('0,', 3071) || '1]')::extensions.halfvec(3072) where owner_id = '${stranger.id}'`);
  assert.equal(await vectors(stranger), 2);

  assert.equal(await carryOver(admin(), family.id), "carried_over");
  assert.equal(await carryOver(admin(), family.id), "already_answered");
  assert.equal(await carryOver(admin(), late.id), "too_new");
  assert.equal(await carryOver(admin(), said.id), "already_answered");
  assert.equal(await carryOver(admin(), "00000000-0000-4000-8000-0000000000ff"), "no_account");
  assert.deepEqual(await Promise.all([family, stranger, late, said].map(u => mayUseOpenAI(admin(), u.id))), [true, false, false, false]);

  reset();
  assert.equal((await web(s, family, "/me")).body.openai.ask, false, "a carried-over account isn't asked again");
  await web(s, family, "/sweep", { body: { message: "family words" } });
  await web(s, stranger, "/sweep", { body: { message: "stranger words" } });
  assert.deepEqual(sent, ["family words"]);

  const mine = (await listAccounts(admin())).filter(a => [family, stranger, late, said].some(u => u.id === a.id));
  const line = (u: User) => mine.find(a => a.id === u.id)!;
  assert.deepEqual([line(family).answer, line(stranger).answer, line(said).answer], ["agreed (carried over)", "none", "declined"]);
  assert.equal(line(stranger).vectors, true);
  assert.ok(mine.every(a => !a.email.startsWith("e2e-") && a.email.endsWith("@example.com")), "emails are shortened");
  assert.deepEqual(await clearWithoutYes(admin(), mine), { cleared: 1, left: 0 });
  assert.equal(await vectors(stranger), 0);

  // A carried-over yes can be taken back, and then nobody carries it over again, even with the current row gone (a rebuild).
  await answer(family, false);
  psql(`delete from public.openai_consent where owner_id = '${family.id}'`);
  assert.equal(await carryOver(admin(), family.id), "already_answered");
});

test("an answer given for one account and sent as another is saved for neither", async () => {
  const a = await signUp(), b = await signUp();
  const rows = async (u: User) => [
    (await admin().from("openai_consent").select("state").eq("owner_id", u.id)).data!.map(r => r.state),
    (await admin().from("openai_consent_log").select("state").eq("owner_id", u.id)).data!.map(r => r.state)];
  // The question was A's, the sign-in is B's.
  for (const agree of [true, false]) {
    const r = await answer(b, agree, { account: a.id });
    assert.deepEqual([r.status, r.body.code], [409, "account_changed"]);
  }
  assert.deepEqual([await rows(a), await rows(b)], [[[], []], [[], []]]);
  // Stopping: A stays agreed, and so does B, vectors included.
  await answer(a, true); await answer(b, true);
  await remember(b, "Synthetic: the copper kettle", ["copper kettle"]);
  await search(b, "copper kettle");
  assert.equal((await answer(b, false, { account: a.id })).status, 409);
  assert.deepEqual([await rows(a), await rows(b)], [[["agreed"], ["agreed"]], [["agreed"], ["agreed"]]]);
  // An answer that doesn't say whose it is, is refused.
  assert.equal((await answer(a, false, { account: undefined })).status, 400);
  assert.equal((await answer(a, false)).body.state, "withdrawn");
});

test("emails in the list are shortened", () => {
  assert.equal(maskEmail("maria.lopez@example.com"), "ma…@example.com");
  assert.equal(maskEmail("a@example.com"), "a…@example.com");
  assert.equal(maskEmail(undefined), "(no email)");
});

test("the owner's switch and RECALL_EMBEDDER=off still stop everything, for accounts that agreed too", async () => {
  const boss = await signUp(), u = await signUp();
  await remember(u, "Synthetic: the winter tires", ["winter tires"]);
  await agreeToOpenAI(u.id);
  const on = await serve({ adminOwnerId: boss.id });
  try {
    assert.equal((await web(on, boss, "/admin/recall", { body: { enabled: false } })).body.enabled, false);
    reset();
    assert.equal((await web(on, u, "/sweep", { body: { message: "where are the winter tires" } })).body.hits.length, 1);
    assert.deepEqual(sent, []);
  } finally {
    assert.equal((await web(on, boss, "/admin/recall", { body: { enabled: true, confirmed: true }, headers: { "X-Reauth": await freshSignIn(boss) } })).body.enabled, true);
  }
  const off = await serve({ recall: null });
  reset();
  assert.equal((await web(off, u, "/sweep", { body: { message: "where are the winter tires" } })).body.hits.length, 1);
  assert.deepEqual(sent, []);
  const me = (await web(off, u, "/me")).body;
  assert.equal(me.openai, undefined, "a server that never uses OpenAI doesn't ask about it");
  assert.ok(!(await (await fetch(`${off.base}/config.js`)).text()).includes("openaiConsentVersion"));
  assert.ok((await (await fetch(`${s.base}/config.js`)).text()).includes(OPENAI_CONSENT_VERSION));
});

test("a large account's vectors go a batch at a time, and a removal that stops part way can be finished", async () => {
  const u = await signUp();
  psql(`with m as (insert into public.memories (owner_id, actor, summary, summary_norm) select '${u.id}', 'test', 'Synthetic bulk ' || i, 'synthetic bulk ' || i from generate_series(1, 1200) i returning id, summary_norm)
    insert into public.memory_cues (memory_id, owner_id, kind, cue_text, cue_norm, embedding, embedding_large)
    select id, '${u.id}', 'semantic', summary_norm, summary_norm, ('[' || repeat('0,', 383) || '1]')::extensions.vector(384), ('[' || repeat('0,', 3071) || '1]')::extensions.halfvec(3072) from m`);
  await agreeToOpenAI(u.id);
  assert.equal(await clearOpenAIVectors(admin(), u.id), true);
  assert.equal(await vectors(u), 1200, "never while the account agrees");
  psql(`select public.openai_consent_set('${u.id}', false, '${OPENAI_CONSENT_VERSION}', 'settings', 'en', now() + interval '20 seconds'); select public.openai_consent_clear('${u.id}', 500)`);
  assert.equal(await vectors(u), 700);
  assert.equal((await web(s, u, "/me")).body.openai.clearing, true, "the app can say some are left");
  assert.equal((await answer(u, false)).body.clearing, false);
  assert.equal(await vectors(u), 0);
});
