import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../../src/app.js";
import { HashEmbedder } from "../../src/embeddings.js";
import { testConfig } from "./helpers.js";

// These checks never reach the database: the stub fails loudly if they do.
const noDb = new Proxy({}, { get() { throw new Error("database should not be used here"); } }) as any;
let server: Server; let base = "";

before(async () => {
  const app = createApp({ cfg: testConfig(), db: noDb, embedder: new HashEmbedder() });
  server = app.listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

test("health check", async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
});

test("the old /healthz path still answers, for hosts already set up with it", async () => {
  const r = await fetch(`${base}/healthz`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
});

test("/mcp without a token asks the client to sign in", async () => {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/localhost:3999\/\.well-known\/oauth-protected-resource/);
});

test("discovery is public", async () => {
  const r = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).token_endpoint, "http://localhost:3999/oauth/token");
  const pr = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  assert.equal((await pr.json()).resource, "http://localhost:3999/mcp");
});

test("both sign-in documents point at the guide, the privacy policy and the terms, and each opens", async () => {
  const at = async (p: string) => (await fetch(`${base}/.well-known/${p}`)).json();
  const [resource, server] = [await at("oauth-protected-resource"), await at("oauth-authorization-server")];
  const pages = ["/docs", "/legal/privacy", "/legal/terms"];
  assert.deepEqual([resource.resource_documentation, resource.resource_policy_uri, resource.resource_tos_uri], pages.map(p => `http://localhost:3999${p}`));
  assert.deepEqual([server.service_documentation, server.op_policy_uri, server.op_tos_uri], pages.map(p => `http://localhost:3999${p}`));
  for (const p of pages) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get("content-type") ?? "", /text\/html/, p);
  }
  // An address nobody serves says so, and never answers with the app's own page.
  assert.equal((await fetch(`${base}/.well-known/something-else`)).status, 404);
});

test("config.js exposes only public settings", async () => {
  const text = await (await fetch(`${base}/config.js`)).text();
  assert.match(text, /supabaseAnonKey/);
  assert.doesNotMatch(text, /service/);
});

test("the web API needs a session", async () => {
  const r = await fetch(`${base}/api/me`);
  assert.equal(r.status, 401);
});

test("pages can't be framed by other sites and only talk to this server and Supabase", async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  const csp = r.headers.get("content-security-policy") ?? "";
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, new RegExp(`connect-src 'self' ${new URL(testConfig().supabaseUrl).origin.replace(/[.]/g, "\\.")}`));
});

test("an https server tells browsers to stay on https; a local http one does not", async () => {
  assert.equal((await fetch(`${base}/health`)).headers.get("strict-transport-security"), null);
  const app = createApp({ cfg: testConfig({ publicUrl: "https://brain.example.com" }), db: noDb, embedder: new HashEmbedder() });
  const s = app.listen(0);
  await new Promise(r => s.once("listening", r));
  try {
    const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/health`);
    assert.match(r.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
  } finally { s.close(); }
});
