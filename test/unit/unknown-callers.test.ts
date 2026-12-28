// Who is calling is settled before a request's body is read: a caller nobody
// knows is answered from the headers, however large or broken the body is.
// Supabase is a stand-in that knows one session and one token, both made up.
// Nothing here measures time or memory: each check is on what is answered,
// what was read and what was looked up.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Server } from "node:http";
import { gzipSync } from "node:zlib";
import { createApp } from "../../src/app.js";
import { BodyBudget, BodyBusy, LARGE_BODY, UNSIZED_BODY_LIMIT } from "../../src/bodies.js";
import { RateLimiter, SignInLookups, addressKey } from "../../src/limiter.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";
import { HashEmbedder } from "../../src/embeddings.js";
import { testConfig } from "./helpers.js";

const MB = 1024 * 1024;
const OWNER = "00000000-0000-4000-8000-000000000001";
const SESSION = "synthetic.session.known";
const TOKEN = "smb_pat_synthetic-known";
const lookups = { sessions: 0, tokens: 0 };

/** Answers any chain of query calls with `result`. */
const answers = (result: (calls: [string, unknown[]][]) => unknown) => {
  const chain = (calls: [string, unknown[]][]): any => new Proxy(() => {}, {
    get: (_t, k: string) => k === "then" ? (ok: (v: unknown) => void) => ok(result(calls)) : (...args: unknown[]) => chain([...calls, [k, args]]),
  });
  return chain([]);
};
const db = {
  rpc: (name: string) => {
    assert.ok(["legal_status", "account_limits_take"].includes(name), name);
    const answer = Promise.resolve({ data: name === "legal_status" ? [{ blocked: false, ask: false }] : 0, error: null });
    return Object.assign(answer, { abortSignal: () => answer });
  },
  auth: { getUser: async (jwt: string) => { lookups.sessions++; return jwt === SESSION ? { data: { user: { id: OWNER, email: "synthetic@example.com" } }, error: null } : { data: { user: null }, error: new Error("no") }; } },
  from: (table: string) => answers(calls => {
    if (table === "disclaimer_acceptances") return { data: [{ version: DISCLAIMER_VERSION, client_id: null }], error: null, count: 1 };
    if (table !== "access_tokens" || calls.some(([k]) => k === "update")) return { data: null, error: null };
    lookups.tokens++;
    return { data: knownToken ? { id: "t", owner_id: OWNER, kind: "personal", name: "Synthetic", scope: "write", client_id: null, created_at: "2026-01-01T00:00:00Z", expires_at: null, revoked_at: null, last_used_at: new Date().toISOString() } : null, error: null };
  }),
} as any;
let knownToken = false;

let server: Server; let base = ""; let port = 0;
async function listen(over = {}) {
  const s = createApp({ cfg: testConfig(over), db, embedder: new HashEmbedder() }).listen(0, "127.0.0.1");
  await new Promise(r => s.once("listening", r));
  return s;
}
before(async () => { server = await listen(); port = (server.address() as AddressInfo).port; base = `http://127.0.0.1:${port}`; });
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { lookups.sessions = 0; lookups.tokens = 0; knownToken = false; });

const post = (path: string, body: string | Buffer, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: body as BodyInit });
const API = ["/api/memories", "/api/sweep", "/api/import", "/api/import/runs", "/api/oauth/decision", "/api/no-such-route"];

