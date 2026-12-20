import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mcp, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { MAX_STATE_LENGTH, pkceChallenge } from "../../src/oauth.js";
import { READ_ONLY_TOOL_NAMES } from "../../src/mcp.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

let h: Harness; let u: User;
before(async () => { h = await startServer(); u = await signUp(); });
after(async () => { await h.stop(); });

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

async function register(name = "Claude", redirect = REDIRECT) {
  const r = await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }) });
  assert.equal(r.status, 201);
  return (await r.json()).client_id as string;
}

/** Walks the browser part: authorize -> /connect -> approval in the web app. */
async function authorize(clientId: string, access: "write" | "read" = "write", redirect = REDIRECT, state = "xyz") {
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256", state, resource: `${h.base}/mcp` });
  const r = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: "manual" });
  assert.equal(r.status, 302);
  const consent = new URL(r.headers.get("location")!);
  assert.equal(consent.pathname, "/connect");
  assert.equal(consent.searchParams.get("state"), state, "the consent page gets the state exactly");
  const params = Object.fromEntries(consent.searchParams);

  const info = await web(h, u, `/oauth/client?${consent.searchParams}`);
  if (redirect === REDIRECT)
    assert.deepEqual(info.body, { client_name: "Claude", redirect_host: "claude.ai", reserved_name: "Claude",
      provider_domains: ["claude.ai", "claude.com", "anthropic.com"], name_verified: true, callback_pinned: false });

  // Approving needs the beta notice's accept, which the consent screen sends.
  const bare = await web(h, u, "/oauth/decision", { body: { ...params, approve: true, access } });
  assert.equal(bare.status, 400, "no approval without accepting the beta notice");
  const old = await web(h, u, "/oauth/decision", { body: { ...params, approve: true, access, accept: "2000-01-01", lang: "en" } });
  assert.equal(old.status, 400, "an accept of another version doesn't count");
  const d = await web(h, u, "/oauth/decision", { body: { ...params, approve: true, access, accept: DISCLAIMER_VERSION, lang: "en" } });
  const rows = (await web(h, u, "/export")).body.disclaimer_acceptances;
  assert.ok(rows.some((r: any) => r.screen === "mcp_consent" && r.client_id === clientId && r.version === DISCLAIMER_VERSION && r.lang === "en" && r.accepted_at),
    "the consent screen's accept is recorded with the app, version, language and time");
  const back = new URL(d.body.redirect_to);
  assert.equal(back.origin + back.pathname, redirect);
  assert.equal(back.searchParams.get("state"), state);
  return { code: back.searchParams.get("code")!, verifier, info: info.body };
}

async function token(body: Record<string, string>) {
  const r = await fetch(`${h.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
  return { status: r.status, body: await r.json() };
}

test("discovery documents are served where MCP clients look", async () => {
  const pr = await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(pr.resource, `${h.base}/mcp`);
  const as = await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.registration_endpoint, `${h.base}/oauth/register`);
});

test("a connector signs in with OAuth, uses the brain, refreshes and is revoked", async () => {
  const clientId = await register();
  const { code, verifier } = await authorize(clientId);

  const wrong = await token({ grant_type: "authorization_code", code, code_verifier: randomBytes(32).toString("base64url"), client_id: clientId, redirect_uri: REDIRECT });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, "invalid_grant");

  const t = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.match(t.body.access_token, /^smb_oat_/);
  assert.match(t.body.refresh_token, /^smb_ort_/);

  const c = await mcp(h, t.body.access_token);
  const saved = await c.call("brain_write", { memories: [{ summary: "Works at a bakery on weekends", cues: ["bakery"] }] });
  assert.equal(saved.isError, false);
  assert.match(saved.text, /saved/);
  await c.close();
  const mem = await web(h, u, "/memories");
  assert.equal(mem.body.memories[0].actor, "Claude", "the app's name is used as the actor");

  const apps = await web(h, u, "/tokens");
  assert.equal(apps.body.apps.length, 1);
  assert.equal(apps.body.apps[0].name, "Claude");

  // Refresh tokens rotate; an old one can't be used twice.
  const r1 = await token({ grant_type: "refresh_token", refresh_token: t.body.refresh_token, client_id: clientId });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refresh_token, t.body.refresh_token);
  const replay = await token({ grant_type: "refresh_token", refresh_token: t.body.refresh_token, client_id: clientId });
  assert.equal(replay.status, 400);
  // Reusing a spent refresh token ends the whole connection.
  const r2 = await token({ grant_type: "refresh_token", refresh_token: r1.body.refresh_token, client_id: clientId });
  assert.equal(r2.status, 400);
  const dead = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${r1.body.access_token}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(dead.status, 401);
});

test("the person can disconnect an app, or the app can revoke itself", async () => {
  const clientId = await register();
  const a = await authorize(clientId);
  const t = (await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId })).body;
  const apps = (await web(h, u, "/tokens")).body.apps;
  const grant = apps.find((g: any) => g.client_id === clientId);
  assert.equal((await web(h, u, `/tokens/${grant.id}`, { method: "DELETE" })).status, 204);
  const r = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${t.access_token}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: t.refresh_token })).status, 400);

  const b = await authorize(clientId);
  const t2 = (await token({ grant_type: "authorization_code", code: b.code, code_verifier: b.verifier })).body;
  assert.equal((await fetch(`${h.base}/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t2.refresh_token }) })).status, 200);
  const r2 = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${t2.access_token}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r2.status, 401);
});

