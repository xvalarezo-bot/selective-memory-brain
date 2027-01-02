// Characterization test for split PR 7: the write path (write, its input
// checks, the write plan and distinct summaries) as on main 221a26c, so
// moving it out of src/brain.ts can show it changed nothing. Since then it
// also pins the Pause and Review recheck in the save (migration
// 20270112000000): the Review setting an app write was planned under goes to
// the save, and a retry reads the settings again before planning anew.
// A fake database answers each read from fixed rows and records every query
// and every rpc; a fake embedder records what it was asked to embed. For each case the
// fixture fixtures/brain-write.json keeps the queries, the rpc calls with
// their full write plan, the texts embedded, and the answer or the refusal.
//
// If a later PR changes a write on purpose, regenerate the fixture with
//   UPDATE_FIXTURES=1 npm test
// and review its diff in that PR. The refusals and the outcomes the save
// can answer are also written out below, so they show in the test itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Brain, BrainError, type MemoryInput } from "../../src/brain.js";
import { ChunkStored, ClaimLost } from "../../src/brain-restore.js";
import { ReviewCameOn } from "../../src/brain-write.js";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "brain-write.json");
const UPDATE = process.env.UPDATE_FIXTURES === "1";

const OWNER = "owner-1";
const M = (n: number) => `0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5${n}`;

type Op = [string, ...unknown[]];
interface Query { table: string; ops: Op[] }
interface World {
  settings?: { paused: boolean; review_writes: boolean } | null;
  /** Settings for each read in turn, in place of `settings`; the last repeats. */
  settingsSeq?: { paused: boolean; review_writes: boolean }[];
  /** Rows a memories read returns, by status and summary_norm. */
  memories?: { status: string; norm: string; id: string; body: string | null; owner_approved: boolean }[];
  /** Semantic cue norms each memory already has. */
  cues?: Record<string, string[]>;
  /** What each rpc call answers, in order; the last repeats. */
  rpc?: { data?: unknown; error?: { message: string } | null }[];
  /** Vectors to hand back short by one, to show the count check. */
  shortEmbed?: boolean;
  maxMemories?: number;
}

const arg = (q: Query, op: string, col: string) => q.ops.find(o => o[0] === op && o[1] === col)?.[2];

function rig(w: World) {
  const queries: Query[] = [];
  const rpcs: unknown[][] = [];
  const embeds: string[][] = [];
  let settingsReads = 0;
  const answer = (q: Query): unknown => {
    if (q.table === "brain_settings" && w.settingsSeq) return [{ ...w.settingsSeq[Math.min(settingsReads++, w.settingsSeq.length - 1)], onboarded: true }];
    if (q.table === "brain_settings") return w.settings === undefined ? [{ paused: false, onboarded: true, review_writes: false }] : w.settings ? [{ ...w.settings, onboarded: true }] : [];
    if (q.table === "memories") {
      const norm = arg(q, "eq", "summary_norm");
      const status = arg(q, "eq", "status");
      const statuses = (q.ops.find(o => o[0] === "in" && o[1] === "status")?.[2] as string[] | undefined) ?? [status];
      return (w.memories ?? []).filter(m => m.norm === norm && statuses.includes(m.status));
    }
    if (q.table === "memory_cues") return (w.cues?.[arg(q, "eq", "memory_id") as string] ?? []).map(cue_norm => ({ cue_norm }));
    throw new Error(`unexpected table ${q.table}`);
  };
  const db = {
    from(table: string) {
      const q: Query = { table, ops: [] };
      queries.push(q);
      const run = (single: boolean) => {
        const rows = answer(q) as unknown[];
        return Promise.resolve({ data: single ? rows[0] ?? null : rows, error: null });
      };
      const chain: any = new Proxy({}, {
        get(_t, name: string) {
          if (name === "then") return (ok: any, bad: any) => run(false).then(ok, bad);
          if (name === "maybeSingle" || name === "single") return () => run(true);
          return (...args: unknown[]) => { q.ops.push([name, ...args]); return chain; };
        },
      });
      return chain;
    },
    async rpc(name: string, args: unknown) {
      rpcs.push([name, args]);
      const list = w.rpc ?? [{ data: { outcome: "saved", results: [] } }];
      const a = list[Math.min(rpcs.length - 1, list.length - 1)];
      return { data: a.data ?? null, error: a.error ?? null };
    },
  };
  const embedder = {
    async embedMany(texts: string[]) {
      embeds.push(texts);
      const v = texts.map((t, i) => [i + 1, t.length]);
      return w.shortEmbed ? v.slice(1) : v;
    },
  };
  const brain = new Brain(db as any, OWNER, embedder as any, { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: w.maxMemories });
  return { brain, queries, rpcs, embeds };
}

