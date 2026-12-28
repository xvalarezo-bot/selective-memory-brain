// The daily OpenAI ceiling, without a database: the client can't be called
// without counting first, every request is counted by the most it could cost,
// and whatever the count says but a clear "ok" sends nothing.
// test/e2e/openai-spend.test.ts runs the count itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import { BudgetExceeded, OPENAI_BATCH, OpenAILargeEmbedder, RECALL_DIM, tokenBound } from "../../src/embeddings.js";
import { DEFAULT_SPEND, reserveSpend, spendToday, tokensFor } from "../../src/openai-spend.js";
import { spendLimits } from "../../src/config.js";

const vector = [1, ...Array<number>(RECALL_DIM - 1).fill(0)];
type Reply = (texts: string[]) => Response;
const good: Reply = texts => Response.json({ data: texts.map((_, index) => ({ index, embedding: vector })) });
const busy: Reply = () => new Response("busy", { status: 429 });
const lost: Reply = () => { throw new TypeError("fetch failed"); };
/** OpenAI's stand-in, and what happened in order: "count n" and "send n" (texts). */
function api(...replies: Reply[]) {
  const log: string[] = [];
  const fetchImpl = (async (_: unknown, init?: RequestInit) => {
    const texts: string[] = JSON.parse(String(init?.body)).input;
    log.push(`send ${texts.length}`);
    return (replies.length > 1 ? replies.shift()! : replies[0])(texts);
  }) as unknown as typeof fetch;
  return { log, client: new OpenAILargeEmbedder("synthetic", () => {}, fetchImpl, 0),
    counting: (fits: (n: number) => unknown = () => true) => ({ allowed: () => true, reserve: ((n: number) => { log.push(`count ${n}`); return fits(n); }) as (n: number) => boolean }) };
}

test("anything but a clear yes from the count sends nothing: no, an error, a truthy answer, or nobody asked", async () => {
  for (const reserve of [() => false, async () => false, () => { throw new Error("away"); }, async () => { throw new Error("away"); }, () => "ok", () => 1, () => null, undefined]) {
    const a = api(good);
    await assert.rejects(a.client.embedMany(["private words"], "sweep", { allowed: () => true, reserve } as any), BudgetExceeded);
    assert.deepEqual(a.log, [], String(reserve));
  }
});

test("every request is counted before it is sent: each batch, a retry after a busy answer, and one after a lost answer", async () => {
  const words = "ñandú 記憶 🧠", one = tokenBound(words);
  assert.equal(one, Buffer.byteLength(words) + 1);
  const batches = api(good);
  await batches.client.embedMany(Array(OPENAI_BATCH + 3).fill(words), "backfill", batches.counting());
  assert.deepEqual(batches.log, [`count ${one * OPENAI_BATCH}`, `send ${OPENAI_BATCH}`, `count ${one * 3}`, "send 3"]);
  for (const [name, bad] of [["busy", busy], ["lost", lost]] as const) {
    const again = api(bad, good);
    await again.client.embedMany([words], "sweep", again.counting());
    assert.deepEqual(again.log, [`count ${one}`, "send 1", `count ${one}`, "send 1"], name);
    // Room for the first attempt only: the second never leaves.
    let left = one;
    const full = api(bad, good);
    await assert.rejects(full.client.embedMany([words], "sweep", full.counting(n => (left -= n) >= 0)), BudgetExceeded);
    assert.deepEqual(full.log, [`count ${one}`, "send 1", `count ${one}`], name);
  }
});

/** A database that answers one function call with `answer`, and what it was asked. */
function db(answer: () => Response | Promise<Response>) {
  const asked: { fn: string; body: any }[] = [];
  const client = createClient("https://example.invalid", "synthetic", { auth: { persistSession: false }, global: { fetch: async (url, init) => {
    asked.push({ fn: new URL(String(url)).pathname.split("/").at(-1)!, body: JSON.parse(String(init?.body ?? "{}")) });
    return answer();
  } } });
  return { asked, client };
}
const A = "00000000-0000-4000-8000-000000000001";

test("the count is asked with the tokens and both limits, and only its three answers are taken", async t => {
  t.mock.method(console, "warn", () => {});
  const d = db(() => Response.json("ok"));
  assert.equal(await reserveSpend(d.client, A, 120, { serviceUsd: 5, accountUsd: 0.5 }), "ok");
  assert.equal(await reserveSpend(d.client, null, 7), "ok");
  assert.deepEqual(d.asked, [
    { fn: "openai_spend_reserve", body: { p_owner: A, p_tokens: 120, p_service_max: 38_461_538, p_account_max: 3_846_153 } },
    { fn: "openai_spend_reserve", body: { p_owner: null, p_tokens: 7, p_service_max: 38_461_538, p_account_max: null } },
  ]);
  for (const said of ["service", "account"]) assert.equal(await reserveSpend(db(() => Response.json(said)).client, A, 1), said);
  for (const odd of [() => Response.json(true), () => Response.json(null), () => Response.json("yes"), () => Response.json({ message: "no such function", code: "PGRST202" }, { status: 404 }),
    () => new Response("ok", { status: 500 }), () => { throw new TypeError("fetch failed"); }]) assert.equal(await reserveSpend(db(odd).client, A, 1), "unknown", String(odd));
});

test("the log says once a day that a limit was reached, and names no account", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2031-05-05T10:00:00Z") });
  const full = db(() => Response.json("account")).client;
  for (let i = 0; i < 3; i++) await reserveSpend(full, A, 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /daily share reached by an account/);
  assert.ok(!warn.mock.calls.some(c => String(c.arguments).includes(A)));
  t.mock.timers.setTime(Date.parse("2031-05-06T00:00:01Z"));
  await reserveSpend(full, A, 1);
  assert.equal(warn.mock.callCount(), 2, "and again the next day");
});

