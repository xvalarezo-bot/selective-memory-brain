// Batch C hardening: the pure parts (limits, token scope, recent sign-in,
// counting tool calls). The end-to-end checks are in test/e2e/hardening.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter } from "../../src/limiter.js";
import { DEFAULT_MAX_MEMORIES, DEFAULT_RATE_LIMITS, accountCaps, loadConfig, rateLimits } from "../../src/config.js";
import { REAUTH_WINDOW_MS, authTimeOf, recentSignIn, requestedScope, storedScope } from "../../src/auth.js";
import { MAX_BATCH, OPEN_BEFORE_ACCEPT, messageCount, toolCalls } from "../../src/app.js";

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { fn(); } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
const base = { SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "s", EMBED_PROVIDER: "hash", NODE_ENV: "test" };
const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;

test("a rate limiter counts per key, refuses past the window's max, and says how long to wait", () => {
  const l = new RateLimiter(3, 60_000);
  const t0 = 1_000_000;
  assert.equal(l.take("a", 1, t0), 0);
  assert.equal(l.take("a", 2, t0), 0);
  assert.equal(l.take("a", 1, t0 + 10_000), 50, "full: wait for the window to end");
  assert.equal(l.take("b", 1, t0 + 10_000), 0, "another account has its own window");
  assert.equal(l.take("a", 1, t0 + 60_000), 0, "a new window starts over");
  // A refused take counts nothing, and a batch bigger than the max is refused whole.
  const m = new RateLimiter(2, 1000);
  assert.equal(m.take("k", 5, 0), 1);
  assert.equal(m.take("k", 2, 0), 0);
  assert.throws(() => new RateLimiter(0, 1000), /at least 1/);
});

test("rate limits have defaults, can be set by name, and are never zero", () => {
  withEnv({ RATE_LIMIT_API_PER_MINUTE: undefined, RATE_LIMIT_MCP_PER_MINUTE: undefined, RATE_LIMIT_SWEEP_PER_MINUTE: undefined, RATE_LIMIT_WAKE_PER_MINUTE: undefined, RATE_LIMIT_IMPORT_PER_HOUR: undefined },
    () => assert.deepEqual(rateLimits(), { ...DEFAULT_RATE_LIMITS }));
  withEnv({ RATE_LIMIT_SWEEP_PER_MINUTE: "5", RATE_LIMIT_IMPORT_PER_HOUR: "2" }, () => {
    const r = rateLimits();
    assert.equal(r.sweepPerMinute, 5); assert.equal(r.importPerHour, 2);
  });
  for (const bad of ["0", "-1", "1.5", "lots"])
    withEnv({ RATE_LIMIT_WAKE_PER_MINUTE: bad }, () => assert.throws(() => rateLimits(), /RATE_LIMIT_WAKE_PER_MINUTE/, bad));
  withEnv(base, () => assert.deepEqual(loadConfig().rateLimits, rateLimits()));
});

test("the memory cap is on by default; only an explicit 0 turns it off", () => {
  assert.ok(DEFAULT_MAX_MEMORIES > 0);
  withEnv({ MAX_MEMORIES_PER_ACCOUNT: undefined }, () => assert.equal(accountCaps().maxMemories, DEFAULT_MAX_MEMORIES));
  withEnv({ MAX_MEMORIES_PER_ACCOUNT: "" }, () => assert.equal(accountCaps().maxMemories, DEFAULT_MAX_MEMORIES));
  withEnv({ MAX_MEMORIES_PER_ACCOUNT: "0" }, () => assert.equal(accountCaps().maxMemories, 0));
});

test("token scope fails closed: only exactly read or write, never a default of write", () => {
  assert.equal(storedScope("read"), "read");
  assert.equal(storedScope("write"), "write");
  for (const bad of [undefined, null, "", "Write", "WRITE", " write", "write ", "admin", "read,write", ["write"], 1, true, {}])
    assert.equal(storedScope(bad), null, String(bad));
  assert.equal(requestedScope(undefined), "read", "left out means read-only");
  assert.equal(requestedScope("write"), "write");
  for (const bad of [null, "", "Write", "all", "rw", 0]) assert.equal(requestedScope(bad), null, String(bad));
});

test("a recent sign-in is read from the token's sign-in times, which a refresh does not move", () => {
  assert.equal(authTimeOf(jwt({ amr: [{ method: "password", timestamp: 1_700_000_000 }] })), 1_700_000_000_000);
  assert.equal(authTimeOf(jwt({ amr: [{ method: "password", timestamp: 100 }, { method: "otp", timestamp: 200 }] })), 200_000, "the newest");
  for (const t of [jwt({}), jwt({ amr: "password" }), jwt({ amr: [{ timestamp: "1" }] }), "not-a-jwt", "a.!!!.b", ""])
    assert.equal(authTimeOf(t), null, t);
  const now = 2_000_000_000_000;
  assert.equal(recentSignIn(now - 60_000, now), true);
  assert.equal(recentSignIn(now - REAUTH_WINDOW_MS - 1, now), false, "too long ago");
  assert.equal(recentSignIn(now + 5 * 60_000, now), false, "in the future");
  assert.equal(recentSignIn(null, now), false, "unknown is never recent");
});

test("MCP tool calls are counted by name, in one message or a batch", () => {
  assert.deepEqual(toolCalls({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "brain_sweep", arguments: {} } }), { brain_sweep: 1 });
  assert.deepEqual(toolCalls([
    { method: "tools/call", params: { name: "brain_sweep" } },
    { method: "tools/call", params: { name: "brain_sweep" } },
    { method: "tools/call", params: { name: "brain_wake" } },
    { method: "tools/list" },
    null, "x", { method: "tools/call", params: { name: 5 } },
  ]), { brain_sweep: 2, brain_wake: 1 });
  assert.deepEqual(toolCalls(undefined), {});
});

test("a batch counts every message in it, and nothing counts as less than one", () => {
  for (const [body, n] of [[undefined, 1], [null, 1], [{}, 1], [{ method: "tools/call" }, 1], [[], 1], [[{}], 1], [[{}, null, "x", 5, []], 5], [{ length: 50 }, 1], [Array(MAX_BATCH + 1).fill({}), MAX_BATCH + 1]] as [unknown, number][])
    assert.equal(messageCount(body), n, JSON.stringify(body)?.slice(0, 60));
});

test("only the notice itself, consent and the ways out open before the beta notice is accepted", () => {
  assert.deepEqual([...OPEN_BEFORE_ACCEPT].sort(),
    ["DELETE /account", "GET /export", "GET /me", "GET /oauth/client", "POST /disclaimer/accept", "POST /legal/accept", "POST /oauth/decision"]);
});
