// Every request a sweep and a wake make, failing or losing its answer, asked
// as an app asks (MCP), with the real server and the real (local) database.
//
// What is shown is what the memory says now, one id never has two texts, and
// nothing is used up or noted as seen without being shown. A change can come
// while the step that spends a reminder is sent again (src/db.ts).
// Synthetic data only.
import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";

let h: Harness;
/** What to do with the requests of an account's own database calls. Only its own: they name it. */
const watched = new Map<string, (go: () => Promise<Response>, name: string) => Promise<Response>>();
const realFetch = globalThis.fetch;
before(async () => {
  h = await startServer({ sharing: true });
  mock.method(globalThis, "fetch", (async (url: any, init?: RequestInit) => {
    const u = new URL(String(url?.url ?? url)), go = () => realFetch(url, init);
    if (!u.pathname.startsWith("/rest/v1/")) return go();
    const all = `${decodeURIComponent(u.search)} ${typeof init?.body === "string" ? init.body : ""}`;
    for (const [id, f] of watched) if (all.includes(id)) return f(go, `${init?.method ?? "GET"} ${u.pathname.slice("/rest/v1/".length)}`);
    return go();
  }) as typeof fetch);
});
after(async () => { mock.restoreAll(); await h.stop(); });

const good = (r: { status: number; body: any }) => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const add = async (u: User, m: object): Promise<string> => good(await web(h, u, "/memories", { body: m })).id;
const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
/** The owner's or another app's change, on a connection of its own. */
const sql = (q: string) => void execFileSync("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", q]);
const list = (ids: string[]) => ids.map(id => `'${id}'`).join(", ");