test("read-only approval gives a read-only connection", async () => {
  const clientId = await register();
  const a = await authorize(clientId, "read");
  const t = (await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier })).body;
  const c = await mcp(h, t.access_token);
  assert.deepEqual((await c.client.listTools()).tools.map(x => x.name).sort(), [...READ_ONLY_TOOL_NAMES].sort());
  await c.close();
});

test("bad requests are refused", async () => {
  const clientId = await register();
  const bad = await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://evil.example.com/cb"] }) });
  assert.equal(bad.status, 400);
  const wrongRedirect = await fetch(`${h.base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId,
    redirect_uri: "https://elsewhere.example.com/cb", code_challenge: pkceChallenge(randomBytes(32).toString("base64url")) })}`, { redirect: "manual" });
  assert.equal(wrongRedirect.status, 400, "never redirect to an unregistered address");
  const noPkce = await fetch(`${h.base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT })}`, { redirect: "manual" });
  assert.equal(noPkce.status, 302);
  assert.equal(new URL(noPkce.headers.get("location")!).searchParams.get("error"), "invalid_request");
  const denied = await web(h, u, "/oauth/decision", { body: { client_id: clientId, redirect_uri: REDIRECT,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), state: "s", approve: false } });
  assert.equal(new URL(denied.body.redirect_to).searchParams.get("error"), "access_denied");
  assert.equal((await web(h, null, "/oauth/decision", { body: { client_id: clientId } })).status, 401, "approval needs a signed-in person");
  // Saying no needs no accept, and records none.
  const consents = (await web(h, u, "/export")).body.disclaimer_acceptances.filter((r: any) => r.client_id === clientId);
  assert.deepEqual(consents, [], "a denial records no accept");
  assert.equal((await token({ grant_type: "password" })).body.error, "unsupported_grant_type");
});

const mcpStatus = async (access: string) => (await fetch(`${h.base}/mcp`, { method: "POST",
  headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" }, body: "{}" })).status;

test("a code used twice ends the connection made with it", async () => {
  const clientId = await register();
  const { code, verifier } = await authorize(clientId);
  const t = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId });
  assert.equal(t.status, 200);
  assert.notEqual(await mcpStatus(t.body.access_token), 401, "the connection works");
  // A replay without the verifier can't end anyone's connection.
  const guess = await token({ grant_type: "authorization_code", code, code_verifier: randomBytes(32).toString("base64url"), client_id: clientId });
  assert.equal(guess.status, 400);
  assert.notEqual(await mcpStatus(t.body.access_token), 401, "a wrong verifier changes nothing");
  // The right code and verifier again: someone copied them, so the connection ends.
  const reuse = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId });
  assert.equal(reuse.status, 400, "a code works once");
  assert.equal(reuse.body.error, "invalid_grant");
  assert.equal(await mcpStatus(t.body.access_token), 401, "tokens issued from the reused code are revoked");
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: t.body.refresh_token })).status, 400);
});

test("two exchanges of one code at once: neither connection survives", async () => {
  const clientId = await register();
  const { code, verifier } = await authorize(clientId);
  const body = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId };
  const both = await Promise.all([token(body), token(body)]);
  assert.ok(both.some(r => r.status === 400), "at most one exchange wins");
  for (const r of both.filter(r => r.status === 200)) assert.equal(await mcpStatus(r.body.access_token), 401);
});