/** Saved rows for n ops, as memory_write_batch answers them. */
const saved = (...rows: { id: string; merged?: boolean; superseded?: string[] }[]) =>
  ({ data: { outcome: "saved", results: rows.map(r => ({ merged: false, superseded: [], ...r })) } });

const tea: MemoryInput = { summary: "Likes green tea", cues: ["green tea", "sencha"] };

interface Case {
  name: string;
  world: World;
  inputs: MemoryInput[];
  opts?: Parameters<Brain["write"]>[2];
  actor?: string;
}

const chunk = { run: "run-1", piece: 2, chunk: 3, claim: "claim-1", map: (r: unknown[]) => r as any };

const CASES: Case[] = [
  { name: "a plain write of two memories, one with a reminder and every field", world: { rpc: [saved({ id: M(1) }, { id: M(2) })] }, inputs: [
    tea,
    { summary: "  Dentist   on the 9th ", body: "  Dr. Ruiz  ", type: "episodic", cues: ["dentist", "Dentist ", "teeth"], salience: 0.9, valence: -0.4,
      claim_kind: "TODO", remind_at: "2027-01-09T09:00:00Z", remind_until: "2027-01-09T18:00:00+00:00" },
  ] },
  { name: "a repeat of an active memory merges into it and adds only the new cues", world: {
    memories: [{ status: "active", norm: "likes green tea", id: M(5), body: null, owner_approved: true }],
    cues: { [M(5)]: ["likes green tea", "green tea"] }, rpc: [saved({ id: M(5), merged: true })] }, inputs: [tea] },
  { name: "the same summary twice in one write merges the second into the first", world: { rpc: [saved({ id: M(1) }, { id: M(1), merged: true })] },
    inputs: [tea, { summary: "likes  GREEN tea", cues: ["matcha", "green tea"] }] },
  { name: "with review on, an app's write is staged, and what it replaces waits", world: { settings: { paused: false, review_writes: true }, rpc: [saved({ id: M(1) })] },
    inputs: [{ ...tea, supersedes: [M(7), ` ${M(7)} `, M(8)] }], opts: { fromApp: true } },
  { name: "with review on, the owner's own write is active and approved, and what it replaces has no staged reason", world: { settings: { paused: false, review_writes: true }, rpc: [saved({ id: M(1), superseded: [M(7)] })] },
    inputs: [{ ...tea, supersedes: [M(7)] }] },
  { name: "a staged merge says MERGED when asked", world: { settings: { paused: false, review_writes: true }, rpc: [saved({ id: M(1) })] },
    inputs: [{ ...tea, supersedes: [M(7)] }], opts: { fromApp: true, stagedReason: "MERGED" } },
  { name: "with review off, an app's write is active but not owner-approved", world: { rpc: [saved({ id: M(1) })] }, inputs: [tea], opts: { fromApp: true } },
  { name: "the owner writing over an app memory they never approved is held beside it", world: {
    memories: [{ status: "active", norm: "likes green tea", id: M(6), body: "app text", owner_approved: false }], rpc: [saved({ id: M(1) })] }, inputs: [tea] },
  { name: "the owner saving the same summary twice over an unapproved app memory: both held beside it, the second merged into the first", world: {
    memories: [{ status: "active", norm: "likes green tea", id: M(6), body: "app text", owner_approved: false }],
    rpc: [saved({ id: M(1) }, { id: M(1), merged: true })] }, inputs: [tea, { summary: "Likes green tea", cues: ["oolong"] }] },
  { name: "a distinct save beside other text takes the next number", world: {
    memories: [{ status: "active", norm: "likes green tea", id: M(5), body: "other", owner_approved: true }], rpc: [saved({ id: M(1) })] },
    inputs: [{ ...tea, body: "mine" }], opts: { distinct: true } },
  { name: "a distinct save made again is handed back as it is, with no save", world: {
    memories: [{ status: "active", norm: "likes green tea", id: M(5), body: "mine", owner_approved: true }] },
    inputs: [{ ...tea, body: "mine" }], opts: { distinct: true } },
  { name: "two distinct saves with the same summary and other bodies in one write", world: { rpc: [saved({ id: M(1) }, { id: M(2) })] },
    inputs: [{ ...tea, body: "one" }, { ...tea, body: "two" }], opts: { distinct: true } },
  { name: "a distinct save beside (1) and (2) with other text takes (3)", world: {
    memories: [{ status: "active", norm: "likes green tea", id: M(5), body: "other", owner_approved: true },
      { status: "staged", norm: "likes green tea 2", id: M(6), body: "another", owner_approved: false }], rpc: [saved({ id: M(1) })] },
    inputs: [{ ...tea, body: "mine" }], opts: { distinct: true } },
  { name: "review switched on while the cues were embedded: the save says retry, and the write is planned again as staged", world: {
    settingsSeq: [{ paused: false, review_writes: false }, { paused: false, review_writes: true }],
    rpc: [{ data: { outcome: "retry" } }, saved({ id: M(1) })] }, inputs: [{ ...tea, supersedes: [M(7)] }], opts: { fromApp: true } },
  { name: "review switched off while the cues were embedded: the write is planned again as active", world: {
    settingsSeq: [{ paused: false, review_writes: true }, { paused: false, review_writes: false }],
    rpc: [{ data: { outcome: "retry" } }, saved({ id: M(1), superseded: [M(7)] })] }, inputs: [{ ...tea, supersedes: [M(7)] }], opts: { fromApp: true } },
  { name: "paused found when the settings are read again after a retry", world: {
    settingsSeq: [{ paused: false, review_writes: false }, { paused: true, review_writes: false }],
    rpc: [{ data: { outcome: "retry" } }] }, inputs: [tea], opts: { fromApp: true } },
  { name: "a close that needs its summary active is refused when Review came on while it embedded, with nothing saved", world: {
    settingsSeq: [{ paused: false, review_writes: false }, { paused: false, review_writes: true }],
    rpc: [{ data: { outcome: "retry" } }] }, inputs: [tea], opts: { fromApp: true, distinct: true, refuseIfStaged: true } },
  { name: "a close that needs its summary active is refused at once with Review on", world: { settings: { paused: false, review_writes: true } },
    inputs: [tea], opts: { fromApp: true, distinct: true, refuseIfStaged: true } },
  { name: "the owner's own close is never refused for Review", world: { settings: { paused: false, review_writes: true }, rpc: [saved({ id: M(1) })] },
    inputs: [tea], opts: { distinct: true, refuseIfStaged: true } },
  { name: "a merge saved active replaces nothing itself; its sources are left to the caller", world: { rpc: [saved({ id: M(1) })] },
    inputs: [{ ...tea, supersedes: [M(7), M(8)] }], opts: { fromApp: true, stagedReason: "MERGED", supersedesOnlyIfStaged: true } },
  { name: "a merge saved staged carries its sources for approval, as MERGED", world: { settings: { paused: false, review_writes: true }, rpc: [saved({ id: M(1) })] },
    inputs: [{ ...tea, supersedes: [M(7), M(8)] }], opts: { fromApp: true, stagedReason: "MERGED", supersedesOnlyIfStaged: true } },
  { name: "a merge planned active, saved staged when Review came on: the sources come back", world: {
    settingsSeq: [{ paused: false, review_writes: false }, { paused: false, review_writes: true }],
    rpc: [{ data: { outcome: "retry" } }, saved({ id: M(1) })] },
    inputs: [{ ...tea, supersedes: [M(7), M(8)] }], opts: { fromApp: true, stagedReason: "MERGED", supersedesOnlyIfStaged: true } },
  { name: "a merge planned staged, saved active when Review went off: the sources are dropped", world: {
    settingsSeq: [{ paused: false, review_writes: true }, { paused: false, review_writes: false }],
    rpc: [{ data: { outcome: "retry" } }, saved({ id: M(1) })] },
    inputs: [{ ...tea, supersedes: [M(7), M(8)] }], opts: { fromApp: true, stagedReason: "MERGED", supersedesOnlyIfStaged: true } },
  { name: "a restore chunk saves through import_chunk_write with its receipt map", world: { maxMemories: 10, rpc: [saved({ id: M(1) }, { id: M(1), merged: true })] },
    inputs: [tea, tea], opts: { chunk, ownerApproved: false }, actor: "import" },
  { name: "a retry from the save plans the write again", world: { rpc: [{ data: { outcome: "retry" } }, saved({ id: M(1) })] }, inputs: [tea] },
  { name: "the cap refuses the whole write", world: { maxMemories: 3, rpc: [{ data: { outcome: "full" } }] }, inputs: [tea] },
  { name: "paused between the check and the save", world: { rpc: [{ data: { outcome: "paused" } }] }, inputs: [tea] },
  { name: "three retries in a row give up", world: { rpc: [{ data: { outcome: "retry" } }] }, inputs: [tea] },
  { name: "a restore chunk while paused saves nothing", world: { rpc: [{ data: { outcome: "paused" } }] }, inputs: [tea], opts: { chunk, ownerApproved: false }, actor: "import" },
  { name: "a lost restore claim", world: { rpc: [{ data: { outcome: "lost" } }] }, inputs: [tea], opts: { chunk } },
  { name: "a chunk already stored", world: { rpc: [{ data: { outcome: "stored" } }] }, inputs: [tea], opts: { chunk } },
  { name: "an answer the server doesn't know", world: { rpc: [{ data: { outcome: "maybe" } }] }, inputs: [tea] },
  { name: "a database error from the save", world: { rpc: [{ error: { message: "boom" } }] }, inputs: [tea] },
  { name: "the embedder returning too few vectors saves nothing", world: { shortEmbed: true }, inputs: [tea] },
  { name: "a new account with no settings row has review on", world: { settings: null, rpc: [saved({ id: M(1) })] }, inputs: [tea], opts: { fromApp: true } },
];

