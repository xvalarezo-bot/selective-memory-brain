import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mcp, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { pkceChallenge } from "../../src/oauth.js";
import { READ_ONLY_TOOL_NAMES } from "../../src/mcp.js";

let h: Harness; let u: User;
before(async () => { h = await startServer(); u = await signUp(); });
after(async () => { await h.stop(); });

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

async function register(name = "Claude") {
  const r = await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) });
  assert.equal(r.status, 201);
  return (await r.json()).client_id as string;
}

/** Walks the browser part: authorize -> /connect -> approval in the web app. */
async function authorize(clientId: string, access: "write" | "read" = "write") {
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256", state: "xyz", resource: `${h.base}/mcp` });
  const r = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: "manual" });
  assert.equal(r.status, 302);
  const consent = new URL(r.headers.get("location")!);
  assert.equal(consent.pathname, "/connect");
  const params = Object.fromEntries(consent.searchParams);

  const info = await web(h, u, `/oauth/client?${consent.searchParams}`);
  assert.deepEqual(info.body, { client_name: "Claude", redirect_host: "claude.ai" });

  const d = await web(h, u, "/oauth/decision", { body: { ...params, approve: true, access } });
  const back = new URL(d.body.redirect_to);
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get("state"), "xyz");
  return { code: back.searchParams.get("code")!, verifier };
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

  const reuse = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId });
  assert.equal(reuse.status, 400, "a code works once");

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
  assert.equal((await token({ grant_type: "password" })).body.error, "unsupported_grant_type");
});
