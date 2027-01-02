import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOOM_MS, flare, FLARE_MS } from "../../web/src/memorySky.js";

test("a woken star flares once, softly, and settles into exactly the plain woken glow", () => {
  for (const count of [1, 2, 8]) for (let place = 0; place < count; place++) {
    const line = Array.from({ length: FLARE_MS / 10 + 1 }, (_, i) => flare(i * 10, place, count));
    assert.ok(line.every(v => v >= 0 && v <= 1), "never past full");
    assert.equal(line[0], 0);
    assert.equal(line.at(-1), 0, "ends at the plain glow");
    assert.equal(flare(FLARE_MS * 9, place, count), 0);
    // No jump a person would see as a flicker, least of all at the end.
    line.forEach((v, i) => assert.ok(!i || Math.abs(v - line[i - 1]) < .035, `${i * 10} ms: ${line[i - 1]} to ${v}`));
    // Exactly three beats, however faint one is, each clearly weaker than the one before, and under three a second.
    const peaks = Array.from({ length: FLARE_MS + 1 }, (_, ms) => flare(ms, place, count)).filter((v, ms, all) => ms && v > all[ms - 1] && v >= (all[ms + 1] ?? 0));
    assert.equal(peaks.length, 3, `${peaks}`);
    peaks.forEach((v, i) => assert.ok(!i || v < peaks[i - 1] * .65, `beat ${i}: ${peaks}`));
    assert.ok(peaks[0] > .85 && peaks.length / (FLARE_MS / 1000) < 3);
  }
});

test("the best match flares first, the others follow while it still glows", () => {
  const top = (place: number) => Array.from({ length: 200 }, (_, i) => i * 10).reduce((a, b) => flare(b, place, 4) > flare(a, place, 4) ? b : a);
  const tops = [0, 1, 2, 3].map(top);
  tops.forEach((t, i) => assert.ok(!i || t > tops[i - 1], `${tops}`));
  assert.ok(tops[3] - tops[0] < BLOOM_MS);
});
