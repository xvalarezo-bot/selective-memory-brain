// Answers about OpenAI in every order they can be given and arrive, from two
// browsers, against Privacy & data being opened (which settles) and a lost no
// being settled; and answers held up inside the database, at each of its locks
// and at the commit itself, against everything else that can happen meanwhile.
// The real server and local database, with real sessions holding real locks.
//
// Two rules, worked out from the order alone:
// - A yes is saved only if nothing was answered or settled between the moment
//   its page showed the mark and the moment it got to be saved. So it never
//   replaces a newer no, and never lands after a page was told it is off.
// - A no always is.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import { admin, freshSignIn, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { createApp } from "../../src/app.js";
import { OpenAILargeEmbedder, RECALL_DIM, toPgVector } from "../../src/embeddings.js";
import { ConsentModel } from "./consent-model.js";
import { OPENAI_CONSENT_VERSION as V, consentStatus, mayUseOpenAI } from "../../src/openai-consent.js";
import { carryOver } from "../../src/openai-carry-over.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sent: string[] = [];
const vector = [1, ...Array<number>(RECALL_DIM - 1).fill(0)];
let h: Harness, stop: () => Promise<void>;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  const plain = await startServer();
  const recallEmbedder = new OpenAILargeEmbedder("synthetic", () => {}, (async (_: unknown, init?: RequestInit) => {
    const texts: string[] = JSON.parse(String(init?.body)).input; sent.push(...texts);
    return Response.json({ data: texts.map((_, index) => ({ index, embedding: vector })), usage: { prompt_tokens: 1 } });
  }) as unknown as typeof fetch, 0);
  const server = createApp({ cfg: { ...plain.cfg, recall: { provider: "openai-large", floor: 0.4, top: 2, startsAt: Date.now() - 60_000 } }, recallEmbedder }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  h = { ...plain, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  // Holds up the commit of whoever is named in it, once everything is written: only in this local database.
  psql(`drop schema if exists held_up cascade; create schema held_up; create table held_up.who (owner_id uuid, secs numeric);
    create function held_up.wait() returns trigger language plpgsql security definer as $$ begin perform pg_sleep(w.secs) from held_up.who w where w.owner_id = new.owner_id; return null; end $$;
    create constraint trigger held_up after insert on public.openai_consent_log deferrable initially deferred for each row execute function held_up.wait()`);
  stop = async () => { psql("drop schema held_up cascade"); await new Promise<void>(r => server.close(() => r())); await plain.stop(); };
});
after(async () => { await stop?.(); });

type Mark = string | null;
const mark = async (u: User) => (await consentStatus(admin(), u.id)).mark;
const send = (u: User, agree: boolean, m: Mark) => web(h, u, "/openai-consent", { body: { account: u.id, agree, version: V, source: "settings", lang: "en", mark: m } });
const settle = (u: User, lost?: Mark) => web(h, u, "/openai-consent/settle", { body: { account: u.id, ...(lost === undefined ? {} : { stop: { source: "settings", lang: "en", mark: lost } }) } });
const log = async (u: User) => (await admin().from("openai_consent_log").select("state").eq("owner_id", u.id).order("decided_at").order("id")).data!.map(r => r.state);
const STARTS = ["none", "agreed", "declined", "withdrawn"] as const;
type Start = typeof STARTS[number];
const answersTo: Record<Start, boolean[]> = { none: [], agreed: [true], declined: [false], withdrawn: [true, false] };