const REFUSALS: [string, MemoryInput[], string][] = [
  ["no memories", [], "memories must hold at least one memory"],
  ["over 100", Array.from({ length: 101 }, () => tea), "write at most 100 memories per call"],
  ["no summary", [{ summary: "   ", cues: ["x"] }], "every memory needs a summary"],
  ["common words only", [{ summary: "the you and", cues: ["x"] }], `memory "the you and": the summary is always a cue too, and it is only common words; say what the memory is about`],
  ["long summary", [{ summary: "tea ".repeat(130), cues: ["x"] }], "summary is longer than 500 characters; put detail in body"],
  ["long body", [{ ...tea, body: "b".repeat(20001) }], "body is longer than 20000 characters"],
  ["unknown type", [{ ...tea, type: "dream" as any }], "unknown type dream"],
  ["no cues", [{ summary: "Likes green tea", cues: [] }], `memory "Likes green tea" needs at least one cue`],
  ["long cue", [{ summary: "Likes green tea", cues: ["c".repeat(201)] }], "each cue must be 200 characters or fewer"],
  ["bad time", [{ ...tea, remind_at: "next tuesday" }], "remind_at must be an ISO date-time such as 2027-01-31T09:00:00Z"],
  ["until without at", [{ ...tea, remind_until: "2027-01-09T09:00:00Z" }], "remind_until needs remind_at"],
  ["claim kind", [{ ...tea, claim_kind: "GUESS" as any }], "claim_kind must be one of FACT, INFERENCE, DECISION, SPECULATION, TODO, ERROR"],
  ["too many supersedes", [{ ...tea, supersedes: Array.from({ length: 21 }, (_, i) => `0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4${String(i).padStart(3, "0")}`) }], "a memory can supersede at most 20 others"],
  ["supersedes not ids", [{ ...tea, supersedes: ["abc"] }], "supersedes takes memory ids"],
];