/** What an app was shown, or "error". */
type Shown = { recalled: string[]; linked: string[]; reminders: string[]; rules: string[]; paused?: true } | "error";
const HEAD: [RegExp, keyof Exclude<Shown, "error">][] = [[/^recalled:/, "recalled"], [/^linked neighbors/, "linked"], [/^reminders due:/, "reminders"], [/^standing rules/, "rules"]];
function read(r: { text: string; isError: boolean }): Shown {
  if (r.isError) { assert.match(r.text, /^the brain hit an internal error; try again$/); return "error"; }
  const out: any = { recalled: [], linked: [], reminders: [], rules: [] }, texts = new Map<string, string>();
  let at = "";
  for (const line of r.text.split("\n")) {
    at = HEAD.find(([re]) => re.test(line))?.[1] ?? (/^[a-z(<]/i.test(line) && !line.startsWith("<<<") ? "" : at);
    const m = /^- \[([0-9a-f-]{36})\] Synthetic: (.*?)(?: \((?:episodic|semantic|procedural); .*\))?$/.exec(line);
    if (!m || !at) continue;
    out[at].push(m[2]);
    assert.equal(texts.get(m[1]) ?? m[2], m[2], "one memory, one text");
    texts.set(m[1], m[2]);
  }
  for (const k of Object.keys(out)) out[k].sort();
  if (/paused/i.test(r.text)) out.paused = true;
  return out;
}

interface Ready { ids: { boat: string; trip: string; oars: string }; session: string }
/** A memory the message wakes, one linked to it, and one that it wakes too and that has a reminder due. */
async function memories(u: User, due: boolean): Promise<Ready["ids"]> {
  const [boat, trip, oars] = [
    await add(u, { summary: "Synthetic: the boat is in the shed", cues: ["boat shed"] }),
    await add(u, { summary: "Synthetic: the boat leaves on Monday", cues: ["departure"], ...(due ? { remind_at: "2026-01-01T09:00:00Z" } : {}) }),
    await add(u, { summary: "Synthetic: paddles hang upstairs", cues: ["paddles"] })];
  good(await web(h, u, "/links", { body: { from: boat, to: oars, type: "related" } }));
  return { boat, trip, oars };
}
const CHANGES: Record<string, (u: User, r: Ready) => void> = {
  "nothing changes": () => {},
  "all are reworded": (_u, { ids }) => sql(`update public.memories set summary = case id when '${ids.boat}' then 'Synthetic: the boat is at the pier'
    when '${ids.trip}' then 'Synthetic: the boat leaves on Tuesday' else 'Synthetic: paddles hang outdoors' end where id in (${list(Object.values(ids))})`),
  "all are archived": (_u, { ids }) => sql(`update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where id in (${list(Object.values(ids))})`),
  "memory is paused": u => sql(`update public.brain_settings set paused = true where owner_id = '${u.id}'`),
};
const NOW: Record<string, { boat: string[]; trip: string[]; oars: string[] }> = {
  "nothing changes": { boat: ["the boat is in the shed"], trip: ["the boat leaves on Monday"], oars: ["paddles hang upstairs"] },
  "all are reworded": { boat: ["the boat is at the pier"], trip: ["the boat leaves on Tuesday"], oars: ["paddles hang outdoors"] },
  "all are archived": { boat: [], trip: [], oars: [] },
};
const EMPTIED = JSON.stringify({ code: "22000", message: "different vector dimensions 384 and 0", details: null, hint: null });
const SPEND = "POST rpc/reminders_fire";

interface Kind { wake?: true; readOnly?: true; due: boolean }
const KINDS: Record<string, Kind> = {
  "a sweep with a reminder due": { due: true },
  "a sweep with none due": { due: false },
  "a read-only app's sweep": { due: true, readOnly: true },
  "a wake with a reminder due": { due: true, wake: true },
  "a read-only app's wake": { due: true, wake: true, readOnly: true },
};
/** One call with one request failing, or done and its answer lost; then the same call again with nothing in the way. */
async function run(k: Kind, what: string, bad: { nth: number; ending: "fails" | "lost" } | null) {
  const u = await signUp(), c = await mcp(h, (await personalToken(h, u, k.readOnly ? "read" : "write")).token);
  try {
    const session = /session_id: (\S+)/.exec((await c.call("brain_wake")).text)![1];
    const r: Ready = { ids: await memories(u, k.due), session };
    if (k.wake) sql(`update public.memories set type = 'procedural', owner_approved = true, salience = 0.9 where id in (${list([r.ids.boat, r.ids.trip])})`);
    let said = "";
    const call = async () => { const a = await c.call(...(k.wake ? ["brain_wake", {}] : ["brain_sweep", { message: "the boat shed and the departure", session_id: session, include_linked: true }]) as [string, any]); said = a.text; return read(a); };
    const sent: string[] = [];
    let changed = false;
    const change = () => { if (!changed) { changed = true; CHANGES[what](u, r); } };
    watched.set(u.id, async (go, name) => {
      const nth = sent.push(name) - 1, ending = bad?.nth === nth ? bad.ending : null;
      if (name === SPEND && !changed) {
        change();
        // The database answers as pgvector's bug makes it, and has undone all of it.
        if (!k.readOnly && !ending) { sent.pop(); return new Response(EMPTIED, { status: 400, headers: { "content-type": "application/json" } }); }
      }
      if (ending === "lost") { await (await go()).arrayBuffer(); throw new TypeError("fetch failed"); }
      return ending ? new Response('{"message":"synthetic outage"}', { status: 500, headers: { "content-type": "application/json" } }) : go();
    });
    const first = await call();
    // What comes after the reminders is left out when it can't be read, and that is said.
    if (bad && first !== "error" && !first.paused && /^(GET|HEAD) (rooms|friend_|memory_shares)/.test(sent[bad.nth])) assert.match(said, /can't be read right now\)/);
    watched.delete(u.id);
    change();
    return { sent, first, next: await call() };
  } finally { watched.delete(u.id); await c.close(); }
}

/** What a sweep reads or writes beside what it shows: it goes on without them, whenever they are sent. */
const BESIDE = /^((GET|HEAD) rooms|POST rpc\/brain_touch_memories)$/;
/** What is shown, and what the next call shows, exactly. */
function expected(k: Kind, what: string, sent: string[], bad: { nth: number; ending: "fails" | "lost" } | null): [Shown, Shown] {
  // The count of this account's calls, and in a sweep looking up the chat: it goes on without them.
  const skipped = bad && (sent[bad.nth] === "POST rpc/account_limits_take" || (sent[bad.nth] === "GET brain_sessions" && !k.wake));
  if (what === "memory is paused") {
    const none = { recalled: [], linked: [], reminders: [], rules: [], paused: true as const };
    return [bad && !skipped && !(!k.wake && BESIDE.test(sent[bad.nth])) && bad.nth <= sent.indexOf(SPEND) ? "error" : none, none];
  }
  const n = NOW[what], reminders = k.due ? n.trip : [];
  const all: Shown = k.wake ? { recalled: [], linked: [], reminders, rules: [...n.boat, ...n.trip].sort() }
    : { recalled: [...n.boat, ...n.trip].sort(), linked: n.oars, reminders, rules: [] };
  const spent: Shown = { ...all, reminders: [] }, none: Shown = { recalled: [], linked: [], reminders: [], rules: [] };
  // A read-only app uses nothing up: a wake is a new chat, a sweep is the same one.
  const after = k.wake ? (k.readOnly ? all : spent) : none;
  if (!bad) return [all, after];
  const name = sent[bad.nth], spend = sent.indexOf(SPEND), lost = bad.ending === "lost";
  // With no chat nothing is noted as seen, so all but a spent reminder comes again.
  if (skipped) return [all, name === "GET brain_sessions" ? (k.readOnly ? all : spent) : after];
  if (name === "POST session_recalls") return [all, k.wake ? after : lost ? none : k.readOnly ? all : spent];
  if (name === SPEND) return ["error", lost && !k.readOnly ? spent : all];
  // A sweep sends several at once, so what fails it goes by what the request is for and not by its place.
  if (!k.wake) return BESIDE.test(name) ? [all, after] : ["error", all];
  const last = spend >= 0 ? spend - 1 : sent.lastIndexOf("GET memory_cues");
  return bad.nth <= last ? ["error", all] : [all, after];
}

for (const [kind, k] of Object.entries(KINDS)) test(`${kind}: each step failing or losing its answer`, { concurrency: 8 }, async t => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "warn", () => {});
  await Promise.all(Object.keys(CHANGES).filter(c => k.due || c === "nothing changes").map(async what => {
    const plain = await run(k, what, null);
    await t.test(`${what}: ${plain.sent.length} requests, and all go through`, () => assert.deepEqual([plain.first, plain.next], expected(k, what, plain.sent, null)));
    await Promise.all(plain.sent.flatMap((name, nth) => (/^(GET|HEAD)/.test(name) ? ["fails"] as const : ["fails", "lost"] as const).map(ending =>
      t.test(`${what}: ${nth + 1}. ${name} ${ending === "lost" ? "loses its answer" : ending}`, async () => {
        const r = await run(k, what, { nth, ending });
        assert.equal(r.sent[nth], name, "the same request in the same place");
        assert.deepEqual([r.first, r.next], expected(k, what, plain.sent, { nth, ending }));
      }))));
  }));
});

