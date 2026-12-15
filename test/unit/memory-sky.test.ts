import { test } from "node:test";
import assert from "node:assert/strict";
import { approach, DEPTH, skyLayer } from "../../web/src/memorySky.js";

test("memory depth survives reordering and uses every parallax plane", () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `memory-${i}`);
  const layers = ids.map(skyLayer);
  assert.deepEqual(ids.reverse().map(skyLayer), layers.slice().reverse());
  assert.deepEqual(new Set(layers), new Set(DEPTH.keys()));
  assert.ok(DEPTH.every((d, i) => d > 0 && d <= 1 && (!i || d > DEPTH[i - 1])));
});

test("parallax eases by elapsed time, never overshoots and comes to rest", () => {
  const first = approach(0, 8, 16);
  assert.ok(first > 0 && first < 8);
  assert.ok(Math.abs(approach(first, 8, 16) - approach(0, 8, 32)) < 1e-9);
  let x = first;
  for (const goal of [-10, 10, 0]) {
    for (let i = 0; i < 40; i++) {
      const next = approach(x, goal, 16);
      assert.ok(next >= Math.min(x, goal) && next <= Math.max(x, goal));
      x = next;
    }
    assert.equal(x, goal);
  }
});
