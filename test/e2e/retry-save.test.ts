// A save that meets pgvector's error about an index entry a cleanup has just
// emptied is sent again (src/db.ts), on every path that writes memory_cues,
// with the real server and the real (local) database.
//
// The error here is a stand-in: a trigger on memory_cues raises it word for
// word for one account at a time. It stops the request where the real one
// would, so the database rolls back what the request had done, as it does for
// the real one. A sequence counts the tries, because a rollback doesn't undo
// it. Synthetic data only.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { admin, agreeToOpenAI, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";
import { createClient } from "@supabase/supabase-js";
import { Brain } from "../../src/brain.js";
import { connect, retryEmptiedIndexEntry } from "../../src/db.js";
import { RECALL_DIM, createEmbedder, type RecallEmbedder } from "../../src/embeddings.js";
import { parseImport, runImport } from "../../src/migration.js";
import { OPENAI_CONSENT_VERSION, clearOpenAIVectors, recordNo } from "../../src/openai-consent.js";
import { Shares } from "../../src/shares.js";
import { Social } from "../../src/social.js";
import { REV, fixture } from "../unit/migration-fixture.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();
const HALF = "different halfvec dimensions 3072 and 0", FULL = "different vector dimensions 384 and 0";

let h: Harness;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer({ sharing: true });
  psql(`
    create schema if not exists synthetic;
    create table if not exists synthetic.emptied (owner_id uuid primary key, fails int, until timestamptz, says text not null);
    create sequence if not exists synthetic.tries;
    -- Every request fails its first \`fails\` tries, or until a moment has passed; then all of it goes through.
    create or replace function synthetic.emptied_entry() returns trigger language plpgsql security definer set search_path = '' as $f$
    declare e synthetic.emptied; n bigint;
    begin
      if current_setting('synthetic.passed', true) = pg_catalog.txid_current()::text then return new; end if;
      select * into e from synthetic.emptied where owner_id = new.owner_id;
      if not found then return new; end if;
      n := nextval('synthetic.tries');
      if n % (e.fails + 1) <> 0 or pg_catalog.clock_timestamp() < e.until then
        raise exception using errcode = '22000', message = e.says;
      end if;
      perform pg_catalog.set_config('synthetic.passed', pg_catalog.txid_current()::text, true);
      return new;
    end $f$;
    create or replace trigger synthetic_emptied_entry before insert or update on public.memory_cues
      for each row execute function synthetic.emptied_entry();`);
});
after(async () => { psql("drop trigger if exists synthetic_emptied_entry on public.memory_cues; drop schema if exists synthetic cascade"); await h.stop(); });

/** From now on each of this account's requests that write a cue fails this many tries first. */
const arm = (u: User, fails: number, says = FULL) => void psql(`select setval('synthetic.tries', 1, false);
  insert into synthetic.emptied (owner_id, fails, says) values ('${u.id}', ${fails}, '${says}')
  on conflict (owner_id) do update set fails = excluded.fails, until = null`);
const disarm = (u: User) => void psql(`delete from synthetic.emptied where owner_id = '${u.id}'`);
const tries = () => Number(psql("select case when is_called then last_value else 0 end from synthetic.tries"));

/** Every row of every table that names this account, without ids, times and
 *  random names, so two accounts that did the same can be compared. A row
 *  saved or counted twice shows here. */
