// Isolated local Supabase, synthetic accounts. Compare deltas because the
// other test files create their own accounts in this same database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import type { AdminOverview } from "../../src/admin.js";
import { admin, mcp, personalToken, signUp, startServer, web } from "./harness.js";

test("only the configured web owner can see service aggregates, including MCP errors", async t => {
  const owner = await signUp();
  const h = await startServer({ adminOwnerId: owner.id });
  t.after(() => h.stop());
  const get = async () => {
    const r = await web<AdminOverview>(h, owner, "/admin");
    assert.equal(r.status, 200);
    return r.body;
  };
  const before = await get();
  const user = await signUp();
  assert.equal((await web(h, owner, "/me")).body.is_admin, true);
  assert.equal((await web(h, user, "/me")).body.is_admin, undefined);
  assert.equal((await web(h, user, "/admin")).status, 404);
  assert.equal((await web(h, null, "/admin")).status, 401);
  const { token } = await personalToken(h, user, "write", "Private Label");
  const app = await mcp(h, token);
  t.after(() => app.close());
  const memory = { summary: "Velvet bicycle secret", body: "Synthetic body only", cues: ["bluebonnet", "bicycle"] };
  for (const tool of ["brain_write", "brain_checkpoint"]) {
    const r = await app.call(tool, { memories: [memory] });
    assert.equal(r.isError, false, r.text);
  }
  assert.equal((await app.call("brain_sweep", { message: "bluebonnet" })).isError, false);
  assert.equal((await app.call("brain_recall", { query: "bluebonnet" })).isError, false);
  assert.equal((await app.call("brain_recall", {})).isError, true);
  const after = await get();
  assert.equal(after.accounts, before.accounts + 1);
  assert.equal(after.models, before.models + 1);
  assert.equal(after.distribution[1], before.distribution[1] + 1);
  assert.equal(after.distribution.reduce((n, v) => n + v, 0), after.accounts);
  assert.ok(after.active_1d >= 2 && after.active_30d >= after.active_7d && after.active_7d >= after.active_1d);
  assert.ok(after.db_bytes > 0);
  assert.equal(after.days.length, 30);
  for (const key of ["signups", "memories"] as const)
    assert.equal(after.days.at(-1)![key], before.days.at(-1)![key] + 1);
  for (const [operation, calls, errors] of [["write",2,0], ["sweep",1,0], ["recall",2,1]] as const) {
    const prev = before.operations.find(r => r.operation === operation);
    const now = after.operations.find(r => r.operation === operation)!;
    assert.equal(now.calls - (prev?.calls ?? 0), calls);
    assert.equal(now.errors - (prev?.errors ?? 0), errors);
    assert.ok(now.elapsed_ms >= 0);
  }
  for (const value of [owner.id, user.id, owner.email, user.email, token, "Private Label", memory.summary, memory.body, "bluebonnet"])
    assert.ok(!JSON.stringify(after).includes(value));

  // Even the owner must use the server. Browser credentials cannot query
  // aggregate tables directly, call the report RPC or forge counter values.
  for (const jwt of [null, user.jwt, owner.jwt]) {
    const db = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, {
      auth: { persistSession: false },
      global: { headers: jwt ? { Authorization: "Bearer " + jwt } : {} },
    });
    assert.ok((await db.rpc("admin_overview")).error);
    assert.ok((await db.rpc("admin_count", { p_operation: "sweep", p_ms: 0, p_failed: false })).error);
    assert.ok((await db.from("admin_daily").select("*")).error);
  }
  assert.ok((await admin().rpc("admin_count", { p_operation: "arbitrary", p_ms: 0, p_failed: false })).error);
});
