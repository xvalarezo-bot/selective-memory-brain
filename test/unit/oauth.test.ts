import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorizationServerMetadata, grantForCode, keptRedirects, pkceChallenge, protectedResourceMetadata, validRedirectUri } from "../../src/oauth.js";
import { bearerFrom, hashToken, newToken, safeEqual, actorFromLabel, urlTokenAllowed } from "../../src/auth.js";
import { testConfig } from "./helpers.js";

test("redirect URIs must be https or loopback http, with no fragment", () => {
  assert.ok(validRedirectUri("https://claude.ai/api/mcp/auth_callback"));
  assert.ok(validRedirectUri("http://localhost:6274/callback"));
  assert.ok(validRedirectUri("http://127.0.0.1/cb"));
  assert.ok(!validRedirectUri("http://evil.example.com/cb"));
  assert.ok(!validRedirectUri("https://x.example.com/cb#frag"));
  assert.ok(!validRedirectUri("javascript:alert(1)"));
  assert.ok(!validRedirectUri("not a url"));
});

test("registration keeps supported addresses, leaves out unsupported kinds, and refuses anything malformed", () => {
  // The whole table, through the real server and database, is in test/e2e/oauth-redirects.test.ts.
  const a = "https://app.example.com/cb", b = "http://localhost:8787/callback", cursor = "cursor://anysphere.cursor-mcp/oauth/callback";
  const refused = (asked: unknown) => { const r = keptRedirects(asked); return "error" in r ? r.error : assert.fail(JSON.stringify(r)); };
  assert.deepEqual(keptRedirects([a, b]), { kept: [a, b] });
  assert.deepEqual(keptRedirects([cursor, a, "javascript:alert(1)", b]), { kept: [a, b] });
  assert.match(refused([cursor, "data:text/html,x"]), /^none of these redirect_uris can be used here/);
  for (const bad of [undefined, a, [], [a, null], [a, "not a url"], [a, "http://app.example.com/cb"], [a, `${a}#x`], [a, ...Array(10).fill(cursor)], [a, `cursor://${"x".repeat(2000)}`]])
    assert.match(refused(bad), /^redirect_uris must be a list of 1 to 10 addresses/, JSON.stringify(bad)?.slice(0, 80));
  // A kept address is always one validRedirectUri accepts: leaving some out never lets another in.
  assert.ok(!validRedirectUri(cursor));
});

test("PKCE S256 matches RFC 7636's example", () => {
  assert.equal(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("discovery documents point at this server", () => {
  const cfg = testConfig();
  assert.equal(protectedResourceMetadata(cfg).resource, "http://localhost:3999/mcp");
  const as = authorizationServerMetadata(cfg);
  assert.equal(as.issuer, "http://localhost:3999");
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
});

test("tokens have kind prefixes and are stored only as hashes", () => {
  const t = newToken("personal");
  assert.match(t, /^smb_pat_/);
  assert.match(newToken("oauth"), /^smb_oat_/);
  assert.match(newToken("refresh"), /^smb_ort_/);
  assert.equal(hashToken(t), createHash("sha256").update(t).digest("hex"));
  assert.notEqual(newToken("personal"), newToken("personal"));
  assert.ok(safeEqual("abc", "abc"));
  assert.ok(!safeEqual("abc", "abd"));
  assert.ok(!safeEqual("abc", "abcd"));
});

test("bearer parsing and actor names", () => {
  assert.equal(bearerFrom("Bearer abc"), "abc");
  assert.equal(bearerFrom("bearer  abc "), "abc");
  assert.equal(bearerFrom("Basic abc"), null);
  assert.equal(bearerFrom(undefined), null);
  assert.equal(actorFromLabel("Claude (connector)"), "Claude");
  assert.equal(actorFromLabel("()"), "assistant");
});

test("the resource must be this server's MCP endpoint, not just the same host", async () => {
  const { resourceOk } = await import("../../src/oauth.js");
  const cfg = testConfig();
  assert.equal(resourceOk(cfg, undefined), true);
  assert.equal(resourceOk(cfg, "http://localhost:3999/mcp"), true);
  assert.equal(resourceOk(cfg, "http://localhost:3999/mcp/"), true);
  assert.equal(resourceOk(cfg, "http://localhost:3999"), true);
  assert.equal(resourceOk(cfg, "http://localhost:3999/other"), false);
  assert.equal(resourceOk(cfg, "http://localhost:3999/mcp?x=1"), false);
  assert.equal(resourceOk(cfg, "http://evil.example/mcp"), false);
  assert.equal(resourceOk(cfg, 42), false);
});

test("only tokens that last 30 days or less may go in a URL", () => {
  const made = "2026-01-01T00:00:00Z";
  const after = (days: number) => new Date(Date.parse(made) + days * 86_400_000).toISOString();
  assert.ok(urlTokenAllowed(made, after(30)));
  assert.ok(urlTokenAllowed(made, after(1)));
  assert.ok(!urlTokenAllowed(made, after(90)));
  assert.ok(!urlTokenAllowed(made, after(365)));
  assert.ok(!urlTokenAllowed(made, null), "a token that never expires");
  assert.ok(!urlTokenAllowed(null, after(30)));
});

test("a code's grant id is a stable UUID derived from the code", () => {
  const g = grantForCode(hashToken("code-a"));
  assert.match(g, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(grantForCode(hashToken("code-a")), g);
  assert.notEqual(grantForCode(hashToken("code-b")), g);
});
