// Batch C hardening, end to end against the real server and a local Supabase:
// per-account rate limits, fail-closed token scope, token cap and names,
// re-auth for the risky steps, the beta notice on the server, and no other
// account's internal id in friends, invites, shares or blocks.
// Synthetic accounts and synthetic memories only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  acceptDisclaimer, admin, freshSignIn, handle, mcp, personalToken, signUp, startServer, web, withUsername,
  type Harness, type User,
} from "./harness.js";
import { hashToken, newToken } from "../../src/auth.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";
import { MAX_PERSONAL_TOKENS } from "../../src/app.js";
import { MAX_APP_CONNECTIONS, pkceChallenge } from "../../src/oauth.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Posts one JSON-RPC message (or a batch) straight to /mcp. */
async function rawMcp(hh: Harness, token: string, body: unknown) {
  const r = await fetch(`${hh.base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });
  return { status: r.status, retryAfter: r.headers.get("retry-after"), text: await r.text() };
}
const sweepCall = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "brain_sweep", arguments: { message: "synthetic kayak" } } });

/** A token put straight in the table, for an account that hasn't accepted the notice (it can't make one in the app). */
async function insertToken(owner: string, opts: { kind?: "personal" | "oauth"; clientId?: string; scope?: "read" | "write" } = {}) {
  const kind = opts.kind ?? "personal";
  const token = newToken(kind);
  const { error } = await admin().from("access_tokens").insert({
    owner_id: owner, kind, name: `synthetic ${randomUUID().slice(0, 6)}`, scope: opts.scope ?? "write", token_hash: hashToken(token), client_id: opts.clientId ?? null,
  });
  if (error) throw new Error(error.message);
  return token;
}

// ------------------------------------------------------------ rate limits
test("sweeps are limited per account across every token, on MCP and the web API alike", async () => {
  const lim = await startServer({ rateLimits: { apiPerMinute: 1000, mcpPerMinute: 1000, sweepPerMinute: 3, wakePerMinute: 2, importPerHour: 1 } });
  try {
    const u = await signUp(); const other = await signUp();
    const t1 = (await personalToken(lim, u)).token; const t2 = (await personalToken(lim, u)).token;
    assert.equal((await rawMcp(lim, t1, sweepCall(1))).status, 200);
    assert.equal((await web(lim, u, "/sweep", { body: { message: "synthetic kayak" } })).status, 200, "the web app's sweep counts too");
    assert.equal((await rawMcp(lim, t2, sweepCall(2))).status, 200, "a second token of the same account shares the limit");
    const over = await rawMcp(lim, t1, sweepCall(3));
    assert.equal(over.status, 429);
    assert.ok(Number(over.retryAfter) >= 1, "says how long to wait");
    assert.match(over.text, /Too many requests for this account/);
    const overWeb = await web(lim, u, "/sweep", { body: { message: "synthetic kayak" } });
    assert.equal(overWeb.status, 429);
    assert.equal(overWeb.body.error, "too_many_requests");
    // Another account has its own limit, and other tools still work.
    assert.equal((await rawMcp(lim, (await personalToken(lim, other)).token, sweepCall(4))).status, 200);
    const c = await mcp(lim, t1);
    assert.equal((await c.call("brain_status")).isError, false, "tools other than sweep go on");
    await c.close();
  } finally { await lim.stop(); }
});

test("a batch of calls counts each sweep, and wakes have their own limit", async () => {
  const lim = await startServer({ rateLimits: { apiPerMinute: 1000, mcpPerMinute: 1000, sweepPerMinute: 2, wakePerMinute: 1, importPerHour: 1 } });
  try {
    const u = await signUp();
    const t = (await personalToken(lim, u)).token;
    assert.equal((await rawMcp(lim, t, [sweepCall(1), sweepCall(2), sweepCall(3)])).status, 429, "three sweeps in one batch are over a limit of two");
    const wake = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "brain_wake", arguments: { actor: "Synthetic" } } });
    assert.equal((await rawMcp(lim, t, wake(1))).status, 200);
    assert.equal((await rawMcp(lim, t, wake(2))).status, 429);
  } finally { await lim.stop(); }
});

test("every MCP request and every web API request has a per-account limit too", async () => {
  const lim = await startServer({ rateLimits: { apiPerMinute: 3, mcpPerMinute: 2, sweepPerMinute: 100, wakePerMinute: 100, importPerHour: 100 } });
  try {
    const u = await signUp();
    for (let i = 0; i < 3; i++) assert.equal((await web(lim, u, "/me")).status, 200);
    const r = await web(lim, u, "/me");
    assert.equal(r.status, 429);
    // MCP has its own count, kept apart from the web API's.
    const t = newToken("personal");
    await admin().from("access_tokens").insert({ owner_id: u.id, kind: "personal", name: "synthetic mcp", scope: "read", token_hash: hashToken(t) });
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    assert.notEqual((await rawMcp(lim, t, list)).status, 429);
    assert.notEqual((await rawMcp(lim, t, list)).status, 429);
    assert.equal((await rawMcp(lim, t, list)).status, 429);
  } finally { await lim.stop(); }
});

test("imports are limited per account per hour", async () => {
  const lim = await startServer({ rateLimits: { apiPerMinute: 1000, mcpPerMinute: 1000, sweepPerMinute: 100, wakePerMinute: 100, importPerHour: 1 } });
  try {
    const u = await signUp();
    const file = { memories: [{ summary: "Synthetic: the spare paddle is in the shed", cues: ["spare paddle"] }] };
    assert.notEqual((await web(lim, u, "/import", { body: file })).status, 429);
    const again = await web(lim, u, "/import", { body: file });
    assert.equal(again.status, 429);
    assert.ok(again.body.retry_after > 60, "the window is an hour");
  } finally { await lim.stop(); }
});

// ------------------------------------------------------------ token scope, cap and names
test("a new token is read-only unless write is asked for exactly; anything else is refused", async () => {
  const u = await signUp();
  const plain = await web(h, u, "/tokens", { body: { name: "Synthetic plain" } });
  assert.equal(plain.status, 201);
  assert.equal(plain.body.scope, "read", "left out means read-only");
  const c = await mcp(h, plain.body.token);
  const w = await c.call("brain_write", { actor: "Synthetic", memories: [{ summary: "Synthetic: read-only token tries to save", cues: ["read only"] }] });
  assert.equal(w.isError, true, "a read-only token can't save");
  await c.close();
  for (const scope of ["Write", "WRITE", " write", "admin", "", null, 1, ["write"]]) {
    const r = await web(h, u, "/tokens", { body: { name: `Synthetic ${randomUUID().slice(0, 6)}`, scope } });
    assert.equal(r.status, 400, JSON.stringify(scope));
  }
  assert.equal((await web(h, u, "/tokens", { body: { name: "Synthetic writer", scope: "write" } })).body.scope, "write");
  // The database's own default is read-only now too.
  const t = newToken("personal");
  const { data } = await admin().from("access_tokens").insert({ owner_id: u.id, kind: "personal", name: "Synthetic default", token_hash: hashToken(t) }).select("scope").single();
  assert.equal(data!.scope, "read");
});

test("token names can't repeat (case and spaces aside), and an account has at most the cap", async () => {
  const u = await signUp();
  assert.equal((await web(h, u, "/tokens", { body: { name: "Synthetic Laptop" } })).status, 201);
  const dup = await web(h, u, "/tokens", { body: { name: "  synthetic laptop " } });
  assert.equal(dup.status, 409);
  assert.match(dup.body.error, /already have a token named/);
  // Two at once with one name: only one is made.
  const both = await Promise.all([0, 1].map(() => web(h, u, "/tokens", { body: { name: "Synthetic Race" } })));
  assert.deepEqual(both.map(r => r.status).sort(), [201, 409]);
  // A revoked token's name can be used again.
  const list = (await web(h, u, "/tokens")).body.personal as { id: string; name: string }[];
  const laptop = list.find(t => t.name === "Synthetic Laptop")!;
  assert.equal((await web(h, u, `/tokens/${laptop.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await web(h, u, "/tokens", { body: { name: "Synthetic Laptop" } })).status, 201);
  // Up to the cap, then no more, also when asked at once.
  const have = (await web(h, u, "/tokens")).body.personal.length;
  await Promise.all(Array.from({ length: MAX_PERSONAL_TOKENS - have + 3 }, (_, i) => web(h, u, "/tokens", { body: { name: `Synthetic cap ${i}` } })));
  const live = (await web(h, u, "/tokens")).body.personal.length;
  assert.equal(live, MAX_PERSONAL_TOKENS);
  const over = await web(h, u, "/tokens", { body: { name: "Synthetic one more" } });
  assert.equal(over.status, 409);
  assert.match(over.body.error, new RegExp(`${MAX_PERSONAL_TOKENS} tokens`));
});

