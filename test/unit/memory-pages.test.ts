import { test } from "node:test";
import assert from "node:assert/strict";
import { clampPage, GRAPH_MAX, graphWant, isGraphSize, loadPages, PAGE } from "../../web/src/memoryPages.js";

/** 1000 synthetic memories behind a fake /memories that caps a request at 200, like the server. */
function fakeServer(total: number) {
  const all = Array.from({ length: total }, (_, i) => ({ id: `m${i}`, summary: `Synthetic ${i}` }));
  const calls: { offset: number; limit: number }[] = [];
  const get = async (offset: number, limit: number) => {
    calls.push({ offset, limit });
    assert.ok(limit <= PAGE, "never asks for more than one request returns");
    await new Promise(r => setTimeout(r, 1));
    return { memories: all.slice(offset, offset + Math.min(limit, PAGE)), total };
  };
  return { get, calls, all };
}

test("all of 1000 memories load in pages of 200, newest first, none twice", async () => {
  const s = fakeServer(1000);
  const seen: [number, number][] = [];
  const r = await loadPages(s.get, graphWant("all"), (a, b) => seen.push([a, b]));
  assert.equal(r.total, 1000);
  assert.equal(r.memories.length, 1000);
  assert.deepEqual(r.memories.map(m => m.id), s.all.map(m => m.id));
  assert.deepEqual(s.calls.map(c => c.offset).sort((a, b) => a - b), [0, 200, 400, 600, 800]);
  assert.deepEqual(seen.at(-1), [1000, 1000], "progress ends at the whole");
});

test("a size smaller than the account reads only what it needs", async () => {
  const s = fakeServer(927);
  const r = await loadPages(s.get, graphWant("500"));
  assert.equal(r.memories.length, 500);
  assert.equal(r.total, 927);
  assert.deepEqual(s.calls, [{ offset: 0, limit: 200 }, { offset: 200, limit: 200 }, { offset: 400, limit: 100 }]);
  const t = fakeServer(927);
  assert.equal((await loadPages(t.get, graphWant("200"))).memories.length, 200);
  assert.equal(t.calls.length, 1);
});

test("fewer memories than asked for, none at all, and a page that shifted by one", async () => {
  assert.equal((await loadPages(fakeServer(37).get, 500)).memories.length, 37);
  assert.deepEqual((await loadPages(fakeServer(0).get, 500)).memories, []);
  // A memory saved while loading pushes everything down one: page two repeats m199.
  const shifted = async (offset: number, limit: number) => {
    const all = Array.from({ length: 401 }, (_, i) => ({ id: `m${i}` }));
    const from = offset === 0 ? 0 : offset - 1;
    return { memories: all.slice(from, from + limit), total: 400 };
  };
  const r = await loadPages(shifted, 400);
  assert.equal(new Set(r.memories.map(m => m.id)).size, r.memories.length, "no memory twice");
});

test("graph sizes and list pages", () => {
  assert.equal(graphWant("200"), 200);
  assert.equal(graphWant("all"), GRAPH_MAX);
  assert.ok(isGraphSize("500") && !isGraphSize("1000") && !isGraphSize(null));
  assert.equal(clampPage(3, 927), 3);
  assert.equal(clampPage(12, 927), 9, "past the end goes to the last page");
  assert.equal(clampPage(-1, 927), 0);
  assert.equal(clampPage(5, 0), 0);
  assert.equal(clampPage(NaN, 927), 0);
});