const TABLES = psql(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'owner_id'
  and table_name not in (select table_name from information_schema.views where table_schema = 'public') group by 1 order by 1`).split("\n");
function everything(u: User, tables = TABLES): Record<string, string[]> {
  const out = JSON.parse(psql(`select jsonb_object_agg(t, rows) from (${tables.map(t =>
    `select '${t}' as t, coalesce((select jsonb_agg(to_jsonb(x)) from public.${t} x where owner_id = '${u.id}'), '[]') as rows`).join(" union all ")}) s`)) as Record<string, unknown[]>;
  return Object.fromEntries(Object.entries(out).map(([t, rows]) => [t, rows.map(r => JSON.stringify(r)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "ID").replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[.\d]*(\+00:00|Z)/g, "AT")
    .replace(/"(token_hash|username|username_folded)":"[^"]*"/g, '"$1":"…"').replace(/\[[-\d.,e]{99,}\]/g, v => `[${createHash("sha1").update(v).digest("hex")}]`)).sort()]));
}
const MEMORY = ["memories", "memory_cues", "memory_links", "memory_versions"].filter(t => TABLES.includes(t));

const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };
const db = connect(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
const brain = (u: User, more = {}) => new Brain(db, u.id, createEmbedder("hash"), { ...opts, ...more });
const boat = { summary: "Synthetic: the boat is in the shed", body: "Under the blue cover.", cues: ["boat shed", "blue cover"] };
async function add(u: User, m: Record<string, unknown> = boat): Promise<string> {
  return good(await web(h, u, "/memories", { body: m })).id;
}
const good = (r: { status: number; body: any }) => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body; };
async function app<T>(u: User, f: (call: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<T>): Promise<T> {
  const c = await mcp(h, (await personalToken(h, u)).token);
  try { return await f(async (name, args) => { const r = await c.call(name, args); if (r.isError) throw new Error(r.text); return r.text; }); } finally { await c.close(); }
}
const file = (n: number) => ({ memories: Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  summary: `Synthetic: seed tray ${i} is on shelf ${i}`, body: `Sown in week ${i}.`, type: "semantic", status: "active", cues: [`seed tray ${i}`, `shelf ${i}`] })) });

/** Counts what recall would pay for. */
class Paid implements RecallEmbedder {
  readonly name = "stand-in"; readonly dims = RECALL_DIM; texts = 0;
  async embedMany(texts: string[], _lane: unknown, o: { allowed?: () => unknown; reserve?: (n: number) => unknown } = {}) {
    if (o.allowed && !(await o.allowed())) throw new Error("not agreed to OpenAI");
    if (o.reserve && !(await o.reserve(texts.length))) throw new Error("over the limit");
    this.texts += texts.length;
    return texts.map(text => Array.from({ length: RECALL_DIM }, (_, k) => k === text.length ? 1 : 0));
  }
}

interface Path {
  /** What has to be there first; what it gives back is handed to go. */
  prepare?: (u: User) => Promise<any>;
  go: (u: User, ready: any) => Promise<unknown>;
  /** Requests that write a cue. Each one fails twice and goes through on its third try. */
  writes: number;
  says?: string;
  /** What the person or the app is told when it keeps failing. */
  told?: RegExp;
}
const SERVER = /^Error: 500 \{"error":"internal error"\}$/, APP = /^Error: the brain hit an internal error; try again$/;
const PATHS: Record<string, Path> = {
  "the owner adds a memory with a reminder": { writes: 1, told: SERVER, go: u => add(u, { ...boat, remind_at: "2030-01-01T09:00:00Z" }) },
  "the owner adds one that merges into another": { writes: 1, told: SERVER, prepare: async u => { await add(u); return (await admin().from("memories").select("id, version, status").eq("owner_id", u.id)).data; },
    go: async (u, seen) => good(await web(h, u, "/memories", { body: { ...boat, cues: ["harbor"], seen } })) },
  "an app saves two": { writes: 1, told: APP, go: u => app(u, call => call("brain_write", { memories: [boat, { summary: "Synthetic: the oars are in the attic", cues: ["oars"] }] })) },
  "an app saves while review is on": { writes: 1, told: APP, prepare: async u => { assert.ifError((await admin().from("brain_settings").update({ review_writes: true }).eq("owner_id", u.id)).error); },
    go: u => app(u, call => call("brain_write", { memories: [boat] })) },
  "an app adds cues": { writes: 1, told: APP, prepare: add, go: (u, id) => app(u, call => call("brain_memory_cues_commit", { updates: [{ memory_id: id, cues: ["harbor", "oars"] }] })) },
  "the owner edits the words and cues": { writes: 1, told: SERVER, prepare: add,
    go: async (u, id) => good(await web(h, u, `/memories/${id}`, { method: "PATCH", body: { summary: "Synthetic: the boat is at the pier", cues: ["pier", "blue cover"] } })) },
  "the owner approves one that folds into another": { writes: 1, told: SERVER, prepare: async u => {
    await add(u);
    await admin().from("brain_settings").update({ review_writes: true }).eq("owner_id", u.id);
    await app(u, call => call("brain_write", { memories: [{ ...boat, body: "By the door.", cues: ["door", "blue cover"] }] }));
    return (await admin().from("memories").select("id").eq("owner_id", u.id).eq("status", "staged").single()).data!.id;
  }, go: async (u, id) => good(await web(h, u, `/memories/${id}/approve`, { body: {} })) },
  "a consolidation merges two": { writes: 1, told: APP, prepare: async u => {
    const ids = [await add(u), await add(u, { summary: "Synthetic: the boat has a blue cover", cues: ["cover"] })];
    return app(u, async call => ({ ids, cycle_id: /cycle(?:_id)?:? ?([0-9a-f-]{36})/i.exec(await call("brain_sleep"))![1] }));
  }, go: (u, { ids, cycle_id }) => app(u, call => call("brain_consolidate_commit", { cycle_id, merges: [{ ids, summary: "Synthetic: the boat is in the shed under a blue cover", cues: ["boat shed", "blue cover"] }] })) },
  "a project closes": { writes: 1, told: APP, prepare: u => app(u, async call => idsIn(await call("brain_project_open", { title: "Synthetic: the shed", goal: "Synthetic: a dry shed" }))[0]
      ?? (await admin().from("projects").select("id").eq("owner_id", u.id).single()).data!.id),
    go: (u, id) => app(u, call => call("brain_project_close", { id, outcome: "Synthetic: the shed is dry", cues: ["dry shed"] })) },
  "a meeting closes": { writes: 1, told: SERVER, prepare: async u => (good(await web(h, u, "/rooms", { body: { topic: "Synthetic: the shed roof" } }))).id
      ?? (await admin().from("rooms").select("id").eq("owner_id", u.id).single()).data!.id,
    go: async (u, id) => good(await web(h, u, `/rooms/${id}/close`, { body: { summary: "Synthetic: the roof is felt", cues: ["felt roof"] } })) },
  "a file is imported": { writes: 3, go: async u => good(await web(h, u, "/import", { body: file(120) })) },
  "a file whose memories are here gets their missing cues": { writes: 1, prepare: u => add(u, { ...file(1).memories[0], cues: ["first tray"] }),
    go: async u => good(await web(h, u, "/import", { body: file(1) })) },
  "a restore in pieces": { writes: 3, prepare: async u => (good(await web(h, u, "/import/runs", { body: { fingerprint: "a".repeat(64), pieces: 1, memory_pieces: 1, memories: 120 } }))),
    go: async (u, run) => good(await web(h, u, `/import/runs/${run.id}/pieces/0`, { method: "PUT", body: file(120) })) },
  "a friend's memory is accepted": { writes: 1, told: SERVER, prepare: async u => {
    const from = await signUp(), [mine, theirs] = [await withUsername(h, u), await withUsername(h, from)];
    assert.equal((await web(h, from, "/friends/requests", { body: { username: mine } })).status, 202);
    const req = (await web(h, u, "/friends")).body.incoming.find((r: any) => r.from.username === theirs);
    good(await web(h, u, `/friends/requests/${req.id}/accept`, { body: {} }));
    good(await web(h, from, "/shares", { body: { friend: mine, memory_id: await add(from) } }));
    return (await web(h, u, "/shares")).body.incoming[0].id;
  }, go: async (u, id) => good(await web(h, u, `/shares/${id}/accept`, { body: {} })) },
  "the migration importer runs": { writes: 5, told: /dimensions/, go: async u => { const f = fixture(); await runImport(db, createEmbedder("hash"), u.id, parseImport(f.file, f.manifest, REV)); } },
  "a due reminder fires": { writes: 1, told: APP, prepare: u => add(u, { ...boat, remind_at: "2026-01-01T09:00:00Z" }),
    go: async u => assert.match(await app(u, call => call("brain_sweep", { message: "nothing in common" })), /boat is in the shed/) },
  "cues get the vectors recall pays for": { writes: 2, says: HALF, told: /dimensions/, prepare: async u => { await add(u); await agreeToOpenAI(u.id); }, go: async u => {
    const paid = new Paid();
    const r = await brain(u, { recall: { embedder: paid, floor: 0.4, top: 2, startsAt: 0 } }).fillLargeVectors(50);
    assert.deepEqual({ ...r, paid: paid.texts }, { saved: 3, remaining: false, paid: 3 }, "each cue is paid for once");
  } },
  "the vectors of someone who said no are removed": { writes: 1, says: HALF, prepare: async u => {
    await add(u); await agreeToOpenAI(u.id);
    await brain(u, { recall: { embedder: new Paid(), floor: 0.4, top: 2, startsAt: 0 } }).fillLargeVectors(50);
    await recordNo(admin(), u.id, { id: randomUUID(), source: "settings", lang: "en" });
  }, told: /not cleared/, go: async u => { if (!await clearOpenAIVectors(db, u.id)) throw new Error("not cleared"); } },
};

for (const [name, p] of Object.entries(PATHS)) {
  test(`${name}: each request fails twice, and all of it is saved once`, async t => {
    t.mock.method(console, "warn", () => {});
    const [plain, u] = [await signUp(), await signUp()];
    const [a, b] = [await p.prepare?.(plain), await p.prepare?.(u)];
    await p.go(plain, a);
    arm(u, 2, p.says);
    await p.go(u, b);
    assert.equal(tries(), 3 * p.writes, "three tries for each request that writes a cue");
    disarm(u);
    assert.deepEqual(everything(u), everything(plain));
  });
  test(`${name}: it keeps failing, and that is said, nothing is half saved, and doing it again works`, async t => {
    t.mock.method(console, "warn", () => {}); const errors = t.mock.method(console, "error", () => {}).mock;
    const [plain, u] = [await signUp(), await signUp()];
    const [a, b] = [await p.prepare?.(plain), await p.prepare?.(u)];
    await p.go(plain, a);
    const before = everything(u, MEMORY);
    arm(u, 1_000, p.says);
    await assert.rejects(p.go(u, b), (e: Error) => { assert.match(String(e), p.told ?? /500|stopped after/); return true; });
    assert.equal(tries(), 3, "three tries and no more");
    if (p.told === SERVER || p.told === APP) assert.match(String(errors.calls[0].arguments[1]), /dimensions \d+ and 0/, "the log says why");
    assert.deepEqual(everything(u, MEMORY), before);
    disarm(u);
    await p.go(u, b);
    assert.deepEqual(everything(u, MEMORY), everything(plain, MEMORY));
  });
}

const rows = async (u: User) => (await admin().from("memories").select("status, evidence_count, memory_cues(id)").eq("owner_id", u.id)).data!
  .map((m: any) => ({ status: m.status, evidence: m.evidence_count, cues: m.memory_cues.length }));
const ONCE = [{ status: "active", evidence: 1, cues: 3 }];
/** The database, losing the answer of a save that went through. */
const losing = () => createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false },
  global: { fetch: retryEmptiedIndexEntry(async (url, init) => {
    const res = await fetch(url, init);
    if (res.ok && String(url).endsWith("/rpc/memory_write_batch")) { await res.arrayBuffer(); throw new TypeError("fetch failed"); }
    return res;
  }) } });
for (const fails of [0, 1, 2]) test(`a save whose answer is lost after ${fails} failed tries is not sent again: it is there once`, async t => {
  t.mock.method(console, "warn", () => {});
  const u = await signUp();
  arm(u, fails);
  await assert.rejects(new Brain(losing(), u.id, createEmbedder("hash"), opts).write("owner", [boat]), /save memories: TypeError: fetch failed/);
  assert.equal(tries(), fails + 1);
  assert.deepEqual(await rows(u), ONCE);
});

test("any other error is tried once, however much it looks like this one", async t => {
  t.mock.method(console, "error", () => {});
  for (const says of ["different vector dimensions 384 and 1", "different halfvec dimensions 384 and 0", "cue: different vector dimensions 384 and 0"]) {
    const u = await signUp();
    arm(u, 1_000, says);
    assert.equal((await web(h, u, "/memories", { body: boat })).status, 500);
    assert.equal(tries(), 1, says);
    assert.deepEqual(await rows(u), []);
  }
});

const setting = (patch: Record<string, unknown>) => async (u: User) => assert.ifError((await admin().from("brain_settings").update(patch).eq("owner_id", u.id)).error);
const sql = (q: string) => async (_u: User, id: string) => void psql(q.replaceAll("$1", `'${id}'`));
const archived = sql("update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where id = $1");
const deleted = sql("delete from public.memories where id = $1");
const saysNo = async (u: User) => { await recordNo(admin(), u.id, { id: randomUUID(), source: "settings", lang: "en" }); await clearOpenAIVectors(admin(), u.id); };
const seenNow = async (id: string) => (await admin().from("memories").select("id, version, status").eq("id", id).single()).data!;
const oars = { summary: "Synthetic: the oars are in the attic", cues: ["oars"] };

/** What an app or the owner is told, or what came back, in one line without ids. */
const said = async (go: () => Promise<unknown>) => {
  let out: unknown;
  try { out = await go(); } catch (e) { return `refused: ${(e as Error).message}`; }
  return JSON.stringify(out ?? null).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID");
};
interface Changing {
  prepare?: (u: User) => Promise<any>;
  /** Called with a database client that sends the request again as the server's does. */
  go: (on: typeof db, u: User, id: any) => Promise<unknown>;
  /** The request that writes the cue. */
  request: RegExp;
  /** What it answers when nothing changes meanwhile. */
  plain: RegExp;
  /** Cues OpenAI was paid for aren't sent back, so there a change that comes
   *  later leaves something else than one that comes first: what is left is in the answer. */
  leaves?: true;
  /** What the owner or another app does meanwhile, and what the request must answer when that came first. */
  changes: Record<string, [act: (u: User, id: any) => Promise<unknown>, then: RegExp, leaves?: "only the change"]>;
}
const as = (on: typeof db, u: User, more = {}) => new Brain(on, u.id, createEmbedder("hash"), { ...opts, ...more });
const elsewhere = (cues: string[]) => (u: User, id: string) => brain(u).addCues([{ memory_id: id, cues }], { fromApp: false });
const forOpenAI = async (u: User) => { const id = await add(u); await agreeToOpenAI(u.id); return id; };
/** Gives the account's cues their larger vectors; says how many texts were paid for, and how many vectors are there after. */
const fill = async (on: typeof db, u: User, paid = new Paid()) => {
  const r = await as(on, u, { recall: { embedder: paid, floor: 0.4, top: 2, startsAt: 0 } }).fillLargeVectors(50).catch(e => ({ refused: e.message }));
  return { ...r, paid: paid.texts, left: Number(psql(`select count(embedding_large) from public.memory_cues where owner_id = '${u.id}'`)) };
};
const monday = { summary: "Synthetic: the boat leaves on Monday", cues: ["departure"], remind_at: "2026-01-01T09:00:00Z" };
const shown = (r: { reminders: { summary: string }[] }) => r.reminders.map(x => x.summary);
const shownHits = (r: { hits: { summary: string }[] }) => r.hits.map(x => x.summary);
const reword = (u: User, id: string) => brain(u).update(id, { summary: "Synthetic: the boat leaves on Tuesday", cues: ["departure"] });
const onReminder = (set: string) => sql(`update public.memory_cues set ${set} where memory_id = $1 and kind = 'temporal'`);
const NONE = /^\[\]$/, MONDAY = /^\["Synthetic: the boat leaves on Monday"\]$/, TUESDAY = /^\["Synthetic: the boat leaves on Tuesday"\]$/;
/** What can happen to a due reminder, and what is shown when it came first. That it is still waiting when it isn't
 *  shown, and used up when it is, is in the rows that are compared. */
const REMINDED: Changing["changes"] = {
  "the owner rewords it": [reword, TUESDAY],
  "memory is paused": [setting({ paused: true }), NONE],
  "review is turned on": [setting({ review_writes: true }), MONDAY],
  "the memory is archived": [archived, NONE],
  "the memory is deleted": [deleted, NONE],
  "another chat fires it": [u => brain(u).sweep("nothing in common", null), NONE],
  "it is put off": [onReminder("fires_after = '2030-01-01'"), NONE],
  "it is moved, and still due": [onReminder("fires_after = '2026-01-02'"), MONDAY],
  "its time runs out": [onReminder("fires_until = '2026-01-02'"), NONE],
  "it is given more time": [onReminder("fires_until = '2030-01-02'"), MONDAY],
  "it is cleared": [sql("delete from public.memory_cues where memory_id = $1 and kind = 'temporal'"), NONE],
};
const PAUSED = /^refused: .*paused/;
const CHANGING: Record<string, Changing> = {
  "an app adds cues": { request: /memory_cues/, plain: /"added":2,"already_present":0,"memories_updated":1/, prepare: add,
    go: (on, u, id) => as(on, u).addCues([{ memory_id: id, cues: ["harbor", "oars"] }], { fromApp: true }), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "review is turned on": [setting({ review_writes: true }), /^refused: the owner has review on/],
      "the memory is archived": [archived, /^refused: .* is not an active memory/],
      "the memory is deleted": [deleted, /^refused: .* is not an active memory/],
      "another app fills it up": [async (u, id) => { await elsewhere([1, 2, 3, 4, 5, 6].map(n => `mooring ${n}`))(u, id); await elsewhere([7, 8, 9].map(n => `mooring ${n}`))(u, id); }, /^refused: memory .* already has 12 cues/],
      "another app adds one of them": [elsewhere(["oars"]), /"added":1,"already_present":1,"memories_updated":1/],
      "the owner edits it": [(u, id) => brain(u).update(id, { summary: "Synthetic: the boat is at the pier", cues: ["pier"] }), /"added":2,"already_present":0/],
    } },
  "the owner adds cues": { request: /memory_cues/, plain: /"added":2/, prepare: add,
    go: (on, u, id) => as(on, u).addCues([{ memory_id: id, cues: ["harbor", "oars"] }], { fromApp: false }), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "review is turned on": [setting({ review_writes: true }), /"added":2/],
    } },
  "an app saves one that is here already": { request: /memory_write/, plain: /"merged":true.*"staged":false/, prepare: add,
    go: (on, u) => as(on, u, { maxMemories: 2 }).write("App", [{ ...boat, cues: ["harbor"] }], { fromApp: true }), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "review is turned on": [setting({ review_writes: true }), /"merged":false.*"staged":true/],
      "it is archived": [archived, /"merged":false.*"staged":false/],
      "it is deleted": [deleted, /"merged":false.*"staged":false/],
      "the owner rewords it": [(u, id) => brain(u).update(id, { summary: "Synthetic: the boat is at the pier" }), /"merged":false.*"staged":false/],
    } },
  "an app saves a new one": { request: /memory_write/, plain: /"merged":false.*"staged":false/,
    go: (on, u) => as(on, u, { maxMemories: 1 }).write("App", [boat], { fromApp: true }), changes: {
      "another app saves the same": [u => brain(u).write("Another app", [boat], { fromApp: true }), /"merged":true/],
      "the brain fills up": [u => brain(u).write("Another app", [oars], { fromApp: true }), /^refused: this brain holds at most 1/],
    } },
  "the owner edits one": { request: /memory_edit/, plain: /at the pier/, prepare: async u => seenNow(await add(u)),
    go: async (on, u, seen) => (await as(on, u).update(seen.id, { summary: "Synthetic: the boat is at the pier", cues: ["pier"], seen })).summary, changes: {
      "it is edited elsewhere": [(u, { id }) => brain(u).update(id, { body: "In the red shed." }), /^refused: .*changed/],
      "an app adds a cue": [(u, { id }) => elsewhere(["harbor"])(u, id), /^refused: .*changed/],
      "it is deleted": [(u, { id }) => deleted(u, id), /^refused: memory not found/],
    } },
  "the owner approves one that folds into another": { request: /memory_approve/, plain: /shed/, prepare: async u => {
    await add(u);
    await setting({ review_writes: true })(u);
    const [waiting] = await brain(u).write("App", [{ ...boat, body: "By the door.", cues: ["door"] }], { fromApp: true });
    const { data } = await admin().from("memories").select("id, version, status").eq("owner_id", u.id);
    return { id: waiting.id, seen: data!.sort((a, b) => Number(b.id === waiting.id) - Number(a.id === waiting.id)) };
  }, go: async (on, u, { id, seen }) => (await as(on, u).approve(id, { seen })).summary, changes: {
      "it is rejected": [(u, { id }) => brain(u).reject(id), /^refused: /],
      "the app adds to it": [u => brain(u).write("App", [{ ...boat, body: "By the window.", cues: ["window"] }], { fromApp: true }), /^refused: .*changed/],
      "the other one is archived": [async u => void psql(`update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where owner_id = '${u.id}' and status = 'active'`), /^refused: .*changed/],
    } },
  "a file gives a memory its missing cues": { request: /import_cues_add/, plain: /"imported":0,"merged":1/, prepare: u => add(u, { ...file(1).memories[0], cues: ["first tray"] }),
    go: (on, u) => as(on, u).importMemories(file(1)), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "the memory is archived": [archived, /"merged":1/, "only the change"],
      "the memory is deleted": [deleted, /"merged":1/, "only the change"],
      "another tab imports the same file": [u => brain(u).importMemories(file(1)), /"merged":1/],
      "an app adds one of its cues": [elsewhere(["shelf 0"]), /"merged":1/],
    } },
  "a file gives a memory its reminders": { request: /import_cues_add/, plain: /"merged":1/, prepare: u => add(u, { ...file(1).memories[0] }),
    go: (on, u) => as(on, u).importMemories(withReminder), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "the memory is archived": [archived, /"merged":1/, "only the change"],
      "the memory is deleted": [deleted, /"merged":1/, "only the change"],
      "another tab imports the same file": [u => brain(u).importMemories(withReminder), /"merged":1/],
    } },
  "a piece of a restore": { request: /import_chunk_write/, plain: /"state":"done"/, prepare: async u =>
      (await brain(u).startImportRun({ fingerprint: "b".repeat(64), pieces: 1, memory_pieces: 1, memories: 1 })).id,
    go: (on, u, run) => as(on, u).importPiece(run, 0, file(1)), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "another request takes the piece over": [sql(`insert into public.import_run_pieces (run_id, owner_id, piece, piece_hash, claim, claimed_at)
        select id, owner_id, 0, repeat('b', 64), gen_random_uuid(), now() from public.import_runs where id = $1
        on conflict (run_id, piece) do update set claim = excluded.claim, claimed_at = excluded.claimed_at`), /"state":"working"/],
    } },
  "an app accepts a friend's memory": { request: /share_accept/, plain: /"result":"accepted"/, prepare: async u => {
    const from = await signUp(), [mine, theirs] = [await withUsername(h, u), await withUsername(h, from)];
    await web(h, from, "/friends/requests", { body: { username: mine } });
    const req = (await web(h, u, "/friends")).body.incoming.find((r: any) => r.from.username === theirs);
    good(await web(h, u, `/friends/requests/${req.id}/accept`, { body: {} }));
    good(await web(h, from, "/shares", { body: { friend: mine, memory_id: await add(from) } }));
    return { share: (await web(h, u, "/shares")).body.incoming[0].id, theirs };
  }, go: (on, u, { share }) => new Shares(on, u.id, createEmbedder("hash"), new Social(on, u.id), as(on, u), { maxMemories: 1 }).accept(share, { actor: "App", fromApp: true }), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "review is turned on": [setting({ review_writes: true }), /"result":"staged"/],
      "the owner saves the same": [u => add(u), /^refused: /],
      "the brain fills up": [u => add(u, oars), /^refused: this brain holds at most 1/],
      "the friend is removed": [async (u, { theirs }) => good(await web(h, u, `/friends/${theirs}`, { method: "DELETE" })), /^refused: /],
      "the owner turns it down": [async (u, { share }) => good(await web(h, u, `/shares/${share}/decline`, { body: {} })), /^refused: /],
    } },
  "an app adds a cue beside one that is there": { request: /memory_cues/, plain: /"added":1,"already_present":1,"memories_updated":1/, prepare: add,
    go: (on, u, id) => as(on, u).addCues([{ memory_id: id, cues: ["boat shed", "harbor"] }], { fromApp: true }), changes: {
      "the owner takes that one out": [(u, id) => brain(u).update(id, { cues: ["pier"] }), /"added":2,"already_present":0,"memories_updated":1/],
      "the memory is archived": [archived, /^refused: .* is not an active memory/],
    } },
  ...Object.fromEntries((["sweep", "wake"] as const).map(how => [`a due reminder fires in a ${how}`, { request: /memory_cues|reminders_fire/, plain: /^\["Synthetic: the boat leaves on Monday"\]$/,
    prepare: u => add(u, monday), go: async (on, u) => shown(await (how === "wake" ? as(on, u).wake("App") : as(on, u).sweep("nothing in common", null))), changes: REMINDED } satisfies Changing])),
  "a sweep wakes a memory while a reminder fires": { request: /memory_cues|reminders_fire/, plain: /^\["Synthetic: the boat is in the shed"\]$/, prepare: async u => { await add(u, monday); return add(u); },
    go: async (on, u) => shownHits(await as(on, u).sweep("where is the boat shed", null)), changes: {
      "the owner rewords it": [(u, id) => brain(u).update(id, { summary: "Synthetic: the boat is at the pier" }), /^\["Synthetic: the boat is at the pier"\]$/],
      "it is archived": [archived, /^\[\]$/],
      "it is deleted": [deleted, /^\[\]$/],
    } },
  "vectors for recall are saved": { request: /brain_cue_large_set/, leaves: true, plain: /"saved":3,"remaining":false,"paid":3,"left":3/, prepare: forOpenAI, go: (on, u) => fill(on, u), changes: {
      "the owner says no to OpenAI": [saysNo, /"saved":0,"remaining":true,"paid":3,"left":0/],
      "the memory is archived": [archived, /"saved":3,"remaining":false,"paid":3,"left":3/],
      "the memory is deleted": [deleted, /"saved":0,"remaining":false,"paid":3,"left":0/],
      "the owner edits it": [(u, id) => brain(u).update(id, { cues: ["pier"] }), /"saved":1,"remaining":true,"paid":3,"left":1/],
    } },
  "cues are claimed for OpenAI": { request: /PATCH .*memory_cues/, leaves: true, plain: /"saved":3,"remaining":false,"paid":3,"left":3/, prepare: forOpenAI, go: (on, u) => fill(on, u), changes: {
      "the owner says no to OpenAI": [saysNo, /not agreed to OpenAI.*"paid":0,"left":0/],
      "the memory is archived": [archived, /"saved":0.*"paid":0,"left":0/],
      "the memory is deleted": [deleted, /"saved":0.*"paid":0,"left":0/],
      "another request claims them": [async u => void psql(`update public.memory_cues set large_claimed_at = now() where owner_id = '${u.id}'`), /"saved":0,"remaining":true,"paid":0,"left":0/],
    } },
  "a consolidation merges two": { request: /consolidate_merge/, plain: /"merged":\[\{.*"staged":false/, prepare: async u => {
    const ids = [await add(u), await add(u, { summary: "Synthetic: the boat has a blue cover", cues: ["cover"] })];
    return { ids, cycle_id: (await brain(u).sleep("App")).cycle_id };
  }, go: (on, u, { ids, cycle_id }) => as(on, u).consolidate("App", { cycle_id, merges: [{ ids, summary: "Synthetic: the boat is in the shed under a blue cover", cues: ["boat shed"] }], contradictions: [] } as any), changes: {
      "memory is paused": [setting({ paused: true }), PAUSED],
      "review is turned on": [setting({ review_writes: true }), /"merged":\[\{.*"staged":true/],
      "one of them is archived": [(u, { ids }) => archived(u, ids[0]), /"not_merged":\[/],
      "one of them is deleted": [(u, { ids }) => deleted(u, ids[0]), /"not_merged":\[/],
    } },
};
const withReminder = { memories: [{ ...file(1).memories[0], cues: [...file(1).memories[0].cues.map(cue_text => ({ kind: "semantic", cue_text })), { kind: "temporal", cue_text: "reminder", fires_after: "2030-01-01T09:00:00.000Z" }] }] };

/** The database as the server reaches it, with `act` done once just before the first try, or as the first or the second
 *  try fails. Only this account's request is counted, here and not in the database, so several can run at once. */
const SAVED = [...MEMORY, "memory_shares", "import_run_chunks"].filter(t => TABLES.includes(t));
function meanwhile(u: User, request: RegExp, when: 0 | 1 | 2, act: () => Promise<unknown>) {
  let n = 0;
  return { sent: () => n, db: createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false },
    global: { fetch: retryEmptiedIndexEntry(async (url, init) => {
      const write = init?.method !== "GET" && request.test(`${init?.method} ${new URL(String(url)).pathname}`);
      if (write && ++n === 1) await (when ? arm(u, 1_000_000) : act());
      const res = await fetch(url, init);
      if (write && when && n === when) { assert.equal(res.ok, false, "this try fails"); disarm(u); await act(); }
      return res;
    }) } }) };
}
for (const [name, p] of Object.entries(CHANGING)) test(`${name}: what changes meanwhile counts for every try`, { concurrency: 7 }, async t => {
  t.mock.method(console, "warn", () => {}); t.mock.method(console, "error", () => {});
  await Promise.all(Object.entries(p.changes).map(([change, [act, then, leaves]]) => t.test(change, async () => {
    // As it is when the change comes first, before the request is even made
    // (or, where the request would then be another one, when it is never made).
    const first = await signUp(), ready = await p.prepare?.(first);
    await act(first, ready);
    if (!leaves) await said(() => p.go(db, first, ready));
    for (const when of [0, 1, 2] as const) {
      const u = await signUp(), id = await p.prepare?.(u), m = meanwhile(u, p.request, when, () => act(u, id));
      const label = when ? `after try ${when}` : "before the first try";
      assert.match(await said(() => p.go(m.db, u, id)), then, label);
      assert.ok(m.sent() > when, `${label}: it was sent again`);
      if (!p.leaves) assert.deepEqual(everything(u, SAVED), everything(first, SAVED), label);
    }
    // And when it comes after the last try: the request went through as always, and then this.
    const [last, plain] = [await signUp(), await signUp()], [a, b] = [await p.prepare?.(last), await p.prepare?.(plain)];
    assert.match(await said(() => p.go(meanwhile(last, p.request, 2, async () => {}).db, last, a)), p.plain);
    await p.go(db, plain, b);
    assert.deepEqual(everything(last), everything(plain), "after the last try");
    await said(() => act(last, a)); await said(() => act(plain, b));
    assert.deepEqual(everything(last), everything(plain), "after the last try, and then the change");
  })));
});

test("who adds cues decides whether review stops them: an app's are refused, the owner's in the web app are saved", async t => {
  for (const who of ["app", "owner"]) {
    const u = await signUp(), id = await add(u), real = globalThis.fetch;
    // Review is turned on after the server looked and before the cues are saved.
    const f = t.mock.method(globalThis, "fetch", async (url: any, init?: RequestInit) => {
      if (String(url).endsWith("/rpc/memory_cues_add")) psql(`update public.brain_settings set review_writes = true where owner_id = '${u.id}'`);
      return real(url, init);
    });
    const go = who === "app" ? app(u, call => call("brain_memory_cues_commit", { updates: [{ memory_id: id, cues: ["harbor"] }] }))
      : web(h, u, `/memories/${id}/cues`, { body: { cues: ["harbor"] } }).then(good);
    if (who === "app") await assert.rejects(go, /review on, so apps can't add cues/); else assert.deepEqual(await go, { added: 1, already_present: 0, memories_updated: 1 });
    f.mock.restore();
    assert.equal(psql(`select count(*) from public.memory_cues where owner_id = '${u.id}' and cue_text = 'harbor'`), who === "app" ? "0" : "1");
  }
});

test("a change that is still being saved when the request arrives is waited for", { concurrency: 7 }, async t => {
  const pause = (u: User) => `update public.brain_settings set paused = true where owner_id = '${u.id}'`;
  const archive = (_u: User, id: string) => `update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where id = '${id}'`;
  const remove = (_u: User, id: string) => `delete from public.memories where id = '${id}'`;
  const cases: [path: string, change: string, act: (u: User, id: any) => string][] = [
    ["an app adds cues", "memory is paused", pause], ["an app adds cues", "the memory is archived", archive], ["an app adds cues", "the memory is deleted", remove],
    ["a file gives a memory its missing cues", "memory is paused", pause], ["a file gives a memory its missing cues", "the memory is archived", archive],
    ["a file gives a memory its missing cues", "the memory is deleted", remove],
    ["an app accepts a friend's memory", "memory is paused", pause],
    ["a due reminder fires in a sweep", "memory is paused", pause], ["a due reminder fires in a wake", "memory is paused", pause],
  ];
  await Promise.all(cases.map(([path, change, act]) => t.test(`${path}: ${change}`, async () => {
    const p = CHANGING[path], [alone, u] = [await signUp(), await signUp()], [a, id] = [await p.prepare?.(alone), await p.prepare?.(u)];
    psql(act(alone, a));
    // Someone else's change, made but not finished until the request has waited for it a while.
    const m = meanwhile(u, p.request, 0, async () => {
      const other = spawn("psql", [dbUrl, "-X", "-q", "-c", `begin; ${act(u, id)}; select pg_sleep(1) /* ${u.id} */; commit`]);
      other.on("error", e => { throw e; });
      while (psql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${u.id}%' and pid <> pg_backend_pid()`) === "0") await new Promise(r => setTimeout(r, 20));
    });
    assert.match(await said(() => p.go(m.db, u, id)), p.changes[change][1]);
    assert.deepEqual(everything(u, SAVED), everything(alone, SAVED));
  })));
});

