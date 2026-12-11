import { test } from "node:test";
import assert from "node:assert/strict";
import { cosine, EMBEDDING_DIM, hashEmbed, HashEmbedder, toPgVector } from "../../src/embeddings.js";

test("hash embeddings are normalized, stable and the right size", async () => {
  const v = hashEmbed("salt water taffy");
  assert.equal(v.length, EMBEDDING_DIM);
  assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-6);
  assert.deepEqual(v, hashEmbed("salt water taffy"));
  const [a] = await new HashEmbedder().embedMany(["salt water taffy"]);
  assert.deepEqual(a, v);
});

test("related text scores higher than unrelated text", () => {
  const cue = hashEmbed("salt water taffy");
  assert.ok(cosine(cue, hashEmbed("I love salt water taffy at the beach")) > cosine(cue, hashEmbed("quarterly tax filing deadline")));
});

test("toPgVector formats a pgvector literal", () => {
  assert.equal(toPgVector([0.5, -1, 0]), "[0.500000,-1.000000,0.000000]");
});