test("an app connection with no access named is read-only, and an account has at most the cap of app connections", async () => {
  const u = await signUp();
  const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const reg = await (await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) })).json();
  const authorize = async (access?: unknown) => {
    const verifier = randomBytes(32).toString("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256", state: "s", resource: `${h.base}/mcp` });
    const r = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: "manual" });
    const params = Object.fromEntries(new URL(r.headers.get("location")!).searchParams);
    const body: Record<string, unknown> = { ...params, approve: true, accept: DISCLAIMER_VERSION, lang: "en" };
    if (access !== undefined) body.access = access;
    return { d: await web(h, u, "/oauth/decision", { body }), verifier };
  };
  assert.equal((await authorize("everything")).d.status, 400, "an access that isn't read or write is refused");
  const { d, verifier } = await authorize();
  assert.equal(d.status, 200);
  const code = new URL(d.body.redirect_to).searchParams.get("code")!;
  const tok = await (await fetch(`${h.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: REDIRECT }) })).json();
  assert.ok(tok.access_token, JSON.stringify(tok));
  const { data: row } = await admin().from("access_tokens").select("scope").eq("token_hash", hashToken(tok.access_token)).single();
  assert.equal(row!.scope, "read", "no access named means read-only");
  // Fill the account up to the cap of live connections; the next approval is refused.
  const rows = Array.from({ length: MAX_APP_CONNECTIONS - 1 }, () => ({
    owner_id: u.id, kind: "refresh", name: "Claude", scope: "read", token_hash: hashToken(newToken("oauth")), client_id: reg.client_id,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  }));
  const { error } = await admin().from("access_tokens").insert(rows);
  assert.equal(error, null);
  const full = await authorize("read");
  assert.equal(full.d.status, 409);
});

/** An OAuth client for the tests below, and a way to approve one connection for `u` and get its code. */
async function oauthClient(hh: Harness, u: User) {
  const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const reg = await (await fetch(`${hh.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic app", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) })).json();
  const approve = async () => {
    const verifier = randomBytes(32).toString("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256", state: "s", resource: `${hh.base}/mcp` });
    const r = await fetch(`${hh.base}/oauth/authorize?${q}`, { redirect: "manual" });
    const params = Object.fromEntries(new URL(r.headers.get("location")!).searchParams);
    const d = await web(hh, u, "/oauth/decision", { body: { ...params, approve: true, access: "read", accept: DISCLAIMER_VERSION, lang: "en" } });
    return { status: d.status, code: d.status === 200 ? new URL(d.body.redirect_to).searchParams.get("code")! : "", verifier };
  };
  const token = async (form: Record<string, string>) => {
    const r = await fetch(`${hh.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: reg.client_id, ...form }) });
    return { status: r.status, body: await r.json() };
  };
  const exchange = (a: { code: string; verifier: string }) =>
    token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, redirect_uri: REDIRECT });
  return { reg, approve, exchange, token };
}

/** Live app connections of an account: grants with a live refresh token. */
async function liveConnections(owner: string) {
  const { data, error } = await admin().from("access_tokens").select("grant_id")
    .eq("owner_id", owner).eq("kind", "refresh").is("revoked_at", null).gt("expires_at", new Date().toISOString());
  if (error) throw new Error(error.message);
  return new Set((data ?? []).map(r => r.grant_id)).size;
}

test("the app-connection cap holds when connections are made at the same moment, and refreshing at the cap still works", async () => {
  const u = await signUp();
  const app = await oauthClient(h, u);
  const first = await app.exchange(await app.approve());
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // One short of the cap: every approval below passes the consent screen's early check.
  const rows = Array.from({ length: MAX_APP_CONNECTIONS - 2 }, () => ({
    owner_id: u.id, kind: "refresh", name: "Synthetic app", scope: "read", token_hash: hashToken(newToken("oauth")), client_id: app.reg.client_id,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  }));
  assert.equal((await admin().from("access_tokens").insert(rows)).error, null);
  assert.equal(await liveConnections(u.id), MAX_APP_CONNECTIONS - 1);
  const codes = [];
  for (let i = 0; i < 4; i++) {
    const a = await app.approve();
    assert.equal(a.status, 200, "the early check lets each one through");
    codes.push(a);
  }
  const results = await Promise.all(codes.map(app.exchange));
  const made = results.filter(r => r.status === 200);
  const refused = results.filter(r => r.status !== 200);
  assert.equal(made.length, 1, "only one more connection fits");
  assert.equal(refused.length, 3);
  for (const r of refused) {
    assert.equal(r.body.error, "invalid_grant");
    assert.match(r.body.error_description, new RegExp(`${MAX_APP_CONNECTIONS} connected apps`));
    assert.equal(r.body.access_token, undefined);
  }
  assert.equal(await liveConnections(u.id), MAX_APP_CONNECTIONS, "the account is at the cap, not past it");
  // A refused code is spent: it can't be tried again once a connection is freed.
  const again = await app.exchange(codes[results.indexOf(refused[0])]);
  assert.equal(again.status, 400);
  // Refreshing connections that already exist is never refused by the cap.
  for (const conn of [first.body, made[0].body]) {
    const refreshed = await app.token({ grant_type: "refresh_token", refresh_token: conn.refresh_token });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.ok(refreshed.body.access_token);
  }
  assert.equal(await liveConnections(u.id), MAX_APP_CONNECTIONS, "a refresh keeps one connection, not two");
});

// ------------------------------------------------------------ memory cap on restore
test("restoring an archived memory counts against the memory cap, also when restores race", async () => {
  const capped = await startServer({ maxMemories: 3 });
  try {
    const u = await signUp();
    const write = async (summary: string) => {
      const r = await web(capped, u, "/memories", { body: { summary, cues: [summary.split(" ")[1]] } });
      assert.ok(r.status < 300, JSON.stringify(r.body));
      return r.body.id as string;
    };
    const setStatus = (id: string, status: "active" | "archived") => web(capped, u, `/memories/${id}`, { method: "PATCH", body: { status } });
    const active = async () => (await web(capped, u, "/memories?status=active&limit=50")).body.total as number;
    const m1 = await write("Synthetic kayak trip notes");
    const m2 = await write("Synthetic violin lesson notes");
    const m3 = await write("Synthetic garden plan notes");
    assert.equal((await setStatus(m1, "archived")).status, 200);
    await write("Synthetic pottery class notes");
    assert.equal(await active(), 3, "the account is full");
    // A full account can't restore: refused, and nothing changes.
    const full = await setStatus(m1, "active");
    assert.equal(full.status, 403);
    assert.match(full.body.error, /at most 3 active memories/);
    assert.equal((await web(capped, u, `/memories/${m1}`)).body.status, "archived");
    assert.equal(await active(), 3);
    // Restores racing each other can't overshoot: with room for two, two of three go through.
    assert.equal((await setStatus(m2, "archived")).status, 200);
    assert.equal((await setStatus(m3, "archived")).status, 200);
    assert.equal(await active(), 1);
    const raced = await Promise.all([m1, m2, m3].map(id => setStatus(id, "active")));
    assert.deepEqual(raced.map(r => r.status).sort(), [200, 200, 403]);
    assert.equal(await active(), 3, "at the cap, not past it");
    // Edits that don't restore anything still work at the cap.
    assert.equal((await web(capped, u, `/memories/${m1}`, { method: "PATCH", body: { salience: 0.9 } })).status, 200);
  } finally { await capped.stop(); }
});

test("restoring with an edit is refused before anything changes, so a failed edit never leaves the memory active", async () => {
  const capped = await startServer({ maxMemories: 5 });
  try {
    const u = await signUp();
    const write = async (summary: string) => {
      const r = await web(capped, u, "/memories", { body: { summary, cues: [summary.split(" ")[1]] } });
      assert.ok(r.status < 300, JSON.stringify(r.body));
      return r.body.id as string;
    };
    const read = async (id: string) => (await web(capped, u, `/memories/${id}`)).body;
    const m = await write("Synthetic canoe route notes");
    await write("Synthetic cello practice notes");
    assert.equal((await web(capped, u, `/memories/${m}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
    const before = await read(m);
    // An edit that would fail (a summary another active memory has), one that is
    // fine, and one with a bad cue list: each is refused with the restore, first.
    for (const edit of [{ summary: "Synthetic cello practice notes" }, { salience: 0.2 }, { cues: [] }, { body: "Synthetic new body" }]) {
      const r = await web(capped, u, `/memories/${m}`, { method: "PATCH", body: { status: "active", ...edit } });
      assert.equal(r.status, 400, JSON.stringify(edit));
      assert.match(r.body.error, /restore the memory first, then edit it/);
      const after = await read(m);
      assert.equal(after.status, "archived", `still archived after ${JSON.stringify(edit)}`);
      assert.deepEqual({ summary: after.summary, body: after.body, salience: after.salience, updated_at: after.updated_at },
        { summary: before.summary, body: before.body, salience: before.salience, updated_at: before.updated_at }, "nothing changed");
    }
    // Restoring alone, then editing, works.
    assert.equal((await web(capped, u, `/memories/${m}`, { method: "PATCH", body: { status: "active" } })).status, 200);
    assert.equal((await web(capped, u, `/memories/${m}`, { method: "PATCH", body: { salience: 0.2 } })).status, 200);
    // Asking for the status a memory already has, with an edit, is just the edit.
    const same = await web(capped, u, `/memories/${m}`, { method: "PATCH", body: { status: "active", salience: 0.3 } });
    assert.equal(same.status, 200, JSON.stringify(same.body));
    assert.equal(same.body.status, "active");
    assert.equal(same.body.salience, 0.3);
  } finally { await capped.stop(); }
});

// ------------------------------------------------------------ re-auth
test("delete, full export and a new token need a recent sign-in; a stale session alone is refused", async () => {
  const short = await startServer({ reauthWindowMs: 3000 });
  try {
    const u = await signUp(); const other = await signUp();
    await new Promise(r => setTimeout(r, 4500));
    for (const [path, init] of [
      ["/export", {}], ["/tokens", { body: { name: "Synthetic stale" } }], ["/account", { method: "DELETE", body: { confirm: "delete my brain" } }],
    ] as const) {
      const r = await web(short, u, path, { ...init, reauth: "none" });
      assert.equal(r.status, 403, path);
      assert.equal(r.body.code, "reauth_required", path);
      // Another account's fresh sign-in doesn't count, nor does junk.
      for (const bad of [await freshSignIn(other), "junk"])
        assert.equal((await web(short, u, path, { ...init, reauth: "none", headers: { "X-Reauth": bad } })).body.code, "reauth_required", path);
    }
    assert.equal((await web(short, u, "/me")).status, 200, "everything else still works on the old session");
    // A fresh sign-in of the same account, sent in X-Reauth, is accepted.
    const ok = await web(short, u, "/export", { reauth: "none", headers: { "X-Reauth": await freshSignIn(u) } });
    assert.equal(ok.status, 200);
    const made = await web(short, u, "/tokens", { body: { name: "Synthetic fresh" }, reauth: "none", headers: { "X-Reauth": await freshSignIn(u) } });
    assert.equal(made.status, 201);
    const gone = await web(short, u, "/account", { method: "DELETE", body: { confirm: "delete my brain" }, reauth: "none", headers: { "X-Reauth": await freshSignIn(u) } });
    assert.equal(gone.status, 204);
  } finally { await short.stop(); }
});

test("a fresh sign-in sent in X-Reauth counts only while it is alive: once signed out, it is refused", async () => {
  const short = await startServer({ reauthWindowMs: 3000 });
  try {
    const u = await signUp();
    await new Promise(r => setTimeout(r, 4500));
    const probe = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await probe.auth.signInWithPassword({ email: u.email, password: u.password! });
    assert.equal(error, null);
    const fresh = data.session!.access_token;
    assert.equal((await web(short, u, "/export", { reauth: "none", headers: { "X-Reauth": fresh } })).status, 200, "alive: taken");
    await probe.auth.signOut({ scope: "local" });
    const after = await web(short, u, "/export", { reauth: "none", headers: { "X-Reauth": fresh } });
    assert.equal(after.status, 403, "signed out: the same token is refused");
    assert.equal(after.body.code, "reauth_required");
  } finally { await short.stop(); }
});

test("a session signed in just now passes without an extra step", async () => {
  const u = await signUp();
  assert.equal((await web(h, u, "/export", { reauth: "none" })).status, 200);
});

// ------------------------------------------------------------ beta notice on the server
test("the API refuses until the current beta notice is accepted, except the notice itself and the ways out", async () => {
  const u = await signUp({ disclaimer: "none" });
  const refused = await web(h, u, "/memories");
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "disclaimer_required");
  assert.equal(refused.body.version, DISCLAIMER_VERSION);
  assert.equal((await web(h, u, "/tokens", { body: { name: "Synthetic" } })).body.code, "disclaimer_required", "no token without the accept");
  assert.equal((await web(h, u, "/me")).status, 200);
  assert.equal((await web(h, u, "/export")).status, 200, "export never waits on the notice");
  // An old version's accept doesn't count.
  await admin().from("disclaimer_acceptances").insert({ owner_id: u.id, version: "2000-01-01", screen: "main", lang: "en" });
  assert.equal((await web(h, u, "/memories")).status, 403);
  assert.equal((await web(h, u, "/disclaimer/accept", { body: { screen: "main", version: DISCLAIMER_VERSION, lang: "en" } })).status, 201);
  assert.equal((await web(h, u, "/memories")).status, 200, "the accept counts at once");
});

