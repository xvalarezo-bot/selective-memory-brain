// The larger recall space: its settings, the OpenAI text-embedding-3-large
// client (with a stand-in for the API, so no key and no network) and how its
// usage reaches the admin counters (recordEmbeddingUsage).
import { test } from "node:test";
import assert from "node:assert/strict";
import { recallConfig, noticeTime, LARGE_RECALL_DEFAULTS } from "../../src/config.js";
import { HashLargeEmbedder, OpenAILargeEmbedder, OPENAI_BATCH, RECALL_DIM, RECALL_MODEL, cosine, hashEmbed, isRecallVector } from "../../src/embeddings.js";
import { tokenBound } from "../../src/reembed.js";
import { AdminCounters, type EmbeddingLane, type EmbeddingUsage } from "../../src/admin-counters.js";

/** An account that agreed. */
const YES = { allowed: () => true, reserve: () => true };
const KEY = "sk-test-not-a-real-key-123";

test("recall stays on the 384-number vectors unless RECALL_EMBEDDER turns the larger space on", () => {
  assert.equal(recallConfig({}), null);
  assert.equal(recallConfig({ RECALL_EMBEDDER: "" }), null);
  assert.equal(recallConfig({ RECALL_EMBEDDER: "off" }), null);
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai" }), /must be off, openai-large or hash-large/);
});

const FROM = "2027-01-05T15:00:00Z";

test("openai-large needs a key and the notice date, and defaults to the measured rule: top 2 + floor 0.40", () => {
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai-large", RECALL_OPENAI_FROM: FROM }), /needs OPENAI_API_KEY/);
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: "  ", RECALL_OPENAI_FROM: FROM }), /needs OPENAI_API_KEY/);
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: KEY }), /needs RECALL_OPENAI_FROM/);
  for (const bad of ["2027-01-05", "tomorrow", "2027-01-05T15:00:00+01:00", "2027-13-45T99:00:00Z"])
    assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: KEY, RECALL_OPENAI_FROM: bad }), /RECALL_OPENAI_FROM/, bad);
  assert.deepEqual(recallConfig({ RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: KEY, RECALL_OPENAI_FROM: FROM }),
    { provider: "openai-large", floor: 0.4, top: 2, startsAt: Date.parse(FROM) });
  assert.deepEqual(LARGE_RECALL_DEFAULTS, { floor: 0.4, top: 2 });
});

test("the floor and the top can be overridden, and a bad value is refused rather than guessed", () => {
  const base = { RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: KEY, RECALL_OPENAI_FROM: FROM };
  assert.deepEqual(recallConfig({ ...base, RECALL_FLOOR: "0.38", RECALL_TOP: "0" }), { provider: "openai-large", floor: 0.38, top: 0, startsAt: Date.parse(FROM) });
  for (const bad of ["1.5", "-0.1", "abc", "0.4x", "1e-1"]) assert.throws(() => recallConfig({ ...base, RECALL_FLOOR: bad }), /RECALL_FLOOR/, bad);
  for (const bad of ["2.5", "-1", "51", " 2", "two"]) assert.throws(() => recallConfig({ ...base, RECALL_TOP: bad }), /RECALL_TOP/, bad);
});

test("the test-only hash space is refused in production", () => {
  assert.deepEqual(recallConfig({ RECALL_EMBEDDER: "hash-large" }), { provider: "hash-large", floor: 0.4, top: 2, startsAt: 0 });
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "hash-large", NODE_ENV: "production" }), /tests only/);
});

test("the hash stand-in makes 3,072 normalized numbers, and still matches shared words", async () => {
  const v = hashEmbed("salt water taffy", RECALL_DIM);
  assert.equal(v.length, RECALL_DIM);
  assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-9);
  const [a, b, c] = await new HashLargeEmbedder().embedMany(["salt water taffy", "I love salt water taffy", "quarterly tax filing"]);
  assert.ok(cosine(a, b) > cosine(a, c));
});

/** A stand-in for the embeddings API that records each request. */
function fakeApi(answers: ((body: any) => Response)[]) {
  const calls: { url: string; init: RequestInit; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, init, body });
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    return next(body);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const vectors = (body: any, dim = RECALL_DIM) => new Response(JSON.stringify({
  data: (body.input as string[]).map((_, i) => ({ index: i, embedding: new Array(dim).fill(0).map((__, k) => (k === i % dim ? 1 : 0)) })).reverse(),
  usage: { prompt_tokens: 7 * body.input.length, total_tokens: 7 * body.input.length },
}), { status: 200, headers: { "Content-Type": "application/json" } });

