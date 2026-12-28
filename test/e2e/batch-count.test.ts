// What one MCP request costs, for every shape it can have: a batch of messages
// used to count as one request, so an account could have a hundred calls run for
// the price of one. A batch now costs what its messages would cost if each came by itself, on
// this server's own count and on the one every server shares. Real servers and
// the local database; synthetic accounts and content only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { mcp, personalToken, signUp, startServer, type Harness, type User } from "./harness.js";
import { MAX_BATCH, createApp } from "../../src/app.js";
import { DEFAULT_RATE_LIMITS, type AppConfig } from "../../src/config.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();
const WIDE = { apiPerMinute: 100_000, mcpPerMinute: 100_000, sweepPerMinute: 100_000, wakePerMinute: 100_000, importPerHour: 100_000 };
const LIMITS = { mcpPerMinute: 12, sweepPerMinute: 3, wakePerMinute: 2 };

let h: Harness;
const stops: (() => Promise<void>)[] = [];
async function serve(rateLimits: Partial<typeof WIDE>, db?: SupabaseClient): Promise<Harness> {
  const cfg: AppConfig = { ...h.cfg, rateLimits: { ...WIDE, ...rateLimits } };
  const server = createApp({ cfg, ...(db ? { db } : {}) }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  stops.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, cfg, stop: async () => {} };
}
/** The real database, with the shared count answering `how`. */
const sharedCount = (how: (init?: RequestInit) => Promise<Response>) =>
  createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false },
    global: { fetch: ((url: any, init?: RequestInit) => String(url).endsWith("/rpc/account_limits_take") ? how(init) : fetch(url, init)) as typeof fetch } });
const away = () => sharedCount(async () => Response.json({ code: "PGRST202" }, { status: 404 }));
const slow = () => sharedCount(init => new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError")))));

before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer();
});
after(async () => { for (const stop of stops) await stop(); await h.stop(); });

interface Who { user: User; token: string }
const account = async (opts?: Parameters<typeof signUp>[0]): Promise<Who> => {
  const user = await signUp(opts);
  if (!opts) return { user, token: (await personalToken(h, user)).token };
  // An account that never accepted the notice can't make a token itself.
  const { hashToken, newToken } = await import("../../src/auth.js");
  const { admin } = await import("./harness.js");
  const token = newToken("personal");
  const { error } = await admin().from("access_tokens").insert({ owner_id: user.id, kind: "personal", name: "synthetic", scope: "write", token_hash: hashToken(token) });
  assert.ifError(error);
  return { user, token };
};
interface Answer { status: number; wait: number; body: any }
/** Sends the bytes as they are: fetch would tidy the headers up. */
const send = (s: Harness, w: Who, body: unknown, headers: Record<string, string> = {}) => new Promise<Answer>((ok, no) => {
  // As bytes: beside a body that is text, Node would write the headers as UTF-8 too.
  const text = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const r = request(`${s.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${w.token}`, "Content-Type": "application/json",
    Accept: "application/json, text/event-stream", "Content-Length": text.length, ...headers } }, res => {
    let out = "";
    res.setEncoding("utf8").on("data", d => out += d).on("end", () => {
      let parsed: any = out; try { parsed = JSON.parse(out); } catch { /* as text */ }
      ok({ status: res.statusCode!, wait: Number(res.headers["retry-after"] ?? 0), body: parsed });
    });
  });
  r.on("error", no).end(text);
});

let id = 0;
const msg = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) });
const call = (name: string, args: Record<string, unknown> = {}) => msg("tools/call", { name, arguments: args });
const status = () => call("brain_status"), recall = () => call("brain_recall", { query: "synthetic kayak" });
const sweep = () => call("brain_sweep", { message: "synthetic kayak" }), wake = () => call("brain_wake", { actor: "Synthetic" });
const save = () => call("brain_write", { actor: "Synthetic", memories: [{ summary: `Synthetic: paddle ${++id} is in the shed`, cues: [`paddle ${id}`] }] });
const ping = () => msg("ping"), list = () => msg("tools/list");
const hello = () => msg("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic", version: "1" } });
const note = () => ({ jsonrpc: "2.0", method: "notifications/initialized" });
const reply = () => ({ jsonrpc: "2.0", id: ++id, result: {} });
const times = <T>(n: number, f: () => T) => Array.from({ length: n }, f);

const saved = (w: Who) => Number(psql(`select count(*) from public.memories where owner_id = '${w.user.id}'`));
const shared = (w: Who) => psql(`select coalesce(string_agg(kind || ' ' || n, ', ' order by kind), '') from public.account_limits where owner_id = '${w.user.id}' and kind in ('mcp', 'sweep', 'wake')`);
/** What this server's own MCP count holds: what is left of it, asked for one ping at a time. */
const own = async (s: Harness, w: Who, max: number) => {
  let left = 0;
  while ((await send(s, w, ping())).status === 200) left++;
  return max - left;
};