test("today's numbers are taken whole or not at all", async () => {
  const row = { tokens: 1000, service_reached: true, accounts_reached: 2 };
  assert.deepEqual(await spendToday(db(() => Response.json([row])).client), { tokens: 1000, serviceReached: true, accountsReached: 2 });
  for (const bad of [[], [{ ...row, tokens: "1000" }], [{ ...row, service_reached: null }], [{ ...row, accounts_reached: undefined }], null])
    assert.equal(await spendToday(db(() => Response.json(bad)).client), null, JSON.stringify(bad));
  assert.equal(await spendToday(db(() => Response.json({ message: "no" }, { status: 404 })).client), null);
});

test("the amounts: $5 a day and $0.50 an account unless set, never no limit", () => {
  assert.deepEqual({ ...DEFAULT_SPEND }, { serviceUsd: 5, accountUsd: 0.5 });
  assert.deepEqual(spendLimits({}), { serviceUsd: 5, accountUsd: 0.5 });
  assert.deepEqual(spendLimits({ OPENAI_DAILY_USD: "", OPENAI_DAILY_USD_PER_ACCOUNT: " " }), { serviceUsd: 5, accountUsd: 0.5 });
  assert.deepEqual(spendLimits({ OPENAI_DAILY_USD: "2.50", OPENAI_DAILY_USD_PER_ACCOUNT: "1" }), { serviceUsd: 2.5, accountUsd: 1 });
  assert.deepEqual(spendLimits({ OPENAI_DAILY_USD: "0.2" }), { serviceUsd: 0.2, accountUsd: 0.2 }, "a share is never above the total");
  assert.deepEqual(spendLimits({ OPENAI_DAILY_USD: "0" }), { serviceUsd: 0, accountUsd: 0 }, "0 sends nothing");
  for (const bad of ["-1", "five", "$5", "1e3", "Infinity", "NaN", "5,00", "1001", ".5", "5."])
    for (const name of ["OPENAI_DAILY_USD", "OPENAI_DAILY_USD_PER_ACCOUNT"]) assert.throws(() => spendLimits({ [name]: bad }), new RegExp(name), `${name}=${bad}`);
  assert.equal(tokensFor(0), 0);
  assert.equal(tokensFor(0.13), 1_000_000);
  // Never rounded up: what the tokens cost is at most the dollars.
  for (const usd of [5, 0.5, 0.01, 0.07, 1.23]) assert.ok(tokensFor(usd) * 0.13 / 1e6 <= usd + 1e-9 && (tokensFor(usd) + 1) * 0.13 / 1e6 > usd, String(usd));
});

// The bulk command in a process of its own, with every fetch answered here.
const interceptor = (answer: string) => `globalThis.fetch=async(url,init)=>{
  const u=new URL(String(url)), name=u.pathname.split('/').at(-1);
  if(u.hostname==='api.openai.com'){console.log('SENT');return Response.json({data:[{index:0,embedding:[1,...Array(3071).fill(0)]}],usage:{prompt_tokens:3}})}
  if(u.hostname!=='example.invalid')throw Error('unexpected host');
  if(name==='openai_spend_reserve'){const b=JSON.parse(init.body);console.log('COUNTED '+[b.p_owner,b.p_tokens,b.p_service_max,b.p_account_max].join(' '));${answer}}
  if(name==='openai_consent_now')return Response.json(u.searchParams.get('owner_id')?.startsWith('gt.')?[]:[{owner_id:'${A}',state:'agreed',version:'2026-12-25'}]);
  if(name==='memory_cues'){
    if(init?.method==='HEAD')return new Response(null,{status:200,headers:{'content-range':'0-0/1'}});
    if(u.searchParams.get('id')?.startsWith('gt.'))return Response.json([]);
    return Response.json([{id:'1',owner_id:'${A}',cue_text:'synthetic'}]);
  }
  if(name==='brain_cue_large_set')return Response.json(1);
  if(name==='admin_count')return new Response(null,{status:204});
  throw Error('unexpected request '+name);
};`;
function bulk(answer: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "--import", "data:text/javascript," + encodeURIComponent(interceptor(answer)), "scripts/reembed-large.ts", "--run"], {
    encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "synthetic", OPENAI_API_KEY: "synthetic", RECALL_OPENAI_FROM: "2026-01-05T15:00:00Z", ...env } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test("the bulk re-embed counts against the same daily total, before it sends, and against no account's share", () => {
  const ok = bulk("return Response.json('ok')");
  assert.equal(ok.status, 0, ok.err);
  assert.deepEqual(ok.out.split("\n").filter(l => /^(SENT|COUNTED)/.test(l)), [`COUNTED  ${tokenBound("synthetic")} 38461538 `, "SENT"]);
  assert.doesNotMatch(ok.out, /STOPPED/);
  assert.match(bulk("return Response.json('ok')", { OPENAI_DAILY_USD: "0.13" }).out, /COUNTED +10 1000000 /, "it goes by the server's setting");
  for (const no of ["return Response.json('service')", "return Response.json({message:'away'},{status:500})", "throw new TypeError('fetch failed')"]) {
    const r = bulk(no);
    assert.equal(r.status, 0, r.err);
    assert.doesNotMatch(r.out, /SENT/, no);
    assert.match(r.out, /API requests: 0; .*\n.*held against the cap: 0 tokens at most.*STOPPED: the service's daily ceiling of \$5\.00/, no);
  }
});