function recorder() {
  const seen: { lane: EmbeddingLane; u: EmbeddingUsage }[] = [];
  return { seen, sink: (lane: EmbeddingLane, u: EmbeddingUsage) => { seen.push({ lane, u }); } };
}

test("3-large is called the way the benchmark measured it: the model at full size, no dimensions setting", async () => {
  const { calls, fetchImpl } = fakeApi([b => vectors(b)]);
  const r = recorder();
  const out = await new OpenAILargeEmbedder(KEY, r.sink, fetchImpl, 0).embedMany(["first", "second"], "sweep", YES);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.openai.com/v1/embeddings");
  assert.deepEqual(Object.keys(calls[0].body).sort(), ["input", "model"]);
  assert.equal(calls[0].body.model, RECALL_MODEL);
  assert.equal(RECALL_MODEL, "text-embedding-3-large");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
  // Answers are put back in input order, whatever order they came in.
  assert.equal(out.length, 2);
  assert.equal(out[0][0], 1);
  assert.equal(out[1][1], 1);
  assert.deepEqual(r.seen, [{ lane: "sweep", u: { provider: "openai", model: RECALL_MODEL, calls: 1, inputTokens: 14, failures: 0 } }]);
});

test("many texts go in batches, and each batch's tokens are counted", async () => {
  const { calls, fetchImpl } = fakeApi([b => vectors(b)]);
  const r = recorder();
  const texts = Array.from({ length: OPENAI_BATCH * 2 + 30 }, (_, i) => `cue ${i}`);
  const out = await new OpenAILargeEmbedder(KEY, r.sink, fetchImpl, 0).embedMany(texts, "backfill", YES);
  assert.equal(out.length, texts.length);
  assert.deepEqual(calls.map(c => c.body.input.length), [OPENAI_BATCH, OPENAI_BATCH, 30]);
  assert.deepEqual(r.seen.map(s => [s.lane, s.u.calls, s.u.inputTokens]), [["backfill", 1, 700], ["backfill", 1, 700], ["backfill", 1, 210]]);
});

test("a busy API gets one more try; a refused key does not, and its error names only the status", async () => {
  const busy = fakeApi([() => new Response("slow down", { status: 429 }), b => vectors(b)]);
  const r1 = recorder();
  assert.equal((await new OpenAILargeEmbedder(KEY, r1.sink, busy.fetchImpl, 0).embedMany(["x"], "sweep", YES)).length, 1);
  assert.equal(busy.calls.length, 2);

  const refused = fakeApi([() => new Response(`{"error":"Incorrect API key provided: ${KEY} for text: secret cue words"}`, { status: 401 })]);
  const r2 = recorder();
  await assert.rejects(new OpenAILargeEmbedder(KEY, r2.sink, refused.fetchImpl, 0).embedMany(["secret cue words"], "sweep", YES), (err: Error) => {
    assert.equal(err.message, "embedding API error 401");
    assert.ok(!err.message.includes(KEY) && !err.message.includes("secret cue words"));
    return true;
  });
  assert.equal(refused.calls.length, 1);
  assert.deepEqual(r2.seen.map(s => s.u.failures), [1]);
});

