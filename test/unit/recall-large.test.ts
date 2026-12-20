// The larger recall space: its settings, the OpenAI text-embedding-3-large
// client (with a stand-in for the API, so no key and no network) and the
// token counter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recallConfig, LARGE_RECALL_DEFAULTS } from "../../src/config.js";
import { HashLargeEmbedder, OpenAILargeEmbedder, OPENAI_BATCH, RECALL_DIM, RECALL_MODEL, cosine, hashEmbed,
  type EmbeddingCall, type UsagePurpose } from "../../src/embeddings.js";
import { EmbeddingUsage } from "../../src/embedding-usage.js";

const KEY = "sk-test-not-a-real-key-123";

test("recall stays on the 384-number vectors unless RECALL_EMBEDDER turns the larger space on", () => {
  assert.equal(recallConfig({}), null);
  assert.equal(recallConfig({ RECALL_EMBEDDER: "" }), null);
  assert.equal(recallConfig({ RECALL_EMBEDDER: "off" }), null);
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai" }), /must be off, openai-large or hash-large/);
});

test("openai-large needs a key, and defaults to the measured rule: top 2 + floor 0.40", () => {
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai-large" }), /needs OPENAI_API_KEY/);
  assert.throws(() => recallConfig({ RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: "  " }), /needs OPENAI_API_KEY/);
  assert.deepEqual(recallConfig({ RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: KEY }), { provider: "openai-large", floor: 0.4, top: 2 });
  assert.deepEqual(LARGE_RECALL_DEFAULTS, { floor: 0.4, top: 2 });
});

test("the floor and the top can be overridden, and a bad value is refused rather than guessed", () => {
  const base = { RECALL_EMBEDDER: "openai-large", OPENAI_API_KEY: KEY };
  assert.deepEqual(recallConfig({ ...base, RECALL_FLOOR: "0.38", RECALL_TOP: "0" }), { provider: "openai-large", floor: 0.38, top: 0 });
  for (const bad of ["1.5", "-0.1", "abc", "0.4x", "1e-1"]) assert.throws(() => recallConfig({ ...base, RECALL_FLOOR: bad }), /RECALL_FLOOR/, bad);
  for (const bad of ["2.5", "-1", "51", " 2", "two"]) assert.throws(() => recallConfig({ ...base, RECALL_TOP: bad }), /RECALL_TOP/, bad);
});