async function run(c: Case) {
  const r = rig(c.world);
  let result: unknown;
  let error: unknown;
  try { result = await r.brain.write(c.actor ?? "Claude", c.inputs, c.opts); }
  catch (e) { error = { kind: e instanceof BrainError ? "BrainError" : (e as Error).constructor.name, message: (e as Error).message, status: (e as any).status ?? null }; }
  return JSON.parse(JSON.stringify({ name: c.name, queries: r.queries, rpcs: r.rpcs, embeds: r.embeds, ...(error ? { error } : { result }) }));
}

test("every write case reads, plans, embeds and answers exactly as the fixture records", async () => {
  const rows = [];
  for (const c of CASES) rows.push(await run(c));
  if (UPDATE) writeFileSync(FIXTURE, JSON.stringify(rows, null, 2) + "\n");
  const want = JSON.parse(readFileSync(FIXTURE, "utf8"));
  assert.equal(rows.length, want.length);
  rows.forEach((row, i) => assert.deepEqual(row, want[i], row.name));
});

test("every read of the write path is scoped to the account's owner id", async () => {
  for (const c of CASES) {
    const r = rig(c.world);
    await r.brain.write(c.actor ?? "Claude", c.inputs, c.opts).catch(() => {});
    for (const q of r.queries) assert.ok(q.ops.some(o => o[0] === "eq" && o[1] === "owner_id" && o[2] === OWNER), `${c.name}: ${q.table}`);
    for (const [, a] of r.rpcs) assert.equal((a as any).p_owner, OWNER, c.name);
  }
});