test("a reminder whose memory is being changed as it fires isn't used up: the next message shows it as it is then", { concurrency: 7 }, async t => {
  const cases: [change: string, sql: string, next: RegExp][] = [
    ["the owner rewords it", "update public.memories set summary = 'Synthetic: the boat leaves on Tuesday' where id = $1", TUESDAY],
    ["the memory is archived", "update public.memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where id = $1", NONE],
    ["the memory is deleted", "delete from public.memories where id = $1", NONE],
    ["it is put off", "update public.memory_cues set fires_after = '2030-01-01' where memory_id = $1 and kind = 'temporal'", NONE],
    ["its time runs out", "update public.memory_cues set fires_until = '2026-01-02' where memory_id = $1 and kind = 'temporal'", NONE],
    ["it is cleared", "delete from public.memory_cues where memory_id = $1 and kind = 'temporal'", NONE],
    ["the change is given up", "update public.memories set summary = 'Synthetic: never saved' where id = $1", MONDAY],
  ];
  await Promise.all((["sweep", "wake"] as const).flatMap(how => cases.map(([change, q, next]) => t.test(`${change} (${how})`, async () => {
    const u = await signUp(), id = await add(u, monday), given = change === "the change is given up";
    const go = async () => how === "wake" ? shown(await brain(u).wake("App")) : shown(await brain(u).sweep("nothing in common", null));
    // Somebody else's change, held open until this message was answered.
    const other = spawn("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"]);
    const ended = new Promise((ok, no) => { other.on("close", ok); other.on("error", no); });
    const made = new Promise(ok => other.stdout.once("data", ok));
    other.stdin.write(`begin; ${q.replaceAll("$1", `'${id}'`)}; select 'made';\n`);
    await made;
    const answered = go().finally(() => other.stdin.end(`${given ? "rollback" : "commit"};\n`));
    const late = setTimeout(() => other.kill(), 20_000);
    assert.deepEqual(await answered, [], "not shown while it is being changed, and nobody waits for the change");
    clearTimeout(late);
    assert.equal(await ended, 0);
    assert.match(JSON.stringify(await go()), next);
    assert.deepEqual(await go(), [], "once");
  }))));
});

