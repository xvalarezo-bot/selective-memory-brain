// PR 78 review round 3: a retry never resends a cue that stopped being
// eligible during the first attempt, and the re-embed reports what the API
// confirmed (every attempt counted) apart from what it reserved against the cap.
// No network: the database and the embedding API answer with synthetic data.
import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { Brain } from "../../src/brain.js";
import { OpenAILargeEmbedder, tokenBound } from "../../src/embeddings.js";
import { OPENAI_CONSENT_VERSION } from "../../src/openai-consent.js";
import { runReembed, LARGE_PRICE_PER_M } from "../../src/reembed.js";
import type { EmbeddingLane, EmbeddingUsage } from "../../src/admin-counters.js";

const owner = "00000000-0000-4000-8000-000000000001";
const vector = [1, ...Array<number>(3071).fill(0)];
const base = { name: "synthetic", embedMany: async () => [vector.slice(0, 384)] };
const CUE = "archived cue words that must not be sent twice";

/** One semantic cue; `state.active` is its memory's status as the database sees it. */
function fixture() {
  const rows = [{ id: "1", owner_id: owner, cue_text: CUE, kind: "semantic" }];
  const state = { active: true, saved: 0, claimsReleased: 0 };
  const db = createClient("https://example.invalid", "synthetic", { global: { fetch: async (input, init) => {
    const u = new URL(String(input)), name = u.pathname.split("/").at(-1);
    if (name === "memory_cues") {
      if (init?.method === "PATCH" && String(init.body).includes('"large_claimed_at":null')) { state.claimsReleased++; return Response.json([]); }
      const eligible = (state.active || !u.searchParams.has("memories.status")) && !state.saved;
      const after = Number(u.searchParams.get("id")?.replace(/^gt\./, "") || 0) || 0;
      return Response.json(eligible ? rows.filter(r => Number(r.id) > after) : []);
    }
    if (name === "brain_cue_large_set") { state.saved += JSON.parse(String(init?.body)).p_rows.length; return Response.json(state.saved); }
    if (name === "brain_match_cues_large" || name === "brain_match_cues") return Response.json([]);
    if (name === "brain_sessions") return Response.json([]);
    if (name === "openai_consent_now") return Response.json(u.searchParams.get("owner_id") === `gt.${owner}` ? [] : [{ owner_id: owner, state: "agreed", version: OPENAI_CONSENT_VERSION }]);
    if (name === "openai_spend_reserve") return Response.json("ok");
    throw new Error("unexpected request " + name);
  } } });
  return { db, state, rows };
}

/** The embedding API: answers by script, and records every cue text it receives. */
function api(script: ((texts: string[]) => Response | Promise<Response>)[], hooks: { onCue?: () => void } = {}) {
  const sentCue: number[] = [];
  let n = 0;
  const fetchImpl = (async (_: unknown, init?: RequestInit) => {
    const texts: string[] = JSON.parse(String(init?.body)).input;
    if (texts.includes(CUE)) { sentCue.push(n); hooks.onCue?.(); }
    const step = script[Math.min(n++, script.length - 1)];
    return step(texts);
  }) as unknown as typeof fetch;
  return { fetchImpl, sentCue, count: () => n };
}
const ok = (tokens?: number) => (texts: string[]) =>
  Response.json({ data: texts.map((_, index) => ({ index, embedding: vector })), ...(tokens === undefined ? {} : { usage: { prompt_tokens: tokens } }) });
const busy = () => new Response("slow down", { status: 429 });
const lost = () => { throw new TypeError("fetch failed"); };

function recorder() {
  const seen: { lane: EmbeddingLane; u: EmbeddingUsage }[] = [];
  return { seen, sink: (lane: EmbeddingLane, u: EmbeddingUsage) => seen.push({ lane, u }) };
}

test("sweep: a cue whose memory is archived during a 429 is not sent again on the retry", async () => {
  const f = fixture();
  // The API answers the query and the cue alike: first a 429 for the cue batch.
  let cueTries = 0;
  const a = api([texts => texts.includes(CUE) && cueTries++ === 0 ? busy() : ok(3)(texts)], { onCue: () => { f.state.active = false; } });
  const r = recorder();
  const e = new OpenAILargeEmbedder("synthetic", r.sink, a.fetchImpl, 0);
  const brain = new Brain(f.db, owner, base, { sweepLimit: 5, semanticThreshold: 0.4, recall: { embedder: e, floor: 0.4, top: 2, startsAt: 0 } });
  await brain.sweep("question", null, new Date(), { dryRun: true });
  assert.deepEqual(a.sentCue.length, 1, "the archived cue went to the API once, on the first attempt only");
  assert.equal(f.state.saved, 0);
  assert.ok(f.state.claimsReleased >= 1, "the claim is let go so the next sweep can decide again");
});