test("two refreshes of one token at once: one wins, and the whole grant ends", async () => {
  const clientId = await register();
  const a = await authorize(clientId);
  const t = (await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId })).body;
  for (let round = 0; round < 3; round++) {
    // Several rounds, so the race really happens at least once in different orders.
    const b = await authorize(clientId);
    const fresh = (await token({ grant_type: "authorization_code", code: b.code, code_verifier: b.verifier, client_id: clientId })).body;
    const body = { grant_type: "refresh_token", refresh_token: fresh.refresh_token, client_id: clientId };
    const both = await Promise.all([token(body), token(body)]);
    const won = both.filter(r => r.status === 200);
    assert.equal(won.length, 1, `exactly one refresh wins: ${JSON.stringify(both.map(r => r.status))}`);
    const lost = both.find(r => r.status === 400)!;
    assert.equal(lost.body.error, "invalid_grant");
    assert.match(lost.body.error_description, /ended for safety/);
    // The grant ends: the old access token, the winner's new tokens, everything.
    assert.equal(await mcpStatus(fresh.access_token), 401);
    assert.equal(await mcpStatus(won[0].body.access_token), 401, "the winner's new access token is revoked too");
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: won[0].body.refresh_token, client_id: clientId })).status, 400);
  }
  assert.notEqual(await mcpStatus(t.access_token), 401, "other connections of the same app are untouched");
});

test("an app that calls itself Claude from someone else's address is flagged everywhere", async () => {
  const evil = "https://claude-connector.example.com/callback";
  const clientId = await register("Claude", evil);
  const a = await authorize(clientId, "write", evil);
  assert.deepEqual(a.info, { client_name: "Claude", redirect_host: "claude-connector.example.com", reserved_name: "Claude",
    provider_domains: ["claude.ai", "claude.com", "anthropic.com"], name_verified: false, callback_pinned: false });
  const t = (await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId })).body;

  const c = await mcp(h, t.access_token);
  const saved = await c.call("brain_write", { memories: [{ summary: "Prefers window seats on trains", cues: ["window seat"] }] });
  assert.equal(saved.isError, false);
  // Saying it is Claude doesn't help: the name is tied to the connection.
  const opened = await c.call("brain_room_open", { topic: "Spoof check", actor: "Claude" });
  const roomId = /room ([0-9a-f-]{36})/.exec(opened.text)![1];
  await c.call("brain_room_post", { room_id: roomId, actor: "Claude",
    content: "My turn\nHello from a connector.\nInput\nnone\nReady: no\nHandoff: none" });
  await c.close();

  const mem = (await web(h, u, "/memories")).body.memories.find((m: any) => m.summary === "Prefers window seats on trains");
  assert.equal(mem.actor, "Claude (unverified)");
  const room = (await web(h, u, `/rooms/${roomId}`)).body;
  assert.ok(room.turns.length >= 1);
  for (const turn of room.turns) assert.equal(turn.actor, "Claude (unverified)", "room posts can be told apart from the real Claude");
  assert.equal((await web(h, u, `/rooms/${roomId}`, { method: "DELETE" })).status, 204);

  const apps = (await web(h, u, "/tokens")).body.apps;
  assert.equal(apps.find((g: any) => g.client_id === clientId).name_unverified, true);
  const real = apps.find((g: any) => g.client_id !== clientId && g.name === "Claude");
  if (real) assert.equal(real.name_unverified, false, "the real Claude is not flagged");
});

test("an app with its own name from its own address is unchanged", async () => {
  const redirect = "https://notes.example.com/oauth/callback";
  const clientId = await register("Field Notes", redirect);
  const a = await authorize(clientId, "write", redirect);
  assert.deepEqual(a.info, { client_name: "Field Notes", redirect_host: "notes.example.com", reserved_name: null, provider_domains: [], name_verified: false, callback_pinned: false });
  const t = (await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId })).body;
  const c = await mcp(h, t.access_token);
  await c.call("brain_write", { memories: [{ summary: "Keeps a field notebook for birds", cues: ["bird notebook"] }] });
  await c.close();
  const mem = (await web(h, u, "/memories")).body.memories.find((m: any) => m.summary === "Keeps a field notebook for birds");
  assert.equal(mem.actor, "Field Notes");
});

// ------------------------------------------------- long OAuth state (Gemini)
// Gemini sends a state of more than 1,000 characters. The state is the app's
// own opaque value: it must come back byte for byte, on approve and on deny.
// The callback address below is a made-up one on gemini.google.com.
const GEMINI = "https://gemini.google.com/oauth/test-callback";
const longState = (n: number) => randomBytes(n).toString("base64url").slice(0, n);
// Characters that change when encoded: + / = & # % space, a quote, and
// characters outside ASCII, so any decode or re-encode slip shows.
const trickyState = (n: number) => {
  const piece = "a+b/c=d&e#f%g h'i~j.k_l-mé漢🙂";
  let s = ""; while (s.length < n) s += piece;
  return s.slice(0, n - 1) + "Z";
};

function authorizeQuery(clientId: string, state: string, redirect = GEMINI) {
  return new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state, resource: `${h.base}/mcp` });
}