test("two apps at once: each due reminder is shown by exactly one of them, also when the first tries fail", async t => {
  t.mock.method(console, "warn", () => {});
  for (const fails of [0, 1]) for (let round = 0; round < 4; round++) {
    const u = await signUp();
    for (const n of [1, 2, 3]) await add(u, { summary: `Synthetic: boat ${n} leaves`, cues: [`departure ${n}`], remind_at: `2026-01-0${n}T09:00:00Z` });
    if (fails) arm(u, fails);
    const got = await Promise.all([brain(u).sweep("nothing in common", null), brain(u).wake("App"), brain(u).sweep("nothing in common", null)]);
    disarm(u);
    // One that was being spent by a try that then failed can be left for the next message.
    const all = [...got, await brain(u).sweep("nothing in common", null)].flatMap(shown);
    assert.deepEqual(all.sort(), [1, 2, 3].map(n => `Synthetic: boat ${n} leaves`));
  }
});

test("due reminders come soonest first, twenty at a time, and none is lost", async () => {
  const u = await signUp();
  good(await web(h, u, "/import", { body: { memories: Array.from({ length: 23 }, (_, i) => ({ summary: `Synthetic: boat ${i} leaves`,
    cues: [{ kind: "semantic", cue_text: `departure ${i}` }, { kind: "temporal", cue_text: "r", fires_after: `2026-01-${String(28 - i).padStart(2, "0")}T09:00:00.000Z` }] })) } }));
  const want = Array.from({ length: 23 }, (_, i) => `Synthetic: boat ${22 - i} leaves`);
  assert.deepEqual(shown(await brain(u).wake("App")), want.slice(0, 20));
  assert.deepEqual(shown(await brain(u).sweep("nothing in common", null)), want.slice(20));
});

