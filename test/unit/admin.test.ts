import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createClient } from "@supabase/supabase-js";
import { createApp } from "../../src/app.js";
import { adminOwnerId } from "../../src/config.js";
import { AdminCounters } from "../../src/admin-counters.js";
import { adminOverview, outcomeFor, recallSetting, telemetry } from "../../src/admin.js";
import { testConfig } from "./helpers.js";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const secret = "never-return@example.test";
const overview = {
  accounts: 2, connected_apps: 3, distribution: [1, 0, 0, 1], db_bytes: 1000,
  active_1d: 1, active_7d: 2, active_30d: 2,
  operations: [{ operation: "write", calls: 1, elapsed_ms: 500, refused: 0, failures: 0, argument: secret }],
  days: Array.from({ length: 30 }, (_, i) => ({
    day: "2026-11-" + String(i + 1).padStart(2, "0"), memories: 0, signups: 0, summary: secret,
  })),
  email: secret, owner_id: owner,
};

function reportTables() {
  return {
    select() { return this; }, eq() { return this; }, in() { return this; },
    limit() { return { data: [{}] }; },
    gte() { return this; }, lte() { return this; }, order() { return this; },
    range() { return this; }, abortSignal() { return { data: [], count: 0 }; },
  };
}

const usageRow = { lane: "sweep", calls: 3, failures: 1, input_tokens: 750000, writer: owner,
  provider: "openai", model: "text-embedding-3-large", body: secret };

test("telemetry sums pages, strips extra fields, uses UTC and only exposes fixed numeric totals", async () => {
  const row = usageRow;
  let pages = 0;
  let bad = false;
  const db = createClient("https://db.invalid", "synthetic", { auth: { persistSession: false }, global: {
    fetch: async url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/rpc/legal_status")) return Response.json([{ blocked: false, ask: false }]);
      if (u.pathname.endsWith("/rpc/admin_overview")) return Response.json(overview);
      assert.ok(u.pathname.endsWith("/admin_embedding_daily"));
      assert.equal(u.searchParams.get("select"), "lane,calls,input_tokens,failures,provider,model");
      assert.deepEqual(u.searchParams.getAll("day"), ["gte.2026-11-24", "lte.2026-11-30"]);
      const offset = Number(u.searchParams.get("offset"));
      assert.equal(offset, pages++ % 2);
      const item = offset ? { ...row, input_tokens: 250000, lane: bad ? secret : "sweep" } : row;
      // Simulate a PostgREST page size smaller than the requested range.
      return Response.json([item], { headers: { "content-range": offset + "-" + offset + "/2" } });
    },
  } });
  const report = await adminOverview(db, true);
  assert.ok(report);
  assert.equal(pages, 2);
  const emptyLane = { calls: 0, failures: 0, input_tokens: 0, estimated_cost_usd: 0 };
  const emptyOp = { calls: 0, failures: 0, avg_latency_ms: 0 };
  assert.deepEqual(telemetry(report), {
    accounts: 2, db_bytes: 1000, counters_pending: 1, embeddings_available: 1,
    operations: { sweep: emptyOp, recall: emptyOp, write: { calls: 1, failures: 0, avg_latency_ms: 500 } },
    embeddings: {
      sweep: { calls: 6, failures: 2, input_tokens: 1000000, estimated_cost_usd: 0.13 },
      recall: emptyLane, write: emptyLane, backfill: emptyLane,
    },
  });
  assert.doesNotMatch(JSON.stringify(report), /writer|email|owner_id|summary|never-return|model|body/);
  bad = true;
  assert.equal((await adminOverview(db, false))?.embeddings, null, "no partial data or unknown lane names");
});

