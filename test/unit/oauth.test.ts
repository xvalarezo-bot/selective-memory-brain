import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorizationServerMetadata, grantForCode, isRegistered, keptRedirects, pkceChallenge, protectedResourceMetadata, validRedirectUri } from "../../src/oauth.js";
import { bearerFrom, hashToken, newToken, safeEqual, actorFromLabel, urlTokenAllowed } from "../../src/auth.js";
import { testConfig } from "./helpers.js";

test("a registered address matches exactly, but for the port of an http address on this computer", () => {
  const LOCAL = "http://localhost/callback", IP = "http://127.0.0.1:3118/callback", V6 = "http://[::1]/cb?a=1", WEB = "https://app.example.com:8443/cb";
  const all = [LOCAL, IP, V6, WEB, "http://localhost"];
  const yes = [...all, "http://localhost:3118/callback", "http://localhost:65535/callback", "http://LOCALHOST:80/callback", "http://127.0.0.1/callback", "http://127.0.0.1:49152/callback",
    "http://[::1]:5000/cb?a=1", "http://localhost:3118"];
  for (const a of yes) assert.equal(isRegistered(all, a), true, a);
  const no = [
    // Another path, query or fragment.
    "http://localhost:3118/callback/", "http://localhost:3118/Callback", "http://localhost:3118/callback?x=1", "http://localhost:3118/callback#x", "http://localhost:3118/a/../callback",
    "http://localhost:3118/%63allback", "http://[::1]:5000/cb", "http://[::1]:5000/cb?a=2", "http://localhost:3118/",
    // Another host, or one that only looks like this computer.
    "http://127.0.0.2:3118/callback", "http://0.0.0.0:3118/callback", "http://127.1:3118/callback", "http://2130706433/callback", "http://localhost.:3118/callback", "http://localhost.example.com:3118/callback",
    "http://localhost:3118@app.example.com/callback", "http://localhost@app.example.com/callback", "http://user@localhost:3118/callback", "http://app.example.com/callback",
    "http://localhost:3118\\@app.example.com/callback", "http://local\nhost:3118/callback", " http://localhost:3118/callback", "http:/localhost:3118/callback", "http://[0:0:0:0:0:0:0:1]:5000/cb?a=1",
    // Not a port.
    "http://localhost:/callback", "http://localhost:65536/callback", "http://localhost:+80/callback", "http://localhost:3118:1/callback", "http://localhost:3118x/callback",
    // https keeps its port, on this computer too.
    "https://localhost:3118/callback", "https://app.example.com/cb", "https://app.example.com:8444/cb", "https://app.example.com:443/cb", "", "nope"];
  for (const a of no) assert.equal(isRegistered(all, a), false, JSON.stringify(a));
  // One host never stands in for another, and https on this computer is no exception.
  for (const [r, a] of [[LOCAL, "http://127.0.0.1:3118/callback"], [IP, "http://localhost:3118/callback"], ["http://[::1]/callback", "http://127.0.0.1/callback"],
    ["https://localhost:1/callback", "https://localhost:2/callback"], ["https://localhost/callback", "http://localhost:2/callback"]]) assert.equal(isRegistered([r], a), false, `${r} ${a}`);
  assert.equal(isRegistered([], "http://localhost:3118/callback"), false);
});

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
