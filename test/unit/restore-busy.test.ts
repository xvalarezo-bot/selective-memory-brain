import { test } from "node:test";
import assert from "node:assert/strict";
import { restoreFile } from "../../web/src/restore.js";

test("a restore waits and sends a piece again when the server is busy, and gives up on a real refusal", async () => {
  const text = JSON.stringify({ memories: [{ summary: "Synthetic memory", cues: ["synthetic"] }] });
  const totals = { memories: 1, imported: 1, merged: 0, skipped: 0, links: 0, links_skipped: 0, dream_rejections: 0 };
  let sent = 0, done: number[] = [];
  const run = () => ({ id: "r", status: done.length ? "done" as const : "running" as const, pieces: 1, memory_pieces: 1, memories: 1, done, totals });
  const transport = (refusal: object) => ({
    start: async () => run(), status: async () => run(),
    piece: async () => { if (sent++ < 2) throw Object.assign(new Error("no"), refusal); done = [0]; return { state: "done" as const, result: {} }; },
  });
  assert.deepEqual(await restoreFile(text, transport({ status: 503, code: "busy", kind: "http" }), { sleep: async () => {} }), totals);
  assert.equal(sent, 3);
  sent = 0; done = [];
  await assert.rejects(restoreFile(text, transport({ status: 413, code: null, kind: "http" }), { sleep: async () => {} }));
  assert.equal(sent, 1);
});
