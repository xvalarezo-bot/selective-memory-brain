// Characterization test for split PR 3: the shared brain helpers (BrainError,
// the paused refusal, pageAll, isUuid, cue cleaning) as on main f43beb1, so
// moving them out of src/brain.ts can show they are unchanged. It reaches the
// private ones through Brain.write, with a fake database that answers only
// the settings read: anything past the input checks hits a sentinel.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain, BrainError, PAGE_SIZE, isUuid, pageAll } from "../../src/brain.js";

const SENTINEL = "reached the database past the input checks";

function brainWith(settings: { paused: boolean; review_writes?: boolean }) {
  const chain = {
    select: () => chain, eq: () => chain,
    maybeSingle: async () => ({ data: { paused: settings.paused, onboarded: true, review_writes: !!settings.review_writes }, error: null }),
  };
  const db = {
    from: (table: string) => { if (table === "brain_settings") return chain; throw new Error(SENTINEL); },
    rpc: () => { throw new Error(SENTINEL); },
  };
  return new Brain(db as any, "owner-1", { embedMany: async () => { throw new Error(SENTINEL); } } as any, { semanticThreshold: 0.45, sweepLimit: 5 });
}

async function refusal(p: Promise<unknown>) {
  try { await p; } catch (e) { return e as Error; }
  assert.fail("expected a refusal");
}

test("a write while memory is paused is refused with 423 and today's words", async () => {
  const e = await refusal(brainWith({ paused: true }).write("Claude", [{ summary: "Likes green tea", cues: ["green tea"] }]));
  assert.ok(e instanceof BrainError);
  assert.equal((e as BrainError).status, 423);
  assert.equal(e.message, "memory is paused by its owner, so nothing was saved. They can resume it in the web app.");
});

test("cues are cleaned before anything is saved: one line, no repeats, at most 12, no common-words-only cue", async () => {
  const brain = brainWith({ paused: false });
  const write = (cues: string[]) => refusal(brain.write("Claude", [{ summary: "Likes green tea", cues }]));
  const thirteen = Array.from({ length: 13 }, (_, i) => `distinct cue ${i}`);
  const tooMany = await write(thirteen);
  assert.equal((tooMany as BrainError).status, 400);
  assert.equal(tooMany.message, "at most 12 cues per memory");
  // A repeat, in another case or with extra space, counts once: 12 left, so the write goes on.
  const withRepeat = [...thirteen.slice(0, 12), "  DISTINCT cue 0 "];
  assert.equal((await write(withRepeat)).message, SENTINEL);
  // Blank cues are dropped; nothing left is refused.
  assert.equal((await write(["", "   "])).message, `memory "Likes green tea" needs at least one cue`);
  const common = await write(["the you"]);
  assert.ok(common instanceof BrainError);
  assert.equal((common as BrainError).status, 400);
  // A cue with a newline in it is taken as one line, not refused.
  assert.equal((await write(["green\ntea"])).message, SENTINEL);
});

test("BrainError defaults to 400 and keeps its name", () => {
  const e = new BrainError("nope");
  assert.equal(e.status, 400);
  assert.equal(e.name, "BrainError");
  assert.ok(e instanceof Error);
});

test("isUuid takes any-case UUIDs and nothing else", () => {
  assert.equal(isUuid("0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5b"), true);
  assert.equal(isUuid("0E6F8A1C-2B3D-4E5F-8A9B-0C1D2E3F4A5B"), true);
  for (const v of ["", "0e6f8a1c2b3d4e5f8a9b0c1d2e3f4a5b", "0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5", "0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5bb",
    " 0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5b", "0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5g"])
    assert.equal(isUuid(v), false, JSON.stringify(v));
});

test("pageAll stops at the first short page and names its context when a page fails", async () => {
  assert.equal(PAGE_SIZE, 1000);
  const calls: number[] = [];
  const rows = await pageAll(async (from) => { calls.push(from); return { data: from === 0 ? Array(PAGE_SIZE).fill(1) : [2], error: null }; }, "read x");
  assert.equal(rows.length, PAGE_SIZE + 1);
  assert.deepEqual(calls, [0, PAGE_SIZE]);
  assert.deepEqual(await pageAll(async () => ({ data: null, error: null }), "read y"), []);
  await assert.rejects(pageAll(async () => ({ data: null, error: { message: "boom" } }), "read z"), { message: "read z: boom" });
});

/** A table of `total` numbered rows, read in pages as PostgREST serves them:
 *  rows from..to inclusive. */
const table = (total: number) => {
  const ranges: [number, number][] = [];
  const page = async (from: number, to: number) => {
    ranges.push([from, to]);
    return { data: Array.from({ length: Math.max(0, Math.min(to, total - 1) - from + 1) }, (_, i) => from + i), error: null };
  };
  return { page, ranges };
};

test("pageAll returns every row exactly once, in order, across pages", async () => {
  for (const total of [0, 1, PAGE_SIZE - 1, PAGE_SIZE, PAGE_SIZE + 1, 2 * PAGE_SIZE, 2 * PAGE_SIZE + 7]) {
    const t = table(total);
    const rows = await pageAll(t.page, "read t");
    assert.deepEqual(rows, Array.from({ length: total }, (_, i) => i), `total ${total}`);
    // Each page asks for the next PAGE_SIZE rows, with no gap and no overlap.
    assert.deepEqual(t.ranges, Array.from({ length: Math.floor(total / PAGE_SIZE) + 1 }, (_, i) => [i * PAGE_SIZE, (i + 1) * PAGE_SIZE - 1]), `total ${total}`);
  }
});

test("a failure on a later page fails the whole read, with no partial rows", async () => {
  for (const failAt of [1, 2]) {
    const pages: number[] = [];
    const read = pageAll(async (from) => {
      const n = from / PAGE_SIZE;
      pages.push(n);
      if (n === failAt) return { data: [99], error: { message: `page ${n} down` } };
      return { data: Array(PAGE_SIZE).fill(n), error: null };
    }, "read memories");
    await assert.rejects(read, { message: `read memories: page ${failAt} down` });
    assert.deepEqual(pages, Array.from({ length: failAt + 1 }, (_, i) => i));
  }
});