interface Row { body: () => unknown; headers?: Record<string, string>; status: number; shared: string; own: number; saves?: number; before?: number; none?: boolean }
const TABLE: Record<string, Row> = {
  // One message.
  "one call": { body: status, status: 200, shared: "mcp 1", own: 1 },
  "one sweep": { body: sweep, status: 200, shared: "mcp 1, sweep 1", own: 1 },
  "one save": { body: save, status: 200, shared: "mcp 1", own: 1, saves: 1 },
  "one message that is no call": { body: list, status: 200, shared: "mcp 1", own: 1 },
  "one initialize": { body: hello, status: 200, shared: "mcp 1", own: 1 },
  "one notification": { body: note, status: 202, shared: "mcp 1", own: 1 },
  // A batch.
  "a batch of one": { body: () => [status()], status: 200, shared: "mcp 1", own: 1 },
  "a batch of one tool": { body: () => times(5, status), status: 200, shared: "mcp 5", own: 5 },
  "a batch of saves": { body: () => times(4, save), status: 200, shared: "mcp 4", own: 4, saves: 4 },
  "a batch of different tools": { body: () => [status(), recall(), save(), list()], status: 200, shared: "mcp 4", own: 4, saves: 1 },
  "a batch with sweeps and wakes": { body: () => [sweep(), wake(), status(), sweep()], status: 200, shared: "mcp 4, sweep 2, wake 1", own: 4 },
  "a batch of messages that are no calls": { body: () => [list(), ping(), note(), list()], status: 200, shared: "mcp 4", own: 4 },
  "a batch of notifications and answers": { body: () => [note(), reply(), reply()], status: 202, shared: "mcp 3", own: 3 },
  "a batch of tools that don't exist": { body: () => [call("synthetic_tool"), call("synthetic_tool"), status()], status: 200, shared: "mcp 3", own: 3 },
  "a batch as large as the limit": { body: () => times(12, status), status: 200, shared: "mcp 12", own: 12 },
  // Empty or malformed: nothing runs, and it still costs at least one.
  "an empty batch": { body: () => [], status: 202, shared: "mcp 1", own: 1 },
  "an empty object": { body: () => ({}), status: 400, shared: "mcp 1", own: 1 },
  "a batch with something else in it": { body: () => [save(), null, 5], status: 400, shared: "mcp 3", own: 3 },
  "a batch inside a batch": { body: () => [[save(), save()]], status: 400, shared: "mcp 1", own: 1 },
  "a batch with an initialize": { body: () => [hello(), save()], status: 400, shared: "mcp 2", own: 2 },
  "not JSON": { body: () => "[{", status: 400, shared: "", own: 1 },
  "no body": { body: () => "", status: 400, shared: "mcp 1", own: 1 },
  "another kind of body": { body: () => [save(), save()], headers: { "Content-Type": "text/plain" }, status: 415, shared: "mcp 1", own: 1 },
  // The SDK takes this one for JSON and the body parser doesn't, so nothing had counted it.
  "a batch the body parser didn't read": { body: () => times(5, save), headers: { "Content-Type": "application/json\u00a0" }, status: 400, shared: "mcp 1", own: 1 },
  // Refused: nothing runs, the shared count doesn't move, and the request itself costs one here.
  "a batch larger than the limit": { body: () => times(13, save), status: 429, shared: "", own: 1 },
  "a batch larger than what is left": { before: 8, body: () => times(5, save), status: 429, shared: "mcp 8", own: 9 },
  "a batch of exactly what is left": { before: 8, body: () => times(4, save), status: 200, shared: "mcp 12", own: 12, saves: 4 },
  "a call with nothing left": { before: 12, body: save, status: 429, shared: "mcp 12", own: 12 },
  "a batch with too many sweeps": { body: () => [save(), ...times(4, sweep)], status: 429, shared: "", own: 5 },
  "a batch with too many wakes": { body: () => [save(), sweep(), ...times(3, wake)], status: 429, shared: "", own: 5 },
  "a batch over what the SDK takes": { body: () => times(MAX_BATCH + 1, save), status: 400, shared: "", own: 1 },
  "a batch before the notice is accepted": { none: true, body: () => times(3, save), status: 403, shared: "mcp 3", own: 3 },
};

for (const [name, row] of Object.entries(TABLE)) {
  test(`what it costs: ${name}`, async t => {
    t.mock.method(console, "warn", () => {});
    // The shared count, on the real function; then this server's own, with the shared one away.
    for (const db of [undefined, away()]) {
      const s = await serve(LIMITS, db);
      const w = await account(row.none ? { disclaimer: "none" } : undefined);
      for (let i = 0; i < (row.before ?? 0); i++) assert.equal((await send(s, w, ping())).status, 200);
      const got = await send(s, w, row.body(), row.headers);
      assert.equal(got.status, row.status, JSON.stringify(got.body));
      if (row.status === 429) {
        assert.ok(got.wait >= 1 && got.wait <= 60, `waits ${got.wait}`);
        assert.match(got.body.error.message, /Too many requests for this account; try again in \d+ seconds/);
      }
      assert.equal(saved(w), row.saves ?? 0, "saved");
      if (!db) assert.equal(shared(w), row.shared, "the shared count");
      // Without the notice a ping is refused too, so what is left shows as anything but 429.
      else if (row.none) { let left = 0; while ((await send(s, w, ping())).status === 403) left++; assert.equal(12 - left, row.own, "this server's own count"); }
      else assert.equal(await own(s, w, 12), row.own, "this server's own count");
    }
  });
}