/** Sends headers that announce a body, and only the first bytes of it. Gives the status answered while the rest is missing. */
async function unfinished(path: string, length: number, headers: string[] = []): Promise<{ status: number; head: string; socket: Socket; more: (n: number) => Promise<string> }> {
  const socket = connect(port, "127.0.0.1");
  let got = "";
  socket.on("data", d => { got += d; });
  socket.on("error", () => {});
  socket.write([`POST ${path} HTTP/1.1`, "Host: x", "Content-Type: application/json", `Content-Length: ${length}`, ...headers, "", "[1,"].join("\r\n"));
  const answered = async (n: number) => {
    for (let i = 0; i < 100; i++) {
      if ((got.match(/HTTP\/1\.1 \d+/g) ?? []).length >= n) return got;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error("no answer while the body is unfinished: the server is waiting for all of it");
  };
  try { await answered(1); } catch (e) { socket.destroy(); throw e; }
  return { status: Number(/HTTP\/1\.1 (\d+)/.exec(got)![1]), head: got, socket, more: answered };
}

test("with no sign-in the web API answers 401 and never looks at the body, on every route", async () => {
  for (const path of API) {
    // A body that can't be parsed, and one over any limit, would each be answered differently if it were read.
    assert.equal((await post(path, "{not json")).status, 401, `${path}, broken body`);
    assert.equal((await post(path, " ".repeat(11 * MB))).status, 401, `${path}, body over the limit`);
    assert.equal((await post(path, "{not json", { Authorization: "Bearer made.up.session" })).status, 401, `${path}, wrong session`);
  }
});

test("with no valid token /mcp answers 401 and how to sign in, and never looks at the body", async () => {
  const headers: Record<string, string>[] = [{}, { Authorization: "Bearer junk" }, { Authorization: "Bearer smb_pat_wrong" }];
  for (const h of headers) for (const body of ["{not json", " ".repeat(5 * MB)]) {
    const r = await post("/mcp", body, h);
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/localhost:3999\/\.well-known\/oauth-protected-resource"/);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    assert.equal((await r.json()).error.code, -32001);
  }
});

test("the refusal comes while the body is still on its way, and the connection stays usable once it has all come", async () => {
  for (const path of ["/api/import", "/mcp"]) {
    const length = 200_000;
    const c = await unfinished(path, length);
    assert.equal(c.status, 401, path);
    // The rest of the body is thrown away; the next request on the same connection is answered as usual.
    c.socket.write("1".repeat(length - 3));
    c.socket.write("GET /config.js HTTP/1.1\r\nHost: x\r\n\r\n");
    assert.match(await c.more(2), /HTTP\/1\.1 200/, path);
    c.socket.destroy();
  }
});

test("routes that need no account take small bodies only", async () => {
  for (const path of ["/oauth/register", "/oauth/token", "/oauth/revoke"]) {
    const r = await post(path, JSON.stringify({ pad: "x".repeat(20_000) }));
    assert.equal(r.status, 413, path);
    assert.match((await r.json()).error, /larger than 16 KB/);
  }
});

test("a known caller's body is still read, up to the same limits", async () => {
  const session = { Authorization: `Bearer ${SESSION}` };
  assert.equal((await post("/api/no-such-route", "{not json", session)).status, 400, "broken JSON is told apart once the caller is known");
  assert.equal((await post("/api/no-such-route", JSON.stringify("x".repeat(9 * MB)).replace(/^/, "[") + "]", session)).status, 404, "9 MB is read");
  const over = await post("/api/no-such-route", " ".repeat(11 * MB), session);
  assert.equal(over.status, 413);
  assert.match((await over.json()).error, /larger than 10 MB/);
  knownToken = true;
  const mcp = await post("/mcp", " ".repeat(5 * MB), { Authorization: `Bearer ${TOKEN}` });
  assert.equal(mcp.status, 413);
  assert.match((await mcp.json()).error, /larger than 4 MB/);
  const list = await post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), { Authorization: `Bearer ${TOKEN}`, Accept: "application/json, text/event-stream" });
  assert.equal(list.status, 200, "an app still works");
});

test("a compressed body is measured by what it opens to", async () => {
  const h = { Authorization: `Bearer ${SESSION}`, "Content-Encoding": "gzip" };
  assert.equal((await post("/api/no-such-route", gzipSync(JSON.stringify(["x".repeat(1000)])), h)).status, 404);
  assert.equal((await post("/api/no-such-route", gzipSync(" ".repeat(UNSIZED_BODY_LIMIT + 1)), h)).status, 413);
});

