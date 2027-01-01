import { test } from "node:test";
import assert from "node:assert/strict";
import { approach, breath, clearOfControls, DEPTH, dragGain, heavens, paintHaze, PLANE, scatter, SHARE, skyHash, skyLayer, skyLayers, starLook, starSprite, waking, advance, newCamera, pan, starNear, IDLE_MS, LOOP_MS, project, frameSky, restLines, linesCapped, REST_LINKS, cacheSleepers, bufferScale, SKY_BUFFER_PIXELS } from "../../web/src/memorySky.js";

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

test("recall frames only actual matches", () => {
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

// ---- The natural sky. Every id below is made up. ----
const made = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `made-up-${i + from}`);
const SEEDS = ["", "one account", "another account", "a third"].map(a => skyHash(a));

test("most stars are far, small and dim; a few are near, big and bright", () => {
  const ids = made(4000), count = DEPTH.map(() => 0);
  for (const id of ids) count[skyLayer(id)]++;
  assert.ok(Math.abs(SHARE.reduce((a: number, b) => a + b, 0) - 1) < 1e-9);
  count.forEach((c, k) => assert.ok(Math.abs(c / ids.length - SHARE[k]) < .03, `plane ${k} holds ${c}`));
  assert.ok(count.every((c, k) => !k || c < count[k - 1]), "each nearer plane holds fewer stars");
  assert.ok(count[0] + count[1] > ids.length * .65 && count[4] < ids.length * .04);

  const looks = ids.map(id => ({ k: skyLayer(id), ...starLook(id, skyLayer(id), .5, .6) }));
  const mean = (k: number, of: "core" | "alpha") => { const l = looks.filter(x => x.k === k); return l.reduce((t, x) => t + x[of], 0) / l.length; };
  for (let k = 1; k < DEPTH.length; k++) assert.ok(mean(k, "core") > mean(k - 1, "core") * 1.15 && mean(k, "alpha") > mean(k - 1, "alpha"), `plane ${k}`);
  assert.ok(mean(4, "core") > mean(0, "core") * 3);
  const sizes = looks.map(x => x.core).sort((a, b) => a - b);
  assert.ok(sizes[sizes.length / 2] < sizes[sizes.length - 1] * .35, "the usual star is far smaller than the largest");
  // A faded, unused memory is still a star that can be seen.
  assert.ok(ids.every(id => starLook(id, skyLayer(id), 0, 0).alpha >= .25 && starLook(id, skyLayer(id), 0, 0).core > .4));
});

test("a young brain's sky is never near empty, and it deepens one star at a time as it grows", () => {
  const ids = made(200), far = (layers: number[]) => layers.filter(k => k < 2).length;
  // Any one to five memories, whatever their ids: one star up close, none on the two far planes.
  for (let size = 1; size <= 5; size++) for (let at = 0; at + size <= ids.length; at++) {
    const few = ids.slice(at, at + size), layers = skyLayers(few);
    assert.ok(layers.includes(4) && !far(layers), `${few}: ${layers}`);
    assert.deepEqual(skyLayers(few.slice().reverse()), layers.slice().reverse(), "in any order");
    const lit = few.reduce((t, id, i) => t + Math.PI * (starLook(id, layers[i], 0, 0).core * PLANE[layers[i]].halo) ** 2, 0);
    assert.ok(lit > 400, `${size} light ${Math.round(lit)}px`);
  }
  assert.equal(far(skyLayers(ids.slice(0, 24))), 0);
  let before = skyLayers(ids.slice(0, 24));
  for (let n = 25; n <= 200; n++) {
    const now = skyLayers(ids.slice(0, n)), stepped = before.filter((k, i) => k !== now[i]).length;
    assert.ok(stepped <= 8, `${stepped} of ${n} stars changed plane at once`);
    before = now;
  }
  assert.deepEqual(before, ids.map(skyLayer), "from 200 on, every star has its own plane");
  assert.deepEqual(skyLayers(made(500)).slice(0, 200), before);
});

test("stars gather in a band and clusters and leave voids, in every account's sky, the same way each time", () => {
  for (const seed of SEEDS) {
    const sky = heavens(seed), ids = made(1136), { u, v } = scatter(ids, [], sky, seed);
    assert.deepEqual(scatter(ids, [], heavens(seed), seed).u, u);
    assert.ok([...u, ...v].every(x => x >= 0 && x <= 1));
    // 8 by 8 patches: 17.75 stars each if the sky were filled evenly.
    const patch = new Array(64).fill(0);
    ids.forEach((_, i) => patch[Math.min(7, Math.floor(u[i] * 8)) + 8 * Math.min(7, Math.floor(v[i] * 8))]++);
    const even = ids.length / 64, spread = patch.reduce((t, c) => t + (c - even) ** 2, 0) / 64 / even;
    assert.ok(spread > 6, `variance is ${spread.toFixed(1)} times an even sky's`);
    assert.ok(patch.filter(c => c < even * .35).length >= 14, "there are voids");
    assert.ok(Math.max(...patch) > even * 2.4, "there are clusters");
    // The haze lies where the stars are.
    const lit = ids.reduce((t, _, i) => t + sky.haze(u[i], v[i]), 0) / ids.length;
    let all = 0; for (let i = 0; i < 900; i++) all += sky.haze((i % 30 + .5) / 30, (Math.floor(i / 30) + .5) / 30) / 900;
    assert.ok(lit > all * 1.4, `haze ${lit.toFixed(2)} at the stars, ${all.toFixed(2)} on average`);
  }
  assert.notDeepEqual(scatter(made(50), [], heavens(SEEDS[1]), SEEDS[1]).u, scatter(made(50), [], heavens(SEEDS[2]), SEEDS[2]).u, "each account has its own sky");
});

test("an unlinked star never moves when the sky grows, and only real links bring stars together", () => {
  const seed = SEEDS[1], sky = heavens(seed), ids = made(1136);
  const all = scatter(ids, [], sky, seed), some = scatter(ids.slice(0, 200).reverse(), [], sky, seed);
  for (let i = 0; i < 200; i++) assert.equal(some.u[199 - i], all.u[i]);
  const pairs = Array.from({ length: 200 }, (_, i) => ({ a: i, b: i + 500 }));
  const joined = scatter(ids, pairs, sky, seed);
  const gap = (s: typeof all) => pairs.reduce((t, { a, b }) => t + Math.hypot(s.u[a] - s.u[b], s.v[a] - s.v[b]), 0) / pairs.length;
  assert.ok(gap(joined) < .06 && gap(all) > .25, `${gap(joined)} linked, ${gap(all)} not`);
  // The rest of the sky does not notice the links.
  for (let i = 1000; i < 1136; i++) assert.equal(joined.u[i], all.u[i]);
});

test("the sky stays deterministic, bounded and quick at each supported scale, with linked stars nearer", () => {
  const seed = SEEDS[2], sky = heavens(seed);
  for (const n of [200, 500, 930, 5000, 10000]) {
    const ids = made(n), edges = Array.from({ length: Math.floor(n / 3) }, (_, i) => ({ a: i, b: i + Math.floor(n / 2) }));
    const s = scatter(ids, edges, sky, seed);
    assert.deepEqual(s, scatter(ids, edges, sky, seed));
    assert.ok([...s.u, ...s.v].every(x => x >= 0 && x <= 1));
    const avg = (pairs: typeof edges) => pairs.reduce((t, { a, b }) => t + Math.hypot(s.u[a] - s.u[b], s.v[a] - s.v[b]), 0) / pairs.length;
    assert.ok(avg(edges) < avg(edges.map(e => ({ ...e, b: (e.b + 1) % n }))) / 2);
  }
  // One chain through half the sky runs on along it, rather than piling up.
  const ids = made(1136), chain = Array.from({ length: 600 }, (_, i) => ({ a: i >> 1, b: i + 1 }));
  const { u } = scatter(ids, chain, sky, seed), x = [...u].slice(0, 600).sort((a, b) => a - b);
  assert.ok(x[570] - x[30] > .35, `a linked group of 600 spans ${(x[570] - x[30]).toFixed(2)} of the width`);
});

test("near stars move about five times as far as far ones, on a drag and in flight", () => {
  const near = DEPTH[DEPTH.length - 1], far = DEPTH[0];
  assert.ok(dragGain(near) / dragGain(far) > 4.5);
  assert.ok(DEPTH.every((d, k) => !k || dragGain(d) > dragGain(DEPTH[k - 1])));
  const reach = (depth: number) => Math.max(...Array.from({ length: 200 }, (_, i) => Math.abs(project(i / 200 * LOOP_MS, depth, 390, 420).x)));
  assert.ok(reach(near) > reach(far) * 10 && reach(near) > 20, `near ${reach(near)}, far ${reach(far)}`);
});

test("a drag stops at the edge, and turning Motion off and on can't pull the planes apart", () => {
  const z = Object.assign(newCamera(), { w: 400, h: 300 });
  pan(z, 50, -20, true);
  assert.deepEqual([z.x, z.y, z.tx, z.ty], [50, -20, 50, -20]);
  pan(z, 30, 10, false);
  assert.deepEqual([z.x, z.y, z.tx, z.ty], [80, -10, 50, -20], "Motion off moves one flat sheet");
  for (let i = 0; i < 20; i++) { pan(z, 200, 200, true); pan(z, -200, -200, false); }
  const endX = 400 * .7, endY = 300 * .7;
  assert.ok(Math.abs(z.x) <= endX && Math.abs(z.y) <= endY, `${z.x}, ${z.y}`);
  assert.ok(Math.abs(z.tx) <= endX && Math.abs(z.ty) <= endY, `the planes stay together: ${z.tx}, ${z.ty}`);
  pan(z, -1e6, -1e6, true);
  assert.deepEqual([Math.round(z.x), Math.round(z.y)], [Math.round(-endX), Math.round(-endY)]);
});

test("a press means the woken star it lands on, else the closest star, whichever target is on top", () => {
  const px = [100, 106, 112, 300], py = [100, 100, 100, 100], all = [0, 1, 2, 3], layers = [0, 4, 0, 2];
  const near = (x: number, woken: number[], there = all) => starNear(x, 100, px, py, there, new Set(woken), layers);
  assert.equal(near(102, []), 1, "a near star reaches 4px farther than a far one");
  assert.equal(near(99, [], [0, 2]), 0);
  assert.equal(near(106, [0]), 0, "a woken star under a sleeping one's target");
  assert.equal(near(110, [0, 2]), 2, "the closer of two woken ones");
  assert.equal(near(116, [0]), 2, "a woken star out of reach does not pull the press in");
  assert.equal(near(106, [], []), undefined);
});

test("breathing follows the flight, so it freezes with it and loops without a skip", () => {
  for (const id of made(20)) {
    assert.ok(Math.abs(breath(0, id) - breath(LOOP_MS, id)) < 1e-9);
    assert.equal(breath(1234, id), breath(1234, id));
    assert.ok(Math.abs(breath(4000, id)) <= 1);
  }
});

test("a wake lights the best match first and every match fully by its end", () => {
  for (const count of [1, 2, 5]) {
    const at = (t: number) => Array.from({ length: count }, (_, i) => waking(t, i, count));
    assert.deepEqual(at(0), new Array(count).fill(0));
    assert.deepEqual(at(1), new Array(count).fill(1));
    const mid = at(.45);
    assert.ok(mid.every((x, i) => !i || x < mid[i - 1]));
  }
});

test("no star sits under the corner buttons, where it could not be tapped", () => {
  for (const [w, h] of [[306, 330], [358, 380], [1112, 540]]) for (let x = 0; x <= w; x += 7) for (let y = 0; y <= h; y += 7) {
    const at = clearOfControls(x, y, w, h);
    assert.ok(at >= 0 && at <= h);
    if (x < 168 || x > w - 62) assert.ok(at >= 62);
    if (x < 190 || x > w - 176) assert.ok(at <= h - 62);
  }
});

test("a star is a round light with no rays, and the haze has no points in it and no gold", () => {
  const was = (globalThis as any).document;
  const calls: string[] = []; let image: any;
  const ctx = {
    createRadialGradient: (...a: number[]) => { calls.push("radial"); assert.deepEqual(a.slice(0, 2), a.slice(3, 5), "one centre"); return { addColorStop() {} }; },
    createLinearGradient: () => { calls.push("linear"); return { addColorStop() {} }; },
    fillRect: (...a: number[]) => { calls.push(`fill ${a[2] === a[3] ? "square" : "bar"}`); },
    createImageData: (width: number, height: number) => (image = { width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData() {},
  };
  (globalThis as any).document = { createElement: () => ({ getContext: () => ctx, toDataURL: () => "data:," }) };
  try {
    for (const kind of ["far", "near", "awake"] as const) {
      calls.length = 0;
      starSprite("1, 2, 3", kind);
      assert.deepEqual(calls, ["radial", "fill square"], kind);
    }
    for (const seed of SEEDS) {
      paintHaze(heavens(seed));
      const { width, height, data } = image;
      let top = 0, peak = 0;
      for (let i = 0; i < data.length; i += 4) {
        top = Math.max(top, data[i + 3]);
        const x = i / 4 % width, y = Math.floor(i / 4 / width), at = (dx: number, dy: number) => data[i + 3 + 4 * (dx + dy * width)];
        // A point would stand above everything around it; a cloud does not.
        if (x > 1 && y > 1 && x < width - 2 && y < height - 2) peak = Math.max(peak, at(0, 0) - Math.max(at(-2, 0), at(2, 0), at(0, -2), at(0, 2)));
        assert.ok(data[i + 2] >= data[i], "blue to mauve, never gold");
      }
      assert.ok(top > 30 && top < 110, `faint: at most ${top} of 255`);
      assert.ok(peak <= 12, `no points (the faintest star is 66 of 255): nothing stands more than ${peak} above what is around it`);
      for (let x = 0; x < width; x++) assert.ok(data[x * 4 + 3] < 4 && data[(x + width * (height - 1)) * 4 + 3] < 4, "it fades out before it ends");
    }
  } finally { (globalThis as any).document = was; }
  assert.ok(PLANE.every((p, k) => !k || p.core > PLANE[k - 1].core));
});
