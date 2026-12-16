import { test } from "node:test";
import assert from "node:assert/strict";
import { accountCaps, loadConfig, migrationEmbedProvider } from "../../src/config.js";

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { fn(); } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
const base = { SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "s", EMBED_PROVIDER: "hash" };

test("production refuses a plain-http public address, but allows localhost", () => {
  withEnv({ ...base, NODE_ENV: "production", PUBLIC_URL: "http://brain.example.com" }, () =>
    assert.throws(() => loadConfig(), /https/));
  withEnv({ ...base, NODE_ENV: "production", PUBLIC_URL: "https://brain.example.com/" }, () =>
    assert.equal(loadConfig().publicUrl, "https://brain.example.com"));
  withEnv({ ...base, NODE_ENV: "production", PUBLIC_URL: "http://localhost:3000" }, () =>
    assert.equal(loadConfig().publicUrl, "http://localhost:3000"));
  withEnv({ ...base, NODE_ENV: "test", PUBLIC_URL: "http://brain.example.com" }, () =>
    assert.equal(loadConfig().publicUrl, "http://brain.example.com"));
});

test("the local model's default threshold is the calibrated one", () => {
  withEnv({ ...base, EMBED_PROVIDER: "local", SEMANTIC_THRESHOLD: undefined, NODE_ENV: "test" }, () =>
    assert.equal(loadConfig().semanticThreshold, 0.4));
  withEnv({ ...base, EMBED_PROVIDER: "local", SEMANTIC_THRESHOLD: "0.55", NODE_ENV: "test" }, () =>
    assert.equal(loadConfig().semanticThreshold, 0.55));
});

test("account caps are whole numbers in plain digits, read the same by the server and the migration script", () => {
  withEnv({ MAX_MEMORIES_PER_ACCOUNT: undefined, MAX_LINKS_PER_ACCOUNT: undefined }, () =>
    assert.deepEqual(accountCaps(), { maxMemories: 10_000, maxLinks: 5000 }));
  withEnv({ MAX_MEMORIES_PER_ACCOUNT: "2000", MAX_LINKS_PER_ACCOUNT: "0" }, () =>
    assert.deepEqual(accountCaps(), { maxMemories: 2000, maxLinks: 0 }));
  for (const bad of [" 5 ", "1.5", "1e3", "-1", "0x10", "five", "99999999999"])
    withEnv({ MAX_MEMORIES_PER_ACCOUNT: bad }, () => assert.throws(() => accountCaps(), /MAX_MEMORIES_PER_ACCOUNT must be a whole number/, bad));
  withEnv({ ...base, NODE_ENV: "test", MAX_LINKS_PER_ACCOUNT: "2.5" }, () => assert.throws(() => loadConfig(), /MAX_LINKS_PER_ACCOUNT/));
});

test("the migration script's embedder must be named outright, never hash or a typo", () => {
  assert.equal(migrationEmbedProvider({ EMBED_PROVIDER: "local" }), "local");
  assert.equal(migrationEmbedProvider({ EMBED_PROVIDER: "openai", OPENAI_API_KEY: "test-key" }), "openai");
  assert.throws(() => migrationEmbedProvider({ EMBED_PROVIDER: "hash" }), /hash is for tests/);
  assert.throws(() => migrationEmbedProvider({}), /must be set to local or openai/);
  assert.throws(() => migrationEmbedProvider({ EMBED_PROVIDER: "locall" }), /must be set to local or openai/);
  assert.throws(() => migrationEmbedProvider({ EMBED_PROVIDER: "openai" }), /needs OPENAI_API_KEY/);
});