test("a reminder whose answer is lost was used up: it is not shown again, and the app is told the sweep failed", async t => {
  t.mock.method(console, "warn", () => {});
  for (const fails of [0, 2]) {
    const u = await signUp();
    await add(u, monday);
    const lossy = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false },
      global: { fetch: retryEmptiedIndexEntry(async (url, init) => {
        const res = await fetch(url, init);
        if (res.ok && init?.method !== "GET" && /reminders_fire|\/memory_cues/.test(new URL(String(url)).pathname)) { await res.arrayBuffer(); throw new TypeError("fetch failed"); }
        return res;
      }) } });
    if (fails) arm(u, fails);
    await assert.rejects(as(lossy, u).sweep("nothing in common", null), /mark reminders fired: TypeError: fetch failed/);
    disarm(u);
    assert.deepEqual(shown(await brain(u).sweep("nothing in common", null)), []);
  }
});

test("a linked memory a sweep brings along is shown as it is once the reminder has fired", async t => {
  t.mock.method(console, "warn", () => {});
  for (const [change, act, want] of [
    ["reworded", (u: User, id: string) => brain(u).update(id, { summary: "Synthetic: the oars are in the barn" }), ["Synthetic: the oars are in the barn"]],
    ["archived", archived, []],
    ["the one that brought it is archived", (u: User, _id: string, boatId: string) => archived(u, boatId), []],
  ] as [string, (u: User, id: string, boatId: string) => Promise<unknown>, string[]][]) await t.test(change, async () => {
    const u = await signUp(), id = await add(u), other = await add(u, oars);
    await add(u, monday);
    good(await web(h, u, "/links", { body: { from: id, to: other, type: "related" } }));
    const m = meanwhile(u, /reminders_fire/, 1, () => act(u, other, id));
    const r = await as(m.db, u).sweep("where is the boat shed", null, new Date(), { includeLinked: true });
    assert.deepEqual(r.linked.map(n => n.summary), want);
    assert.deepEqual(shown(r), ["Synthetic: the boat leaves on Monday"]);
  });
});