test("what woke a memory, brought it or made it a rule is gone by the time the reminder is spent: it is left out, and not noted as seen", { concurrency: 5 }, async t => {
  t.mock.method(console, "warn", () => {});
  const none = { recalled: [], linked: [], reminders: [], rules: [] }, trip = "the boat leaves on Monday", boat = "the boat is in the shed", oars = "paddles hang upstairs";
  const cases: [string, "sweep" | "wake", (r: Ready["ids"]) => string, first: object, next: object][] = [
    ["the cue is taken out", "sweep", r => `delete from public.memory_cues where memory_id = '${r.boat}' and cue_text = 'boat shed'`,
      { recalled: [trip], reminders: [trip] }, { recalled: [boat], linked: [oars] }],
    ["the link is taken out", "sweep", r => `delete from public.memory_links where from_id in ('${r.boat}', '${r.oars}')`, { recalled: [boat, trip], reminders: [trip] }, {}],
    ["the link waits for review", "sweep", r => `update public.memory_links set status = 'staged' where from_id in ('${r.boat}', '${r.oars}')`, { recalled: [boat, trip], reminders: [trip] }, {}],
    ["only the woken one is archived", "sweep", r => `update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where id = '${r.boat}'`,
      { recalled: [trip], reminders: [trip] }, {}],
    ["a rule loses its approval", "wake", r => `update public.memories set owner_approved = false, summary = 'Synthetic: what an app wrote over it' where id = '${r.boat}'`, { rules: [trip], reminders: [trip] }, { rules: [trip] }],
    ["a rule is one no more", "wake", r => `update public.memories set type = 'semantic' where id = '${r.boat}'`, { rules: [trip], reminders: [trip] }, { rules: [trip] }],
    ["a rule matters less", "wake", r => `update public.memories set salience = 0.5 where id = '${r.boat}'`, { rules: [trip], reminders: [trip] }, { rules: [trip] }],
  ];
  await Promise.all(cases.map(([what, how, act, first, next]) => t.test(what, async () => {
    CHANGES[what] = (_u, r) => sql(act(r.ids));
    const got = await run({ due: true, ...how === "wake" ? { wake: true } : {} }, what, null);
    assert.deepEqual([got.first, got.next], [{ ...none, ...first }, { ...none, ...next }]);
  })));
});

test("a shared memory an app accepted is told also when counting it as told fails, and told again when it wasn't counted", async t => {
  t.mock.method(console, "error", () => {});
  for (const [ending, again] of [["fails", true], ["lost", false]] as const) {
    const [u, from] = [await signUp(), await signUp()], [mine, theirs] = [await withUsername(h, u), await withUsername(h, from)];
    assert.equal((await web(h, from, "/friends/requests", { body: { username: mine } })).status, 202);
    const req = (await web(h, u, "/friends")).body.incoming.find((r: any) => r.from.username === theirs);
    good(await web(h, u, `/friends/requests/${req.id}/accept`, { body: {} }));
    good(await web(h, from, "/shares", { body: { friend: mine, memory_id: await add(from, { summary: "Synthetic: the tide table is by the door", cues: ["tide table"] }) } }));
    const c = await mcp(h, (await personalToken(h, u)).token);
    await c.call("brain_share_accept", { id: (await web(h, u, "/shares")).body.incoming[0].id, user_confirmed: true });
    let failed = 0;
    watched.set(u.id, async (go, name) => {
      if (name !== "PATCH memory_shares") return go();
      failed++;
      if (ending === "lost") { await (await go()).arrayBuffer(); throw new TypeError("fetch failed"); }
      return new Response("{}", { status: 500 });
    });
    const told = /TELL THE USER NOW/, first = await c.call("brain_wake");
    watched.delete(u.id);
    assert.equal(failed, 1);
    assert.match(first.text, told, ending);
    assert.equal(told.test((await c.call("brain_wake")).text), again, ending);
    await c.close();
  }
});