test("one account can't have more on its way than its share, and gets it back when the callers leave", async () => {
  const auth = [`Authorization: Bearer ${SESSION}`];
  // Two uploads of 6 MB that never finish fill the account's 12 MB. They get no answer, so they are only opened here.
  const open = [0, 1].map(() => {
    const s = connect(port, "127.0.0.1");
    s.on("error", () => {});
    s.write([`POST /api/import HTTP/1.1`, "Host: x", "Content-Type: application/json", `Content-Length: ${6 * MB}`, ...auth, "", "["].join("\r\n"));
    return s;
  });
  const status = async (want: number) => {
    let r!: Response;
    for (let i = 0; i < 100; i++) {
      r = await post("/api/no-such-route", JSON.stringify(["x".repeat(LARGE_BODY)]), { Authorization: `Bearer ${SESSION}` });
      if (r.status === want) return r;
      await new Promise(f => setTimeout(f, 50));
    }
    return r;
  };
  const busy = await status(429);
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get("retry-after"), "2");
  assert.equal((await busy.json()).code, "busy");
  open.forEach(s => s.destroy());
  assert.equal((await status(404)).status, 404, "the space is free again");
});

test("bodies being worked on: one of the largest at a time, small ones on their own count, all given back", async () => {
  const b = new BodyBudget();
  const big = b.open("a", 10 * MB); big.parse(10 * MB);
  assert.throws(() => b.open("b", LARGE_BODY + 1).parse(LARGE_BODY + 1), (e: unknown) => e instanceof BodyBusy && e.status === 503, "another large one waits, whoever sends it");
  const small = b.open("b", 2000); small.parse(2000);
  // The account's share of small ones.
  const four = [0, 1, 2, 3].map(() => { const h = b.open("a", LARGE_BODY); h.parse(LARGE_BODY); return h; });
  assert.throws(() => b.open("a", LARGE_BODY).parse(LARGE_BODY), (e: unknown) => e instanceof BodyBusy && e.status === 429);
  b.open("c", 5).close();   // left before the body came
  // Work that outlives the answer keeps its body counted until it ends.
  let end!: () => void;
  big.until(new Promise<void>(r => { end = r; }));
  big.close();
  assert.equal(b.inUse().large, 10 * MB);
  end(); await new Promise(r => setImmediate(r));
  assert.equal(b.inUse().large, 0);
  small.close(); small.close(); four.forEach(h => h.close());
  // The two refused ones never answered here: closing them changes nothing.
  assert.deepEqual(b.inUse(), { arriving: 0, large: 0, small: 0 });
});

test("one address may present only so many wrong tokens a minute; right ones still work, and none of it needs a lookup twice", async () => {
  const s = await listen({ rateLimits: { apiPerMinute: 1000, mcpPerMinute: 1000, sweepPerMinute: 100, wakePerMinute: 100, importPerHour: 10, badSignInsPerMinute: 3 } });
  const at = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const me = (session?: string) => fetch(`${at}/api/no-such-route`, { headers: session ? { Authorization: `Bearer ${session}` } : {} });
  try {
    assert.equal((await me(SESSION)).status, 404, "a sign-in this address used before");
    for (let i = 0; i < 20; i++) assert.equal((await me()).status, 401, "no sign-in at all is never counted");
    assert.equal(lookups.sessions, 1);
    const wrong = await Promise.all(Array.from({ length: 20 }, (_, i) => me(`wrong.session.${i}`)));
    assert.equal(wrong.filter(r => r.status === 401).length, 3);
    assert.equal(wrong.filter(r => r.status === 429 && Number(r.headers.get("retry-after")) >= 1).length, 17);
    assert.equal(lookups.sessions, 4, "past the limit nothing is looked up");
    assert.equal((await me(SESSION)).status, 404, "the person signed in from there goes on");
    // Tokens on /mcp share the count.
    const mcp = await fetch(`${at}/mcp`, { method: "POST", headers: { Authorization: "Bearer smb_pat_wrong", "Content-Type": "application/json" }, body: "{}" });
    assert.equal(mcp.status, 429);
    assert.equal(mcp.headers.get("access-control-allow-origin"), "*");
    assert.equal(lookups.tokens, 0);
  } finally { s.closeAllConnections(); s.close(); }
});

