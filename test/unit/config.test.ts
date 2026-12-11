import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";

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
