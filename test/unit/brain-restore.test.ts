// Characterization test for split PR 4: how import, restore in pieces and
// export check what they are sent, as on main 41ccd00, so moving them out of
// src/brain.ts can show they are unchanged. Every refusal here happens before
// anything is saved; the fake database answers only the reads those checks
// need, and anything further hits a sentinel. Saving itself is covered by the
// end-to-end restore tests and the restore drill.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain, BrainError, RESTORE_PIECE_BYTES, RESTORE_PIECE_CUES, RESTORE_PIECE_LINKS, RESTORE_PIECE_MEMORIES } from "../../src/brain.js";

const SENTINEL = "reached the database past the input checks";
const RUN = "0e6f8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5b";

function brain(opts: { maxMemories?: number } = {}) {
  const run = { memory_pieces: 1, pieces_total: 2 };
  const chain: any = {
    select: () => chain, eq: () => chain,
    delete: () => { throw new Error(SENTINEL); },
    maybeSingle: async () => ({ data: chain.table === "import_runs" ? run : { paused: false, onboarded: true, review_writes: false }, error: null }),
  };
  const db = {
    from: (table: string) => {
      if (table === "import_runs" || table === "brain_settings") { chain.table = table; return chain; }
      throw new Error(SENTINEL);
    },
    rpc: () => { throw new Error(SENTINEL); },
  };
  return new Brain(db as any, "owner-1", { embedMany: async () => { throw new Error(SENTINEL); } } as any,
    { semanticThreshold: 0.45, sweepLimit: 5, ...opts });
}

/** The check passed and the call went on to save (or read past the checks). */
const wentOn = (e: Error) => e.message.includes(SENTINEL);

async function refusal(p: Promise<unknown>) {
  try { await p; } catch (e) { return e as BrainError; }
  assert.fail("expected a refusal");
}
const memory = (over: Record<string, unknown> = {}) => ({ summary: "Likes green tea", cues: ["green tea"], ...over });

test("an import is refused before anything is saved when the file is empty or too big", async () => {
  const b = brain();
  for (const data of [[], {}, { memories: [] }, null, "x"])
    assert.equal((await refusal(b.importMemories(data))).message, "the file holds no memories");
  const tooMany = Array.from({ length: 10_001 }, (_, i) => memory({ summary: `memory number ${i}` }));
  const e = await refusal(b.importMemories(tooMany));
  assert.equal(e.message, "import at most 10000 memories at a time");
  // Archived memories in an export don't count against the limit, up to ten times it.
  const archived = Array.from({ length: 100_001 }, () => ({ status: "archived" }));
  assert.equal((await refusal(b.importMemories(archived))).message, "import at most 10000 memories at a time");
  // A bigger plan raises the limit.
  assert.ok(wentOn(await refusal(brain({ maxMemories: 20_000 }).importMemories(tooMany))));
});

test("each memory in a file is checked in full before anything is saved", async () => {
  const b = brain();
  const label = `memory "Likes green tea" in the file: `;
  const check = async (m: Record<string, unknown>) => {
    const e = await refusal(b.importMemories([memory(), memory(m)]));
    return wentOn(e) ? SENTINEL : e.message;
  };
  assert.equal(await check({ summary: "the you" }), `memory "the you" in the file: the summary is only common words, and the summary is always a cue too`);
  assert.equal(await check({ cues: Array.from({ length: 501 }, (_, i) => `cue number ${i}`) }), `${label}it has 501 cues; import at most 500 per memory`);
  assert.equal(await check({ cues: ["x".repeat(201)] }), `${label}each cue must be 200 characters or fewer`);
  assert.equal(await check({ body: "y".repeat(20_001) }), `${label}the body is longer than 20000 characters`);
  const reminders = Array.from({ length: 1001 }, () => ({ kind: "temporal", cue_text: "r", fires_after: "2027-01-01T00:00:00Z" }));
  assert.equal(await check({ cues: undefined, memory_cues: [{ kind: "semantic", cue_text: "green tea" }, ...reminders] }), `${label}it has 1001 reminders; import at most 1000 per memory`);
  // Archived, blank or too-long summaries are skipped, not refused; a good file goes on to saving.
  assert.equal(await check({ status: "archived", summary: "the you" }), SENTINEL);
  assert.equal(await check({ summary: "" }), SENTINEL);
  assert.equal(await check({ summary: "z".repeat(501) }), SENTINEL);
  // Auto and temporal cues are left out of the cue count; up to 500 hand-picked ones are taken.
  assert.equal(await check({ cues: undefined, memory_cues: Array.from({ length: 600 }, (_, i) => ({ kind: "semantic", auto: true, cue_text: `auto ${i}` })) }), SENTINEL);
  assert.equal(await check({ cues: Array.from({ length: 500 }, (_, i) => `cue number ${i}`) }), SENTINEL);
});