/** given: the page of that browser shows the mark, and the person answers there. saved: the answer gets to the server. */
type Event = "yes given" | "yes arrives" | "no given" | "no arrives" | "Privacy opens" | "the no is settled";
/** Every order in which each thing comes after what it needs. */
function orders(events: Event[]): Event[][] {
  const needs: Partial<Record<Event, Event>> = { "yes arrives": "yes given", "no arrives": "no given", "the no is settled": "no given" };
  if (!events.length) return [[]];
  return events.flatMap(e => (needs[e] && events.includes(needs[e]!) ? [] : orders(events.filter(x => x !== e)).map(rest => [e, ...rest])));
}
const HISTORIES = [
  ...orders(["yes given", "yes arrives", "no given", "no arrives", "Privacy opens"]),
  ...orders(["yes given", "yes arrives", "no given", "no arrives", "the no is settled"]),
  // The no itself never arrives: only settling it can save it.
  ...orders(["yes given", "yes arrives", "no given", "the no is settled", "Privacy opens"]),
];
let cells = 0;
for (const start of STARTS) test(`starting "${start}": a yes from one browser, a no from another, in every order they are given and arrive`, async () => {
  const bad: string[] = [], queue = [...HISTORIES];
  const lane = async () => {
    for (let events; (events = queue.shift());) {
      cells++;
      const u = await signUp(), other = { ...u, jwt: await freshSignIn(u) }, model = new ConsentModel(V);
      const no = (ok: unknown, what: string) => { if (!ok) bad.push(`${events!.join(" > ")}: ${what}`); };
      for (const agree of answersTo[start]) { await send(u, agree, await mark(u)); model.answer(u.id, { agree, source: "settings", lang: "en" }); }
      let yes: { real: Mark; model: Mark } = { real: null, model: null }, lost = yes;
      // Worked out from the order alone.
      let allowed = start === "agreed", fresh = false, noHeard = false;
      let toldOff = false;
      for (const e of events) {
        switch (e) {
          case "yes given": yes = { real: await mark(u), model: model.mark(u.id) }; fresh = true; break;
          case "no given": lost = { real: await mark(other), model: model.mark(u.id) }; noHeard = false; break;
          case "yes arrives": {
            const r = await send(u, true, yes.real), m = model.answer(u.id, { agree: true, source: "settings", lang: "en", mark: yes.model });
            const saved = allowed || fresh;
            no(r.status === (saved ? 200 : 409) && (saved || r.body.code === "answer_outdated") && !!m === saved, `the yes came to ${r.status} ${r.body.code ?? ""}, wanted ${saved ? "saved" : "refused"}`);
            if (saved && !allowed) noHeard = true;
            if (saved) { allowed = true; if (toldOff && !fresh) no(false, "saved after a page was told it is off"); }
            break;
          }
          case "no arrives": {
            const r = await send(other, false, lost.real); model.answer(u.id, { agree: false, source: "settings", lang: "en", mark: lost.model });
            no(r.status === 200 && r.body.allowed === false, `the no came to ${r.status}`);
            allowed = false; fresh = false; noHeard = true; break;
          }
          case "Privacy opens": {
            const r = await settle(u); model.settle(u.id);
            no(r.status === 200 && r.body.allowed === allowed, `Privacy was told ${r.body.allowed}, wanted ${allowed}`);
            if (!allowed) { fresh = false; noHeard = true; toldOff = true; }
            break;
          }
          case "the no is settled": {
            // It is saved now, unless something happened since it was given.
            const r = await settle(other, lost.real); model.settle(u.id, { source: "settings", lang: "en", mark: lost.model });
            if (!noHeard) { allowed = false; fresh = false; } else if (!allowed) fresh = false;
            noHeard = true;
            no(r.status === 200 && r.body.allowed === allowed, `settling the no was told ${r.body.allowed}, wanted ${allowed}`);
          }
        }
        const may = await mayUseOpenAI(admin(), u.id);
        no(may === allowed && model.may(u.id) === allowed, `after ${e}: it is ${may ? "on" : "off"}, wanted ${allowed ? "on" : "off"}`);
      }
      const row = await consentStatus(admin(), u.id), wanted = model.view(u.id);
      no(row.state === wanted.state && !!row.mark === !!wanted.mark, `the row says ${row.state}, wanted ${wanted.state}`);
      const kept = await log(u);
      no(JSON.stringify(kept) === JSON.stringify(model.log.map(x => x.state)), `the record says ${kept}, wanted ${model.log.map(x => x.state)}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, lane));
  assert.deepEqual(bad, []);
});

/** A session of its own that holds `what` for `secs`, and is holding it when this returns. */
async function hold(what: string, secs: number): Promise<{ done: Promise<unknown> }> {
  const tag = `held ${Math.random()}`;
  const p = spawn("psql", [dbUrl, "-X", "-q", "-c", `begin; ${what}; select pg_sleep(${secs}) /*${tag}*/; commit`], { stdio: "ignore" });
  const done = new Promise(r => p.once("exit", r));
  while (psql(`select count(*) from pg_stat_activity where query like '%/*${tag}*/%' and query not like '%pg_stat_activity%' and wait_event = 'PgSleep'`) === "0") await sleep(20);
  return { done };
}
const lockOf = (u: User) => `select pg_advisory_xact_lock(hashtextextended('openai_consent:${u.id}', 0))`;
/** Returns once the yes is where it is held up: it has the account's lock, or stands in line for it. */
async function reached(u: User, holds: boolean) {
  for (let i = 0; i < 200; i++, await sleep(20)) if (psql(`select count(*) from pg_locks, (select hashtextextended('openai_consent:${u.id}', 0) k) x
    where locktype = 'advisory' and ((classid::bigint << 32) | objid::bigint) = k and granted = ${holds}`) !== "0") return;
  assert.fail("the yes never got to the database");
}
const accountOf = (u: User) => `select 1 from auth.users where id = '${u.id}' for update`;
/** Where a yes can be held up once the server has it. `holds`: it has the account's lock by then. */
const STALLS: Record<string, { holds: boolean; start: (u: User, secs: number) => Promise<{ done: Promise<unknown> }[]> }> = {
  "waiting for the account's lock": { holds: false, start: async (u, secs) => [await hold(lockOf(u), secs)] },
  "saving the row": { holds: true, start: async (u, secs) => [await hold(accountOf(u), secs)] },
  "the commit": { holds: true, start: async (u, secs) => { psql(`insert into held_up.who values ('${u.id}', ${secs})`); return [{ done: sleep(secs * 1000 + 400) }]; } },
};
/** What else happens while it is held up, and what has to come of it all. */
const MEANWHILE: Record<string, { run: (u: User, was: Mark) => Promise<{ status: number; body: any }>; wins: boolean }> = {
  "Privacy opens": { run: u => settle(u), wins: false },
  "a no in another tab": { run: (u, was) => send(u, false, was), wins: true },
  "a lost no is settled": { run: (u, was) => settle(u, was), wins: false },
};
for (const [where, stall] of Object.entries(STALLS)) test(`a yes held up at ${where} for a while: whatever comes meanwhile waits for it, or rules it out`, async () => {
  const bad: string[] = [];
  await Promise.all(Object.entries(MEANWHILE).map(async ([what, m]) => {
    cells++;
    const u = await signUp(), was = await mark(u), locks = await stall.start(u, 1.5);
    const yes = send(u, true, was); await reached(u, stall.holds);
    const other = await m.run(u, was), y = await yes;
    await Promise.all(locks.map(l => l.done));
    const may = await mayUseOpenAI(admin(), u.id), no = (ok: unknown, why: string) => { if (!ok) bad.push(`${what}: ${why} (yes ${y.status} ${y.body.code ?? y.body.state}, the other ${other.status} ${other.body.state}, now ${may ? "on" : "off"})`); };
    no(other.status === 200, "the other one failed");
    no(other.body.allowed === may, "it was told one thing, and another is so");
    if (stall.holds) { no(y.status === 200, "the yes was first, and is saved"); no(may === !m.wins, "the outcome"); }
    else no(!may || (y.status === 200 && !m.wins), "either order of the two, and nothing else");
  }));
  assert.deepEqual(bad, []);
});

test("two waits in a row, each within its own 4 seconds, and a commit that takes 7: Privacy never says off while the yes can still land", async () => {
  const bad: string[] = [];
  const slow: Record<string, (u: User) => Promise<{ done: Promise<unknown> }[]>> = {
    // The row waits for the account's own row, and then the line in the record for its table.
    "two waits": async u => Promise.all([hold(accountOf(u), 3.5), hold("lock table public.openai_consent_log in share mode", 7)]),
    "the commit": async u => { psql(`insert into held_up.who values ('${u.id}', 7)`); return [{ done: sleep(7_400) }]; },
  };
  for (const [what, start] of Object.entries(slow)) {
    cells++;
    const u = await signUp(), was = await mark(u), locks = await start(u);
    let landed = false;
    const from = Date.now(), yes = send(u, true, was);
    const told: { at: number; status: number; allowed?: boolean }[] = [];
    await reached(u, true);
    // The page asks again and again, as a person pressing Check again would, until the yes is there and once more.
    while (!landed && Date.now() - from < 20_000) { landed = await mayUseOpenAI(admin(), u.id); const r = await settle(u); told.push({ at: Date.now() - from, status: r.status, allowed: r.body.allowed }); await sleep(100); }
    await yes; await Promise.all(locks.map(l => l.done));
    if (!landed) bad.push(`${what}: the yes was first, and is lost`);
    if (told.some(t => t.status === 200 && !t.allowed)) bad.push(`${what}: told it is off, and then the yes was saved: ${JSON.stringify(told)}`);
    if (!told.some(t => t.status === 500)) bad.push(`${what}: it never had to say it can't tell, so this shows nothing: ${JSON.stringify(told.slice(0, 3))}`);
    if (!told.at(-1)!.allowed) bad.push(`${what}: never told it is on`);
  }
  assert.deepEqual(bad, []);
});

test("a yes whose page gave up before the server even had it: once Privacy says off, it is refused however late or early it comes", async () => {
  const u = await signUp(), was = await mark(u);
  assert.equal((await settle(u)).body.allowed, false);
  for (const ms of [0, 50, 400]) { await sleep(ms); const r = await send(u, true, was); assert.deepEqual([r.status, r.body.code], [409, "answer_outdated"]); }
  assert.deepEqual([await mayUseOpenAI(admin(), u.id), await log(u)], [false, []]);
  // Said again on the page as it is now, it is saved.
  assert.equal((await send(u, true, await mark(u))).status, 200);
});

test("a no that meets a yes also stops the sending and removes what OpenAI made, wherever the yes is held up", async () => {
  const bad: string[] = [];
  for (const [where, stall] of Object.entries(STALLS)) {
    cells++;
    const u = await signUp();
    assert.equal((await web(h, u, "/memories", { body: { summary: `Synthetic: the ${where} kettle`, cues: ["copper kettle"], type: "semantic" } })).status, 201);
    const vectors = async () => (await admin().from("memory_cues").select("id", { count: "exact", head: true }).eq("owner_id", u.id).not("embedding_large", "is", null)).count;
    // On, with vectors; then off and an older page's yes on its way again.
    await send(u, true, await mark(u)); await web(h, u, "/sweep", { body: { message: "where is the copper kettle" } });
    if (await vectors() !== 2) bad.push(`${where}: no vectors to begin with`);
    await send(u, false, await mark(u));
    const was = await mark(u), locks = await stall.start(u, 1), yes = send(u, true, was);
    await reached(u, stall.holds);
    const cue = (await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id).limit(1).single()).data!;
    const [no] = await Promise.all([send(u, false, was),
      // Vectors that come back from OpenAI in the middle of it all.
      (async () => { for (let i = 0; i < 8; i++) { await admin().rpc("brain_cue_large_set", { p_owner: u.id, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: toPgVector(vector) }], p_version: V }); await sleep(150); } })()]);
    await yes; await Promise.all(locks.map(l => l.done));
    sent.length = 0;
    const hits = (await web(h, u, "/sweep", { body: { message: "where is the copper kettle" } })).body.hits.length;
    if (no.status !== 200 || no.body.allowed || no.body.clearing || await mayUseOpenAI(admin(), u.id) || await vectors() !== 0 || sent.length || hits !== 1)
      bad.push(`${where}: ${no.status} ${JSON.stringify(no.body)}, ${await vectors()} vectors, sent ${sent.length}, ${hits} hits`);
    // A no whose reply was lost does all of that as it is settled.
    await send(u, true, await mark(u)); await web(h, u, "/sweep", { body: { message: "where is the copper kettle" } });
    const had = await vectors(), lost = await settle(u, await mark(u));
    if (had !== 2 || lost.body.state !== "withdrawn" || lost.body.clearing || await vectors() !== 0) bad.push(`${where}: settling a lost no left ${await vectors()} of ${had} vectors, ${JSON.stringify(lost.body)}`);
    // And the same yes again, later still.
    if ((await send(u, true, was)).status !== 409 || await mayUseOpenAI(admin(), u.id)) bad.push(`${where}: the old yes was saved after all`);
  }
  assert.deepEqual(bad, []);
});