/** An OpenAI stand-in that waits in its first request until it is told how that ends. */
class Slow extends Paid {
  sent = 0; private go!: () => void; readonly asked = new Promise<void>(r => { this.go = r; });
  end!: (how: "fails" | "answers") => void; private readonly ended = new Promise<string>(r => { this.end = r; });
  /** Whether it was asked before sending again, and the answer. */
  again: boolean | null = null;
  async embedMany(texts: string[], lane: unknown, o: { allowed?: () => unknown; reserve?: (n: number) => unknown; beforeRetry?: (start: number, n: number) => Promise<boolean> | boolean } = {}) {
    const vectors = await super.embedMany(texts, lane, o);
    this.go();
    if (await this.ended === "answers") return vectors;
    this.again = await o.beforeRetry!(0, texts.length);
    if (!this.again) throw new Error("not sent again");
    return super.embedMany(texts, lane, o);
  }
}
const claims = (u: User) => psql(`select count(*), count(distinct large_claimed_at) from public.memory_cues where owner_id = '${u.id}' and large_claimed_at is not null`);
/** How a second request comes to hold the cues while the first still waits for OpenAI. */
const TAKEN: Record<string, (u: User) => Promise<unknown>> = {
  "the first claim lapsed": async u => psql(`update public.memory_cues set large_claimed_at = large_claimed_at - interval '3 minutes' where owner_id = '${u.id}'`),
  "the owner said no and then yes again": async u => { await saysNo(u); await agreeToOpenAI(u.id); },
};
for (const [how, act] of Object.entries(TAKEN)) test(`${how}, and a newer request holds the cues: the older one leaves its claim alone`, async t => {
  // Each request comes from a server of its own, as fills in one server share one request.
  const server = async () => (await import(`../../src/brain.js?${randomUUID()}`)).Brain as typeof Brain;
  const work = async (u: User, paid: Paid) => new (await server())(db, u.id, createEmbedder("hash"), { ...opts, recall: { embedder: paid, floor: 0.4, top: 2, startsAt: 0 } })
    .fillLargeVectors(50).catch((e: Error) => e.message);
  const both = async () => {
    const u = await signUp(), old = new Slow(), newer = new Slow();
    await forOpenAI(u);
    const first = work(u, old);
    await old.asked; await act(u);
    const second = work(u, newer);
    await newer.asked;
    assert.equal(claims(u), "3|1", "the newer one holds all three");
    return { u, old, newer, first, second };
  };
  await t.test("it fails: it sends nothing again, and no third request can take the cues", async () => {
    const { u, old, newer, first, second } = await both();
    old.end("fails");
    assert.equal(await first, "not sent again");
    assert.equal(old.again, false);
    assert.equal(claims(u), "3|1", "still held");
    const third = new Paid();
    assert.deepEqual(await work(u, third), { saved: 0, remaining: true });
    newer.end("answers");
    assert.deepEqual(await second, { saved: 3, remaining: false });
    assert.deepEqual([old.texts, newer.texts, third.texts], [3, 3, 0], "paid for by the two that had asked, and by nobody else");
    assert.equal(claims(u), "0|0");
  });
  await t.test("it answers late: what was paid for is kept, once, and nobody asks again", async () => {
    const { u, old, newer, first, second } = await both();
    old.end("answers");
    assert.deepEqual(await first, { saved: 3, remaining: false });
    newer.end("fails");
    assert.equal(await second, "not sent again");
    const third = new Paid();
    assert.deepEqual(await work(u, third), { saved: 0, remaining: false });
    assert.deepEqual([old.texts, newer.texts, third.texts], [3, 3, 0]);
    assert.equal(psql(`select count(embedding_large) from public.memory_cues where owner_id = '${u.id}'`), "3");
  });
});
test("a request that fails lets go of its own claim, also when letting go meets the error, so the next one can start at once", async t => {
  t.mock.method(console, "warn", () => {});
  for (const fails of [0, 2]) {
    const u = await signUp(), old = new Slow(), next = new Paid();
    await forOpenAI(u);
    const first = fill(db, u, old);
    await old.asked;
    await archived(u, psql(`select id from public.memories where owner_id = '${u.id}'`));
    if (fails) arm(u, fails, HALF);
    old.end("fails");
    assert.match(JSON.stringify(await first), /not sent again/);
    disarm(u);
    assert.equal(claims(u), "0|0");
    psql(`update public.memories set status = 'active', archive_reason = null, archived_at = null where owner_id = '${u.id}'`);
    assert.deepEqual(await fill(db, u, next), { saved: 3, remaining: false, paid: 3, left: 3 });
  }
});