test("a restore in pieces checks its start before anything is read", async () => {
  const b = brain();
  const start = async (p: Record<string, unknown>) => (await refusal(b.startImportRun(p as any))).message;
  const ok = { fingerprint: "a".repeat(64), pieces: 3, memory_pieces: 2, memories: 10 };
  for (const fingerprint of [undefined, "", "a".repeat(63), "g".repeat(64)])
    assert.equal(await start({ ...ok, fingerprint }), "fingerprint must be the file's SHA-256, in hex");
  for (const pieces of [0, 2001, 1.5, "3"]) assert.equal(await start({ ...ok, pieces }), "pieces must be a whole number from 1 to 2000");
  assert.equal(await start({ ...ok, memory_pieces: 4 }), "memory_pieces must be a whole number from 1 to 3");
  assert.equal(await start({ ...ok, memory_pieces: 0 }), "memory_pieces must be a whole number from 1 to 3");
  assert.equal(await start({ ...ok, memories: 10_001 }), "memories must be a whole number from 0 to 10000");
  assert.equal(await start({ ...ok, memories: -1 }), "memories must be a whole number from 0 to 10000");
  // An upper-case fingerprint is taken, and a good start goes on to the database.
  assert.equal(await start({ ...ok, fingerprint: "A".repeat(64) }), SENTINEL);
});

test("a restore piece is checked in full before it is claimed", async () => {
  const b = brain();
  const send = async (piece: number, body: unknown, run = RUN) => refusal(b.importPiece(run, piece, body));
  assert.deepEqual([(await send(0, {}, "nope")).message, (await send(0, {}, "nope")).status], ["no restore with that id", 404]);
  assert.equal((await refusal(b.importRunStatus("nope"))).status, 404);
  for (const piece of [-1, 1.5, Number.NaN]) assert.equal((await send(piece, {})).message, "the piece number must be a whole number from 0");
  const big = await send(0, { memories: [memory({ body: "b".repeat(RESTORE_PIECE_BYTES) })] });
  assert.deepEqual([big.message, big.status], [`a piece may be at most ${RESTORE_PIECE_BYTES} bytes`, 413]);
  // Piece 0 is a memory piece (the fake run has one), piece 1 holds links.
  assert.equal((await send(0, { memories: [] })).message, "a memory piece holds { memories: [...] } with at least one memory");
  const many = await send(0, { memories: Array.from({ length: RESTORE_PIECE_MEMORIES + 1 }, (_, i) => memory({ summary: `memory number ${i}` })) });
  assert.deepEqual([many.message, many.status], [`a piece may hold at most ${RESTORE_PIECE_MEMORIES} memories`, 413]);
  const cues = await send(0, { memories: [memory({ cues: Array.from({ length: RESTORE_PIECE_CUES + 1 }, (_, i) => `c${i}`) })] });
  assert.deepEqual([cues.message, cues.status], [`a piece may hold at most ${RESTORE_PIECE_CUES} cues and reminders`, 413]);
  assert.equal((await send(0, { memories: [memory({ summary: "the you" })] })).message,
    `memory "the you" in the file: the summary is only common words, and the summary is always a cue too`);
  assert.equal((await send(1, { memories: [memory()] })).message, "this piece holds links; memories go in the first pieces");
  assert.equal((await send(1, { memory_links: {} })).message, "memory_links must be a list");
  assert.equal((await send(1, { dream_proposals: "x" })).message, "dream_proposals must be a list");
  const links = await send(1, { memory_links: Array(RESTORE_PIECE_LINKS + 1).fill({}) });
  assert.deepEqual([links.message, links.status], [`a piece may hold at most ${RESTORE_PIECE_LINKS} memory_links`, 413]);
  // Good pieces of both kinds go on to the claim.
  assert.equal((await send(0, { memories: [memory()] })).message, SENTINEL);
  assert.equal((await send(1, { memory_links: [], dream_proposals: [] })).message, SENTINEL);
});