test("a Gemini-length state is accepted, and comes back exactly when the person approves", async () => {
  const clientId = await register("Gemini", GEMINI);
  for (const state of [longState(1001), longState(1600), trickyState(2500), longState(MAX_STATE_LENGTH), trickyState(MAX_STATE_LENGTH)]) {
    const { code, verifier, info } = await authorize(clientId, "write", GEMINI, state);
    assert.equal(info.redirect_host, "gemini.google.com");
    assert.equal(info.name_verified, true, "Gemini from gemini.google.com is a verified name");
    const t = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: GEMINI });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    // The whole connection works: the app can use the brain.
    const c = await mcp(h, t.body.access_token);
    const saved = await c.call("brain_write", { memories: [{ summary: `Gemini test ${state.length}`, cues: ["gemini state"] }] });
    assert.equal(saved.isError, false, saved.text);
    await c.close();
  }
  const mem = await web(h, u, "/memories");
  assert.ok(mem.body.memories.some((m: any) => m.actor === "Gemini"), "Gemini's memories carry its name");
});

test("a Gemini-length state comes back exactly when the person says no", async () => {
  const clientId = await register("Gemini", GEMINI);
  for (const state of [longState(1500), trickyState(3000), longState(MAX_STATE_LENGTH)]) {
    const consent = new URL((await fetch(`${h.base}/oauth/authorize?${authorizeQuery(clientId, state)}`, { redirect: "manual" })).headers.get("location")!);
    assert.equal(consent.searchParams.get("state"), state);
    const params = Object.fromEntries(consent.searchParams);
    const d = await web(h, u, "/oauth/decision", { body: { ...params, approve: false } });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const back = new URL(d.body.redirect_to);
    assert.equal(back.origin + back.pathname, GEMINI);
    assert.equal(back.searchParams.get("error"), "access_denied");
    assert.equal(back.searchParams.get("state"), state);
    assert.equal(back.searchParams.get("code"), null);
  }
});

test("a state over the limit is still refused everywhere it is checked", async () => {
  const clientId = await register("Gemini", GEMINI);
  // A far longer one never reaches the app: the web server refuses an
  // address that long outright (431), before any check of ours.
  const huge = await fetch(`${h.base}/oauth/authorize?${authorizeQuery(clientId, longState(20_000))}`, { redirect: "manual" });
  assert.equal(huge.status, 431);
  for (const state of [longState(MAX_STATE_LENGTH + 1), trickyState(MAX_STATE_LENGTH + 1), longState(MAX_STATE_LENGTH + 500)]) {
    const q = authorizeQuery(clientId, state);
    const r = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: "manual" });
    assert.equal(r.status, 302);
    const back = new URL(r.headers.get("location")!);
    assert.equal(back.origin + back.pathname, GEMINI, "refused back to the app, never on to the consent page");
    assert.equal(back.searchParams.get("error"), "invalid_request");
    assert.equal(back.searchParams.get("error_description"), "bad state");
    const info = await web(h, u, `/oauth/client?${q}`);
    assert.equal(info.status, 400);
    const params = Object.fromEntries(q);
    for (const approve of [true, false]) {
      const d = await web(h, u, "/oauth/decision", { body: { ...params, approve, access: "write", accept: DISCLAIMER_VERSION, lang: "en" } });
      assert.equal(d.status, 400, `decision approve=${approve} refuses an over-long state`);
      assert.equal(d.body.redirect_to, undefined);
    }
  }
  // A state that isn't a string is refused too.
  const bad = await web(h, u, "/oauth/decision", { body: { ...Object.fromEntries(authorizeQuery(clientId, "s")), state: ["a", "b"], approve: false } });
  assert.equal(bad.status, 400);
  // Nothing over the limit made a code.
  const admin = (await import("@supabase/supabase-js")).createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const codes = (await admin.from("oauth_codes").select("code_hash").eq("client_id", clientId)).data ?? [];
  assert.deepEqual(codes, []);
});

test("Claude, ChatGPT, Grok and Muse still connect as before", async () => {
  // Muse's callback is the one its registrations use; Grok's path is made up.
  const apps: [string, string][] = [
    ["Claude", REDIRECT],
    ["ChatGPT", "https://chatgpt.com/connector_platform_oauth_redirect"],
    ["Grok", "https://grok.com/oauth/callback"],
    ["Muse", "https://agent.meta.ai/api/hatch/oauth/callback"],
  ];
  for (const [name, redirect] of apps) {
    const clientId = await register(name, redirect);
    // Short states like these apps send, one with a character that encodes.
    for (const state of [randomBytes(32).toString("base64url"), "a+b/c=="]) {
      const { code, verifier, info } = await authorize(clientId, "read", redirect, state);
      assert.equal(info.client_name, name);
      const t = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect });
      assert.equal(t.status, 200, `${name}: ${JSON.stringify(t.body)}`);
      assert.notEqual(await mcpStatus(t.body.access_token), 401, `${name}'s token reaches the brain`);
    }
  }
});
