// The daily OpenAI ceiling on the real server, client and local database: each
// way a request can start, crossed with where the day's count stands. OpenAI
// itself is a stand-in that records every request. Room is set to the token,
// so each case says exactly what is sent, what is counted and what recall
// still finds. All accounts and memories are made up.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { admin, agreeToOpenAI, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { createApp } from "../../src/app.js";
import { OpenAILargeEmbedder, RECALL_DIM, tokenBound } from "../../src/embeddings.js";
import { reserveSpend, tokensFor } from "../../src/openai-spend.js";
import { runReembed } from "../../src/reembed.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();
const TODAY = "(now() at time zone 'UTC')::date";

/** Requests OpenAI was sent, each as its texts, and what answers instead of vectors. */
const sent: string[][] = [];
let hook: ((texts: string[], nth: number) => Response | void) | null = null;
const vector = [1, ...Array<number>(RECALL_DIM - 1).fill(0)];
const openai = () => new OpenAILargeEmbedder("synthetic", () => {}, (async (_: unknown, init?: RequestInit) => {
  const texts: string[] = JSON.parse(String(init?.body)).input;
  const nth = sent.push(texts);
  return hook?.(texts, nth) ?? Response.json({ data: texts.map((_, index) => ({ index, embedding: vector })), usage: { prompt_tokens: texts.length } });
}) as unknown as typeof fetch, 0);

/** Dollars that are exactly this many tokens. */
const usd = (tokens: number) => { const v = tokens * 0.13 / 1e6; assert.equal(tokensFor(v), tokens); return v; };
const PLENTY = 1_000_000;
let h: Harness;
const stops: (() => Promise<void>)[] = [];
/** A server instance with OpenAI recall and its own limits, in tokens. */
async function serve(service: number, account: number, over: Partial<Harness["cfg"]> = {}, db?: SupabaseClient): Promise<Harness> {
  const cfg = { ...h.cfg, recall: { provider: "openai-large" as const, floor: 0.4, top: 2, startsAt: Date.now() - 60_000 },
    openaiSpend: { serviceUsd: usd(service), accountUsd: usd(account) }, ...over };
  const server = createApp({ cfg, recallEmbedder: openai(), ...(db ? { db } : {}) }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  stops.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, cfg, stop: async () => {} };
}
/** The server's database client, with the count answering as told. */
const dbWith = (count: (init?: RequestInit) => Promise<Response>) => createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false }, global: { fetch: ((url: any, init?: RequestInit) =>
    String(url).endsWith("/rpc/openai_spend_reserve") ? count(init) : fetch(url, init)) as typeof fetch } });

before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer();
});
after(async () => { for (const stop of stops) await stop(); await h.stop(); });

/** Where the day stands before a case: what is counted for the service, and for the account. */
function stand(u: User | null, service: number, account = 0, day = TODAY) {
  sent.length = 0; hook = null;
  psql(`truncate public.openai_spend_daily, public.openai_spend_accounts;
    insert into public.openai_spend_daily (day, tokens) values (${day}, ${service});
    ${u ? `insert into public.openai_spend_accounts (owner_id, day, tokens) values ('${u.id}', ${day}, ${account})` : ""}`);
}
const counted = (u?: User) => ({
  service: Number(psql(`select coalesce((select tokens from public.openai_spend_daily where day = ${TODAY}), 0)`)),
  ...(u ? { account: Number(psql(`select coalesce((select tokens from public.openai_spend_accounts where day = ${TODAY} and owner_id = '${u.id}'), 0)`)) } : {}),
});
const reached = (u: User) => psql(`select coalesce((select refused_at is not null from public.openai_spend_daily where day = ${TODAY}), false) || ' ' ||
  coalesce((select refused_at is not null from public.openai_spend_accounts where day = ${TODAY} and owner_id = '${u.id}'), false)`);

