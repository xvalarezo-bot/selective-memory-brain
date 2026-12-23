// A direct import (POST /api/import) used to keep only the first 20000 links
// and dream proposals of a file and drop the rest without a word. It now
// refuses a file over the limit, with a clear error, before anything is
// saved. The fake database below records every call, so a refusal can show
// that nothing was read, embedded or written; a file within the limit goes
// on to saving and stops at a sentinel.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain, BrainError } from "../../src/brain.js";
import { BrainRestore, MAX_IMPORTED_LINKS } from "../../src/brain-restore.js";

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
    memory_links: [...many(MAX_IMPORTED_LINKS, () => link()), ...many(1000, () => link("staged"))],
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
  // (A restore piece is stricter: there null is refused as not a list.)
  for (const data of [{ memories }, { memories, memory_links: null, dream_proposals: null }, memories]) {
    const { b } = brain();
    assert.ok((await refusal(b.importMemories(data))).message.includes(SENTINEL));
  }
});

/** A restore whose memories "save" as n1 and n2, with a fake database that
 *  records each link and rejected dream the import goes on to save. */
function saving() {
  const links: { p_from: string; p_to: string; p_type: string }[] = [];
  const dreams: { a_id: string; b_id: string; status: string }[] = [];
  const db = {
    rpc: async (name: string, args: any) => {
      assert.equal(name, "memory_link_add");
      links.push(args);
      return { data: { outcome: "created" }, error: null };
    },
    from: (table: string) => {
      assert.equal(table, "dream_proposals");
      return { upsert: (rows: any[]) => ({ select: async () => { dreams.push(...rows); return { data: rows.map((_, i) => ({ id: i })), error: null }; } }) };
    },
  };
  const r = new BrainRestore(db as any, "owner-1", {} as any, { semanticThreshold: 0.45, sweepLimit: 5 } as any, {} as any);
  // Saving the memories themselves is covered by the end-to-end restore tests.
  (r as any).saveImport = async () => ({ imported: 2, merged: 0, newId: new Map([["m1", "n1"], ["m2", "n2"]]) });
  return { r, links, dreams };
}

test("a link or rejected dream past the 20000th entry of a file still reaches saving", async () => {
  // Before this fix the import kept only the first 20000 entries of each list,
  // so the one entry here that is restored, at position 20001, was dropped.
  const { r, links, dreams } = saving();
  const answer = await r.importMemories({
    memories,
    memory_links: [...many(MAX_IMPORTED_LINKS, () => link("staged")), { from_id: "m2", to_id: "m1", type: "caused" }],
    dream_proposals: [...many(MAX_IMPORTED_LINKS, () => dream("approved")), { a_id: "m2", b_id: "m1", kind: "duplicate", score: 0.9, status: "rejected" }],
  });
  assert.deepEqual(links.map(l => [l.p_from, l.p_to, l.p_type]), [["n2", "n1", "caused"]]);
  assert.deepEqual(dreams.map(d => [d.a_id, d.b_id, d.status]), [["n1", "n2", "rejected"]]);
  assert.equal(answer.links, 1);
  assert.equal(answer.links_skipped, MAX_IMPORTED_LINKS);
  assert.equal(answer.dream_rejections, 1);
});
