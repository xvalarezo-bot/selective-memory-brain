import { test } from "node:test";
import assert from "node:assert/strict";
import { buildWeb, pathBetween, sceneAt } from "../../web/src/memoryWeb.js";

test("the landing page's memory web is one connected web of dots inside the disc", () => {
  const { nodes, edges } = buildWeb();
  assert.equal(nodes.length, 62);
  assert.ok(nodes.every(p => Math.hypot(p.x, p.y) <= 1));
  assert.ok(edges.every(([a, b]) => a < b), "each line is stored once");
  assert.equal(new Set(edges.map(e => e.join("-"))).size, edges.length);
  assert.ok(edges.length < 62 * 3, "light enough to redraw every frame");
  for (let to = 1; to < nodes.length; to++) {
    const path = pathBetween(edges, nodes.length, 0, to);
    assert.equal(path[path.length - 1], to, `dot ${to} can be reached`);
  }
});

test("the signal's route follows lines of the web", () => {
  const { nodes, edges } = buildWeb();
  const linked = new Set(edges.map(([a, b]) => `${a}-${b}`));
  const path = pathBetween(edges, nodes.length, 61, 5);
  assert.equal(path[0], 61);
  assert.equal(path[path.length - 1], 5);
  for (let i = 1; i < path.length; i++)
    assert.ok(linked.has(`${Math.min(path[i - 1], path[i])}-${Math.max(path[i - 1], path[i])}`));
  assert.deepEqual(pathBetween(edges, nodes.length, 7, 7), [7]);
});

test("the first frame can come a moment before the start and still shows the first example", () => {
  assert.deepEqual(sceneAt(-0.004, 3, 5.2), { which: 0, local: 0 });
  assert.equal(sceneAt(5.3, 3, 5.2).which, 1);
  assert.equal(sceneAt(5.2 * 3 + 0.1, 3, 5.2).which, 0, "it loops");
});
