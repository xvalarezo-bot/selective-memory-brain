import { test } from "node:test";
import assert from "node:assert/strict";
import { constellation, fit, frameMatches, pinBox, realLinks } from "../../web/src/graphLayout.js";
import { graphWant, linkBatches, loadPages } from "../../web/src/memoryPages.js";

test("the web stays deterministic and bounded at each supported scale", () => {
  for (const n of [200, 500, 930, 5000, 10000]) {
    const edges = Array.from({ length: Math.floor(n / 3) }, (_, i) => ({ a: i, b: i + Math.floor(n / 2), cues: [] }));
    const layout = constellation(n, edges);
    const { px, py } = fit(layout, 340, 270, 20);
    assert.deepEqual(layout.x, constellation(n, edges).x);
    assert.ok(px.every(x => x >= 19 && x <= 321));
    assert.ok(py.every(y => y >= 19 && y <= 251));
    const avg = (pairs: typeof edges) =>
      pairs.reduce((t, { a, b }) => t + Math.hypot(px[a] - px[b], py[a] - py[b]), 0) / pairs.length;
    assert.ok(avg(edges) < avg(edges.map(e => ({ ...e, b: (e.b + 1) % n }))));
  }
});

test("All includes 10k nodes and discovers cross-batch edges exactly once", async () => {
  const items = Array.from({ length: 10000 }, (_, i) => ({ id: String(i) }));
  const page = await loadPages(async (offset, limit) => ({
    memories: items.slice(offset, offset + limit), total: items.length,
  }), graphWant("all"));
  assert.equal(page.memories.length, 10000);
  const ids = page.memories.map(x => x.id);
  const rows = [[0, 1], [1, 9999], [5000, 2499], [7500, 2500], [5001, 8000]].map(([a, b], i) =>
    ({ id: String(i), from_id: ids[a], to_id: ids[b], type: "related" }));
  const calls = linkBatches(ids);
  assert.equal(calls.length, 6);
  assert.deepEqual(linkBatches([]), []);
  assert.equal(linkBatches(ids.slice(0, 5000)).length, 1);
  const returned = calls.flatMap(batch => {
    assert.ok(batch.length <= 5000);
    return rows.filter(r => batch.includes(r.from_id) && batch.includes(r.to_id));
  });
  assert.equal(realLinks(ids, returned).length, rows.length);
});

test("focus centres a singleton and fits tight groups without changing the sleeping points", () => {
  const pos = { px: new Float64Array([13, 15, 18, 29]), py: new Float64Array([6, 9, 9, 21]) };
  frameMatches(pos, new Set([0]), 360, 250);
  assert.deepEqual([pos.px[0], pos.py[0]], [180, 125]);
  frameMatches(pos, new Set([1, 2]), 360, 250);
  assert.equal(pos.px[1], 48);
  assert.equal(pos.px[2], 312);
  assert.deepEqual([pos.px[3], pos.py[3]], [29, 21]);
});

test("five overlapping results get separate targets clear of both control bars", () => {
  for (const width of [320, 343, 361, 398, 660, 1150]) {
    const taken = [{ x: 0, y: 0, width, height: 51 }, { x: 0, y: 279, width, height: 51 }];
    for (let i = 0; i < 5; i++) {
      const a = pinBox(36, 79, width, 330, i === 0 || width >= 560 ? 136 : 44, taken);
      assert.ok(a && a.width >= 44 && a.height >= 44);
      assert.ok(a.x >= 0 && a.x + a.width <= width);
      assert.ok(taken.every(b => a.x >= b.x + b.width || b.x >= a.x + a.width ||
        a.y >= b.y + b.height || b.y >= a.y + a.height));
      taken.push(a);
    }
  }
  assert.equal(pinBox(-10, 75, 350, 330, 44, []), undefined);
});

test("zero matches leave every sleeping point alone", () => {
  const pos = { px: new Float64Array([20, 40]), py: new Float64Array([35, 55]) };
  frameMatches(pos, new Set(), 360, 300);
  assert.deepEqual([...pos.px], [20, 40]);
  assert.deepEqual([...pos.py], [35, 55]);
});
