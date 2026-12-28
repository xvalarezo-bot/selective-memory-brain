// Synthetic regression tests for PR 78. Place in test/unit. No credentials or network.
// node --import tsx --test test/unit/pr78-review.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { Brain } from "../../src/brain.js";
import { OpenAILargeEmbedder, type RecallEmbedder } from "../../src/embeddings.js";
import { OPENAI_CONSENT_VERSION } from "../../src/openai-consent.js";
import { runReembed, LARGE_PRICE_PER_M } from "../../src/reembed.js";

const owner = "00000000-0000-4000-8000-000000000001";
const vector = [1, ...Array<number>(3071).fill(0)];
const base = { name: "synthetic", embedMany: async () => [vector.slice(0, 384)] };

// One paraphrase matches only the last cue. All cues have base vectors.
// Large-space matching can find that cue only after its vector is saved.
function fixture(n = 1) {
  const saved = new Set<string>();
  const rows = Array.from({ length: n }, (_, i) => ({
    id: String(i + 1), owner_id: owner, cue_text: "x", kind: "semantic",
  }));
  const db = createClient("https://example.invalid", "synthetic", { global: { fetch: async (input, init) => {
    const url = new URL(String(input));
    const endpoint = url.pathname.split("/").at(-1);
    if (endpoint === "memory_cues") {
      return Response.json(rows.filter(x => !saved.has(x.id)).slice(0, Number(url.searchParams.get("limit") ?? 1000)));
    }
    if (endpoint === "brain_cue_large_set") {
      const cues = JSON.parse(String(init?.body)).p_rows;
      const before = saved.size;
      for (const cue of cues) saved.add(cue.id);
      return Response.json(saved.size - before);
    }
    if (endpoint === "brain_match_cues_large" && !saved.has(String(n))) return Response.json([]);
    if (endpoint === "brain_match_cues" || endpoint === "brain_match_cues_large") {
      return Response.json([{ memory_id: "target", summary: "synthetic", activation: 0.8,
        created_at: "2026-01-01", strength: 0.5, salience: 0.9, similarity: 0.8, exact: false }]);
    }
    if (endpoint === "memories") return Response.json([]);
    if (endpoint === "openai_consent_now") return Response.json([{ owner_id: owner, state: "agreed", version: OPENAI_CONSENT_VERSION }]
      .filter(r => url.searchParams.get("owner_id") !== `gt.${r.owner_id}`));
    throw new Error("Unexpected synthetic database request " + endpoint);
  } } });
  const brain = (embedder: RecallEmbedder | null) => new Brain(db, owner, base, {
    semanticThreshold: 0.4, sweepLimit: 5, recall: embedder && { embedder, floor: 0.4, top: 2 },
  });
  return { db, brain };
}

for (const mode of ["off", "ready", "all fail", "backfill alone fails", "51st cue"]) {
  test("Meaning stays available when " + mode, async () => {
    const { brain } = fixture(mode === "51st cue" ? 51 : 1);
    const b = brain(mode === "off" ? null : {
      name: "synthetic", dims: 3072,
      async embedMany(texts, lane) {
        if (mode === "all fail" || (mode === "backfill alone fails" && lane === "backfill")) throw Error("synthetic outage");
        return texts.map(() => vector);
      },
    });
    const result = await b.sweep("paraphrase", null, new Date(), { dryRun: true });
    assert.deepEqual(result.hits.map(h => h.id), ["target"]);
  });
}

test("Do not spend 50 tokens on 50 separate one-token inputs with a 26-token budget", async () => {
  const { db } = fixture(50);
  let tokens = 0;
  const embedder = new OpenAILargeEmbedder("synthetic", (_, u) => { tokens += u.inputTokens; }, async (_, init) => {
    const texts: string[] = JSON.parse(String(init?.body)).input;
    return Response.json({ data: texts.map((_, index) => ({ index, embedding: vector })), usage: { prompt_tokens: texts.length } });
  });
  await runReembed(db, embedder, { maxUsd: 26 * LARGE_PRICE_PER_M / 1e6, tokensSoFar: () => tokens });
  assert.ok(tokens <= 26, "used " + tokens + " tokens");
});

test("Concurrent searches for one owner pay once for one missing cue", async () => {
  const { brain } = fixture();
  let paid = 0;
  const embedder: RecallEmbedder = { name: "synthetic", dims: 3072, async embedMany(texts, lane) {
    if (lane === "backfill") paid += texts.length;
    await new Promise(r => setTimeout(r, 10));
    return texts.map(() => vector);
  } };
  await Promise.all([brain(embedder).search("one"), brain(embedder).search("two")]);
  assert.equal(paid, 1);
});

for (const bad of ["duplicate index", "non-numeric vector", "zero vector"]) {
  test("Reject " + bad + " from the provider", async () => {
    const embedder = new OpenAILargeEmbedder("synthetic", () => {}, async () => Response.json({
      data: [{ index: 0, embedding: vector }, {
        index: bad === "duplicate index" ? 0 : 1,
        embedding: bad === "duplicate index" ? vector : Array(3072).fill(bad === "zero vector" ? 0 : null),
      }], usage: { prompt_tokens: 2 },
    }));
    await assert.rejects(embedder.embedMany(["one", "two"], "backfill", { allowed: () => true, reserve: () => true }));
  });
}
