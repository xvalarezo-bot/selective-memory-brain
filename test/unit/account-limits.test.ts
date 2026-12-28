// Limits per account: this server's own count first, then the one every server
// shares. The shared count is a stand-in here; test/e2e/account-limits.test.ts
// runs the real one with two servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { AccountLimits, type AccountLimit } from "../../src/account-limits.js";

const sweep: AccountLimit = { kind: "sweep", max: 3, windowMs: 60_000 };
const mcp: AccountLimit = { kind: "mcp", max: 10, windowMs: 60_000 };
function shared(answer: (hits: any[]) => Response | Promise<Response>, ms?: number) {
  const asked: any[] = [];
  const db = createClient("https://example.invalid", "synthetic", { auth: { persistSession: false }, global: { fetch: (async (url: unknown, init?: RequestInit) => {
    assert.match(String(url), /\/rpc\/account_limits_take$/);
    const body = JSON.parse(String(init?.body));
    asked.push(body);
    const never = new Promise<Response>((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));
    never.catch(() => {});
    return Promise.race([answer(body.p_hits), never]);
  }) as typeof fetch } });
  return { asked, limits: new AccountLimits(db, ms) };
}

test("the shared count is asked with every limit in one call, and its wait is the answer", async () => {
  const s = shared(() => Response.json(42));
  assert.equal(await s.limits.everywhere("a", [[mcp, 1], [sweep, 2]]), 42);
  assert.deepEqual(s.asked, [{ p_owner: "a", p_hits: [{ kind: "mcp", n: 1, max: 10, window_ms: 60_000 }, { kind: "sweep", n: 2, max: 3, window_ms: 60_000 }] }]);
});

test("a flood is stopped by this server's own count, without a database call each", async () => {
  const s = shared(() => Response.json(0));
  const waits = [];
  for (let i = 0; i < 50; i++) waits.push(await s.limits.take(sweep, "a"));
  assert.deepEqual(waits.slice(0, 3), [0, 0, 0]);
  assert.ok(waits.slice(3).every(w => w > 0));
  assert.equal(s.asked.length, 3);
  assert.equal(await s.limits.take(sweep, "b"), 0, "another account has its own");
  assert.equal(await s.limits.take(mcp, "a"), 0, "and so has another limit");
});

test("with the shared count away, slow or unreadable, this server's own count still holds the limit", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const open = setInterval(() => {}, 1000);   // as a server's own socket does, so the time limit gets to run
  t.after(() => clearInterval(open));
  const away: Record<string, () => Response | Promise<Response>> = {
    "not migrated": () => Response.json({ code: "PGRST202", message: "no such function" }, { status: 404 }),
    down: () => { throw new TypeError("fetch failed"); },
    slow: () => new Promise<Response>(() => {}),
    odd: () => Response.json("0"), negative: () => Response.json(-1), empty: () => Response.json(null),
  };
  for (const [name, answer] of Object.entries(away)) {
    const s = shared(answer, 30);
    const waits = [];
    for (let i = 0; i < 5; i++) waits.push(await s.limits.take(sweep, "a"));
    assert.deepEqual(waits.map(w => w > 0), [false, false, false, true, true], name);
  }
  assert.equal(warn.mock.callCount(), 6, "one line for each server, not one for each request");
});
