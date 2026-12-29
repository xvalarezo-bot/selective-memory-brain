// What a sweep shows is read as late as it can be: a meeting room, a reminder
// or an "already seen" that changes while the sweep is at work shows as it is
// by then, whichever request the change falls in.
//
// Asked as an app asks (MCP), with the real server and the real (local)
// database, on the built-in vectors and in the larger recall space. A change
// is made once the request it falls in, and all sent before it, are answered,
// and before the sweep goes on. Synthetic data only.
import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { agreeToOpenAI, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

const SPACES = { "built-in vectors": null, "larger space": { provider: "hash-large" as const, floor: 0.4, top: 2, startsAt: 0 } };
const servers = {} as Record<keyof typeof SPACES, Harness>;
const watched = new Map<string, (go: () => Promise<Response>, name: string) => Promise<Response>>();
const realFetch = globalThis.fetch;
before(async () => {
  for (const [k, recall] of Object.entries(SPACES)) servers[k as keyof typeof SPACES] = await startServer({ recall });
  mock.method(globalThis, "fetch", (async (url: any, init?: RequestInit) => {
    const u = new URL(String(url?.url ?? url)), go = () => realFetch(url, init);
    if (!u.pathname.startsWith("/rest/v1/")) return go();
    const all = `${decodeURIComponent(u.search)} ${typeof init?.body === "string" ? init.body : ""}`;
    const due = u.pathname.endsWith("/memory_cues") && all.includes("temporal") ? " due" : "";
    for (const [id, f] of watched) if (all.includes(id)) return f(go, `${init?.method ?? "GET"} ${u.pathname.slice("/rest/v1/".length)}${due}`);
    return go();
  }) as typeof fetch);
});
after(async () => { mock.restoreAll(); for (const h of Object.values(servers)) await h.stop(); });

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
/** The owner's or another app's change, on a connection of its own. */
const sql = (q: string) => void execFileSync("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", q]);

/** `room` and `other` are ids for a meeting room to open and another in its place. */
interface Ready { u: User; session: string; boat: string; trip: string; room: string; other: string }
const OLD = "Synthetic: the old topic", NEW = "Synthetic: the new topic";
const open = (r: Ready, id: string, topic: string) => `insert into public.rooms (id, owner_id, topic, opened_by) values ('${id}', '${r.u.id}', '${topic}', 'Synthetic');`;
const remind = (r: Ready) => `insert into public.memory_cues (memory_id, owner_id, kind, cue_text, cue_norm, fires_after) values ('${r.trip}', '${r.u.id}', 'temporal', 'reminder', 'reminder', now() - interval '1 day');`;
const archive = (r: Ready) => `update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where id = '${r.trip}';`;

/** What the sweep says of the room, of the boat and of the trip's reminder. */
interface Shown { room: string | null; topic: string | null; recalled: boolean; reminded: boolean }
const read = (text: string, r: Ready): Shown => ({
  room: /^meeting room open \(room_id ([0-9a-f-]{36})\)/m.exec(text)?.[1] ?? null, topic: /^\| (Synthetic: the \w+ topic)$/m.exec(text)?.[1] ?? null,
  recalled: text.split("reminders due:")[0].includes(`[${r.boat}]`), reminded: (text.split("reminders due:")[1] ?? "").includes(`[${r.trip}]`),
});

/** A sweep with `change` made in its request `at` (its place, or none). */
async function sweep(space: keyof typeof SPACES, start: (r: Ready) => string, change: (r: Ready) => string, at: number) {
  const h = servers[space], u = await signUp();
  if (SPACES[space]) await agreeToOpenAI(u.id);
  const c = await mcp(h, (await personalToken(h, u)).token);
  try {
    const session = /session_id: (\S+)/.exec((await c.call("brain_wake")).text)![1];
    const add = async (summary: string, cue: string): Promise<string> => { const m = await web(h, u, "/memories", { body: { summary, cues: [cue] } }); assert.equal(m.status, 201); return m.body.id; };
    const r: Ready = { u, session, boat: await add("Synthetic: the boat is in the shed", "boat shed"), trip: await add("Synthetic: call the harbor office", "harbor office"), room: randomUUID(), other: randomUUID() };
    // Gives every cue its larger vector first, so the sweep watched is like any other.
    await c.call("brain_sweep", { message: "nothing in common" });
    if (start(r)) sql(start(r));
    const sent: string[] = [], waiting = new Set<Promise<unknown>>();
    watched.set(u.id, async (go, name) => {
      const nth = sent.push(name) - 1, earlier = [...waiting], answer = go(), mine = answer.catch(() => {}).then(() => { waiting.delete(mine); });
      waiting.add(mine);
      const res = await answer;
      if (nth === at) { await Promise.all(earlier); sql(change(r)); }
      return res;
    });
    const a = await c.call("brain_sweep", { message: "is the boat shed locked", session_id: session });
    assert.equal(a.isError, false, a.text);
    return { r, sent, shown: read(a.text, r) };
  } finally { watched.delete(u.id); await c.close(); }
}

