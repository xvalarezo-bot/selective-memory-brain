// Isolated local Supabase, synthetic accounts. Compare deltas because the
// other test files create their own accounts in this same database.
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import type { AdminOverview } from "../../src/admin.js";
import { admin, mcp, personalToken, signUp, startServer, web } from "./harness.js";

test("only the configured web owner can see service aggregates, with separate refusals and server failures", async t => {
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
  // Include a web refusal in the immediate read, without a timer or sleep.
  assert.equal((await web(h, user, "/missing-test-page")).status, 404);
  const after = await get();
  assert.equal(after.counters_pending, false);
  assert.equal(after.accounts, before.accounts + 1);
  assert.equal(after.connected_apps, before.connected_apps + 1);
  assert.equal(after.distribution[1], before.distribution[1] + 1);
  assert.equal(after.distribution.reduce((n, v) => n + v, 0), after.accounts);
  assert.ok(after.active_1d >= 2 && after.active_30d >= after.active_7d && after.active_7d >= after.active_1d);
  assert.ok(after.db_bytes > 0);
  assert.equal(after.days.length, 30);
  for (const key of ["signups", "memories"] as const)
    assert.equal(after.days.at(-1)![key], before.days.at(-1)![key] + 1);
  for (const [operation, calls, refused] of [["write",2,0], ["sweep",1,0], ["recall",2,1]] as const) {
    const prev = before.operations.find(r => r.operation === operation);
    const now = after.operations.find(r => r.operation === operation)!;
    assert.equal(now.calls - (prev?.calls ?? 0), calls);
    assert.equal(now.refused - (prev?.refused ?? 0), refused);
    assert.equal(now.failures - (prev?.failures ?? 0), 0);
    assert.ok(now.elapsed_ms >= 0);
  }
  const webTotals = after.operations.find(r => r.operation === "web")!;
  assert.equal(webTotals.refused - (before.operations.find(r => r.operation === "web")?.refused ?? 0), 1);
  assert.deepEqual((await get()).operations, after.operations, "a second report never counts itself");
  for (const value of [owner.id, user.id, owner.email, user.email, token, "Private Label", memory.summary, memory.body, "bluebonnet"])
    assert.ok(!JSON.stringify(after).includes(value));

  // Even the owner must use the server. Browser credentials cannot query
  // aggregate tables directly, call the report RPC or forge counter values.
  const batch = {
    p_writer: randomUUID(), p_rows: [{
      day: after.days.at(-1)!.day, operation: "write", calls: 4, refused: 1, failures: 1, elapsed_ms: 75,
    }],
  };
  for (const jwt of [null, user.jwt, owner.jwt]) {
    const db = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, {
      auth: { persistSession: false },
      global: { headers: jwt ? { Authorization: "Bearer " + jwt } : {} },
    });
    assert.ok((await db.rpc("admin_overview")).error);
    assert.ok((await db.rpc("admin_count", batch)).error);
    assert.ok((await db.from("admin_daily").select("*")).error);
  }
  const other = { ...batch, p_writer: randomUUID() };
  const db = admin();
  // Seed expired and boundary rows without going through automatic cleanup.
  const cutoff = after.days[0].day;
  const expired = new Date(Date.parse(cutoff) - 86400000).toISOString().slice(0, 10);
  const writer = randomUUID();
  assert.ifError((await db.from("admin_daily").insert([expired, cutoff].map(day =>
    ({ ...batch.p_rows[0], writer, day })))).error);
  const old = { ...batch, p_rows: [{ ...batch.p_rows[0], calls: 3 }] };
  for (const b of [batch, batch, old, other]) assert.ifError((await db.rpc("admin_count", b)).error);
  const retained = await db.from("admin_daily").select("day").eq("writer", writer);
  assert.ifError(retained.error);
  assert.deepEqual(retained.data, [{ day: cutoff }]);
  const write = (r: AdminOverview) => r.operations.find(row => row.operation === "write")!;
  const latest = await get();
  assert.equal(write(latest).calls - write(after).calls, 8, "two writers, no replay or rollback");
  assert.equal(write(latest).failures - write(after).failures, 2);
  assert.equal(write(latest).refused - write(after).refused, 2);
  assert.equal(write(latest).elapsed_ms - write(after).elapsed_ms, 150);
  assert.ok(!JSON.stringify(latest).includes(batch.p_writer));
  const invalid = { ...batch, p_rows: [{ ...batch.p_rows[0], operation: "arbitrary" }] };
  assert.ok((await db.rpc("admin_count", invalid)).error);
});

