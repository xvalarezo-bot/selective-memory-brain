import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanNote, LINK_NOTE_MAX, parseLinkType, storedEnds } from "../../src/links.js";
import { capNeighbors, describeLink, directionFrom, formatNeighbors, type LinkedNeighbor } from "../../src/neighbors.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

test("symmetric links are stored once, smaller id first; directed ones keep their direction", () => {
  for (const type of ["related", "supports", "contradicts"] as const) {
    assert.deepEqual(storedEnds(B, A, type), { from_id: A, to_id: B });
    assert.deepEqual(storedEnds(A, B, type), { from_id: A, to_id: B });
  }
  for (const type of ["caused", "part_of", "replaced_by"] as const) {
    assert.deepEqual(storedEnds(B, A, type), { from_id: B, to_id: A });
  }
});

test("a link reads from either end", () => {
  assert.equal(directionFrom({ from_id: A, type: "caused" }, A), "out");
  assert.equal(directionFrom({ from_id: A, type: "caused" }, B), "in");
  assert.equal(directionFrom({ from_id: A, type: "contradicts" }, B), "both");
  assert.equal(describeLink("caused", "out", "[x]"), "this caused [x]");
  assert.equal(describeLink("caused", "in", "[x]"), "[x] caused this");
  assert.equal(describeLink("part_of", "out", "[x]"), "this is part of [x]");
  assert.equal(describeLink("replaced_by", "in", "[x]"), "[x] was replaced by this");
  assert.equal(describeLink("related", "both", "[x]"), "this is related to [x]");
});

test("types and notes are checked", () => {
  assert.equal(parseLinkType(" Caused "), "caused");
  assert.throws(() => parseLinkType("loves"), /type must be one of: related, supports, contradicts, caused, part_of, replaced_by/);
  assert.equal(cleanNote(undefined), null);
  assert.equal(cleanNote("   "), null);
  assert.equal(cleanNote("  two\n words "), "two words");
  assert.equal(cleanNote("x".repeat(LINK_NOTE_MAX))?.length, LINK_NOTE_MAX);
  assert.throws(() => cleanNote("x".repeat(LINK_NOTE_MAX + 1)), /at most 300 characters/);
});

const n = (id: string, via: string): LinkedNeighbor =>
  ({ id, summary: `Synthetic ${id}`, type: "semantic", via, link_id: `l-${id}`, link_type: "supports", direction: "both", note: null });

test("neighbors are capped per memory and in all, skipping what was already shown", () => {
  const list = [n("1", "a"), n("2", "a"), n("3", "a"), n("4", "a"), n("5", "b"), n("6", "b")];
  assert.deepEqual(capNeighbors(list, new Set()).map(x => x.id), ["1", "2", "3", "5", "6"]);
  assert.deepEqual(capNeighbors(list, new Set(["2"])).map(x => x.id), ["1", "3", "4", "5", "6"]);
  assert.deepEqual(capNeighbors(list, new Set(), 3, 4).map(x => x.id), ["1", "2", "3", "5"]);
  const many = Array.from({ length: 30 }, (_, i) => n(String(i), String(Math.floor(i / 3))));
  assert.equal(capNeighbors(many, new Set()).length, 10);
});

test("neighbors are listed under their own heading, each with the link that brought it", () => {
  assert.deepEqual(formatNeighbors([]), []);
  const out = formatNeighbors([{ ...n("1", "a"), link_type: "caused", direction: "in", note: "Synthetic note" }]);
  assert.equal(out[0], "linked neighbors (one hop: brought by a link to a memory above, not woken by a cue):");
  assert.equal(out[1], "- [1] Synthetic 1 (semantic; link: [a] caused this; note: Synthetic note)");
});
