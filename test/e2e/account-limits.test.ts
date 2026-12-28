// Every limit per account, on one server and on two at once, against the real
// server and the local database. Two servers used to give an account each limit
// twice. Synthetic accounts and content only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { admin, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { createApp } from "../../src/app.js";
import type { AppConfig } from "../../src/config.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();
const WIDE = { apiPerMinute: 100_000, mcpPerMinute: 100_000, sweepPerMinute: 100_000, wakePerMinute: 100_000, importPerHour: 100_000 };

let h: Harness;
const stops: (() => Promise<void>)[] = [];
async function serve(rateLimits: Partial<typeof WIDE>, db?: SupabaseClient): Promise<Harness> {
  const cfg: AppConfig = { ...h.cfg, rateLimits: { ...WIDE, ...rateLimits } };
  const server = createApp({ cfg, ...(db ? { db } : {}) }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  stops.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, cfg, stop: async () => {} };
}
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer();
});
after(async () => { for (const stop of stops) await stop(); await h.stop(); });

type Answer = { status: number; wait: number };
const tokens = new Map<string, string>();
const app = async (s: Harness, u: User, ...tools: [string, Record<string, unknown>][]): Promise<Answer> => {
  if (!tokens.has(u.id)) tokens.set(u.id, (await personalToken(h, u)).token);
  const calls = tools.map(([name, args], id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  const r = await fetch(`${s.base}/mcp`, { method: "POST", body: JSON.stringify(calls.length === 1 ? calls[0] : calls),
    headers: { Authorization: `Bearer ${tokens.get(u.id)}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } });
  await r.text();
  return { status: r.status, wait: Number(r.headers.get("retry-after") ?? 0) };
};
const page = async (s: Harness, u: User, path: string, init: { method?: string; body?: unknown } = {}): Promise<Answer> => {
  const r = await fetch(`${s.base}/api${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), body: init.body ? JSON.stringify(init.body) : undefined,
    headers: { Authorization: `Bearer ${u.jwt}`, "Content-Type": "application/json" } });
  // A restore's start says how long in words.
  const said = (await r.text()).match(/try again in (\d+) seconds/)?.[1];
  return { status: r.status, wait: Number(r.headers.get("retry-after") ?? said ?? 0) };
};
const sweep: [string, Record<string, unknown>] = ["brain_sweep", { message: "synthetic kayak" }];
const file = (n: number) => ({ memories: [{ summary: `Synthetic: paddle ${n} is in the shed`, cues: [`paddle ${n}`] }] });
let nth = 0;

interface Case { limits: Partial<typeof WIDE>; max: number; window: number; ok: number; hit: (s: Harness, u: User) => Promise<Answer> }
const LIMITS: Record<string, Case> = {
  api: { limits: { apiPerMinute: 4 }, max: 4, window: 60, ok: 200, hit: (s, u) => page(s, u, "/me") },
  mcp: { limits: { mcpPerMinute: 4 }, max: 4, window: 60, ok: 200, hit: (s, u) => app(s, u, ["brain_status", {}]) },
  // The web page's sweep and an app's count together.
  sweep: { limits: { sweepPerMinute: 4 }, max: 4, window: 60, ok: 200, hit: (s, u) => nth++ % 2 ? app(s, u, sweep) : page(s, u, "/sweep", { body: { message: "synthetic kayak" } }) },
  wake: { limits: { wakePerMinute: 4 }, max: 4, window: 60, ok: 200, hit: (s, u) => app(s, u, ["brain_wake", { actor: "Synthetic" }]) },
  // So do a whole file and the start of a restore in pieces.
  import: { limits: { importPerHour: 4 }, max: 4, window: 3600, ok: 200, hit: (s, u) => nth++ % 2 ? page(s, u, "/import", { body: file(nth) })
    : page(s, u, "/import/runs", { body: { fingerprint: nth.toString(16).padStart(64, "0"), pieces: 1, memory_pieces: 1, memories: 1 } }) },
  // Refused for what they ask, and counted all the same.
  review_bulk: { limits: {}, max: 30, window: 60, ok: 400, hit: (s, u) => page(s, u, "/review/bulk", { body: {} }) },
  todo_order: { limits: {}, max: 120, window: 60, ok: 400, hit: (s, u) => page(s, u, "/todos/order", { method: "PUT", body: {} }) },
  rooms: { limits: {}, max: 10, window: 60, ok: 400, hit: (s, u) => page(s, u, "/rooms", { body: {} }) },
};

for (const [kind, c] of Object.entries(LIMITS)) {
  test(`${kind}: the limit holds on one server and across two, and starts over when its window ends`, async t => {
    const [one, two] = [await serve(c.limits), await serve(c.limits)];
    const count = (u: User) => Number(psql(`select coalesce((select n from public.account_limits where owner_id = '${u.id}' and kind = '${kind}'), 0)`));
    const refused = (a: Answer) => { assert.equal(a.status, 429); assert.ok(a.wait >= 1 && a.wait <= c.window, `waits ${a.wait}`); };

    await t.test("one server", async () => {
      const u = await signUp();
      for (let i = 0; i < c.max; i++) assert.equal((await c.hit(one, u)).status, c.ok, `request ${i + 1}`);
      refused(await c.hit(one, u));
      assert.equal(count(u), c.max);
    });
    await t.test("two servers, one after the other", async () => {
      const [u, other] = [await signUp(), await signUp()];
      for (let i = 0; i < c.max; i++) assert.equal((await c.hit(i % 2 ? one : two, u)).status, c.ok, `request ${i + 1}`);
      refused(await c.hit(one, u));
      refused(await c.hit(two, u));
      assert.equal(count(u), c.max, "a refused request counts nothing");
      assert.equal((await c.hit(two, other)).status, c.ok, "another account has its own");
      psql(`update public.account_limits set ends_at = now() - interval '1 second' where owner_id = '${u.id}'`);
      assert.equal((await c.hit(one, u)).status, c.ok, "a new window");
      assert.equal(count(u), 1);
    });
    await t.test("two servers at the same moment", async () => {
      const u = await signUp();
      if (kind === "mcp" || kind === "sweep" || kind === "wake") tokens.set(u.id, (await personalToken(h, u)).token);
      const all = await Promise.all(Array.from({ length: c.max + 6 }, (_, i) => c.hit(i % 2 ? one : two, u)));
      assert.equal(all.filter(a => a.status === c.ok).length, c.max);
      assert.equal(all.filter(a => a.status === 429).length, 6);
      assert.equal(count(u), c.max);
    });
  });
}

test("the calls of a batch count one by one across servers, and a batch that doesn't fit runs nothing", async () => {
  const limits = { sweepPerMinute: 3 };
  const [one, two] = [await serve(limits), await serve(limits)];
  const u = await signUp();
  assert.equal((await app(one, u, sweep, sweep)).status, 200);
  assert.equal((await app(two, u, sweep, sweep)).status, 429);
  assert.equal((await app(two, u, sweep)).status, 200, "there was still room for one");
  assert.equal((await app(one, u, sweep)).status, 429);
  assert.equal(psql(`select n from public.account_limits where owner_id = '${u.id}' and kind = 'sweep'`), "3");
});

test("with the shared count away every request is still answered, and each server's own count holds", async () => {
  const away = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false }, global: { fetch: ((url: any, init?: RequestInit) =>
    String(url).endsWith("/rpc/account_limits_take") ? Promise.resolve(Response.json({ code: "PGRST202" }, { status: 404 })) : fetch(url, init)) as typeof fetch } });
  const s = await serve({ sweepPerMinute: 2, apiPerMinute: 5 }, away);
  const u = await signUp();
  const got = [];
  for (let i = 0; i < 6; i++) got.push((await page(s, u, "/sweep", { body: { message: "synthetic kayak" } })).status);
  assert.deepEqual(got, [200, 200, 429, 429, 429, 429]);
  assert.equal(psql(`select count(*) from public.account_limits where owner_id = '${u.id}'`), "0");
});