test("only owner connections can discover and call aggregate telemetry, matching seven UTC days on the dashboard", async t => {
  const owner = await signUp();
  const other = await signUp();
  const h = await startServer({ adminOwnerId: owner.id });
  const disabled = await startServer();
  t.after(async () => { await h.stop(); await disabled.stop(); });
  const tool = "brain_admin_telemetry";
  const token = (await personalToken(h, owner, "read", "Private Reader")).token;
  const foreign = (await personalToken(h, other, "write", "Xavier")).token;
  const reader = await mcp(h, token);
  const outsider = await mcp(h, foreign);
  const off = await mcp(disabled, token);
  t.after(async () => { await Promise.all([reader.close(), outsider.close(), off.close()]); });

  for (const client of [outsider, off]) {
    assert.ok(!(await client.client.listTools()).tools.some(x => x.name === tool));
    for (const args of [{}, { actor: "Xavier", owner_id: owner.id }]) {
      const denied = await client.call(tool, args);
      assert.equal(denied.isError, true);
      assert.doesNotMatch(denied.text, /db_bytes|input_tokens|accounts/);
    }
  }
  assert.ok((await reader.client.listTools()).tools.some(x => x.name === tool && x.annotations?.readOnlyHint));
  assert.equal((await reader.call(tool, { owner_id: other.id })).isError, true);
  const before = (await web<AdminOverview>(h, owner, "/admin")).body;
  const day = before.days.at(-1)!.day;
  const first = before.days.at(-7)!.day;
  const expired = before.days.at(-8)!.day;
  const db = admin();
  const writer = randomUUID();
  const usage = { provider: "openai", model: "text-embedding-3-large", lane: "sweep", calls: 5, failures: 1 };
  const batch = {
    p_writer: writer,
    p_rows: [
      { day, operation: "recall", calls: 3, refused: 0, failures: 1, elapsed_ms: 45 },
      { day: first, operation: "recall", calls: 1, refused: 0, failures: 0, elapsed_ms: 75 },
      { day: expired, operation: "recall", calls: 90, refused: 0, failures: 0, elapsed_ms: 900 },
    ],
    p_embeddings: [
      { ...usage, day, input_tokens: 250000 }, { ...usage, day: first, input_tokens: 500000 },
      { ...usage, day: expired, input_tokens: 999999 },
      { ...usage, day, lane: "backfill", input_tokens: 1 },
    ],
  };
  for (const snapshot of [batch, batch, {
    p_writer: randomUUID(), p_rows: [], p_embeddings: [batch.p_embeddings[0]],
  }]) assert.ifError((await db.rpc("admin_count", snapshot)).error);
  const result = await reader.call(tool);
  assert.equal(result.isError, false, result.text);
  const data = JSON.parse(result.text);
  const after = (await web<AdminOverview>(h, owner, "/admin")).body;
  assert.equal(data.accounts, after.accounts);
  assert.ok(data.db_bytes > 0);
  assert.ok(before.embeddings);
  assert.equal(data.embeddings_available, 1);
  assert.deepEqual(data.embeddings, after.embeddings);
  assert.equal(data.embeddings.sweep.input_tokens - before.embeddings.sweep.input_tokens, 1000000);
  assert.equal(data.embeddings.sweep.calls - before.embeddings.sweep.calls, 15);
  assert.equal(data.embeddings.sweep.failures - before.embeddings.sweep.failures, 3);
  assert.ok(Math.abs(data.embeddings.sweep.estimated_cost_usd - before.embeddings.sweep.estimated_cost_usd - 0.13) < 1e-9);
  assert.equal(data.embeddings.backfill.input_tokens - before.embeddings.backfill.input_tokens, 1);
  const prev = before.operations.find(r => r.operation === "recall");
  const calls = (prev?.calls ?? 0) + 4;
  assert.deepEqual(data.operations.recall, {
    calls, failures: (prev?.failures ?? 0) + 1, avg_latency_ms: ((prev?.elapsed_ms ?? 0) + 120) / calls,
  });
  for (const value of [owner.id, other.id, owner.email, other.email, writer, token, foreign, "Private Reader", usage.model])
    assert.ok(!result.text.includes(value) && !JSON.stringify(after).includes(value));

  // An unpriced model must not turn the saved totals into a false cost or
  // take down the rest of the report. Remove only this fixture afterwards.
  const model = "unpriced-" + randomUUID();
  assert.ifError((await db.rpc("admin_count", {
    p_writer: writer, p_rows: [], p_embeddings: [{ ...batch.p_embeddings[0], model }],
  })).error);
  try {
    const partial = await web<AdminOverview>(h, owner, "/admin");
    assert.equal(partial.status, 200);
    assert.equal(partial.body.embeddings, null);
    assert.equal(partial.body.accounts, data.accounts);
    const fallback = await reader.call(tool);
    assert.equal(fallback.isError, false);
    assert.ok(!fallback.text.includes(model));
    const numbers = JSON.parse(fallback.text);
    assert.equal(numbers.embeddings_available, 0);
    assert.ok(!("embeddings" in numbers));
    assert.deepEqual(numbers.operations, data.operations);
  } finally {
    assert.ifError((await db.from("admin_embedding_daily").delete().eq("writer", writer).eq("model", model)).error);
  }
  assert.equal((await web(h, owner, "/settings", { method: "PATCH", body: { paused: true } })).status, 200);
  assert.equal((await reader.call(tool)).isError, true);
});