test("the test-only hash space is refused in production", () => {
  assert.deepEqual(recallConfig({ RECALL_EMBEDDER: "hash-large" }), { provider: "hash-large", floor: 0.4, top: 2 });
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
  const seen: { purpose: UsagePurpose; call: EmbeddingCall }[] = [];
  return { seen, sink: (purpose: UsagePurpose, call: EmbeddingCall) => { seen.push({ purpose, call }); } };
}

test("3-large is called the way the benchmark measured it: the model at full size, no dimensions setting", async () => {
  const { calls, fetchImpl } = fakeApi([b => vectors(b)]);
  const r = recorder();
  const out = await new OpenAILargeEmbedder(KEY, r.sink, fetchImpl, 0).embedMany(["first", "second"], "query");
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
  assert.deepEqual(r.seen, [{ purpose: "query", call: { model: RECALL_MODEL, inputs: 2, tokens: 14, ok: true } }]);
});

test("many texts go in batches, and each batch's tokens are counted", async () => {
  const { calls, fetchImpl } = fakeApi([b => vectors(b)]);
  const r = recorder();
  const texts = Array.from({ length: OPENAI_BATCH * 2 + 30 }, (_, i) => `cue ${i}`);
  const out = await new OpenAILargeEmbedder(KEY, r.sink, fetchImpl, 0).embedMany(texts, "backfill");
  assert.equal(out.length, texts.length);
  assert.deepEqual(calls.map(c => c.body.input.length), [OPENAI_BATCH, OPENAI_BATCH, 30]);
  assert.deepEqual(r.seen.map(s => [s.purpose, s.call.inputs, s.call.tokens]), [["backfill", 100, 700], ["backfill", 100, 700], ["backfill", 30, 210]]);
});

test("a busy API gets one more try; a refused key does not, and its error names only the status", async () => {
  const busy = fakeApi([() => new Response("slow down", { status: 429 }), b => vectors(b)]);
  const r1 = recorder();
  assert.equal((await new OpenAILargeEmbedder(KEY, r1.sink, busy.fetchImpl, 0).embedMany(["x"], "query")).length, 1);
  assert.equal(busy.calls.length, 2);

  const refused = fakeApi([() => new Response(`{"error":"Incorrect API key provided: ${KEY} for text: secret cue words"}`, { status: 401 })]);
  const r2 = recorder();
  await assert.rejects(new OpenAILargeEmbedder(KEY, r2.sink, refused.fetchImpl, 0).embedMany(["secret cue words"], "query"), (err: Error) => {
    assert.equal(err.message, "embedding API error 401");
    assert.ok(!err.message.includes(KEY) && !err.message.includes("secret cue words"));
    return true;
  });
  assert.equal(refused.calls.length, 1);
  assert.deepEqual(r2.seen.map(s => s.call.ok), [false]);
});

test("an answer of the wrong size or shape is refused, and a network failure is retried once", async () => {
  const short = fakeApi([b => vectors(b, 1536)]);
  await assert.rejects(new OpenAILargeEmbedder(KEY, () => {}, short.fetchImpl, 0).embedMany(["x"], "query"), /unexpected embedding API response/);
  let n = 0;
  const down = (async () => { n++; throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  const r = recorder();
  await assert.rejects(new OpenAILargeEmbedder(KEY, r.sink, down, 0).embedMany(["x"], "query"), /unreachable \(network error\)/);
  assert.equal(n, 2);
  assert.equal(r.seen.length, 1);
  assert.throws(() => new OpenAILargeEmbedder(""), /needs OPENAI_API_KEY/);
});

/** A stand-in database that records embedding_usage_add calls. */
function fakeDb(fail = 0) {
  const adds: Record<string, unknown>[] = [];
  let failures = fail;
  const db = { rpc: async (name: string, args: Record<string, unknown>) => {
    assert.equal(name, "embedding_usage_add");
    if (failures > 0) { failures--; return { data: null, error: { message: "database away" } }; }
    adds.push(args);
    return { data: null, error: null };
  } };
  return { adds, db: db as any };
}

test("the token counter adds calls up by day, model and purpose, and saves only counts", async () => {
  const { adds, db } = fakeDb();
  const u = new EmbeddingUsage(db, 60_000, () => new Date("2026-12-21T03:00:00Z"));
  u.record("query", { model: RECALL_MODEL, inputs: 1, tokens: 12, ok: true });
  u.record("query", { model: RECALL_MODEL, inputs: 1, tokens: 0, ok: false });
  u.record("backfill", { model: RECALL_MODEL, inputs: 40, tokens: 400, ok: true });
  await u.close();
  assert.deepEqual(adds.sort((a, b) => String(a.p_purpose).localeCompare(String(b.p_purpose))), [
    { p_day: "2026-12-21", p_model: RECALL_MODEL, p_purpose: "backfill", p_calls: 1, p_errors: 0, p_inputs: 40, p_tokens: 400 },
    { p_day: "2026-12-21", p_model: RECALL_MODEL, p_purpose: "query", p_calls: 2, p_errors: 1, p_inputs: 2, p_tokens: 12 },
  ]);
  assert.deepEqual(u.sinceStart.get("query"), { calls: 2, errors: 1, inputs: 2, tokens: 12 });
  // Nothing left to save: a second close adds nothing.
  await u.close();
  assert.equal(adds.length, 2);
});

test("counts that could not be saved are kept and saved on the next try", async () => {
  const { adds, db } = fakeDb(1);
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    const u = new EmbeddingUsage(db, 60_000, () => new Date("2026-12-21T03:00:00Z"));
    u.record("reembed", { model: RECALL_MODEL, inputs: 50, tokens: 500, ok: true });
    await u.flush();
    assert.equal(adds.length, 0);
    u.record("reembed", { model: RECALL_MODEL, inputs: 50, tokens: 450, ok: true });
    await u.close();
    assert.deepEqual(adds, [{ p_day: "2026-12-21", p_model: RECALL_MODEL, p_purpose: "reembed", p_calls: 2, p_errors: 0, p_inputs: 100, p_tokens: 950 }]);
  } finally { console.error = origError; }
  assert.equal(errors.length, 1);
});