test("bulk re-embed: a cue whose memory is archived during a 429 is not sent again, and the run counts it as deferred", async () => {
  const f = fixture();
  const a = api([busy, ok(9)], { onCue: () => { f.state.active = false; } });
  const r = recorder();
  const report = await runReembed(f.db, new OpenAILargeEmbedder("synthetic", r.sink, a.fetchImpl, 0), { maxUsd: 1 });
  assert.equal(a.sentCue.length, 1);
  assert.equal(report.deferred, 1);
  assert.equal(report.embedded, 0);
  assert.equal(report.calls, 1);
  assert.equal(report.failedCalls, 1);
  assert.equal(report.tokens, 0);
  assert.deepEqual(r.seen.map(s => [s.lane, s.u.calls, s.u.inputTokens, s.u.failures]), [["backfill", 1, 0, 1]]);
});

test("a cue that is still eligible is retried after a 429 and saved", async () => {
  const f = fixture();
  const a = api([busy, ok(9)]);
  const report = await runReembed(f.db, new OpenAILargeEmbedder("synthetic", () => {}, a.fetchImpl, 0), { maxUsd: 1 });
  assert.equal(a.sentCue.length, 2);
  assert.equal(report.saved, 1);
  assert.equal(report.deferred, 0);
});

test("a cue whose text is edited during a 429 is not sent again", async () => {
  const f = fixture();
  const a = api([busy, ok(9)], { onCue: () => { f.rows[0].cue_text = "edited words"; } });
  const report = await runReembed(f.db, new OpenAILargeEmbedder("synthetic", () => {}, a.fetchImpl, 0), { maxUsd: 1 });
  assert.equal(a.sentCue.length, 1);
  assert.equal(a.count(), 1);
  assert.equal(report.deferred, 1);
});

test("usage: a retried request counts as two API attempts, with only the tokens the API confirmed, apart from the reservation", async () => {
  const f = fixture();
  const a = api([busy, ok(1)]);
  const r = recorder();
  const report = await runReembed(f.db, new OpenAILargeEmbedder("synthetic", r.sink, a.fetchImpl, 0), { maxUsd: 1 });
  assert.equal(a.count(), 2);
  assert.equal(report.calls, 2, "every API attempt is counted");
  assert.equal(report.failedCalls, 1);
  assert.equal(report.tokens, 1, "confirmed input tokens only");
  assert.equal(report.usd, 1 / 1e6 * LARGE_PRICE_PER_M);
  assert.equal(report.reservedTokens, 2 * tokenBound(CUE), "both attempts reserved the worst case");
  assert.ok(report.reservedUsd > report.usd);
  // The admin counters get the same: two calls, one failed, one confirmed token.
  const sum = r.seen.reduce((s, x) => ({ calls: s.calls + x.u.calls, tokens: s.tokens + x.u.inputTokens, failures: s.failures + x.u.failures }), { calls: 0, tokens: 0, failures: 0 });
  assert.deepEqual(sum, { calls: 2, tokens: 1, failures: 1 });
});

test("usage: a lost answer is an attempt with no confirmed tokens, and an answer with no usage confirms none", async () => {
  const f = fixture();
  const a = api([lost, ok()]);
  const r = recorder();
  const report = await runReembed(f.db, new OpenAILargeEmbedder("synthetic", r.sink, a.fetchImpl, 0), { maxUsd: 1 });
  assert.equal(report.saved, 1);
  assert.equal(report.calls, 2);
  assert.equal(report.failedCalls, 1);
  assert.equal(report.tokens, 0);
  assert.equal(report.reservedTokens, 2 * tokenBound(CUE));
  assert.deepEqual(r.seen.map(s => [s.u.calls, s.u.inputTokens, s.u.failures]), [[1, 0, 1], [1, 0, 0]]);
});

test("usage: the server's own retries count each attempt too", async () => {
  const r = recorder();
  const a = api([busy, ok(4)]);
  await new OpenAILargeEmbedder("synthetic", r.sink, a.fetchImpl, 0).embedMany(["the user's question"], "sweep", { allowed: () => true, reserve: () => true });
  assert.deepEqual(r.seen.map(s => [s.lane, s.u.calls, s.u.inputTokens, s.u.failures]), [["sweep", 1, 0, 1], ["sweep", 1, 4, 0]]);
});