const SUMMARY = "Synthetic: the harbor key hangs by the door";
const CUES = ["harbor key", SUMMARY];
/** An account that agreed, with one memory; its cues have their larger vectors, or not yet. */
async function account(filled: boolean): Promise<User> {
  const u = await signUp();
  await agreeToOpenAI(u.id);
  const r = await web(h, u, "/memories", { body: { summary: SUMMARY, cues: ["harbor key"], type: "semantic" } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (filled) {
    const plain = { name: "stand-in", dims: RECALL_DIM, embedMany: async (texts: string[]) => texts.map(() => vector) };
    assert.equal((await runReembed(admin(), plain, { maxUsd: 1, owner: u.id })).saved, CUES.length);
  }
  return u;
}
const missing = async (u: User) => (await admin().from("memory_cues").select("id", { count: "exact", head: true }).eq("owner_id", u.id).is("embedding_large", null)).count;

const Q = "where is the harbor key";
/** The ways a request to OpenAI can start on the server. */
const PATHS: Record<string, (s: Harness, u: User) => Promise<string>> = {
  "web sweep": async (s, u) => { const r = await web(s, u, "/sweep", { body: { message: Q } }); assert.equal(r.status, 200); assert.equal(r.body.embedding_error, null); return JSON.stringify(r.body.hits); },
  "web search": async (s, u) => { const r = await web(s, u, `/search?q=${encodeURIComponent(Q)}`); assert.equal(r.status, 200); return JSON.stringify(r.body.hits); },
  "app sweep": async (s, u) => { const c = await mcp(s, (await personalToken(h, u)).token); try { const r = await c.call("brain_sweep", { message: Q }); assert.equal(r.isError, false, r.text); return r.text; } finally { await c.close(); } },
  "app recall": async (s, u) => { const c = await mcp(s, (await personalToken(h, u)).token); try { const r = await c.call("brain_recall", { query: Q }); assert.equal(r.isError, false, r.text); return r.text; } finally { await c.close(); } },
};
const ASK = tokenBound(Q), FILL = CUES.reduce((n, c) => n + tokenBound(c), 0);

for (const [name, go] of Object.entries(PATHS)) {
  test(`${name}: what is sent and counted, wherever the day's count stands`, async t => {
    const u = await account(true);
    // Counted already (service, account), then what a request that goes, or doesn't, leaves behind.
    const cases: [string, { service: number; account: number; goes: boolean; reached: string }][] = [
      ["nothing counted yet", { service: 0, account: 0, goes: true, reached: "false false" }],
      ["room for exactly this request", { service: 1000 - ASK, account: 0, goes: true, reached: "false false" }],
      ["one token short for the service", { service: 1000 - ASK + 1, account: 0, goes: false, reached: "true false" }],
      ["the service at its ceiling", { service: 1000, account: 0, goes: false, reached: "true false" }],
      ["the service over it, since it was lowered", { service: 5000, account: 0, goes: false, reached: "true false" }],
      ["room for exactly this request in the account's share", { service: 500, account: 500 - ASK, goes: true, reached: "false false" }],
      ["one token short in the account's share", { service: 500, account: 500 - ASK + 1, goes: false, reached: "false true" }],
      ["the account at its share", { service: 500, account: 500, goes: false, reached: "false true" }],
    ];
    const s = await serve(1000, 500);
    for (const [where, c] of cases) await t.test(where, async () => {
      stand(u, c.service, c.account);
      assert.match(await go(s, u), /harbor key/, "recall finds it either way");
      assert.deepEqual(sent, c.goes ? [[Q]] : []);
      assert.deepEqual(counted(u), { service: c.service + (c.goes ? ASK : 0), account: c.account + (c.goes ? ASK : 0) });
      assert.equal(reached(u), c.reached);
    });
    await t.test("a new day starts from nothing, whatever yesterday held", async () => {
      stand(u, 1000, 500, `${TODAY} - 1`);
      assert.match(await go(s, u), /harbor key/);
      assert.deepEqual(sent, [[Q]]);
      assert.deepEqual(counted(u), { service: ASK, account: ASK });
      assert.equal(psql(`select count(*) from public.openai_spend_accounts where owner_id = '${u.id}'`), "1", "one row an account, written over");
    });
    for (const [why, count] of [
      ["the count answers with an error", async () => Response.json({ message: "away" }, { status: 500 })],
      ["the count isn't there (not migrated)", async () => Response.json({ code: "PGRST202", message: "no such function" }, { status: 404 })],
      ["the count can't be reached", async () => { throw new TypeError("fetch failed"); }],
      ["the count never answers", (init?: RequestInit) => new Promise<Response>((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))))],
    ] as [string, (init?: RequestInit) => Promise<Response>][]) await t.test(why, async () => {
      const broken = await serve(PLENTY, PLENTY, {}, dbWith(count));
      stand(u, 0);
      const from = Date.now();
      assert.match(await go(broken, u), /harbor key/);
      assert.deepEqual(sent, [], "not counted, so not sent");
      assert.ok(Date.now() - from < 6_000, "and nobody waits long for it");
    });
  });
}