test("a batch costs the same as its messages sent one at a time", async () => {
  const s = await serve({});
  for (const make of [() => [sweep(), status(), wake(), sweep(), list()], () => [note(), ping(), reply()], () => times(20, recall)]) {
    const [together, apart] = [await account(), await account()];
    assert.ok((await send(s, together, make())).status < 300);
    for (const m of make()) assert.ok((await send(s, apart, m)).status < 300);
    assert.equal(shared(together), shared(apart));
  }
});

test("at the limits a server starts with, batches run no more calls in a minute than single requests do", async () => {
  const s = await serve(DEFAULT_RATE_LIMITS);
  const w = await account();
  const batches = DEFAULT_RATE_LIMITS.mcpPerMinute / MAX_BATCH;
  let answered = 0;
  for (let i = 0; i < batches + 2; i++) {
    const r = await send(s, w, times(MAX_BATCH, ping));
    if (i < batches) { assert.equal(r.status, 200); assert.equal(r.body.length, MAX_BATCH); answered += r.body.length; } else assert.equal(r.status, 429);
  }
  assert.equal(answered, DEFAULT_RATE_LIMITS.mcpPerMinute);
  assert.equal(shared(w), "mcp 600");
});

test("across two servers a batch counts whole, and one that is refused there does nothing", async () => {
  const [one, two] = [await serve({ mcpPerMinute: 10 }), await serve({ mcpPerMinute: 10 })];
  const w = await account();
  assert.equal((await send(one, w, times(6, status))).status, 200);
  const over = await send(two, w, times(5, save));
  assert.equal(over.status, 429, "the second server has room for five, but the account doesn't");
  assert.ok(over.wait >= 1 && over.wait <= 60);
  assert.equal(saved(w), 0);
  assert.equal(shared(w), "mcp 6", "a refused batch counts nothing there");
  assert.equal((await send(two, w, times(4, save))).status, 200, "there was still room for four");
  assert.equal(saved(w), 4);
  for (const s of [one, two]) assert.equal((await send(s, w, status())).status, 429);
  assert.equal(shared(w), "mcp 10");
});

test("batches that reach two servers at the same moment can't pass the limit between them", async () => {
  const [one, two] = [await serve({ mcpPerMinute: 10 }), await serve({ mcpPerMinute: 10 })];
  const w = await account();
  const all = await Promise.all(times(10, () => times(3, save)).map((b, i) => send(i % 2 ? one : two, w, b)));
  assert.deepEqual(all.map(a => a.status).sort(), [200, 200, 200, ...times(7, () => 429)]);
  assert.equal(saved(w), 9);
  assert.equal(shared(w), "mcp 9");
});

test("with the shared count down or slow, this server's own count holds a batch", async t => {
  t.mock.method(console, "warn", () => {});
  for (const [name, db] of [["down", away()], ["slow", slow()]] as const) {
    const s = await serve({ mcpPerMinute: 12 }, db);
    const w = await account();
    const got = [];
    for (let i = 0; i < 4; i++) got.push((await send(s, w, times(5, save))).status);
    assert.deepEqual(got, [200, 200, 429, 429], name);
    assert.equal(saved(w), 10, name);
    assert.equal(shared(w), "", name);
  }
});

test("a new window starts a batch's count over", async () => {
  const s = await serve({});   // its own count is wide, so only the shared one is being asked
  const tight = await serve({ mcpPerMinute: 6 });
  const w = await account();
  assert.equal((await send(s, w, times(4, status))).status, 200);
  assert.equal((await send(tight, w, times(3, status))).status, 429);
  psql(`update public.account_limits set ends_at = now() - interval '1 second' where owner_id = '${w.user.id}'`);
  assert.equal((await send(tight, w, times(3, status))).status, 200);
  assert.equal(shared(w), "mcp 3");
});

test("an app that sends one message at a time pays what it always did", async () => {
  // Two to connect, one for the list and one for each call: seven in all, at a limit of exactly seven.
  const s = await serve({ mcpPerMinute: 7 });
  const w = await account();
  const c = await mcp(s, w.token);
  assert.ok((await c.client.listTools()).tools.length > 10);
  assert.equal((await c.call("brain_wake", { actor: "Synthetic" })).isError, false);
  assert.equal((await c.call("brain_sweep", { message: "synthetic kayak" })).isError, false);
  assert.equal((await c.call("brain_status")).isError, false);
  assert.equal((await c.call("brain_status")).isError, false);
  await assert.rejects(c.call("brain_status"), /Too many requests for this account/);
  await c.close();
  assert.equal(shared(w), "mcp 7, sweep 1, wake 1");
});
