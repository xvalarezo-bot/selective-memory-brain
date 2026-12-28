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
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { admin, agreeToOpenAI, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";
import { createClient } from "@supabase/supabase-js";
import { Brain } from "../../src/brain.js";
import { connect, retryEmptiedIndexEntry } from "../../src/db.js";
import { RECALL_DIM, createEmbedder, type RecallEmbedder } from "../../src/embeddings.js";
import { parseImport, runImport } from "../../src/migration.js";
import { OPENAI_CONSENT_VERSION, clearOpenAIVectors, recordNo } from "../../src/openai-consent.js";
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
  async embedMany(texts: string[], _lane: unknown, o: { reserve?: (n: number) => unknown } = {}) {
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

const setting = (u: User, patch: Record<string, boolean>) => async () => assert.ifError((await admin().from("brain_settings").update(patch).eq("owner_id", u.id)).error);
test("what the owner changed between two tries counts for the second", async t => {
  t.mock.method(console, "warn", () => {});
  /** The account's database: its first save fails once, and `act` is done before that answer comes back. */
  const between = (u: User, act: () => Promise<unknown>) => {
    arm(u, 1_000);
    let acted = false;
    return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false },
      global: { fetch: retryEmptiedIndexEntry(async (url, init) => {
        const res = await fetch(url, init);
        if (!res.ok && !acted) { acted = true; disarm(u); await act(); }
        return res;
      }) } });
  };
  const save = (u: User, act: () => Promise<unknown>) => new Brain(between(u, act), u.id, createEmbedder("hash"), opts).write("App", [boat], { fromApp: true });
  await t.test("memory was paused: nothing is saved", async () => {
    const u = await signUp();
    await assert.rejects(save(u, setting(u, { paused: true })), /memory is paused/);
    assert.deepEqual(await rows(u), []);
  });
  await t.test("review was turned on: what the app saves waits there", async () => {
    const u = await signUp();
    assert.equal((await save(u, setting(u, { review_writes: true })))[0].staged, true);
    assert.deepEqual(await rows(u), [{ ...ONCE[0], status: "staged" }]);
  });
  await t.test("another app saved the same: they become one", async () => {
    const u = await signUp();
    assert.equal((await save(u, () => brain(u).write("Another app", [boat], { fromApp: true })))[0].merged, true);
    assert.deepEqual(await rows(u), [{ ...ONCE[0], evidence: 2 }]);
  });
  await t.test("the owner said no to OpenAI: no vector is saved", async () => {
    const u = await signUp();
    await add(u); await agreeToOpenAI(u.id);
    const cue = (await admin().from("memory_cues").select("id, cue_text").eq("owner_id", u.id).limit(1).single()).data!;
    const { data, error } = await between(u, () => recordNo(admin(), u.id, { id: randomUUID(), source: "settings", lang: "en" }))
      .rpc("brain_cue_large_set", { p_owner: u.id, p_version: OPENAI_CONSENT_VERSION, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: `[1${",0".repeat(RECALL_DIM - 1)}]` }] });
    assert.deepEqual([data, error], [0, null]);
    assert.equal(psql(`select count(*) from public.memory_cues where owner_id = '${u.id}' and embedding_large is not null`), "0");
  });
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