test("missing, rejected or unpriced embedding rows leave the numeric core report usable", async () => {
  for (const failure of [
    () => Response.json({ message: secret }, { status: 404 }),
    () => { throw new Error(secret); },
    ...[{ model: secret }, { provider: secret }].map(field => () =>
      Response.json([{ ...usageRow, ...field }], { headers: { "content-range": "0-0/1" } })),
  ]) {
    const db = createClient("https://db.invalid", "synthetic", { auth: { persistSession: false }, global: {
      fetch: async url => String(url).endsWith("/rpc/admin_overview") ? Response.json(overview) : failure(),
    } });
    const report = await adminOverview(db, true);
    assert.ok(report);
    assert.equal(report.embeddings, null);
    assert.equal(report.days.length, 30);
    const result = telemetry(report);
    assert.equal(result.embeddings_available, 0);
    assert.ok(!("embeddings" in result));
    assert.equal(result.accounts, 2);
    assert.equal(result.db_bytes, 1000);
    assert.equal(result.operations.write.avg_latency_ms, 500);
    assert.equal(result.counters_pending, 1);
    assert.ok(!JSON.stringify([report, result]).includes(secret));
  }
});

test("a changing page count restarts once without keeping partial totals", async () => {
  for (const stable of [true, false]) {
    const offsets: number[] = [];
    const db = createClient("https://db.invalid", "synthetic", { auth: { persistSession: false }, global: {
      fetch: async url => {
        const u = new URL(String(url));
        if (u.pathname.endsWith("/rpc/legal_status")) return Response.json([{ blocked: false, ask: false }]);
        if (u.pathname.endsWith("/rpc/admin_overview")) return Response.json(overview);
        const offset = Number(u.searchParams.get("offset"));
        offsets.push(offset);
        const count = offsets.length === 1 ? 2 : !stable && offsets.length === 4 ? 4 : 3;
        return Response.json([usageRow], { headers: { "content-range": offset + "-" + offset + "/" + count } });
      },
    } });
    const report = await adminOverview(db, false);
    assert.ok(report);
    assert.deepEqual(offsets, stable ? [0, 1, 0, 1, 2] : [0, 1, 0, 1]);
    if (stable) assert.equal(report.embeddings?.sweep.calls, 9);
    else assert.equal(report.embeddings, null);
  }
});

test("admin accepts a single configured UUID and defaults off", () => {
  assert.equal(adminOwnerId(undefined), undefined);
  assert.equal(adminOwnerId("  "), undefined);
  assert.equal(adminOwnerId(" " + owner.toUpperCase()), owner);
  for (const v of ["*", secret, owner + "," + owner]) assert.throws(() => adminOwnerId(v), /ADMIN_OWNER_ID/);
});

test("only the server's configured user gets the allowlisted admin report", async t => {
  let reads = 0;
  let data: unknown = overview;
  const db = {
    auth: { getUser: async (id: string) => ({ data: { user: { id, user_metadata: { is_admin: true } } } }) },
    from: reportTables,
    rpc(name: string) {
      if (name === "legal_status") return Promise.resolve({ data: [{ blocked: false, ask: false }], error: null }) as any;
      assert.equal(name, "admin_overview");
      reads++;
      if (!data) throw new Error(secret);
      return { data };
    },
  };
  async function run(id?: string) {
    const server = createApp({ cfg: testConfig({ adminOwnerId: id }), db: db as any }).listen(0, "127.0.0.1");
    t.after(() => { server.close(); });
    await new Promise(r => server.once("listening", r));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    assert.ok(!(await (await fetch(base + "/config.js")).text()).includes(owner));
    return (jwt?: string) => fetch(base + "/api/admin?owner_id=" + owner, {
      headers: jwt ? { authorization: "Bearer " + jwt } : {},
    });
  }
  const get = await run(owner);
  assert.equal((await get()).status, 401);
  assert.equal((await get("smb_personal")).status, 401);
  assert.equal((await get("another-user")).status, 404);
  assert.equal((await (await run())(owner)).status, 404);
  assert.equal(reads, 0);
  const response = await get(owner);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const report = await response.json();
  assert.equal(report.accounts, 2);
  assert.equal(report.counters_pending, false);
  assert.equal(report.embeddings.sweep.estimated_cost_usd, 0);
  assert.equal(telemetry(report).embeddings_available, 1);
  assert.doesNotMatch(JSON.stringify(report), /never-return|owner_id|summary|email|argument/);
  for (const invalid of [null, { ...overview, operations: [{ ...overview.operations[0], operation: secret }] }]) {
    data = invalid;
    const r = await get(owner);
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { error: "metrics unavailable" });
  }
});

