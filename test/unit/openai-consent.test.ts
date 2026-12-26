// The OpenAI client can't be called without asking whether the text may go,
// and asks before every request. No network; the API is a stand-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConsentMissing, OPENAI_BATCH, OpenAILargeEmbedder, RECALL_DIM } from "../../src/embeddings.js";
import { OPENAI_CONSENT_VERSION, answerProblem, settleProblem } from "../../src/openai-consent.js";
import { loadConfig, migrationEmbedProvider } from "../../src/config.js";
import { STRINGS } from "../../web/src/i18n.js";

const vector = [1, ...Array<number>(RECALL_DIM - 1).fill(0)];
function api(status = 200) {
  const calls: string[][] = [];
  const fetchImpl = (async (_: unknown, init?: RequestInit) => {
    const texts: string[] = JSON.parse(String(init?.body)).input;
    calls.push(texts);
    return status === 200 ? Response.json({ data: texts.map((_, index) => ({ index, embedding: vector })) }) : new Response("busy", { status });
  }) as unknown as typeof fetch;
  return { calls, client: new OpenAILargeEmbedder("synthetic", () => {}, fetchImpl, 0) };
}

test("anything but a clear yes sends nothing: no, an error, a truthy answer, or nobody asked", async () => {
  for (const opts of [{ allowed: () => false }, { allowed: async () => { throw new Error("database down"); } }, { allowed: () => "yes" }, { allowed: () => 1 }, {}, undefined]) {
    const a = api();
    await assert.rejects(a.client.embedMany(["private words"], "sweep", opts as any), ConsentMissing);
    assert.equal(a.calls.length, 0, JSON.stringify(opts));
  }
});

test("it is asked again before every batch and before a retry", async () => {
  const texts = Array.from({ length: OPENAI_BATCH * 2 }, (_, i) => `cue ${i}`);
  const a = api();
  let asked = 0;
  await assert.rejects(a.client.embedMany(texts, "backfill", { allowed: () => ++asked === 1 }), ConsentMissing);
  assert.deepEqual(a.calls.map(c => c.length), [OPENAI_BATCH], "the second batch never left");
  const b = api(429);
  asked = 0;
  await assert.rejects(b.client.embedMany(["x"], "sweep", { allowed: () => ++asked === 1 }), ConsentMissing);
  assert.equal(b.calls.length, 1, "no retry");
});

test("a yes must be to the current wording; a no is always taken", () => {
  const ok = { account: "a", agree: true, version: OPENAI_CONSENT_VERSION, source: "notice", lang: "en", mark: null as unknown };
  const mark = "0b9f0d54-3c0e-4a34-9a53-0c1f6f0c7a11";
  assert.equal(answerProblem(ok), null);
  assert.equal(answerProblem({ ...ok, mark }), null);
  assert.equal(answerProblem({ ...ok, agree: false, version: "older" }), null);
  for (const bad of [{ version: "older" }, { agree: 1 }, { agree: undefined }, { source: "carried_over" }, { source: "signup" }, { lang: "fr" }, { account: undefined }, { account: "" },
    // A yes that doesn't say what its page showed can't be put in order, so it is none.
    { mark: undefined }, { mark: "" }, { mark: 1 }, { mark: [mark] }, { mark: `${mark} ` }]) assert.ok(answerProblem({ ...ok, ...bad }), JSON.stringify(bad));
  // Settling takes a lost no with all that came with it, or nothing.
  for (const good of [{}, { stop: { source: "settings", lang: "es", mark } }, { stop: { source: "notice", lang: "en", mark: null } }]) assert.equal(settleProblem({ account: "a", ...good }), null);
  for (const bad of [{ account: "" }, { stop: null }, { stop: true }, { stop: {} }, { stop: { source: "settings", lang: "en" } }, { stop: { source: "carried_over", lang: "en", mark } }]) assert.ok(settleProblem({ account: "a", ...bad }), JSON.stringify(bad));
});

test("the server and the importer refuse the embedder that would send every account's text", t => {
  const env = { SUPABASE_URL: "https://example.invalid", SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "s", OPENAI_API_KEY: "synthetic", EMBED_PROVIDER: "openai" };
  const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  t.after(() => { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  Object.assign(process.env, env);
  assert.throws(() => loadConfig(), /EMBED_PROVIDER=openai is no longer supported/);
  assert.throws(() => migrationEmbedProvider(), /no longer supported/);
});

test("the wording names what is sent, that it is optional and where to change it, in both languages", () => {
  for (const [lang, res] of [["en", [/OpenAI/, /every message/, /8,000/, /every search/, /200 characters/, /longer details are not sent/]], ["es", [/OpenAI/, /cada mensaje/, /8\.000/, /cada búsqueda/, /200 caracteres/, /No se envían los detalles/]]] as const)
    for (const re of res) assert.match(STRINGS[lang].openai.what, re);
  assert.match(STRINGS.en.openai.otherwise, /none of this goes to OpenAI.*everything else works the same.*Privacy & data/);
  assert.match(STRINGS.en.openai.title, /optional/);
});