test("cues without a larger vector are counted apart from the message, and a batch that doesn't fit isn't sent", async () => {
  // Room for both.
  const a = await account(false);
  stand(a, 0);
  const room = await serve(ASK + FILL, ASK + FILL);
  assert.match(await PATHS["web sweep"](room, a), /harbor key/);
  assert.deepEqual(sent.map(x => [...x].sort()).sort(), [[...CUES].sort(), [Q]].sort());
  assert.deepEqual(counted(a), { service: ASK + FILL, account: ASK + FILL });
  assert.equal(await missing(a), 0);
  // Room for the message only: the cues stay as they are, unclaimed, and recall uses the vectors every cue has.
  const b = await account(false);
  stand(b, 0);
  const little = await serve(PLENTY, FILL - 1);
  assert.match(await PATHS["web sweep"](little, b), /harbor key/);
  assert.deepEqual(sent, [[Q]]);
  assert.deepEqual(counted(b), { service: ASK, account: ASK });
  assert.equal(await missing(b), CUES.length);
  assert.equal(psql(`select count(*) from public.memory_cues where owner_id = '${b.id}' and large_claimed_at is not null`), "0");
});

test("a retry is counted again, and doesn't go when it no longer fits; nothing is given back", async () => {
  const u = await account(true);
  for (const [name, first] of [["busy", () => new Response("busy", { status: 429 })], ["timeout, outcome unknown", () => { throw new DOMException("timed out", "TimeoutError"); }]] as [string, () => Response][]) {
    const s = await serve(PLENTY, PLENTY);
    stand(u, 0);
    hook = (_, nth) => nth === 1 ? first() : undefined;
    assert.match(await PATHS["web sweep"](s, u), /harbor key/);
    assert.deepEqual(sent, [[Q], [Q]], name);
    assert.deepEqual(counted(u), { service: 2 * ASK, account: 2 * ASK }, name);
    const once = await serve(2 * ASK - 1, 2 * ASK - 1);
    stand(u, 0);
    hook = () => first();
    assert.match(await PATHS["web sweep"](once, u), /harbor key/);
    assert.deepEqual(sent, [[Q]], `${name}: the retry never left`);
    assert.deepEqual(counted(u), { service: ASK, account: ASK }, name);
  }
});

test("two servers and many accounts at once never pass the ceiling together", async () => {
  const users = await Promise.all(Array.from({ length: 8 }, () => account(true)));
  const [one, two] = [await serve(7 * ASK + ASK - 1, 2 * ASK), await serve(7 * ASK + ASK - 1, 2 * ASK)];
  stand(null, 0);
  const all = await Promise.all(users.flatMap(u => [one, two, one, two].map(s => PATHS["web sweep"](s, u))));
  assert.ok(all.every(x => /harbor key/.test(x)), "every sweep was answered");
  assert.equal(sent.length, 7, "exactly as many as fit");
  assert.equal(counted().service, 7 * ASK);
  assert.equal(psql(`select coalesce(max(tokens), 0) <= ${2 * ASK} and sum(tokens) = ${7 * ASK} from public.openai_spend_accounts where day = ${TODAY}`), "t");
  // One account, both servers: its share holds too.
  stand(null, 0);
  const [three, four] = [await serve(PLENTY, 3 * ASK), await serve(PLENTY, 3 * ASK)];
  await Promise.all(Array.from({ length: 12 }, (_, i) => PATHS["web sweep"](i % 2 ? three : four, users[0])));
  assert.equal(sent.length, 3);
  assert.deepEqual(counted(users[0]), { service: 3 * ASK, account: 3 * ASK });
  // And another account still has its own.
  await PATHS["web sweep"](three, users[1]);
  assert.equal(sent.length, 4);
});