test("a batch of 20 saves sent while a cleanup runs is saved once each, and waits for its slowest save, not for all of them in turn", async t => {
  const warned = t.mock.method(console, "warn", () => {}).mock;
  const u = await signUp(), token = (await personalToken(h, u)).token;
  const send = async (from: number) => {
    const at = Date.now();
    const r = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "brain_write",
        arguments: { memories: [{ summary: `Synthetic: jar ${from + i} is on the shelf`, cues: [`jar ${from + i}`] }] } } }))) });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.equal(text.split('"isError":true').length - 1, 0, text);
    return Date.now() - at;
  };
  const plain = await send(0);
  arm(u, 0);
  psql(`update synthetic.emptied set until = clock_timestamp() + interval '300 ms' where owner_id = '${u.id}'`);
  const slowed = await send(100);
  assert.ok(warned.callCount() >= 10, `${warned.callCount()} tries met it`);
  t.diagnostic(`${plain} ms without it, ${slowed} ms with it`);
  assert.ok(slowed < plain + 3_000, `${slowed} ms`);
  const all = await rows(u);
  assert.equal(all.length, 40);
  assert.ok(all.every(m => m.evidence === 1 && m.cues === 2), JSON.stringify(all));
});

test("recall that meets it asks again too, and says so when it stays", async t => {
  t.mock.method(console, "warn", () => {});
  const u = await signUp();
  await add(u); await agreeToOpenAI(u.id);
  let bad = 0, asked = 0;
  const flaky = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false },
    global: { fetch: retryEmptiedIndexEntry(async (url, init) => {
      if (String(url).endsWith("/rpc/brain_match_cues_large") && ++asked <= bad) return Response.json({ code: "22000", details: null, hint: null, message: HALF }, { status: 400 });
      return fetch(url, init);
    }) } });
  const b = new Brain(flaky, u.id, createEmbedder("hash"), { ...opts, recall: { embedder: new Paid(), floor: 0.4, top: 2, startsAt: 0 } });
  bad = 2;
  assert.equal((await b.sweep("the boat shed", null)).hits.length, 1);
  assert.equal(asked, 3);
  assert.equal((await admin().from("memories").select("fire_count").eq("owner_id", u.id).single()).data!.fire_count, 1, "woken once");
  bad = 1_000; asked = 0;
  await assert.rejects(b.sweep("the boat shed", null), new RegExp(`match cues: ${HALF}`));
  assert.equal(asked, 3);
});