test("carrying an account over never replaces its owner's no, in any order, and a no given before it still wins after", async () => {
  const old = async () => { const u = await signUp(); psql(`update auth.users set created_at = '2026-12-01T00:00:00Z' where id = '${u.id}'`); return u; };
  const got: Record<string, unknown> = {}, now = async (u: User) => (await consentStatus(admin(), u.id)).state;
  let u = await old(), was = await mark(u);
  await send(u, false, was); got["after the no"] = [await carryOver(admin(), u.id), await now(u)];
  u = await old(); was = await mark(u);
  got["before the no arrives"] = [await carryOver(admin(), u.id), (await send(u, false, was)).body.state, await now(u)];
  u = await old(); was = await mark(u);
  got["before a lost no is settled"] = [await carryOver(admin(), u.id), (await settle(u, was)).body.state, await now(u)];
  // The no has everything but its commit.
  u = await old(); was = await mark(u); psql(`insert into held_up.who values ('${u.id}', 1.2)`);
  const no = send(u, false, was); await reached(u, true);
  got["while the no is being saved"] = [await carryOver(admin(), u.id), (await no).status, await now(u)];
  // Only looked at: nobody answered, so it is carried over, and a yes from before that changes nothing.
  u = await old(); was = await mark(u); await settle(u);
  got["after Privacy was opened"] = [await carryOver(admin(), u.id), await now(u), await log(u)];
  cells += 5;
  assert.deepEqual(got, {
    "after the no": ["already_answered", "declined"],
    "before the no arrives": ["carried_over", "withdrawn", "withdrawn"],
    // Something newer than that lost no: the page shows it as on, with the way to stop it.
    "before a lost no is settled": ["carried_over", "agreed", "agreed"],
    "while the no is being saved": ["already_answered", 200, "declined"],
    "after Privacy was opened": ["carried_over", "agreed", ["agreed"]],
  });
});