test("bad input is refused before anything is read but the settings, in today's words", async () => {
  for (const [what, inputs, message] of REFUSALS) {
    const r = rig({});
    await assert.rejects(r.brain.write("Claude", inputs), (e: Error) => e instanceof BrainError && e.message === message, what);
    assert.deepEqual(r.rpcs, [], what);
    assert.deepEqual(r.embeds, [], what);
    assert.ok(r.queries.every(q => q.table === "brain_settings"), what);
  }
});

test("what the save answers becomes the same refusal or error as today", async () => {
  const outcome = async (world: World, opts?: Case["opts"]) => {
    try { await rig(world).brain.write("Claude", [tea], opts); } catch (e) { return e; }
    assert.fail("expected a refusal");
  };
  const full = await outcome({ maxMemories: 3, rpc: [{ data: { outcome: "full" } }] }) as BrainError;
  assert.equal(full.status, 403);
  assert.equal(full.message, "this brain holds at most 3 active memories, so nothing in this write was saved; archive some first (ones that wait for review count too)");
  assert.equal((await outcome({ rpc: [{ data: { outcome: "paused" } }] }) as BrainError).status, 423);
  const busy = await outcome({ rpc: [{ data: { outcome: "retry" } }] }) as BrainError;
  assert.equal(busy.status, 409);
  assert.equal(busy.message, "other saves kept changing these memories, so nothing was saved; try again");
  assert.ok(await outcome({ rpc: [{ data: { outcome: "lost" } }] }, { chunk }) instanceof ClaimLost);
  assert.ok(await outcome({ rpc: [{ data: { outcome: "stored" } }] }, { chunk }) instanceof ChunkStored);
  assert.equal((await outcome({ rpc: [{ data: { outcome: "maybe" } }] }) as BrainError).status, 502);
  assert.equal((await outcome({ shortEmbed: true }) as BrainError).message, "embedding returned the wrong number of vectors");
});

test("a paused brain refuses before checking the input", async () => {
  const r = rig({ settings: { paused: true, review_writes: false } });
  await assert.rejects(r.brain.write("Claude", [{ summary: "", cues: [] }]), (e: BrainError) => e.status === 423);
});

