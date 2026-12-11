import { test } from "node:test";
import assert from "node:assert/strict";
import { cueLinks, degrees, fit, settle, startLayout, stepLayout, woken } from "../../web/src/graphLayout.js";

const mem = (id: string, ...cues: string[]) => ({ id, cues });

test("two memories are linked when they share a cue, ignoring case and spacing", () => {
  const links = cueLinks([mem("a", "Beach", "taffy"), mem("b", "beach "), mem("c", "work"), mem("d", "TAFFY", "beach")]);
  assert.deepEqual(links, [
    { a: 0, b: 1, cues: ["Beach"] },
    { a: 0, b: 3, cues: ["Beach", "taffy"] },
    { a: 1, b: 3, cues: ["Beach"] },
  ]);
  assert.deepEqual(degrees(4, links), [2, 2, 0, 2]);
});

test("a cue shared by many memories joins them in a ring, not every pair", () => {
  const many = Array.from({ length: 40 }, (_, i) => mem(String(i), "coffee"));
  const links = cueLinks(many);
  assert.equal(links.length, 40, "one line per memory, not 780");
  assert.ok(degrees(40, links).every(d => d === 2));
  assert.equal(cueLinks(many.slice(0, 5)).length, 10, "a small group still joins every pair");
});

test("a recall lights the woken memories and the links carrying the cue that woke them", () => {
  const ms = [mem("a", "beach"), mem("b", "beach"), mem("c", "beach", "work"), mem("d", "work")];
  const links = cueLinks(ms);   // a-b, a-c, b-c on beach; c-d on work
  const lit = woken(ms.map(m => m.id), links, [{ id: "a", matched_cue: "Beach" }]);
  assert.deepEqual([...lit.nodes], [0]);
  const litPairs = [...lit.links].map(k => `${links[k].a}-${links[k].b}`).sort();
  assert.deepEqual(litPairs, ["0-1", "0-2"], "beach links from the woken memory light; the work link does not");
  const both = woken(ms.map(m => m.id), links, [{ id: "c", matched_cue: "work" }, { id: "d", matched_cue: "work" }]);
  assert.deepEqual([...both.links].map(k => `${links[k].a}-${links[k].b}`), ["2-3"]);
  assert.equal(woken(["x"], [], [{ id: "missing", matched_cue: "x" }]).nodes.size, 0, "a hit outside the graph is ignored");
});

test("the layout settles, stays apart, pulls linked memories together and is the same every time", () => {
  const words = ["beach", "work", "tokyo", "gym", "mom", "code"];
  const ms = Array.from({ length: 120 }, (_, i) => mem(String(i), words[i % 6], words[(i * 7) % 6], `own${i}`));
  const links = cueLinks(ms);
  const t0 = performance.now();
  const L = settle(startLayout(ms.length), links);
  assert.ok(performance.now() - t0 < 1500, "settles quickly");
  assert.equal(stepLayout(L, links), false, "and then stops");
  const { px, py } = fit(L, 800, 500, 20);
  let minD = Infinity;
  for (let i = 0; i < ms.length; i++) {
    assert.ok(px[i] >= 19 && px[i] <= 781 && py[i] >= 19 && py[i] <= 481, `memory ${i} is inside the picture`);
    for (let j = i + 1; j < ms.length; j++) minD = Math.min(minD, Math.hypot(px[i] - px[j], py[i] - py[j]));
  }
  assert.ok(minD > 2, `memories do not sit on top of each other (closest ${minD.toFixed(1)}px)`);
  const dist = (a: number, b: number) => Math.hypot(px[a] - px[b], py[a] - py[b]);
  const linked = links.reduce((s, l) => s + dist(l.a, l.b), 0) / links.length;
  let all = 0, pairs = 0;
  for (let i = 0; i < ms.length; i += 3) for (let j = i + 1; j < ms.length; j += 5) { all += dist(i, j); pairs++; }
  assert.ok(linked < all / pairs, "linked memories sit closer than average");
  const again = fit(settle(startLayout(ms.length), links), 800, 500, 20);
  assert.deepEqual([...again.px], [...px], "same memories, same picture");
});

test("one memory or none still fits without errors", () => {
  for (const n of [0, 1]) {
    const L = settle(startLayout(n), []);
    const { px, py } = fit(L, 300, 200, 10);
    for (let i = 0; i < n; i++) { assert.ok(Number.isFinite(px[i]) && Number.isFinite(py[i])); }
  }
});
