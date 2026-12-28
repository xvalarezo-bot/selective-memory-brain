// Answers about OpenAI in every order they can be given and arrive, from two
// browsers, with Privacy & data opened in a third and a no arriving twice; and
// a yes held up inside the database, for less and for more than the 4 seconds
// anyone waits for it, against everything else that can happen meanwhile. The
// real server and local database, with real sessions holding real locks.
//
// Three rules, worked out from the order alone:
// - A yes is saved only with the last ticket handed out, and only if no no came since.
// - A no counts the first time it arrives, whatever a yes is doing and whatever its window knew; the same one again changes nothing.
// - What a check or a read says holds: if it is off and nobody else has a good
//   ticket, no yes given so far turns it on.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  psql(`drop schema if exists held_up cascade; create schema held_up; create table held_up.who (owner_id uuid, secs numeric, yes boolean default true);
    create function held_up.wait() returns trigger language plpgsql security definer as $$ begin perform pg_sleep(w.secs) from held_up.who w where w.owner_id = new.owner_id and w.yes = (new.state = 'agreed'); return null; end $$;
    create constraint trigger held_up after insert on public.openai_consent_log deferrable initially deferred for each row execute function held_up.wait()`);
  stop = async () => { psql("drop schema held_up cascade"); await new Promise<void>(r => server.close(() => r())); await plain.stop(); };
});
after(async () => { await stop?.(); });

const base = { version: V, source: "settings", lang: "en" };
const post = (u: User, body: object, path = "") => web(h, u, `/openai-consent${path}`, { body: { account: u.id, ...body } });
/** A page looks, and has a ticket from then on. */
const check = (u: User) => post(u, {}, "/check");
/** The card's repeated look; and what the app is told with everything else, which waits for nothing. */
const look = (u: User) => web(h, u, "/openai-consent");
const me = async (u: User) => { const r = await web(h, u, "/me"); return { status: r.status, body: r.body.openai }; };
const sendYes = (u: User, ticket: string | null) => post(u, { ...base, agree: true, ticket: ticket ?? randomUUID() });
const sendNo = (u: User, id: string = randomUUID(), seen?: number) => post(u, { ...base, agree: false, id, seen });
const agree = async (u: User) => assert.equal((await sendYes(u, (await check(u)).body.ticket)).status, 200);
const log = async (u: User) => (await admin().from("openai_consent_log").select("state").eq("owner_id", u.id).order("decided_at").order("id")).data!.map(r => r.state);
const STARTS = ["none", "agreed", "declined", "withdrawn"] as const;
type Start = typeof STARTS[number];
const answersTo: Record<Start, boolean[]> = { none: [], agreed: [true], declined: [false], withdrawn: [true, false] };

/** Two windows, each with the ticket it was given when it opened, however old that is by the time its person
 *  answers. The no is given at a moment of its own: it arrives at some later one, and then the very same no a
 *  second time (the page finishes it, or the lost one gets through after all; the server can't tell which). */
const EVENTS = ["the yes's window opens", "yes arrives", "the no's window opens", "no given", "no arrives", "no arrives again", "Privacy opens"] as const;
type Event = typeof EVENTS[number];
const NEEDS: Partial<Record<Event, Event>> = { "yes arrives": "the yes's window opens", "no given": "the no's window opens", "no arrives": "no given", "no arrives again": "no arrives" };
/** Every order in which each thing comes after what it needs. */
const orders = (events: Event[]): Event[][] => (events.length ? events.flatMap(e => (events.includes(NEEDS[e]!) ? [] : orders(events.filter(x => x !== e)).map(rest => [e, ...rest]))) : [[]]);
const HISTORIES = orders([...EVENTS]);
let cells = 0, stale = 0, olderYes = 0, cost = 0;
/** One cue of theirs, and a vector that OpenAI sends back for it now: how many are kept after that. */
async function remembers(u: User) {
  assert.equal((await web(h, u, "/memories", { body: { summary: "Synthetic: the kettle", cues: ["copper kettle"], type: "semantic" } })).status, 201);
  const cue = (await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id).limit(1).single()).data!;
  return async () => {
    assert.ifError((await admin().rpc("brain_cue_large_set", { p_owner: u.id, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: toPgVector(vector) }], p_version: V })).error);
    return (await admin().from("memory_cues").select("id", { count: "exact", head: true }).eq("owner_id", u.id).not("embedding_large", "is", null)).count;
  };
}
for (const start of STARTS) test(`starting "${start}": a yes from one window and a no from another, each opened at any time before, the no arriving twice, and Privacy opened in a third, in every order`, async () => {
  const bad: string[] = [], queue = [...HISTORIES];
  const lane = async () => {
    for (let events; (events = queue.shift());) {
      cells++;
      const u = await signUp(), other = { ...u, jwt: await freshSignIn(u) }, model = new ConsentModel(V), kept_ = await remembers(u);
      const no = (ok: unknown, what: string) => { if (!ok) bad.push(`${events!.join(" > ")}: ${what}`); };
      for (const yes of answersTo[start]) { if (yes) await agree(u); else await sendNo(u); model.answer(u.id, { ...base, agree: yes }); }
      let ticket: { real: string | null; model: string | null } = { real: null, model: null }, number = 0;
      const id = randomUUID();
      // Worked out from the order alone. good: the yes's ticket still is. open: somebody's is. given, came: the no.
      let allowed = start === "agreed", good = false, open = false, given = false, came = false, before = allowed;
      for (const e of events) {
        let r: { status: number; body: any } | null = null, m: any;
        switch (e) {
          case "the yes's window opens":
            r = await check(u); m = model.check(u.id); ticket = { real: r.body.ticket, model: m.ticket };
            if (!allowed) good = open = true;
            no(!!r.body.ticket === !allowed, `a ticket ${r.body.ticket ? "though it is on" : "missing"}`); break;
          case "the no's window opens": r = await check(other); m = model.check(u.id); number = r.body.rev; if (!allowed) { good = false; open = true; } break;
          case "Privacy opens": r = await check(other); m = model.check(u.id); if (!allowed) { good = false; open = true; } break;
          // Nothing is sent yet. What its window knows may be old by now: `number` is the ticket it was given.
          case "no given": given = true; before = allowed; if (model.view(u.id).rev > number) stale++; break;
          case "yes arrives": {
            r = await sendYes(u, ticket.real); m = model.answer(u.id, { ...base, agree: true, ticket: ticket.model ?? "none" });
            const saved = allowed || good;
            no(r.status === (saved ? 200 : 409) && (saved || r.body.code === "answer_outdated") && !!m === saved, `the yes came to ${r.status} ${r.body.code ?? ""}, wanted ${saved ? "saved" : "refused"}`);
            if (good) { allowed = true; good = open = false; }
            break;
          }
          // `seen` is what the page of an earlier version sent with it, and what made this go wrong: it settles nothing.
          case "no arrives": r = await sendNo(other, id, number); m = model.answer(u.id, { ...base, agree: false, id });
            if (before) olderYes++; else if (allowed) cost++;
            allowed = good = open = false; came = true; break;
          case "no arrives again": r = await sendNo(other, id, number); m = model.answer(u.id, { ...base, agree: false, id }); break;
        }
        if (r?.status === 200) no(r.body.allowed === allowed && r.body.open === open && r.body.rev === m.rev && r.body.state === m.state, `after ${e}, told ${JSON.stringify(r.body)}, wanted ${allowed ? "on" : "off"}, ${open ? "" : "no "}ticket out, and ${JSON.stringify(m)}`);
        const may = await mayUseOpenAI(admin(), u.id), vectors = await kept_();
        no(may === allowed && model.may(u.id) === allowed, `after ${e}: it is ${may ? "on" : "off"}, wanted ${allowed ? "on" : "off"}`);
        no(vectors === (allowed ? 1 : 0), `after ${e}: ${vectors} vectors kept while it is ${allowed ? "on" : "off"}`);
      }
      no(given && came, "the no was never given");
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
  const p = spawn("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", `/*${tag}*/ begin; ${what}; select pg_sleep(${secs}); commit`], { stdio: ["ignore", "ignore", "inherit"] });
  let over = false; const done = new Promise(r => p.once("exit", r)).then(() => { over = true; });
  while (psql(`select count(*) from pg_stat_activity where query like '/*${tag}*/%' and wait_event = 'PgSleep'`) === "0") { assert.ok(!over, `nothing was held: ${what}`); await sleep(20); }
  return { done };
}
const lockOf = (u: User) => `select pg_advisory_xact_lock(hashtextextended('openai_consent:${u.id}', 0))`;
/** Returns once the yes is where it is held up: it has the account's lock, or stands in line for it. */
async function reached(u: User, holds: boolean) {
  for (let i = 0; i < 200; i++, await sleep(20)) if (psql(`select count(*) from pg_locks, (select hashtextextended('openai_consent:${u.id}', 0) k) x
    where locktype = 'advisory' and ((classid::bigint << 32) | objid::bigint) = k and granted = ${holds}`) !== "0") return;
  assert.fail("the yes never got to the database");
}
/** Over once `ms` have passed and nobody has the account's lock: on a busy machine the yes gets to its commit late, and is held up from then on. */
async function letGo(u: User, ms: number) {
  await sleep(ms);
  for (let i = 0; i < 500; i++, await sleep(20)) if (psql(`select count(*) from pg_locks, (select hashtextextended('openai_consent:${u.id}', 0) k) x
    where locktype = 'advisory' and ((classid::bigint << 32) | objid::bigint) = k and granted`) === "0") return;
  assert.fail("the account's lock was never let go of");
}
/** Where a yes can be held up once the server has it, for `secs`. `holds`: it has the account's lock by then. */
const STALLS: Record<string, { holds: boolean; start: (u: User, secs: number) => Promise<{ done: Promise<unknown> }[]> }> = {
  "waiting for the account's lock": { holds: false, start: async (u, secs) => [await hold(lockOf(u), secs)] },
  "saving the row": { holds: true, start: async (u, secs) => [await hold(`select 1 from public.openai_consent where owner_id = '${u.id}' for update`, secs)] },
  "the commit": { holds: true, start: async (u, secs) => { psql(`insert into held_up.who values ('${u.id}', ${secs})`); return [{ done: letGo(u, secs * 1000 + 500) }]; } },
  "two waits in a row": { holds: true, start: async (u, secs) => { psql(`insert into held_up.who values ('${u.id}', ${secs / 2})`); return [await hold(`select 1 from public.openai_consent where owner_id = '${u.id}' for update`, secs / 2), { done: letGo(u, secs * 1000 + 800) }]; } },
};
type Said = { at: number; status: number; body: any };
/** One lock is given up on after 4 seconds, and then the yes itself fails and changes nothing. Two shorter waits, or a slow commit, aren't. */
const lands = (where: string, secs: number) => STALLS[where].holds && !(where === "saving the row" && secs > 4);
/** What else happens while it is held up. `no`: the person said no, so in the end it is off. */
const MEANWHILE: Record<string, { run: (u: User) => Promise<{ status: number; body: any }>; no: boolean; waits: boolean }> = {
  "Privacy opens": { run: check, no: false, waits: true },
  "Privacy opens in two windows at once": { run: async u => { const [a, b] = await Promise.all([check(u), check(u)]); if (a.status === 200 && b.status === 200 && !a.body.allowed && !b.body.allowed && a.body.rev === b.body.rev) throw new Error("both were given the same number"); return a; }, no: false, waits: true },
  "Privacy looks again": { run: look, no: false, waits: true },
  "the app is opened": { run: me, no: false, waits: false },
  "a no in another window": { run: u => sendNo(u), no: true, waits: false },
  "a no from a window that knows of nothing yet, arriving twice": { run: async u => { const id = randomUUID(); await sendNo(u, id, 0); return sendNo(u, id, 0); }, no: true, waits: false },
};
/** 1.5: everyone else waits it out. 5.8: longer than the 4 seconds anyone waits. */
for (const secs of [1.5, 5.8]) for (const [where, stall] of Object.entries(STALLS)) test(`a yes held up for ${secs} s at ${where}: a no counts at once, and nobody is told it is off for certain while the yes can still land`, async () => {
  const bad: string[] = [], queue = Object.entries(MEANWHILE);
  // Each of them keeps two or three of the local database's ten connections waiting, so a few at a time.
  const lane = async () => { for (let next; (next = queue.shift());) await one(...next); };
  const one = async (what: string, m: typeof MEANWHILE[string]) => {
    cells++;
    const u = await signUp();
    assert.equal((await web(h, u, "/memories", { body: { summary: `Synthetic: the kettle, ${what}`, cues: ["copper kettle"], type: "semantic" } })).status, 201);
    const cue = (await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id).limit(1).single()).data!;
    const vector_ = async () => (await admin().rpc("brain_cue_large_set", { p_owner: u.id, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: toPgVector(vector) }], p_version: V })).data;
    const ticket = (await check(u)).body.ticket, locks = await stall.start(u, secs), from = Date.now();
    const yes = sendYes(u, ticket); await reached(u, stall.holds);
    const no = (ok: unknown, why: string) => { if (!ok) bad.push(`${what}: ${why}`); };
    const heard: Said[] = [], ask = async (run: (u: User) => Promise<{ status: number; body: any }>) => { const r = await run(u); heard.push({ at: Date.now() - from, ...r }); return r; };
    const asked = Date.now(), first = await ask(m.run), took = Date.now() - asked;
    // Off for certain: it is off, and only whoever asked can still turn it on.
    const certain = (r: { status: number; body: any }) => r.status === 200 && !r.body.allowed && (!r.body.open || !!r.body.ticket);
    let sure = certain(first) && !m.no;
    no(m.no ? first.status === 200 && !first.body.allowed && !first.body.open && (secs < 4 || took < 4000) : true, `a no has to count at once: ${first.status} ${JSON.stringify(first.body)} after ${took} ms`);
    if (m.no) no(await vector_() === 0, "vectors were taken right after the no");
    if (what === "the app is opened") no(first.status === 200 && !first.body.allowed && first.body.open && (secs < 4 || took < 4000), "it has to say that a ticket is out");
    // Told on, or that nobody can say; off only once the yes itself was given up on.
    if (m.waits && stall.holds) no(first.status === 200 && first.body.allowed || (secs > 4 && (first.status === 500 || where === "saving the row")), `a check waits for it, or gives up: ${first.status} ${JSON.stringify(first.body)}`);
    // Whoever couldn't be told asks again, until it is all over.
    const y = await yes; await Promise.all(locks.map(l => l.done));
    while (!sure && !m.no && !(await ask(check)).body.allowed) { if (certain(heard.at(-1)!)) sure = true; if (Date.now() - from > 20_000) { no(false, "never over"); break; } }
    const may = await mayUseOpenAI(admin(), u.id), told = heard.at(-1)!;
    no(told.body.allowed === may, `it was told ${told.body.allowed}, and it is ${may}`);
    no(!(sure && may), "told it is off for certain, and then the yes landed");
    if (m.no) no(!may, "the no lost to an earlier yes");
    // It had the lock first, so it was first, and nothing but a no undoes it.
    else if (stall.holds) no(may === lands(where, secs), `the yes was first, and is ${may ? "saved" : "lost"}`);
    no(y.status === 200 || (secs > 4 ? y.status === 500 : !stall.holds && y.status === 409), `the yes came to ${y.status}`);
    no(await vector_() === (may ? 1 : 0), "vectors don't go by the answer");
    // The same yes once more, however late: it changes nothing.
    await sendYes(u, ticket); no(await mayUseOpenAI(admin(), u.id) === may, "the old yes changed something, arriving again");
  };
  await Promise.all([lane(), lane(), lane()]);
  assert.deepEqual(bad, []);
});

for (const secs of [1.5, 5.8]) test(`a no from a window with an older number than a yes held up for ${secs} s, first arriving once all that is over: it counts, and only once`, async () => {
  const bad: string[] = [];
  await Promise.all(Object.entries(STALLS).map(async ([where, stall]) => {
    cells++;
    const u = await signUp(), kept = await remembers(u), number = (await check(u)).body.rev, { ticket, rev } = (await check(u)).body;
    const no = (ok: unknown, why: string) => { if (!ok) bad.push(`${where}: ${why}`); };
    no(number === 1 && rev === 2, `numbers ${number} and ${rev}`);
    const locks = await stall.start(u, secs), yes = sendYes(u, ticket); await reached(u, stall.holds);
    // Here the no is given. It gets stuck, and so does its page's next try, until the yes is saved or given up on.
    await yes; await Promise.all(locks.map(l => l.done));
    const on = stall.holds ? lands(where, secs) : secs < 4;
    no(await mayUseOpenAI(admin(), u.id) === on && await kept() === (on ? 1 : 0), `the yes should be ${on ? "saved" : "lost"}`);
    const id = randomUUID(), first = await sendNo(u, id, number);
    no(first.status === 200 && !first.body.allowed && !first.body.open && !first.body.clearing, `the no came to ${first.status} ${JSON.stringify(first.body)}`);
    no(!await mayUseOpenAI(admin(), u.id) && await kept() === 0, "the older yes won");
    await sendNo(u, id, number); await sendYes(u, ticket);
    no(!await mayUseOpenAI(admin(), u.id) && await kept() === 0, "and later it did");
    // Agreed again after that: the same no, later still, changes nothing.
    psql(`delete from held_up.who where owner_id = '${u.id}'`);
    await agree(u); const late = await sendNo(u, id, number);
    no(late.body.allowed && await mayUseOpenAI(admin(), u.id) && await kept() === 1, "the same no counted twice");
  }));
  assert.deepEqual(bad, []);
});

test("any number of windows opening Privacy at once each get their own ticket, and only the last one's yes counts", async () => {
  const u = await signUp(); cells++;
  const all = (await Promise.all(Array.from({ length: 12 }, () => check(u)))).map(r => r.body);
  assert.deepEqual(all.map(b => b.rev).sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal(new Set(all.map(b => b.ticket)).size, 12);
  const now = (await look(u)).body, last = all.find(b => b.rev === now.rev)!;
  assert.deepEqual([now.open, now.rev, "ticket" in now], [true, 12, false], "a read tells that a ticket is out, and never which");
  for (const b of all) if (b !== last) assert.deepEqual([(await sendYes(u, b.ticket)).body.code, await mayUseOpenAI(admin(), u.id)], ["answer_outdated", false]);
  assert.equal((await sendYes(u, last.ticket)).body.allowed, true);
  // A ticket is good for one yes: after a no, the one that was used gives nothing back.
  await sendNo(u);
  assert.deepEqual([(await sendYes(u, last.ticket)).status, await log(u)], [409, ["agreed", "withdrawn"]]);
});

test("a yes whose page gave up before the server even had it: once Privacy looked, it is refused however late or early it comes", async () => {
  const u = await signUp(), { ticket } = (await check(u)).body;
  assert.equal((await check(u)).body.allowed, false);
  for (const ms of [0, 50, 400]) { await sleep(ms); const r = await sendYes(u, ticket); assert.deepEqual([r.status, r.body.code], [409, "answer_outdated"]); }
  assert.deepEqual([await mayUseOpenAI(admin(), u.id), await log(u)], [false, []]);
  // Said again on the page as it is now, it is saved.
  await agree(u);
});

test("a no that is itself held up at its commit: nobody is told it counts before it does, and a yes given before it never counts after", async () => {
  const u = await signUp(); cells++;
  await agree(u); psql(`insert into held_up.who values ('${u.id}', 5.8, false)`);
  const id = randomUUID(), first = sendNo(u, id); await sleep(500);
  // Its page gives up on it and finishes it: the same no, so it waits for the first, and can't tell either.
  assert.deepEqual([(await me(u)).body.allowed, (await look(u)).body.allowed], [true, true], "not before it is committed");
  const again = await sendNo(u, id); assert.equal(again.status, 500);
  assert.equal((await first).status, 500);
  for (let i = 0; i < 100 && await mayUseOpenAI(admin(), u.id); i++) await sleep(50);
  assert.deepEqual([await mayUseOpenAI(admin(), u.id), (await sendNo(u, id)).body.state, await log(u)], [false, "withdrawn", ["agreed", "withdrawn"]], "once, however often it came");
  // And one held up while a yes is given and saved in another window: it still wins, because it came after that ticket.
  const v = await signUp(), ticket = (await check(v)).body.ticket; psql(`insert into held_up.who values ('${v.id}', 1.5, false)`);
  const slow = sendNo(v); await sleep(400);
  assert.equal((await sendYes(v, ticket)).body.allowed, true);
  assert.deepEqual([(await slow).body.state, await mayUseOpenAI(admin(), v.id)], ["withdrawn", false]);
});

test("a no that meets a yes also stops the sending and removes what OpenAI made, wherever the yes is held up", async () => {
  const bad: string[] = [];
  await Promise.all(Object.entries(STALLS).map(async ([where, stall], n) => {
    cells++;
    const u = await signUp(), words = `where is the copper kettle ${n}`;
    assert.equal((await web(h, u, "/memories", { body: { summary: `Synthetic: the ${where} kettle`, cues: ["copper kettle"], type: "semantic" } })).status, 201);
    const vectors = async () => (await admin().from("memory_cues").select("id", { count: "exact", head: true }).eq("owner_id", u.id).not("embedding_large", "is", null)).count;
    const sweep = () => web(h, u, "/sweep", { body: { message: words } });
    // On, with vectors; then off and an older page's yes on its way again.
    await agree(u); await sweep();
    if (await vectors() !== 2) bad.push(`${where}: no vectors to begin with`);
    await sendNo(u);
    const ticket = (await check(u)).body.ticket, locks = await stall.start(u, 1), yes = sendYes(u, ticket);
    await reached(u, stall.holds);
    const cue = (await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id).limit(1).single()).data!;
    const [no] = await Promise.all([sendNo(u),
      // Vectors that come back from OpenAI in the middle of it all.
      (async () => { for (let i = 0; i < 8; i++) { await admin().rpc("brain_cue_large_set", { p_owner: u.id, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: toPgVector(vector) }], p_version: V }); await sleep(150); } })()]);
    await yes; await Promise.all(locks.map(l => l.done));
    sent.splice(0, sent.length, ...sent.filter(t => t !== words));
    const hits = (await sweep()).body.hits.length;
    if (no.status !== 200 || no.body.allowed || no.body.clearing || await mayUseOpenAI(admin(), u.id) || await vectors() !== 0 || sent.includes(words) || hits !== 1)
      bad.push(`${where}: ${no.status} ${JSON.stringify(no.body)}, ${await vectors()} vectors, ${hits} hits`);
    // So does the next one, with vectors made since.
    await agree(u); await sweep();
    const had = await vectors(), lost = await sendNo(u);
    if (had !== 2 || lost.body.state !== "withdrawn" || lost.body.clearing || await vectors() !== 0) bad.push(`${where}: the next no left ${await vectors()} of ${had} vectors, ${JSON.stringify(lost.body)}`);
    // And the same yes again, later still.
    if ((await sendYes(u, ticket)).status !== 409 || await mayUseOpenAI(admin(), u.id)) bad.push(`${where}: the old yes was saved after all`);
  }));
  assert.deepEqual(bad, []);
});

test("vectors being saved as the no comes: it still counts at once, and they are gone once clearing says so", async () => {
  const u = await signUp(); cells++;
  assert.equal((await web(h, u, "/memories", { body: { summary: "Synthetic: the brass lamp", cues: ["brass lamp"], type: "semantic" } })).status, 201);
  await agree(u);
  const cues = (await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id)).data!;
  const rows = JSON.stringify(cues.map(c => ({ id: c.id, text: c.cue_text, embedding: toPgVector(vector) })));
  const vectors = () => psql(`select count(*) from public.memory_cues where owner_id = '${u.id}' and embedding_large is not null`);
  // A batch that was let in while it was on, and is not committed yet; longer than clearing waits.
  const batch = await hold(`select public.brain_cue_large_set('${u.id}', '${rows}'::jsonb, '${V}')`, 5.5);
  const no = await sendNo(u);
  assert.deepEqual([no.status, no.body.state, no.body.clearing, await mayUseOpenAI(admin(), u.id)], [200, "withdrawn", true, false], "it says that some are left");
  await batch.done; assert.equal(vectors(), "2");
  const again = await sendNo(u);
  assert.deepEqual([again.body.clearing, vectors()], [false, "0"]);
  // A shorter one is waited for.
  await agree(u); const short = await hold(`select public.brain_cue_large_set('${u.id}', '${rows}'::jsonb, '${V}')`, 1);
  assert.deepEqual([(await sendNo(u)).body.clearing, vectors()], [false, "0"]); await short.done;
});

test("carrying an account over never replaces its owner's no, in any order, and a no given before it still wins after", async () => {
  const old = async () => { const u = await signUp(); psql(`update auth.users set created_at = '2026-12-01T00:00:00Z' where id = '${u.id}'`); return u; };
  const got: Record<string, unknown> = {}, now = async (u: User) => (await consentStatus(admin(), u.id)).state;
  let u = await old();
  await sendNo(u); got["after the no"] = [await carryOver(admin(), u.id), await now(u)];
  u = await old();
  got["before the no arrives"] = [await carryOver(admin(), u.id), (await sendNo(u)).body.state, await now(u)];
  u = await old(); await check(u);
  got["before a no from a window that was open already"] = [await carryOver(admin(), u.id), (await sendNo(u)).body.state, await now(u)];
  // The no has everything but its commit.
  u = await old(); psql(`insert into held_up.who values ('${u.id}', 1.2, false)`);
  const no = sendNo(u); await sleep(400);
  got["while the no is being saved"] = [await carryOver(admin(), u.id), (await no).status, await now(u)];
  // Only looked at: nobody answered, so it is carried over, and a yes from before that changes nothing.
  u = await old(); const { ticket } = (await check(u)).body;
  got["after Privacy was opened"] = [await carryOver(admin(), u.id), (await sendYes(u, ticket)).status, await now(u), await log(u)];
  await sendNo(u); got["and then a no, and that old yes"] = [(await sendYes(u, ticket)).status, await now(u)];
  cells += 6;
  assert.deepEqual(got, {
    "after the no": ["already_answered", "declined"],
    "before the no arrives": ["carried_over", "withdrawn", "withdrawn"],
    "before a no from a window that was open already": ["carried_over", "withdrawn", "withdrawn"],
    "while the no is being saved": ["carried_over", 200, "withdrawn"],
    "after Privacy was opened": ["carried_over", 200, "agreed", ["agreed"]],
    "and then a no, and that old yes": [409, "withdrawn"],
  });
});

test("a check is for the signed-in account's own page, and answers for nobody", async () => {
  const u = await signUp(), other = await signUp();
  for (const [body, status] of [[{}, 400], [{ account: 1 }, 400], [{ account: "" }, 400], [{ account: other.id }, 409]] as const)
    assert.equal((await web(h, u, "/openai-consent/check", { body })).status, status, JSON.stringify(body));
  for (const path of ["/openai-consent", "/openai-consent/check"]) assert.equal((await web(h, null, path, path.endsWith("check") ? { body: { account: u.id } } : {})).status, 401);
  const anon = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } });
  assert.ok((await anon.rpc("openai_consent_check", { p_owner: u.id, p_version: V })).error);
  assert.ok((await anon.rpc("openai_consent_look", { p_owner: u.id })).error);
  assert.deepEqual([(await look(u)).body.rev, (await look(u)).body.open], [0, false]);
  const r = await check(u);
  assert.deepEqual([r.body.state, r.body.ask, r.body.rev, await log(u), await mayUseOpenAI(admin(), u.id)], ["none", true, 1, [], false], "whoever never answered is still asked");
  assert.deepEqual([(await look(u)).body.rev, (await look(other)).body.rev], [1, 0]);
});
test("the table is complete", () => { 
  assert.equal(HISTORIES.length, 105); assert.equal(cells, 4 * 105 + 2 * 4 * 6 + 2 * 4 + 1 + 1 + 4 + 1 + 6);
  // What it is about does happen: a no whose window knew less than there was, one that met a yes given before it, and one that met a newer yes.
  assert.ok(stale > 50 && olderYes > 50 && cost > 5, `${stale}, ${olderYes}, ${cost}`);
});