test("a failed flush leaves the report available and refresh clears the pending notice", async t => {
  let offline = true;
  const batches: Batch[] = [];
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: owner } } }) },
    from: reportTables,
    rpc(name: string, batch: Batch) {
      if (name === "legal_status") return Promise.resolve({ data: [{ blocked: false, ask: false }], error: null }) as any;
      if (name === "admin_overview") return { data: overview };
      assert.equal(name, "admin_count");
      batches.push(batch);
      return { abortSignal: async () => ({ error: offline ? new Error(secret) : null }) };
    },
  };
  const server = createApp({ cfg: testConfig({ adminOwnerId: owner }), db: db as any }).listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await new Promise(r => server.once("listening", r));
  const get = (path: string) => fetch("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/" + path,
    { headers: { authorization: "Bearer user" } });
  assert.equal((await get("missing")).status, 404);
  const saved = await get("admin");
  assert.equal(saved.status, 200);
  const data = await saved.json();
  assert.equal(data.counters_pending, true);
  assert.equal(data.accounts, 2);
  assert.equal(data.operations[0].calls, 1);
  assert.ok(!JSON.stringify(data).includes(secret));
  offline = false;
  assert.equal((await (await get("admin")).json()).counters_pending, false);
  assert.ok(batches.length >= 2);
  assert.deepEqual(batches.at(-1), batches[0]);
});

test("refusals stay separate from service failures", () => {
  assert.deepEqual([200, 204, 304, 400, 403, 423, 429, 500, 502].map(outcomeFor),
    ["ok", "ok", "ok", "refused", "refused", "refused", "refused", "failure", "failure"]);
});

type Batch = { p_writer: string; p_rows: Array<Record<string, number | string>> };
function sink(save: (b: Batch) => Promise<{ error: unknown }>) {
  return { rpc(name: string, batch: Batch) {
      if (name === "legal_status") return Promise.resolve({ data: [{ blocked: false, ask: false }], error: null }) as any;
    assert.equal(name, "admin_count");
    return { abortSignal: () => save(batch) };
  } } as any;
}

test("a burst needs one batch with only fixed fields, including calls across midnight UTC", async () => {
  const sent: Batch[] = [];
  let now = Date.parse("2026-12-20T23:59:59.900Z");
  const c = new AdminCounters(sink(async b => { sent.push(b); return { error: null }; }), () => now);
  for (let i = 0; i < 1000; i++) c.record("sweep", "ok", 10);
  c.record("web", "refused", 42.2);
  now += 1000;
  c.record("web", "failure", 30);
  assert.equal(sent.length, 0);
  assert.ok(await c.flush());
  assert.ok(await c.flush());
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["p_rows", "p_writer"]);
  assert.deepEqual(sent[0].p_rows, [
    { day: "2026-12-20", operation: "sweep", calls: 1000, refused: 0, failures: 0, elapsed_ms: 10000 },
    { day: "2026-12-20", operation: "web", calls: 1, refused: 1, failures: 0, elapsed_ms: 42 },
    { day: "2026-12-21", operation: "web", calls: 1, refused: 0, failures: 1, elapsed_ms: 30 },
  ]);
});

test("an ambiguous timeout retries the same snapshot, then includes calls made during the retry", async () => {
  const sent: Batch[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const c = new AdminCounters(sink(async b => {
    sent.push(b);
    if (sent.length === 1) throw new Error("lost acknowledgement");
    if (sent.length === 2) await wait;
    return { error: null };
  }));
  c.record("recall", "refused", 25);
  assert.equal(await c.flush(), false);
  const retry = c.flush();
  assert.deepEqual(sent[1], sent[0]);
  c.record("recall", "ok", 50);
  const drain = c.flush();
  assert.equal(sent.length, 2);
  release();
  assert.ok(await retry);
  assert.ok(await drain);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].p_writer, sent[0].p_writer);
  assert.equal(sent[2].p_rows[0].calls, 2);
  assert.equal(sent[2].p_rows[0].elapsed_ms, 75);
  assert.equal(sent[2].p_rows[0].refused, 1);
});

