import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanActor, clampUnit, effectiveStrength, humanGap, normalizeText, parseTurn } from "../../src/text.js";

test("normalizeText folds case, punctuation and spacing", () => {
  assert.equal(normalizeText("  Salt-Water   TAFFY! "), "salt water taffy");
  assert.equal(normalizeText("Café, crème"), "café crème");
  assert.equal(normalizeText("１２３"), "123");
});

test("clampUnit keeps numbers in 0..1 and falls back on junk", () => {
  assert.equal(clampUnit(2, 0.5), 1);
  assert.equal(clampUnit(-1, 0.5), 0);
  assert.equal(clampUnit("0.25", 0.5), 0.25);
  assert.equal(clampUnit("nope", 0.5), 0.5);
});

test("effectiveStrength halves every half-life", () => {
  const now = new Date("2026-06-01T00:00:00Z");
  const then = new Date(now.getTime() - 90 * 86_400_000);
  assert.ok(Math.abs(effectiveStrength(1, then, now) - 0.5) < 1e-9);
  assert.equal(effectiveStrength(0.8, now, now), 0.8);
});

test("humanGap reads like a person", () => {
  assert.equal(humanGap(30), "30 seconds");
  assert.equal(humanGap(600), "10 minutes");
  assert.equal(humanGap(3 * 3600), "3 hours");
  assert.equal(humanGap(5 * 86400), "5 days");
});

test("parseTurn accepts the plain format", () => {
  const r = parseTurn("My turn\nI think we should ship.\nInput\nNone.\nReady: yes\nHandoff: none");
  assert.deepEqual(r, { ready: true, handoff: "none" });
  assert.deepEqual(parseTurn("my turn:\ninput:\nready: No\nhandoff: GPT"), { ready: false, handoff: "GPT" });
});

test("parseTurn rejects missing lines, markdown and bad values", () => {
  for (const bad of [
    "Ready: yes\nHandoff: none",
    "## My turn\n**Input**\nReady: yes\nHandoff: none",
    "My turn\nInput\nReady: maybe\nHandoff: none",
    "My turn\nInput\nReady: yes\nHandoff:",
  ]) {
    const r = parseTurn(bad);
    assert.ok("error" in r, bad);
  }
});

test("cleanActor trims and falls back", () => {
  assert.equal(cleanActor("  Claude   Desktop ", "x"), "Claude Desktop");
  assert.equal(cleanActor("", "assistant"), "assistant");
  assert.equal(cleanActor("a".repeat(100), "x").length, 64);
});