test("MCP refuses until the notice is accepted on the web, or on that app's own consent screen", async () => {
  const u = await signUp({ disclaimer: "none" });
  const personal = await insertToken(u.id);
  const r = await rawMcp(h, personal, { jsonrpc: "2.0", id: 7, method: "tools/list" });
  assert.equal(r.status, 403);
  assert.match(r.text, /beta notice/);
  assert.match(r.text, /"id":7/);
  // An app's consent screen counts for that app only.
  const mine = `smb_client_${randomUUID()}`; const theirs = `smb_client_${randomUUID()}`;
  await admin().from("disclaimer_acceptances").insert({ owner_id: u.id, version: DISCLAIMER_VERSION, screen: "mcp_consent", lang: "en", client_id: mine });
  assert.notEqual((await rawMcp(h, await insertToken(u.id, { kind: "oauth", clientId: mine }), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 403);
  assert.equal((await rawMcp(h, await insertToken(u.id, { kind: "oauth", clientId: theirs }), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 403);
  assert.equal((await rawMcp(h, personal, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 403, "a personal token needs the web accept");
  await acceptDisclaimer(u.id);
  const c = await mcp(h, personal);
  assert.equal((await c.call("brain_status")).isError, false);
  await c.close();
});

// ------------------------------------------------------------ username-only boundary
test("friends, requests, invites, blocks and shares name other people by username, never by account id", async () => {
  const ana = await signUp(); const ben = await signUp();
  const anaName = await withUsername(h, ana); const benName = await withUsername(h, ben);
  const noIds = (what: string, v: unknown) => {
    const text = JSON.stringify(v);
    for (const id of [ana.id, ben.id]) assert.ok(!text.includes(id), `${what} carries an account id`);
  };
  // A request by username, then the lists on both sides.
  const asked = await web(h, ana, "/friends/requests", { body: { username: benName } });
  assert.ok(asked.status < 300, JSON.stringify(asked.body));
  noIds("a sent request", asked.body);
  const benList = (await web(h, ben, "/friends")).body;
  noIds("incoming requests", benList);
  assert.equal(benList.incoming[0].from.username, anaName);
  noIds("outgoing requests", (await web(h, ana, "/friends")).body);
  assert.equal((await web(h, ben, `/friends/requests/${benList.incoming[0].id}/accept`, { body: {} })).status, 200);
  const friends = (await web(h, ana, "/friends")).body;
  noIds("friends", friends);
  assert.deepEqual(Object.keys(friends.friends[0]).sort(), ["nickname", "previous_username", "since", "username"]);
  // Routes take the username; an account id no longer finds anyone.
  assert.equal((await web(h, ana, `/friends/${ben.id}`, { method: "PATCH", body: { nickname: "Synthetic" } })).status, 404);
  assert.equal((await web(h, ana, `/friends/${benName}`, { method: "PATCH", body: { nickname: "Synthetic" } })).body.nickname, "Synthetic");
  assert.equal((await web(h, ana, `/friends/${benName.toUpperCase()}`, { method: "PATCH", body: { nickname: "Again" } })).status, 200, "usernames are matched like elsewhere");
  // A share, seen from both sides, and its copy's provenance.
  const sharing = await startServer({ sharing: true });
  try {
    const mem = (await web(sharing, ana, "/memories", { body: { summary: "Synthetic: the canoe club meets on Sundays", cues: ["canoe club"] } })).body;
    const sent = await web(sharing, ana, "/shares", { body: { friend: benName, memory_id: mem.id } });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    noIds("a sent share", sent.body);
    assert.equal((await web(sharing, ana, "/shares", { body: { friend: ben.id, memory_id: mem.id } })).status, 404, "an account id doesn't name a friend");
    const incoming = (await web(sharing, ben, "/shares")).body;
    noIds("shares", incoming);
    noIds("ana's shares", (await web(sharing, ana, "/shares")).body);
    const accepted = await web(sharing, ben, `/shares/${incoming.incoming[0].id}/accept`, { body: {} });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    noIds("an accepted share", accepted.body);
    const copy = (await admin().from("memories").select("id").eq("owner_id", ben.id).eq("summary", "Synthetic: the canoe club meets on Sundays")).data![0];
    noIds("provenance", (await web(sharing, ben, `/memories/${copy.id}/provenance`)).body);
  } finally { await sharing.stop(); }
  // Blocks are listed and lifted by username.
  assert.equal((await web(h, ana, `/friends/${benName}/block`, { body: {} })).status, 204);
  const blocked = (await web(h, ana, "/blocks")).body;
  noIds("blocks", blocked);
  assert.equal((await web(h, ana, `/blocks/${ben.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await web(h, ana, `/blocks/${benName}`, { method: "DELETE" })).status, 204);
  // An invite peeked and redeemed says who by username only.
  const cara = await signUp(); await withUsername(h, cara, handle("c"));
  const inv = (await web(h, ana, "/invites", { body: { kind: "link" } })).body;
  const peek = await web(h, cara, "/invites/peek", { body: { token: inv.token } });
  noIds("an invite peek", peek.body);
  assert.ok(!UUID.test(JSON.stringify(peek.body.owner ?? {})), "the inviter has no id");
  const red = await web(h, cara, "/invites/redeem", { body: { token: inv.token } });
  noIds("an invite redeem", red.body);
});