test("a request that arrives while another is still being counted waits for it, for the service's day and the account's share", async () => {
  const u = await signUp();
  for (const [what, limits] of [["service", { serviceUsd: usd(100), accountUsd: usd(100) }], ["account", { serviceUsd: usd(1000), accountUsd: usd(100) }]] as const) {
    stand(u, 40, 40);
    // 60 more, counted but not committed yet: with it the day, or the share, is full.
    const other = spawn("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "ignore"] });
    const ended = new Promise(r => other.on("close", r));
    other.stdin.write(`begin; select public.openai_spend_reserve('${u.id}', 60, ${what === "service" ? 100 : 1000}, 100);\n`);
    await new Promise<void>(r => other.stdout.on("data", d => { if (String(d).includes("ok")) r(); }));
    setTimeout(() => other.stdin.end("commit;\n"), 500);
    assert.equal(await reserveSpend(admin(), u.id, 1, limits), what);
    await ended;
    assert.deepEqual(counted(u), { service: 100, account: 100 });
  }
});

test("at the ceiling saving, editing, importing and the app's own writes work as ever, and send nothing", async () => {
  const u = await account(true);
  const s = await serve(0, 0);
  stand(u, 0);
  const saved = await web(s, u, "/memories", { body: { summary: "Synthetic: the boat is blue", cues: ["blue boat"], type: "semantic" } });
  assert.equal(saved.status, 201);
  assert.equal((await web(s, u, `/memories/${saved.body.id}`, { method: "PATCH", body: { summary: "Synthetic: the boat is green", cues: ["green boat"] } })).status, 200);
  assert.equal((await web(s, u, "/import", { body: { memories: [{ summary: "Synthetic: the oar is in the shed", cues: ["spare oar"] }] } })).status, 200);
  const c = await mcp(s, (await personalToken(h, u)).token);
  try {
    assert.equal((await c.call("brain_write", { memories: [{ summary: "Synthetic: the tide table is on the fridge", cues: ["tide table"] }] })).isError, false);
    for (const [ask, want] of [["blue or green boat", /green boat|boat is green/], ["spare oar", /oar/], ["tide table", /tide table/]] as const)
      assert.match((await c.call("brain_sweep", { message: ask })).text, want);
  } finally { await c.close(); }
  assert.deepEqual(sent, []);
  assert.deepEqual(counted(u), { service: 0, account: 0 });
});

test("deleting an account frees none of the day's total, and an unknown account counts nothing", async () => {
  const u = await account(true);
  const limits = { serviceUsd: usd(1000), accountUsd: usd(1000) };
  stand(null, 0);
  assert.equal(await reserveSpend(admin(), u.id, 900, limits), "ok");
  assert.ifError((await admin().auth.admin.deleteUser(u.id)).error);
  assert.equal(psql(`select count(*) from public.openai_spend_accounts where owner_id = '${u.id}'`), "0", "its own row goes with it");
  assert.equal(counted().service, 900);
  assert.equal(await reserveSpend(admin(), u.id, 1, limits), "unknown", "no such account any more");
  assert.equal(await reserveSpend(admin(), null, 101, limits), "service");
  assert.equal(await reserveSpend(admin(), null, 100, limits), "ok");
  assert.equal(counted().service, 1000);
});

test("the day's totals are kept 30 days, and what makes no sense is refused with nothing counted", async () => {
  stand(null, 0);
  psql(`truncate public.openai_spend_daily; insert into public.openai_spend_daily (day, tokens) select ${TODAY} - i, 5 from generate_series(1, 40) i`);
  assert.equal(await reserveSpend(admin(), null, 1), "ok");
  assert.equal(psql(`select count(*) || ' ' || (${TODAY} - min(day)) from public.openai_spend_daily`), "30 29");
  const call = (o: Record<string, unknown>) => admin().rpc("openai_spend_reserve", { p_owner: null, p_tokens: 1, p_service_max: 100, p_account_max: null, ...o });
  for (const bad of [{ p_tokens: 0 }, { p_tokens: -5 }, { p_tokens: null }, { p_service_max: null }, { p_service_max: -1 }, { p_account_max: 5 }])
    assert.ok((await call(bad)).error, JSON.stringify(bad));
  assert.equal(counted().service, 1);
});

test("nobody but the server can read or change the counts", async () => {
  const u = await signUp();
  const key = process.env.SUPABASE_ANON_KEY!;
  const anon = createClient(process.env.SUPABASE_URL!, key, { auth: { persistSession: false } });
  const mine = createClient(process.env.SUPABASE_URL!, key, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${u.jwt}` } } });
  for (const [who, db] of [["nobody", anon], ["the account itself", mine]] as const) {
    for (const table of ["openai_spend_daily", "openai_spend_accounts", "account_limits"]) assert.ok((await db.from(table).select("*")).error, `${who} reads ${table}`);
    assert.ok((await db.rpc("openai_spend_reserve", { p_owner: null, p_tokens: 1, p_service_max: 100, p_account_max: null })).error, who);
    assert.ok((await db.rpc("openai_spend_today")).error, who);
    assert.ok((await db.rpc("account_limits_take", { p_owner: u.id, p_hits: [] })).error, who);
  }
  // Not even with the server's key, but through the functions.
  for (const table of ["openai_spend_daily", "openai_spend_accounts", "account_limits"]) assert.ok((await admin().from(table).select("*")).error, table);
});

test("the owner can see in their telemetry that a limit was reached, with no account named; health says if the count is missing", async () => {
  const [owner, u] = [await signUp(), await account(true)];
  const s = await serve(1000, 100, { adminOwnerId: owner.id });
  stand(u, 1000 - ASK, 100);
  const c = await mcp(s, (await personalToken(h, owner, "read")).token);
  const today = async () => { const r = await c.call("brain_admin_telemetry"); assert.equal(r.isError, false, r.text); assert.ok(!r.text.includes(u.id)); return JSON.parse(r.text).openai_today; };
  const limits = { ceiling_usd: usd(1000), ceiling_per_account_usd: usd(100), available: 1 };
  const dollars = (n: number) => Number((n * 0.13 / 1e6).toFixed(6));
  try {
    assert.deepEqual(await today(), { ...limits, counted_usd: dollars(1000 - ASK), ceiling_reached: 0, accounts_at_share: 0 });
    await PATHS["web sweep"](s, u);
    assert.deepEqual(await today(), { ...limits, counted_usd: dollars(1000 - ASK), ceiling_reached: 0, accounts_at_share: 1 });
    stand(u, 1000);
    await PATHS["web sweep"](s, u);
    assert.deepEqual(await today(), { ...limits, counted_usd: dollars(1000), ceiling_reached: 1, accounts_at_share: 0 });
  } finally { await c.close(); }
  assert.equal((await (await fetch(`${s.base}/health`)).json()).recall_ready, true);
  const without = await serve(1000, 100, {}, createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false },
    global: { fetch: ((url: any, init?: RequestInit) => String(url).endsWith("/rpc/openai_spend_today") ? Promise.resolve(Response.json({ code: "PGRST202" }, { status: 404 })) : fetch(url, init)) as typeof fetch } }));
  assert.equal((await (await fetch(`${without.base}/health`)).json()).recall_ready, false);
});