test("an answer of the wrong size or shape is refused, and a network failure is retried once", async () => {
  const short = fakeApi([b => vectors(b, 1536)]);
  await assert.rejects(new OpenAILargeEmbedder(KEY, () => {}, short.fetchImpl, 0).embedMany(["x"], "sweep", YES), /unexpected embedding API response/);
  let n = 0;
  const down = (async () => { n++; throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  const r = recorder();
  await assert.rejects(new OpenAILargeEmbedder(KEY, r.sink, down, 0).embedMany(["x"], "sweep", YES), /unreachable \(network error\)/);
  assert.equal(n, 2);
  assert.deepEqual(r.seen.map(s => s.u.failures), [1, 1], "each attempt is counted");
  assert.throws(() => new OpenAILargeEmbedder(""), /needs OPENAI_API_KEY/);
});

type Batch = { p_writer: string; p_rows: unknown[]; p_embeddings?: Record<string, unknown>[] };
function sink(save: (b: Batch) => Promise<{ error: unknown }>) {
  return { rpc(name: string, batch: Batch) {
    assert.equal(name, "admin_count");
    return { abortSignal: () => save(batch) };
  } } as any;
}
const use = (o: Partial<EmbeddingUsage> = {}): EmbeddingUsage =>
  ({ provider: "openai", model: RECALL_MODEL, calls: 1, inputTokens: 10, failures: 0, ...o });

test("embedding usage goes in the admin counters' own batch, added up by day, lane, provider and model", async () => {
  const sent: Batch[] = [];
  const c = new AdminCounters(sink(async b => { sent.push(b); return { error: null }; }), () => Date.parse("2026-12-21T03:00:00Z"));
  c.recordEmbeddingUsage("sweep", use({ inputTokens: 12 }));
  c.recordEmbeddingUsage("sweep", use({ inputTokens: 0, failures: 1 }));
  c.recordEmbeddingUsage("backfill", use({ inputTokens: 400 }));
  c.record("sweep", "ok", 20);
  assert.ok(await c.flush());
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["p_embeddings", "p_rows", "p_writer"]);
  assert.deepEqual(sent[0].p_embeddings, [
    { day: "2026-12-21", lane: "sweep", provider: "openai", model: RECALL_MODEL, calls: 2, input_tokens: 12, failures: 1 },
    { day: "2026-12-21", lane: "backfill", provider: "openai", model: RECALL_MODEL, calls: 1, input_tokens: 400, failures: 0 },
  ]);
  assert.equal(sent[0].p_rows.length, 1);
  // Nothing new: nothing sent. With only operations dirty, the batch is as before.
  assert.ok(await c.flush());
  assert.equal(sent.length, 1);
  c.record("web", "ok", 1);
  assert.ok(await c.flush());
  assert.deepEqual(Object.keys(sent[1]).sort(), ["p_rows", "p_writer"]);
});

test("embedding counts that could not be saved stay queued, and only numbers and fixed labels are kept", async () => {
  const sent: Batch[] = [];
  const c = new AdminCounters(sink(async b => { sent.push(b); return { error: sent.length === 1 ? new Error("away") : null }; }),
    () => Date.parse("2026-12-21T03:00:00Z"));
  c.recordEmbeddingUsage("recall", use({ inputTokens: 5 }));
  assert.equal(await c.flush(), false);
  c.recordEmbeddingUsage("recall", use({ inputTokens: 7 }));
  assert.ok(await c.flush());
  assert.deepEqual(sent[1].p_embeddings, [{ day: "2026-12-21", lane: "recall", provider: "openai", model: RECALL_MODEL, calls: 2, input_tokens: 12, failures: 0 }]);
  // A label that isn't a plain server-made name, or a call count of zero, is not counted.
  c.recordEmbeddingUsage("write", use({ model: "Some Text the user wrote" }));
  c.recordEmbeddingUsage("write", use({ calls: 0 }));
  c.recordEmbeddingUsage("write", use({ calls: 1, failures: 5, inputTokens: -3 }));
  assert.ok(await c.flush());
  assert.deepEqual(sent[2].p_embeddings, [{ day: "2026-12-21", lane: "write", provider: "openai", model: RECALL_MODEL, calls: 1, input_tokens: 0, failures: 1 }]);
});

test("the spend bound holds for any language: at least the UTF-8 bytes, never below one token", () => {
  assert.equal(tokenBound(""), 1);
  assert.equal(tokenBound("x"), 2);
  assert.equal(tokenBound("ñ"), 3);
  assert.equal(tokenBound("記憶"), 7);
  assert.equal(tokenBound("🧠"), 5);
  // A typical cue is far under its bound (about 4 characters a token).
  const cue = "renew the harbor lease before March";
  assert.ok(tokenBound(cue) >= cue.length);
});

test("only 3,072 finite numbers with some length count as a vector", () => {
  const ok = new Array(RECALL_DIM).fill(0); ok[5] = 0.3;
  assert.ok(isRecallVector(ok));
  assert.ok(!isRecallVector(new Array(RECALL_DIM).fill(0)));
  assert.ok(!isRecallVector(ok.slice(1)));
  for (const bad of [NaN, Infinity, null, "0.1"]) { const v = ok.slice(); v[9] = bad as any; assert.ok(!isRecallVector(v), String(bad)); }
  assert.ok(!isRecallVector(null));
});

test("the notice date is read one strict way: a full UTC time that is a real date", () => {
  assert.equal(noticeTime("2027-01-05T15:00:00Z"), Date.parse("2027-01-05T15:00:00Z"));
  assert.equal(noticeTime("2027-01-05T15:00Z"), Date.parse("2027-01-05T15:00:00Z"));
  assert.equal(noticeTime(" 2027-01-05T15:00:00.5Z "), Date.parse("2027-01-05T15:00:00.500Z"));
  for (const bad of ["0", "2027", "2027-01-05", "1735689600000", "2027-02-30T00:00:00Z", "2027-01-05T24:00:00Z",
    "2027-01-05T15:00:00+00:00", "1970-01-01T00:00:00Z", "", "tomorrow"])
    assert.throws(() => noticeTime(bad), /RECALL_OPENAI_FROM/, bad);
});
