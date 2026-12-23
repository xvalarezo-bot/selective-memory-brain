// Characterization test for split PR 5: the read-only reports (status,
// timeline, deep, cue audit) as on main 8e268d4, so moving them out of
// src/brain.ts can show they are unchanged. A fake database answers each
// query from fixed rows and records every filter, so the test also checks
// that every query the reports make is scoped to the account's owner id.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain } from "../../src/brain.js";

const OWNER = "owner-1";
const M = (n: number) => `0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5${n}`;

type Op = [string, ...unknown[]];
interface Query { table: string; ops: Op[] }
type Answer = { data?: unknown; count?: number | null; error?: null };

/** A PostgREST-shaped fake: each from() records its chain; awaiting it (or
 *  maybeSingle/single) asks `answer` for the rows. */
function fakeDb(answer: (q: Query) => Answer) {
  const log: Query[] = [];
  const db = {
    from(table: string) {
      const q: Query = { table, ops: [] };
      log.push(q);
      const run = (single: boolean) => {
        const a = answer(q);
        const data = single && Array.isArray(a.data) ? a.data[0] ?? null : a.data ?? (single ? null : []);
        return Promise.resolve({ data, count: a.count ?? null, error: a.error ?? null });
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
    rpc() { throw new Error("reports never call an rpc"); },
  };
  return { db, log };
}

const has = (q: Query, op: string, ...args: unknown[]) => q.ops.some(o => o[0] === op && args.every((a, i) => o[i + 1] === a));
const pageOf = (q: Query, rows: unknown[]) => {
  const r = q.ops.find(o => o[0] === "range") as [string, number, number] | undefined;
  return r ? rows.slice(r[1], r[2] + 1) : rows;
};
const brainOn = (db: unknown) => new Brain(db as any, OWNER, {} as any, { semanticThreshold: 0.45, sweepLimit: 5 });

function assertOwnerScoped(log: Query[]) {
  assert.ok(log.length > 0);
  for (const q of log) assert.ok(has(q, "eq", "owner_id", OWNER), `query on ${q.table} is not scoped to the owner: ${JSON.stringify(q.ops)}`);
}

const memories = [{ id: M(1), summary: "Likes green tea", type: "semantic" }, { id: M(2), summary: "Moved to Newark", type: "episodic" }, { id: M(3), summary: "Prefers aisle seats", type: "procedural" }];
const cueRows = [{ memory_id: M(1) }, { memory_id: M(1) }, { memory_id: M(2) }];

test("cueAudit counts hand-picked cues per active memory and lists the weakest", async () => {
  const { db, log } = fakeDb(q => {
    if (q.table === "memories" && has(q, "eq", "status", "active")) return { data: pageOf(q, memories) };
    if (q.table === "memory_cues" && has(q, "eq", "kind", "semantic") && has(q, "eq", "auto", false)) return { data: pageOf(q, cueRows) };
    throw new Error(`unexpected query ${q.table} ${JSON.stringify(q.ops)}`);
  });
  const a = await brainOn(db).cueAudit();
  assert.deepEqual(a, {
    active: 3,
    histogram: { "0": 1, "1": 1, "2": 1, "3": 0, "4": 0, "5+": 0 },
    without_cues: [memories[2]], without_cues_total: 1,
    weak_cues: [memories[1]], weak_cues_total: 1,
  });
  assert.deepEqual((await brainOn(db).cueAudit(0)).without_cues, []);
  assertOwnerScoped(log);
});

test("timeline lists active memories in the window, oldest first, with the full count", async () => {
  const rows = [1, 2, 3].map(n => ({ id: M(n), created_at: `2026-12-0${n}T00:00:00.000Z`, type: "semantic", summary: `s${n}` }));
  const { db, log } = fakeDb(q => ({ data: rows, count: 7 }));
  const t = await brainOn(db).timeline(new Date("2026-12-10T00:00:00.000Z"), 3, 2);
  assert.deepEqual(t, { rows: rows.slice(0, 2), more: true, total: 7 });
  const q = log[0];
  assert.ok(has(q, "eq", "status", "active"));
  assert.ok(has(q, "gte", "created_at", "2026-12-07T00:00:00.000Z"));
  assert.ok(has(q, "lte", "created_at", "2026-12-13T00:00:00.000Z"));
  assert.ok(has(q, "limit", 3));
  // Oldest first, with the id breaking ties between memories saved in the
  // same instant, so pages never repeat or skip one.
  assert.deepEqual(q.ops.filter(o => o[0] === "order"),
    [["order", "created_at", { ascending: true }], ["order", "id", { ascending: true }]]);
  assertOwnerScoped(log);
});

test("deep gives one memory with its first version, what replaced it and what it replaced", async () => {
  const row = {
    id: M(1), actor: "Claude", owner_approved: false, type: "semantic", summary: "Likes green tea", body: "Sencha", salience: 0.5, strength: 0.8,
    fire_count: 3, status: "archived", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-02T00:00:00Z", last_fired_at: null,
    valence: 0, claim_kind: "FACT", evidence_count: 2, archive_reason: "SUPERSEDED", archived_at: "2026-12-03T00:00:00Z", superseded_by: M(2),
    staged_supersedes: [], staged_reason: null,
    memory_cues: [{ id: "c1", kind: "semantic", cue_text: "green tea", auto: false, fires_after: null, fires_until: null, fired_at: null },
      { id: "c2", kind: "semantic", cue_text: "auto cue", auto: true, fires_after: null, fires_until: null, fired_at: null },
      { id: "c3", kind: "temporal", cue_text: "reminder", auto: false, fires_after: "2027-01-01T00:00:00Z", fires_until: null, fired_at: null }],
  };
  const { db, log } = fakeDb(q => {
    if (has(q, "eq", "id", M(1)) && q.ops.some(o => o[0] === "select" && String(o[1]).includes("memory_cues"))) return { data: [row] };
    if (has(q, "eq", "id", M(1))) return { data: [{ origin_body: "Green tea" }] };
    if (has(q, "eq", "id", M(2))) return { data: [{ id: M(2), summary: "Likes oolong" }] };
    if (has(q, "eq", "superseded_by", M(1))) return { data: [{ id: M(3), summary: "Drinks tea", archive_reason: "MERGED" }] };
    return { data: [] };
  });
  const b = brainOn(db);
  assert.deepEqual(await b.deep(M(1)), {
    id: M(1), summary: "Likes green tea", type: "semantic", status: "archived", actor: "Claude", body: "Sencha", origin_body: "Green tea",
    strength: 0.8, salience: 0.5, valence: 0, fire_count: 3, evidence_count: 2, claim_kind: "FACT", archive_reason: "SUPERSEDED",
    archived_at: "2026-12-03T00:00:00Z", created_at: "2026-12-01T00:00:00Z", last_fired_at: null,
    cues: ["green tea"],
    superseded_by: { id: M(2), summary: "Likes oolong" },
    replaces: [{ id: M(3), summary: "Drinks tea", reason: "MERGED" }],
  });
  assert.equal(await b.deep("not-a-uuid"), null);
  assert.equal(await b.deep(M(9)), null);
  assertOwnerScoped(log);
});

test("status while paused is the empty report, and says so", async () => {
  const { db, log } = fakeDb(q => {
    if (q.table === "brain_settings") return { data: [{ paused: true, onboarded: true, review_writes: true }] };
    throw new Error(`a paused status reads nothing else: ${q.table}`);
  });
  const s = await brainOn(db).status(new Date("2026-12-23T00:00:00.000Z"));
  assert.equal(s.paused, true);
  assert.equal(s.review_writes, true);
  assert.deepEqual(s.memories, { active: 0, archived: 0, staged: 0, archived_by_reason: {} });
  assert.deepEqual(s.strength, { strong: 0, steady: 0, fading: 0 });
  assert.equal(s.decay.last_decay_at, null);
  assertOwnerScoped(log);
});

test("status adds up strengths, archive reasons, sleep, reminders, review and dreams", async () => {
  const now = new Date("2026-12-23T00:00:00.000Z");
  const { db, log } = fakeDb(q => {
    const sel = String(q.ops.find(o => o[0] === "select")?.[1] ?? "");
    if (q.table === "brain_settings") return { data: [{ paused: false, onboarded: true, review_writes: false }] };
    if (q.table === "memories" && sel === "strength") return { data: pageOf(q, [{ strength: 0.9 }, { strength: 0.7 }, { strength: 0.5 }, { strength: 0.1 }]) };
    if (q.table === "memories" && sel === "archive_reason") return { data: pageOf(q, [{ archive_reason: null }, { archive_reason: "MERGED" }, { archive_reason: "MERGED" }]) };
    if (q.table === "memories" && has(q, "eq", "status", "staged")) return { count: 2 };
    if (q.table === "memories") return { data: pageOf(q, memories) };
    if (q.table === "memory_cues" && has(q, "eq", "kind", "temporal")) return { count: 4 };
    if (q.table === "memory_cues") return { data: pageOf(q, cueRows) };
    if (q.table === "brain_maintenance") return { data: [{ last_decay_at: "2026-12-22T00:00:00.000Z" }] };
    if (q.table === "sleep_cycles" && sel.startsWith("id, actor")) return { data: [{ id: "cy1", actor: "Claude", started_at: "2026-12-22T00:00:00Z", weeks_elapsed: "1", decayed: 5, consolidation: "done", consolidated_at: "2026-12-22T01:00:00Z", merged: 1, refuted: 0 }] };
    if (q.table === "sleep_cycles") return { count: 1 };
    if (q.table === "brain_sessions") return { data: [{ started_at: "2026-12-22T12:00:00Z", actor: "ChatGPT" }] };
    if (q.table === "dream_proposals") return { count: 3 };
    throw new Error(`unexpected query ${q.table} ${JSON.stringify(q.ops)}`);
  });
  const s = await brainOn(db).status(now);
  assert.deepEqual({ ...s, decay: undefined }, {
    now: now.toISOString(),
    memories: { active: 4, archived: 3, staged: 2, archived_by_reason: { FORGOTTEN: 1, MERGED: 2 } },
    strength: { strong: 2, steady: 1, fading: 1 },
    decay: undefined,
    sleep: {
      last_cycle_at: "2026-12-22T00:00:00Z", pending_consolidation: 1,
      last_cycle: { id: "cy1", actor: "Claude", started_at: "2026-12-22T00:00:00Z", weeks_elapsed: 1, decayed: 5, consolidation: "done", consolidated_at: "2026-12-22T01:00:00Z", merged: 1, refuted: 0 },
    },
    cues: { without_cues: 1, weak_cues: 1, histogram: { "0": 1, "1": 1, "2": 1, "3": 0, "4": 0, "5+": 0 } },
    review_writes: false,
    reminders_waiting: 4,
    dreams_pending: 3,
    last_session: { at: "2026-12-22T12:00:00Z", actor: "ChatGPT" },
    paused: false,
  });
  assert.deepEqual([s.decay.level, s.decay.last_decay_at, s.decay.hours_since], ["OK", "2026-12-22T00:00:00.000Z", 24]);
  // Reminders waiting: unfired, window not past, on an active memory.
  const r = log.find(q => q.table === "memory_cues" && has(q, "eq", "kind", "temporal"))!;
  assert.ok(has(r, "is", "fired_at", null) && has(r, "eq", "memories.status", "active"));
  assert.ok(has(r, "or", `fires_until.is.null,fires_until.gte.${now.toISOString()}`));
  assertOwnerScoped(log);
});