test("a credential that was accepted is looked up every time, so one that ends stops at once", async () => {
  const l = new SignInLookups(1);
  let live = true;
  const ask = () => l.find("addr", "credential", async () => live ? "owner" : null);
  assert.deepEqual(await ask(), { caller: "owner", wait: 0 });
  assert.deepEqual(await ask(), { caller: "owner", wait: 0 });
  live = false;
  assert.deepEqual(await ask(), { caller: null, wait: 0 });
  // A right one never uses up the address's count, even the first time.
  live = true;
  for (let i = 0; i < 5; i++) assert.equal((await l.find("addr", `right ${i}`, async () => "owner")).caller, "owner");
});

test("a limiter never keeps more than its ceiling, and a flood of new keys can't wipe out a count that is stopping someone", () => {
  const l = new RateLimiter(2, 60_000, 100);
  assert.equal(l.take("caller", 2, 0), 0);
  assert.ok(l.take("caller", 1, 1) > 0, "stopped");
  for (let i = 0; i < 50_000; i++) l.take(`flood ${i}`, 1, 1000);
  assert.ok(l.size <= 100 + 1024, `${l.size} counts kept`);
  assert.ok(l.take("caller", 1, 2000) > 0, "still stopped");
  // At the ceiling a new key shares a count, which the flood has filled: it waits, it isn't let through uncounted.
  assert.ok(l.take("newcomer", 1, 2000) > 0);
  // Once the flood's window ends everyone starts over, and the old counts are gone.
  assert.equal(l.take("newcomer", 1, 61_001), 0);
  assert.equal(l.take("caller", 1, 61_001), 0);
  assert.ok(l.size <= 2 + 1024);
});

test("under the ceiling keys count apart, and one that shares a count can give its hit back", () => {
  const l = new RateLimiter(1, 1000, 2);
  assert.deepEqual([l.take("a", 1, 0), l.take("b", 1, 0)], [0, 0]);
  assert.equal(l.take("c", 1, 0), 0, "a newcomer at the ceiling still gets its turn");
  assert.equal(l.take("c", 1, 0), 1);
  l.giveBack("c", 0);
  assert.equal(l.take("c", 1, 0), 0);
  assert.equal(l.take("a", 1, 1000), 0, "a's window ended");
});

test("ended counts are dropped without going through the live ones", () => {
  const l = new RateLimiter(5, 1000);
  for (let i = 0; i < 20_000; i++) l.take(`k${i}`, 1, 0);
  for (let i = 0; i < 20_000; i++) l.take(`m${i}`, 1, 500);
  // Counts the entries looked at, not the time it takes.
  const hits = (l as any).hits as Map<string, unknown>;
  let looked = 0;
  hits[Symbol.iterator] = function* (this: Map<string, unknown>) { for (const e of Map.prototype.entries.call(this)) { looked++; yield e as any; } } as any;
  l.take("one more", 1, 600);
  assert.equal(looked, 1, "nothing has ended: one look");
  looked = 0;
  l.take("another", 1, 1000);
  assert.equal(looked, 20_001, "the ended ones, and the first live one");
  assert.equal(l.size, 20_002);
  // A key whose window starts over goes to the end, so the order holds.
  l.take("m0", 1, 1500);
  assert.equal(l.size, 3);
});

test("an IPv6 caller is counted by its /64, an IPv4 one by its address", () => {
  const same = (a: string, b: string) => assert.equal(addressKey(a), addressKey(b), `${a} ${b}`);
  const apart = (a: string, b: string) => assert.notEqual(addressKey(a), addressKey(b), `${a} ${b}`);
  same("2001:db8:1:2:3:4:5:6", "2001:db8:1:2:ffff::1");
  same("2001:0DB8:0001:0002::", "2001:db8:1:2::9");
  same("2001:db8::1", "2001:db8:0:0:9::");
  same("fe80::1%eth0", "fe80::2");
  apart("2001:db8:1:2::1", "2001:db8:1:3::1");
  apart("2001:db8::1", "2001:db8:0:1::1");
  same("::ffff:203.0.113.7", "203.0.113.7");
  apart("203.0.113.7", "203.0.113.8");
  same("64:ff9b::203.0.113.7", "64:ff9b::1");
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey(undefined), "unknown");
});
