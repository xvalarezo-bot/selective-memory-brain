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
    // Each beat is clearly weaker than the one before, and there are under three a second.
    const peaks = line.filter((v, i) => i && v > line[i - 1] && v >= (line[i + 1] ?? 0) && v > .02);
    assert.ok(peaks.length >= 2 && peaks.length <= 4, `${peaks.length} beats`);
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