/** Every request but the read of the room itself, which is the last thing a sweep does. */
const ANY = (n: string) => !/^(GET|HEAD) room/.test(n);
/** Up to the read that says whether a reminder is due: not that read, not the step that spends it, and nothing done with what was found. */
const BEFORE_DUE = (n: string) => ANY(n) && !/ due$|^POST (session_recalls|rpc\/(brain_touch_memories|reminders_fire))$/.test(n);
/** Up to the read of what this chat has seen. */
const BEFORE_SEEN = (n: string) => BEFORE_DUE(n) && n !== "GET session_recalls";
type Case = [when: (name: string) => boolean, start: (r: Ready) => string, change: (r: Ready) => string, now: (r: Ready) => Partial<Shown>];
const NOTHING: Shown = { room: null, topic: null, recalled: true, reminded: false }, old = (r: Ready) => open(r, r.room, OLD);
const CASES: Record<string, Case> = {
  "the room is discarded and another opened": [ANY, old, r => `delete from public.rooms where id = '${r.room}'; ${open(r, r.other, NEW)}`, r => ({ room: r.other, topic: NEW })],
  "the room is discarded": [ANY, old, r => `delete from public.rooms where id = '${r.room}'`, () => ({})],
  "the room is closed": [ANY, old, r => `update public.rooms set state = 'closed', closed_at = now() where id = '${r.room}'`, () => ({})],
  "the room gets another topic": [ANY, old, r => `update public.rooms set topic = '${NEW}' where id = '${r.room}'`, r => ({ room: r.room, topic: NEW })],
  "a room is opened": [ANY, () => "", r => open(r, r.other, NEW), r => ({ room: r.other, topic: NEW })],
  "a reminder is added": [BEFORE_DUE, () => "", remind, () => ({ reminded: true })],
  "a reminder's memory comes back": [BEFORE_DUE, r => remind(r) + archive(r), r => `update public.memories set status = 'active', archive_reason = null, archived_at = null where id = '${r.trip}'`, () => ({ reminded: true })],
  "a reminder is taken back": [BEFORE_DUE, remind, r => `delete from public.memory_cues where memory_id = '${r.trip}' and kind = 'temporal'`, () => ({})],
  "another window of this chat shows the memory": [BEFORE_SEEN, () => "", r => `insert into public.session_recalls (session_id, memory_id, owner_id) values ('${r.session}', '${r.boat}', '${r.u.id}')`, () => ({ recalled: false })],
  "the chat's session is removed": [ANY, () => "", r => `delete from public.brain_sessions where id = '${r.session}'`, () => ({})],
};

for (const space of Object.keys(SPACES) as (keyof typeof SPACES)[]) for (const [what, [when, start, change, now]] of Object.entries(CASES))
  test(`${space}: ${what}, in each request of a sweep`, { concurrency: 8 }, async t => {
    t.mock.method(console, "error", () => {});
    const { sent } = await sweep(space, start, change, -1);
    const places = sent.flatMap((name, nth) => when(name) ? [nth] : []);
    assert.ok(places.some(n => /brain_match/.test(sent[n])), `the match is among them: ${sent.join(", ")}`);
    await Promise.all(places.map(nth => t.test(`${nth + 1}. ${sent[nth]}`, async () => {
      const got = await sweep(space, start, change, nth);
      assert.equal(got.sent[nth], sent[nth], "the same request in the same place");
      assert.deepEqual(got.shown, { ...NOTHING, ...now(got.r) });
    })));
  });