test("the save gets the Review setting an app's write was planned under, and the owner's and restore's get none", async () => {
  const sent = async (world: World, opts?: Case["opts"]) => {
    const r = rig({ rpc: [saved({ id: M(1) })], ...world });
    await r.brain.write("Claude", [tea], opts);
    return r.rpcs[0] as [string, Record<string, unknown>];
  };
  const off = { paused: false, review_writes: false }, on = { paused: false, review_writes: true };
  assert.equal((await sent({ settings: off }, { fromApp: true }))[1].p_app_review, false);
  assert.equal((await sent({ settings: on }, { fromApp: true }))[1].p_app_review, true);
  assert.equal((await sent({ settings: on }))[1].p_app_review, null);
  assert.equal((await sent({ settings: off }, { ownerApproved: false }))[1].p_app_review, null);
  const [name, args] = await sent({ settings: on }, { chunk, fromApp: false });
  assert.equal(name, "import_chunk_write");
  assert.ok(!("p_app_review" in args), "import_chunk_write takes no p_app_review");
});

test("a write that Review was switched on for while it embedded is saved staged and replaces nothing yet", async () => {
  const r = rig({ settingsSeq: [{ paused: false, review_writes: false }, { paused: false, review_writes: true }],
    rpc: [{ data: { outcome: "retry" } }, saved({ id: M(1) })] });
  const [m] = await r.brain.write("Claude", [{ ...tea, supersedes: [M(7)] }], { fromApp: true });
  assert.equal(m.staged, true);
  assert.deepEqual(m.superseded, []);
  const second = (r.rpcs[1][1] as any).p_ops[0];
  assert.equal(second.status, "staged");
  assert.equal(second.staging, true);
  assert.equal(second.staged_reason, "SUPERSEDED");
  assert.equal((r.rpcs[1][1] as any).p_app_review, true);
});

test("a distinct save numbers past (2)", async () => {
  const r = rig({ memories: [
    { status: "active", norm: "likes green tea", id: M(5), body: "other", owner_approved: true },
    { status: "staged", norm: "likes green tea 2", id: M(6), body: "another", owner_approved: false },
    { status: "active", norm: "likes green tea 3", id: M(8), body: "a third", owner_approved: true },
  ], rpc: [saved({ id: M(1) })] });
  const [m] = await r.brain.write("Claude", [{ ...tea, body: "mine" }], { distinct: true });
  assert.equal(m.summary, "Likes green tea (4)");
});

test("a write that must stay active is refused with ReviewCameOn, before any save, when an app's write would be staged", async () => {
  const on = rig({ settings: { paused: false, review_writes: true } });
  await assert.rejects(on.brain.write("Claude", [tea], { fromApp: true, refuseIfStaged: true }), (e: unknown) => e instanceof ReviewCameOn && (e as BrainError).status === 409);
  assert.deepEqual(on.rpcs, []);
  assert.deepEqual(on.embeds, []);
  const midway = rig({ settingsSeq: [{ paused: false, review_writes: false }, { paused: false, review_writes: true }], rpc: [{ data: { outcome: "retry" } }] });
  await assert.rejects(midway.brain.write("Claude", [tea], { fromApp: true, refuseIfStaged: true }), (e: unknown) => e instanceof ReviewCameOn);
  assert.equal(midway.rpcs.length, 1, "only the save that answered retry, which saved nothing");
});

test("a merge's sources go with it only when it is saved staged, whichever way Review went while it saved", async () => {
  const sources = [M(7), M(8)];
  const opts = { fromApp: true, stagedReason: "MERGED" as const, supersedesOnlyIfStaged: true };
  const plans = async (settingsSeq: World["settingsSeq"]) => {
    const r = rig({ settingsSeq, rpc: [{ data: { outcome: "retry" } }, saved({ id: M(1) })] });
    await r.brain.write("Claude", [{ ...tea, supersedes: sources }], opts);
    return r.rpcs.map(([, a]) => { const op = (a as any).p_ops[0]; return [op.status, op.supersedes, op.staged_reason]; });
  };
  assert.deepEqual(await plans([{ paused: false, review_writes: false }, { paused: false, review_writes: true }]),
    [["active", [], null], ["staged", sources, "MERGED"]]);
  assert.deepEqual(await plans([{ paused: false, review_writes: true }, { paused: false, review_writes: false }]),
    [["staged", sources, "MERGED"], ["active", [], null]]);
});