test("one row for each limit an account has used, gone with the account; what makes no sense is refused", async () => {
  const s = await serve({});
  const u = await signUp();
  for (let i = 0; i < 5; i++) await page(s, u, "/sweep", { body: { message: "synthetic kayak" } });
  assert.equal(psql(`select string_agg(kind || ' ' || n, ', ' order by kind) from public.account_limits where owner_id = '${u.id}'`), "api 5, sweep 5");
  assert.equal(psql("select relpersistence from pg_class where oid = 'public.account_limits'::regclass"), "u", "losing it in a crash only starts the windows over");
  const take = (o: string | null, hits: unknown) => admin().rpc("account_limits_take", { p_owner: o, p_hits: hits });
  const ok = { kind: "api", n: 1, max: 5, window_ms: 60_000 };
  for (const bad of [null, {}, [{}], [{ ...ok, n: 0 }], [{ ...ok, max: 0 }], [{ ...ok, window_ms: 0 }], [{ ...ok, kind: "Not a kind" }]]) assert.ok((await take(u.id, bad)).error, JSON.stringify(bad));
  assert.ok((await take(null, [ok])).error);
  assert.equal((await take(u.id, [{ ...ok, kind: "new", n: 6 }])).data, 60, "more at once than it ever allows");
  assert.ifError((await admin().auth.admin.deleteUser(u.id)).error);
  assert.equal(psql(`select count(*) from public.account_limits where owner_id = '${u.id}'`), "0");
});
