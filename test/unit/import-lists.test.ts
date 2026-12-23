// A direct import (POST /api/import) used to keep only the first 20000 links
// and dream proposals of a file and drop the rest without a word. It now
// refuses a file over the limit, with a clear error, before anything is
// saved. The fake database below records every call, so a refusal can show
// that nothing was read, embedded or written; a file within the limit goes
// on to saving and stops at a sentinel.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain, BrainError } from "../../src/brain.js";
import { MAX_IMPORTED_LINKS } from "../../src/brain-restore.js";

const SENTINEL = "reached the database past the input checks";

function brain() {
  const calls: string[] = [];
  const db = {
    from: (table: string) => { calls.push(`from ${table}`); throw new Error(SENTINEL); },
    rpc: (name: string) => { calls.push(`rpc ${name}`); throw new Error(SENTINEL); },
  };
  const embedder = { embedMany: async () => { calls.push("embed"); throw new Error(SENTINEL); } };
  const b = new Brain(db as any, "owner-1", embedder as any, { semanticThreshold: 0.45, sweepLimit: 5 });
  return { b, calls };
}

async function refusal(p: Promise<unknown>) {
  try { await p; } catch (e) { return e as BrainError; }
  assert.fail("expected a refusal");
}

const memories = [{ id: "m1", summary: "Likes green tea", cues: ["green tea"] }, { id: "m2", summary: "Walks the dog at seven", cues: ["dog walk"] }];
const link = (status?: string) => ({ from_id: "m1", to_id: "m2", type: "related", ...(status ? { status } : {}) });
const dream = (status: string) => ({ a_id: "m1", b_id: "m2", kind: "related", score: 0.8, status });
const many = <T>(n: number, make: () => T) => Array.from({ length: n }, make);

test("an import with one link too many is refused whole, before anything is read or saved", async () => {
  const { b, calls } = brain();
  const e = await refusal(b.importMemories({ memories, memory_links: many(MAX_IMPORTED_LINKS + 1, () => link()) }));
  assert.ok(e instanceof BrainError, e.message);
  assert.equal(e.status, 413);
  assert.equal(e.message, `memory_links holds 20001 links; one import takes at most 20000 links (and 200000 entries in all), so nothing was saved. Restore a file this big in pieces, with /api/import/runs.`);
  assert.deepEqual(calls, []);
});

test("an import with one rejected dream too many is refused whole, before anything is read or saved", async () => {
  const { b, calls } = brain();
  const e = await refusal(b.importMemories({ memories, dream_proposals: many(MAX_IMPORTED_LINKS + 1, () => dream("rejected")) }));
  assert.ok(e instanceof BrainError, e.message);
  assert.equal(e.status, 413);
  assert.equal(e.message, `dream_proposals holds 20001 rejected dream proposals; one import takes at most 20000 rejected dream proposals (and 200000 entries in all), so nothing was saved. Restore a file this big in pieces, with /api/import/runs.`);
  assert.deepEqual(calls, []);
});

test("links and dreams that are not restored count only against the larger limit", async () => {
  // An export holds removed links and waiting or approved dreams too; they are
  // not restored, so they don't count against the limit, up to ten times it.
  const fine = {
    memories,
    memory_links: [...many(MAX_IMPORTED_LINKS, () => link()), ...many(1000, () => link("removed"))],
    dream_proposals: [...many(MAX_IMPORTED_LINKS, () => dream("rejected")), ...many(1000, () => dream("waiting")), ...many(1000, () => dream("approved"))],
  };
  const { b, calls } = brain();
  assert.ok((await refusal(b.importMemories(fine))).message.includes(SENTINEL));
  assert.ok(calls.length > 0, "a file within the limit goes on to saving");

  const huge = { memories, dream_proposals: many(10 * MAX_IMPORTED_LINKS + 1, () => dream("waiting")) };
  const second = brain();
  const e = await refusal(second.b.importMemories(huge));
  assert.equal(e.status, 413);
  assert.match(e.message, /^dream_proposals holds 200001 entries; one import takes at most 20000 rejected dream proposals \(and 200000 entries in all\), so nothing was saved/);
  assert.deepEqual(second.calls, []);
});

test("links or dreams that are not a list are refused, not ignored", async () => {
  for (const key of ["memory_links", "dream_proposals"]) {
    const { b, calls } = brain();
    const e = await refusal(b.importMemories({ memories, [key]: { 0: link() } }));
    assert.equal(e.message, `${key} must be a list`);
    assert.deepEqual(calls, []);
  }
  // Left out, or null, they are simply absent; a bare list of memories has neither.
  for (const data of [{ memories }, { memories, memory_links: null, dream_proposals: null }, memories]) {
    const { b } = brain();
    assert.ok((await refusal(b.importMemories(data))).message.includes(SENTINEL));
  }
});