test("settling is for the signed-in account's own page, and says nothing for anyone", async () => {
  const u = await signUp(), other = await signUp();
  for (const [body, status] of [[{}, 400], [{ account: other.id }, 409], [{ account: u.id, stop: null }, 400], [{ account: u.id, stop: { source: "settings", lang: "en" } }, 400],
    [{ account: u.id, stop: { source: "carried_over", lang: "en", mark: null } }, 400], [{ account: u.id, stop: { source: "settings", lang: "en", mark: "x" } }, 400]] as const)
    assert.equal((await web(h, u, "/openai-consent/settle", { body })).status, status, JSON.stringify(body));
  const anon = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } });
  assert.ok((await anon.rpc("openai_consent_settle", { p_owner: u.id, p_version: V, p_stop: true, p_mark: null, p_source: "settings", p_lang: "en" })).error);
  const before = await mark(u);
  const r = await settle(u);
  assert.deepEqual([r.body.state, r.body.ask, await log(u), await mayUseOpenAI(admin(), u.id)], ["none", true, [], false], "whoever never answered is still asked");
  assert.notEqual(r.body.mark, before);
  assert.equal(await mark(other), null);
});
test("the table is complete", () => { assert.equal(HISTORIES.length, 30 + 20 + 30); assert.equal(cells, 4 * HISTORIES.length + 3 * 3 + 2 + 3 + 5); });
