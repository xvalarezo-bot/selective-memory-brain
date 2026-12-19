import { test } from "node:test";
import assert from "node:assert/strict";
import { approach, DEPTH, skyLayer, advance, newCamera, IDLE_MS, LOOP_MS, project, frameSky, skyRanks, restLines, linesCapped, REST_LINKS, cacheSleepers, bufferScale, SKY_BUFFER_PIXELS } from "../../web/src/memorySky.js";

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

test("the camera loops without a seam, moves near stars farther and never jumps over hidden time", () => {
  const at = (ms: number, depth = 1) => project(ms, depth, 800, 600);
  for (const depth of DEPTH) {
    const end = at(LOOP_MS, depth);
    assert.ok(Math.abs(end.x) + Math.abs(end.y) + Math.abs(1 - end.scale) < 1e-10);
  }
  assert.ok(at(5000).x > at(5000, DEPTH[0]).x);
  assert.ok(at(5000).scale > at(5000, DEPTH[0]).scale);
  const camera = newCamera();
  camera.resume = IDLE_MS;
  advance(camera, 29_999, 16);
  assert.equal(camera.phase, 0);
  advance(camera, 30_200, 16);
  assert.ok(camera.phase > 0 && camera.phase < 2);
  const before = camera.phase;
  advance(camera, 130_000, 100_000);
  assert.ok(camera.phase - before <= 60);
});

test("the sky keeps neighbourhood order, and recall frames only actual matches", () => {
  const ranks = skyRanks(Float64Array.of(8, 100, -3, 14));
  assert.deepEqual([...ranks], [.375, .875, .125, .625]);
  const x = Float64Array.of(20, 80, 398), y = Float64Array.of(450, 400, 1);
  const { scale, x: dx, y: dy } = frameSky(x, y, new Set([0, 1]), 400, 500);
  assert.equal((50 - 200) * scale + dx, 0);
  assert.equal((425 - 250) * scale + dy, 0);
  assert.ok(Number.isFinite(frameSky(x, y, new Set([1]), 400, 500).scale));
});

test("the whole web of link lines draws only when Lines is on, outside the woken-only view, up to the cap", () => {
  // Synthetic counts only. Lines start off, so a big sky shows no tangle at rest.
  assert.equal(restLines(false, false, 493), false, "off: no web at rest, even for a few hundred lines");
  assert.equal(restLines(false, false, 0), false);
  assert.equal(restLines(true, false, 493), true, "on: the whole web draws");
  assert.equal(restLines(true, false, REST_LINKS), true, "on: up to the cap");
  assert.equal(restLines(true, false, REST_LINKS + 1), false, "past the cap only the picked star's lines draw");
  assert.equal(restLines(true, true, 3), false, "showing only what woke keeps just their lines");
});

test("Lines on over the cap says why the web is hidden, and only then", () => {
  // Synthetic count from the review: 9,214 lines with Lines on.
  assert.equal(linesCapped(true, false, 9214), true);
  assert.equal(restLines(true, false, 9214), false, "the cap still holds");
  assert.equal(linesCapped(true, false, REST_LINKS), false, "at the cap the web draws");
  assert.equal(linesCapped(false, false, 9214), false, "Lines off: nothing to explain");
  assert.equal(linesCapped(true, true, 9214), false, "woken-only view keeps just their lines");
});

test("sleeping stars draw once into depth pictures at fit or smaller, for a sky of any size", () => {
  assert.equal(cacheSleepers(false, 1), true, "the fitted sky");
  assert.equal(cacheSleepers(false, .5), true, "zoomed out");
  assert.equal(cacheSleepers(false, 1.01), false, "zoomed in: stars draw one by one, offscreen ones skipped");
  assert.equal(cacheSleepers(true, 1), false, "only what woke: a handful of stars");
});

test("the depth pictures share a fixed pixel budget among the depths that hold a star", () => {
  for (const [w, h, screen] of [[320, 700, 3], [375, 812, 3], [390, 844, 3], [1440, 900, 2], [2560, 1440, 2]] as const) {
    for (const layers of [1, 2, 3, 4]) {
      const d = bufferScale(screen, w, h, layers);
      assert.ok(d > 0 && d <= screen, `${w}x${h}: never sharper than the screen`);
      assert.ok(layers * Math.ceil(w * d) * Math.ceil(h * d) <= SKY_BUFFER_PIXELS * 1.01, `${w}x${h} with ${layers}: inside the budget`);
    }
  }
  // A phone keeps its own sharpness even with all four depths in use.
  assert.equal(bufferScale(2, 390, 844, 4), 2);
  // Fewer depths in use: each picture may be sharper.
  assert.ok(bufferScale(2, 1440, 900, 1) > bufferScale(2, 1440, 900, 4));
});