test("a service error leaves work queued without retaining more than the reporting window", async () => {
  let now = Date.parse("2026-12-20T12:00:00Z");
  const sent: Batch[] = [];
  const c = new AdminCounters(sink(async b => {
    sent.push(b);
    return { error: sent.length === 1 ? new Error("unavailable") : null };
  }), () => now);
  c.record("web", "ok", 1);
  assert.equal(await c.flush(), false);
  c.record("web", "ok", 2);
  assert.ok(await c.flush());
  assert.equal(sent[1].p_rows[0].calls, 2);
  for (let i = 0; i < 10; i++) {
    now += 86400000;
    c.record("other", "ok", 5);
  }
  assert.ok(await c.flush());
  assert.equal(sent[2].p_rows.length, 7);
});

test("web counters flush on their own and a slow metric write cannot delay a web response", { timeout: 15000 }, async t => {
  let seen!: (batch: Batch) => void;
  const started = new Promise<Batch>(resolve => { seen = resolve; });
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: owner } } }) },
    from: () => ({
      select() { return this; }, eq() { return this; }, in() { return this; },
      limit() { return { data: [{}] }; },
    }),
    ...sink(async b => { seen(b); await stalled; return { error: null }; }),
  };
  const app = createApp({ cfg: testConfig({ adminOwnerId: owner }), db });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { release(); server.close(); });
  await new Promise(r => server.once("listening", r));
  const missing = () => fetch("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/missing", {
    headers: { authorization: "Bearer user" }, signal: AbortSignal.timeout(5000),
  });
  assert.equal((await missing()).status, 404);
  const batch = await started;
  assert.equal(batch.p_rows[0].operation, "web");
  assert.equal(batch.p_rows[0].refused, 1);
  assert.equal((await missing()).status, 404);
  release();
  assert.ok(await app.flushCounters());
});

test("only a successful empty recall history uses the server default", async () => {
  for (const [response, expected] of [
    [[], true],
    [[{ enabled: false, changed_at: "2026-12-23T01:02:03.456789+00:00", changed_by: owner }], false],
    [[{ enabled: "false" }], undefined],
    [null, undefined],
  ] as const) {
    const db = createClient("https://db.invalid", "synthetic", { global: {
      fetch: async () => response ? Response.json(response) : Response.json({ message: secret }, { status: 403 }),
    } });
    assert.equal((await recallSetting(db))?.enabled, expected);
  }
});

test("missing recall migration fails readiness and alerts the owner while queries stay local", async t => {
  let paid = 0, reads = 0;
  const db = createClient("https://db.invalid", "synthetic", { global: {
    fetch: async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/auth/v1/user")) return Response.json({ id: owner });
      if (path.endsWith("/rpc/legal_status")) return Response.json([{ blocked: false, ask: false }]);
      if (path.endsWith("/disclaimer_acceptances")) return Response.json([{ id: 1 }]);
      if (path.endsWith("/admin_recall_changes")) {
        reads++;
        return Response.json({ message: secret }, { status: 404 });
      }
      return Response.json([]);
    },
  } });
  const cfg = testConfig({ adminOwnerId: owner, recall: { provider: "openai-large", startsAt: 0, floor: 0.4, top: 2 } });
  const recallEmbedder = { name: "openai:text-embedding-3-large", dims: 3072, async embedMany() { paid++; return []; } };
  const server = createApp({ cfg, db, recallEmbedder }).listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await new Promise(r => server.once("listening", r));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const probes = await Promise.all(["/health", "/healthz"].map(path => fetch(base + path).then(r => r.json())));
  for (const probe of probes) {
    assert.equal(probe.ok, true);
    assert.equal(probe.recall_ready, false);
    assert.equal(probe.recall_embeddings, "off");
    assert.ok(!JSON.stringify(probe).includes(secret));
  }
  assert.equal(reads, 1);
  const headers = { authorization: "Bearer synthetic" };
  const status = await fetch(base + "/api/admin/recall", { headers });
  assert.equal(status.status, 503);
  assert.deepEqual(await status.json(), { error: "recall setting unavailable", code: "recall_degraded" });
  assert.equal((await fetch(base + "/api/search?q=tea", { headers })).status, 200);
  assert.equal(reads, 3, "admin and recall requests bypass the health cache");
  assert.equal(paid, 0);
});
