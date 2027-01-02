// Which return addresses an app gets when it registers. This decides where
// sign-in codes can be sent, so every input has one exact outcome here, through
// the real server and database: what is answered, what is stored, and what the
// app can use afterwards.
//
// The line: an address of a kind this server doesn't support (cursor://,
// javascript:) is left out, and the rest are kept. A request that is wrong in
// any other way is refused whole.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { admin, mcp, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { pkceChallenge } from "../../src/oauth.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

let h: Harness; let u: User;
// Behind one proxy, so each registration can come from an address of its own:
// an address may register 30 apps an hour (the last test here checks it).
before(async () => { h = await startServer({ trustProxy: 1 }); u = await signUp(); });
after(async () => { await h.stop(); });

let visitor = 0;
const nextVisitor = () => { visitor++; return `198.51.100.${visitor % 250 + 1}, 203.0.113.${visitor % 250 + 1}`; };

async function register(body: unknown, opts: { form?: boolean; from?: string } = {}) {
  const r = await fetch(`${h.base}/oauth/register`, { method: "POST",
    headers: { "Content-Type": opts.form ? "application/x-www-form-urlencoded" : "application/json", "X-Forwarded-For": opts.from ?? nextVisitor() },
    body: opts.form ? String(body) : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
}
const storedFor = async (name: string) => {
  const { data, error } = await admin().from("oauth_clients").select("client_id, redirect_uris").eq("client_name", name);
  if (error) throw new Error(error.message);
  return data;
};
const query = (clientId: string, redirect: string, verifier = randomBytes(32).toString("base64url")) => new URLSearchParams({
  response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: pkceChallenge(verifier),
  code_challenge_method: "S256", state: "st+/=", resource: `${h.base}/mcp` });
const open = (q: URLSearchParams) => fetch(`${h.base}/oauth/authorize?${q}`, { redirect: "manual" });
const token = async (body: Record<string, string>) => {
  const r = await fetch(`${h.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
  return { status: r.status, body: await r.json() as any };
};
const decide = (q: URLSearchParams, approve: boolean) =>
  web(h, u, "/oauth/decision", { body: { ...Object.fromEntries(q), approve, access: "write", accept: DISCLAIMER_VERSION, lang: "en" } });

const A = "https://app.example.com/oauth/callback";
const B = "http://localhost:8787/callback";
const CURSOR = "cursor://anysphere.cursor-mcp/oauth/callback";
const long = (n: number, start = "https://app.example.com/") => start + "a".repeat(n - start.length);
const many = (n: number) => Array.from({ length: n }, (_, i) => `https://app.example.com/cb/${i}`);

/** The two ways a registration is refused, and what the app is told. */
const MALFORMED = "redirect_uris must be a list of 1 to 10 addresses, each an https URL (or http on localhost) with no # part";
const NONE_LEFT = "none of these redirect_uris can be used here; at least one must be an https URL (or http on localhost)";

/** What is sent as redirect_uris, and the addresses that are kept, or why it is refused. */
const CASES: [what: string, sent: unknown, outcome: string[] | typeof MALFORMED | typeof NONE_LEFT][] = [
  // Supported addresses, kept exactly as written.
  ["https", [A], [A]],
  ["http on localhost", [B], [B]],
  ["http on 127.0.0.1 and [::1]", ["http://127.0.0.1/cb", "http://[::1]:9/cb"], ["http://127.0.0.1/cb", "http://[::1]:9/cb"]],
  ["scheme and host in capitals", ["HTTPS://App.Example.com/CB", "HTTP://LOCALHOST/cb"], ["HTTPS://App.Example.com/CB", "HTTP://LOCALHOST/cb"]],
  ["a query and a port", ["https://app.example.com:8443/cb?tenant=1&x=a%20b"], ["https://app.example.com:8443/cb?tenant=1&x=a%20b"]],
  ["the same address twice", [A, A], [A, A]],
  ["ten", many(10), many(10)],
  ["2,000 characters", [long(2000)], [long(2000)]],
  ["a name before the host: the host after the @ counts", ["https://claude.ai@app.example.com/cb"], ["https://claude.ai@app.example.com/cb"]],

  // Mixed: the unsupported kinds go, the others stay, in order.
  ["what Cursor is reported to send", [CURSOR, "https://www.cursor.com/agents/mcp/oauth/callback", B], ["https://www.cursor.com/agents/mcp/oauth/callback", B]],
  ["unsupported last", [A, CURSOR], [A]],
  ["unsupported in between, twice", [A, CURSOR, B, CURSOR], [A, B]],
  ["a private scheme with one slash", [A, "com.example.app:/oauth/callback"], [A]],
  ["javascript:", ["javascript:alert(1)", A], [A]],
  ["javascript: in capitals, with a space before", [" JaVaScRiPt:alert(1)", A], [A]],
  ["javascript: with a line break inside", ["java\nscript:alert(1)", A], [A]],
  ["data:", ["data:text/html,<script>alert(1)</script>", A], [A]],
  ["vbscript:, file:, ftp:, about:", ["vbscript:x", "file:///etc/passwd", "ftp://app.example.com/cb", "about:blank", A], [A]],
  ["ws: and wss: to the same host", ["ws://localhost/cb", "wss://app.example.com/oauth/callback", A], [A]],
  ["blob: and view-source: around a supported address", [`blob:${A}`, `view-source:${A}`, A], [A]],
  ["the old out-of-band address", ["urn:ietf:wg:oauth:2.0:oob", A], [A]],
  ["a private scheme that looks like https", ["httpss://app.example.com/cb", "https+x://app.example.com/cb", A], [A]],
  ["localhost with no http:// reads as a scheme", ["localhost:8787/callback", A], [A]],
  ["an unsupported kind with a # part", ["cursor://x/cb#frag", A], [A]],
  ["nine unsupported and one supported", [...Array(9).fill(CURSOR), A], [A]],

  // Nothing left to keep.
  ["only cursor://", [CURSOR], NONE_LEFT],
  ["only javascript: and data:", ["javascript:alert(1)", "data:text/html,x"], NONE_LEFT],
  ["ten unsupported", Array(10).fill(CURSOR), NONE_LEFT],

  // Not a list of addresses.
  ["left out", undefined, MALFORMED],
  ["null", null, MALFORMED],
  ["one text instead of a list", A, MALFORMED],
  ["a number", 1, MALFORMED],
  ["an object that looks like a list", { 0: A, length: 1 }, MALFORMED],
  ["an empty list", [], MALFORMED],
  ["null beside a good one", [A, null], MALFORMED],
  ["a number beside a good one", [A, 5], MALFORMED],
  ["a list inside the list", [A, [A]], MALFORMED],
  ["an object beside a good one", [A, { href: A }], MALFORMED],
  ["an empty text beside a good one", [A, ""], MALFORMED],
  ["not an address, beside a good one", [A, "not a url"], MALFORMED],
  ["a path alone, beside a good one", [A, "/oauth/callback"], MALFORMED],
  ["an address with no scheme, beside a good one", [A, "//app.example.com/cb"], MALFORMED],
  ["https with no host, beside a good one", [A, "https://"], MALFORMED],

  // Too much. What was sent counts, not what would be left.
  ["eleven supported", many(11), MALFORMED],
  ["ten supported and one unsupported", [...many(10), CURSOR], MALFORMED],
  ["one supported and ten unsupported", [A, ...Array(10).fill(CURSOR)], MALFORMED],
  ["2,001 characters, beside a good one", [A, long(2001)], MALFORMED],
  ["2,001 characters of an unsupported kind, beside a good one", [A, long(2001, "cursor://x/")], MALFORMED],

  // A supported kind, written so that it can't be used.
  ["http on another host", ["http://app.example.com/cb"], MALFORMED],
  ["http on another host, beside a good one", [A, "http://app.example.com/cb"], MALFORMED],
  ["http on a home network, beside a good one", [A, "http://192.168.1.5/cb"], MALFORMED],
  ["http on 0.0.0.0, beside a good one", [A, "http://0.0.0.0/cb"], MALFORMED],
  ["http on 127.0.0.2, beside a good one", [A, "http://127.0.0.2/cb"], MALFORMED],
  ["a host that starts like localhost", [A, "http://localhost.example.com/cb"], MALFORMED],
  ["a host that starts like 127.0.0.1", [A, "http://127.0.0.1.example.com/cb"], MALFORMED],
  ["a host that ends like localhost", [A, "http://notlocalhost/cb"], MALFORMED],
  ["localhost with a dot after it", [A, "http://localhost./cb"], MALFORMED],
  ["localhost as the name before another host", [A, "http://localhost@app.example.com/cb"], MALFORMED],
  ["https with a # part", ["https://app.example.com/cb#frag"], MALFORMED],
  ["https with a # part, beside a good one", [A, "https://app.example.com/cb#frag"], MALFORMED],
  ["http on localhost with a # part, beside a good one", [A, "http://localhost/cb#frag"], MALFORMED],
  ["good, unsupported and wrong together", [A, CURSOR, "http://app.example.com/cb"], MALFORMED],
  ["good, unsupported and not an address together", [A, CURSOR, "nope"], MALFORMED],
];

test("each registration keeps exactly the addresses it should, or is refused whole", async () => {
  assert.equal(new Set(CASES.map(c => c[0])).size, CASES.length, "every case has a name of its own");
  for (const [i, [what, sent, outcome]] of CASES.entries()) {
    const name = `Table app ${i} ${randomBytes(4).toString("hex")}`;
    const r = await register({ client_name: name, redirect_uris: sent, token_endpoint_auth_method: "none" });
    const rows = await storedFor(name);
    if (typeof outcome === "string") {
      assert.deepEqual([r.status, r.body], [400, { error: "invalid_redirect_uri", error_description: outcome }], what);
      assert.deepEqual(rows, [], `${what}: nothing is stored`);
      continue;
    }
    assert.equal(r.status, 201, `${what}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body.redirect_uris, outcome, `${what}: the answer lists what was kept`);
    assert.deepEqual(rows, [{ client_id: r.body.client_id, redirect_uris: outcome }], `${what}: the same list is stored`);
    // Each kept address opens the consent page; each one left out never does, and nobody is sent there.
    for (const address of new Set(sent as string[])) {
      const q = query(r.body.client_id, address);
      const res = await open(q);
      const to = res.headers.get("location");
      if (outcome.includes(address)) {
        assert.equal(res.status, 302, `${what}: ${address}`);
        assert.equal(new URL(to!).origin + new URL(to!).pathname, `${h.base}/connect`, `${what}: ${address}`);
        assert.equal(new URL(to!).searchParams.get("redirect_uri"), address);
      } else {
        assert.deepEqual([res.status, to, res.headers.get("content-type")], [400, null, "text/plain; charset=utf-8"], `${what}: ${address}`);
        assert.equal(await res.text(), `Cannot connect: ${NOT_SUPPORTED}`, `${what}: ${address}`);
      }
    }
  }
});

const NOT_SUPPORTED = "this app asked to be sent back to a kind of address this server doesn't support; it must be an https URL (or http on localhost) that the app registered";
const NOT_REGISTERED = "redirect_uri does not match what this app registered";

test("an app that registers a mix connects from start to finish, and only through what was kept", async () => {
  // The three addresses Cursor's staff and users list for it (forum.cursor.com, May to September 2026). Not a real Cursor.
  const web1 = "https://www.cursor.com/agents/mcp/oauth/callback";
  const reg = await register({ client_name: "Cursor", redirect_uris: [CURSOR, web1, B],
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
  assert.equal(reg.status, 201);
  assert.deepEqual(reg.body.redirect_uris, [web1, B]);
  assert.ok(!JSON.stringify(reg.body).includes("cursor://"), "the answer doesn't mention the one left out");
  const id = reg.body.client_id as string;

  for (const [redirect, host] of [[B, "localhost:8787"], [web1, "www.cursor.com"]]) {
    const verifier = randomBytes(32).toString("base64url");
    const q = query(id, redirect, verifier);
    const consent = new URL((await open(q)).headers.get("location")!);
    // What the consent page shows: where the person will really be sent.
    const info = await web(h, u, `/oauth/client?${consent.searchParams}`);
    assert.deepEqual(info.body, { client_name: "Cursor", redirect_host: host, reserved_name: null, provider_domains: [], name_verified: false, callback_pinned: false });
    const d = await decide(consent.searchParams, true);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const back = new URL(d.body.redirect_to);
    assert.equal(back.origin + back.pathname, redirect);
    assert.equal(back.searchParams.get("state"), "st+/=");
    const code = back.searchParams.get("code")!;

    // The code can't be exchanged under the address that was left out, nor under the other kept one.
    for (const other of [CURSOR, redirect === B ? web1 : B]) {
      const no = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: other });
      assert.deepEqual([no.status, no.body], [400, { error: "invalid_grant", error_description: "redirect_uri does not match" }]);
    }
    const t = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: redirect });
    assert.equal(t.status, 200, JSON.stringify(t.body));

    const c = await mcp(h, t.body.access_token);
    const saved = await c.call("brain_write", { memories: [{ summary: `Keeps spare bike lights at ${host}`, cues: [`bike lights ${host}`] }] });
    assert.equal(saved.isError, false, saved.text);
    await c.close();
    const mem = (await web(h, u, "/memories")).body.memories.find((m: any) => m.summary === `Keeps spare bike lights at ${host}`);
    assert.equal(mem.actor, "Cursor");
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: t.body.refresh_token, client_id: id })).status, 200);
  }
  // Connect apps lists both connections under the app's name, with no warning on them.
  const apps = (await web(h, u, "/tokens")).body.apps.filter((g: any) => g.client_id === id);
  assert.deepEqual(apps.map((g: any) => [g.name, g.name_unverified]), [["Cursor", false], ["Cursor", false]]);
});

test("the official MCP client signs in with the shorter list it gets back", async () => {
  // The SDK's own sign-in, from discovery on, with the same three addresses.
  let saved: any, tokens: any, verifier = "", sentTo: URL | null = null;
  const app: OAuthClientProvider = {
    redirectUrl: B,
    clientMetadata: { client_name: "SDK app", redirect_uris: [CURSOR, "https://www.cursor.com/agents/mcp/oauth/callback", B],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    clientInformation: () => saved, saveClientInformation: x => { saved = x; },
    tokens: () => tokens, saveTokens: x => { tokens = x; },
    codeVerifier: () => verifier, saveCodeVerifier: x => { verifier = x; },
    redirectToAuthorization: to => { sentTo = to; },
  };
  assert.equal(await auth(app, { serverUrl: `${h.base}/mcp` }), "REDIRECT");
  assert.deepEqual(saved.redirect_uris, ["https://www.cursor.com/agents/mcp/oauth/callback", B]);
  const consent = new URL((await fetch(sentTo!, { redirect: "manual" })).headers.get("location")!);
  assert.equal(consent.pathname, "/connect");
  const back = new URL((await decide(consent.searchParams, true)).body.redirect_to);
  assert.equal(back.origin + back.pathname, B);
  assert.equal(await auth(app, { serverUrl: `${h.base}/mcp`, authorizationCode: back.searchParams.get("code")! }), "AUTHORIZED");
  const c = await mcp(h, tokens.access_token);
  assert.ok((await c.client.listTools()).tools.some(x => x.name === "brain_write"));
  await c.close();
});

test("an app on this computer signs in on whichever port is free, and its code works only there", async () => {
  // Claude Code's own two addresses, and an app that registered with the port it had that day.
  for (const [what, sent, host, path] of [["no port", ["http://localhost/callback", "http://127.0.0.1/callback"], "localhost", "/callback"],
    ["no port, by number", ["http://localhost/callback", "http://127.0.0.1/callback"], "127.0.0.1", "/callback"],
    ["an earlier port", ["http://localhost:3118/callback?app=1"], "localhost", "/callback?app=1"]] as const) {
    const reg = await register({ client_name: "Terminal app", redirect_uris: sent });
    assert.deepEqual([reg.status, reg.body.redirect_uris], [201, sent], what);
    const id = reg.body.client_id as string;
    for (const port of [49152, 51234]) {
      const redirect = `http://${host}:${port}${path}`, why = `${what}: ${redirect}`;
      const verifier = randomBytes(32).toString("base64url"), q = query(id, redirect, verifier);
      const consent = new URL((await open(q)).headers.get("location")!);
      assert.equal(consent.searchParams.get("redirect_uri"), redirect, why);
      // The consent page says which address, port included.
      assert.equal((await web(h, u, `/oauth/client?${consent.searchParams}`)).body.redirect_host, `${host}:${port}`, why);
      const no = new URL((await decide(consent.searchParams, false)).body.redirect_to);
      assert.deepEqual([no.host, no.searchParams.get("error")], [`${host}:${port}`, "access_denied"], why);
      const back = new URL((await decide(consent.searchParams, true)).body.redirect_to), code = back.searchParams.get("code")!;
      assert.deepEqual([back.host, back.pathname], [`${host}:${port}`, "/callback"], why);
      // Not under another port, nor the address as registered, nor without the app's own verifier.
      for (const other of [`http://${host}:${port + 1}${path}`, ...sent]) {
        const r = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: other });
        assert.deepEqual([r.status, r.body], [400, { error: "invalid_grant", error_description: "redirect_uri does not match" }], `${why} as ${other}`);
      }
      assert.equal((await token({ grant_type: "authorization_code", code, code_verifier: randomBytes(32).toString("base64url"), client_id: id, redirect_uri: redirect })).status, 400, why);
      assert.equal((await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: redirect })).status, 200, why);
    }
    // Anything else about it that differs is refused on our own page, and no code is made.
    const { count: codes } = await admin().from("oauth_codes").select("code_hash", { count: "exact", head: true }).eq("client_id", id);
    for (const near of [`http://${host}:49152/other`, `http://[::1]:49152${path}`, `https://${host}:49152${path}`, `http://app.example.com:49152${path}`, `http://${host}:49152@app.example.com${path}`]) {
      const res = await open(query(id, near));
      assert.deepEqual([res.status, res.headers.get("location"), await res.text()], [400, null, `Cannot connect: ${NOT_REGISTERED}`], `${what}: ${near}`);
      assert.deepEqual((await decide(query(id, near), true)).status, 400, `${what}: ${near}`);
    }
    assert.equal((await admin().from("oauth_codes").select("code_hash", { count: "exact", head: true }).eq("client_id", id)).count, codes);
  }
  // A web address keeps its port.
  const reg = await register({ client_name: "Web app", redirect_uris: ["https://app.example.com:8443/cb"] });
  for (const near of ["https://app.example.com/cb", "https://app.example.com:8444/cb"]) assert.equal((await open(query(reg.body.client_id, near))).status, 400, near);
});

test("nobody is ever sent to an address that was left out, whichever way it is asked for", async () => {
  const left = [CURSOR, "javascript:alert(document.domain)//", "data:text/html,<b>x</b>"];
  const reg = await register({ client_name: "Mixed app", redirect_uris: [...left, A] });
  assert.equal(reg.status, 201);
  const id = reg.body.client_id as string;
  for (const address of left) {
    const q = query(id, address);
    const info = await web(h, u, `/oauth/client?${q}`);
    assert.deepEqual([info.status, info.body], [400, { error: NOT_SUPPORTED }]);
    for (const approve of [true, false]) {
      const d = await decide(q, approve);
      assert.deepEqual([d.status, d.body], [400, { error: NOT_SUPPORTED }], `approve ${approve}`);
    }
    // Errors that would go back to the app don't go there either.
    for (const broken of [{ response_type: "token" }, { code_challenge: "short" }, { resource: "https://elsewhere.example.com" }, { state: "x".repeat(5000) }]) {
      const bad = new URLSearchParams(q);
      for (const [k, v] of Object.entries(broken)) bad.set(k, v);
      const res = await open(bad);
      assert.deepEqual([res.status, res.headers.get("location")], [400, null], JSON.stringify(broken).slice(0, 60));
    }
  }
  // An address of a supported kind that was never registered is told apart, and refused as before.
  for (const near of ["https://app.example.com/oauth/callback/", "https://app.example.com/oauth/callback?x=1", "https://APP.example.com/oauth/callback", "https://elsewhere.example.com/cb", "http://app.example.com/oauth/callback", "nope"]) {
    const res = await open(query(id, near));
    assert.deepEqual([res.status, res.headers.get("location"), await res.text()], [400, null, `Cannot connect: ${NOT_REGISTERED}`], near);
  }
  // An app nobody registered is told only that.
  const unknown = await open(query("smb_client_none", CURSOR));
  assert.equal(await unknown.text(), "Cannot connect: unknown client_id; the app must register first");
  const { data: codes } = await admin().from("oauth_codes").select("code_hash").eq("client_id", id);
  assert.deepEqual(codes, [], "no code was made for any of them");
});

test("a well-known name is checked against the addresses that were kept: every one the app can use", async () => {
  const claude = "https://claude.ai/api/mcp/auth_callback", muse = "https://agent.meta.ai/api/hatch/oauth/callback";
  const cases: [name: string, sent: string[], redirect: string, verified: boolean][] = [
    // Left with the provider's own address only: the same as registering that alone.
    ["Claude", [claude, CURSOR], claude, true],
    ["Muse", [CURSOR, muse], muse, true],
    // Any other kept address still costs it the name, whichever one it uses.
    ["Claude", [claude, CURSOR, B], claude, false],
    ["Claude", [claude, "https://app.example.com/cb", CURSOR], claude, false],
    ["Claude", ["https://claude.ai.example.com/cb", CURSOR], "https://claude.ai.example.com/cb", false],
    ["Claude", ["https://claude.ai@app.example.com/cb", CURSOR], "https://claude.ai@app.example.com/cb", false],
    ["Muse", [muse, CURSOR, B], muse, false],
    ["Muse", ["https://agent.meta.ai/other", CURSOR], "https://agent.meta.ai/other", false],
  ];
  for (const [name, sent, redirect, verified] of cases) {
    const reg = await register({ client_name: name, redirect_uris: sent });
    assert.equal(reg.status, 201);
    const info = (await web(h, u, `/oauth/client?${query(reg.body.client_id, redirect)}`)).body;
    const why = `${name} with ${sent.join(" ")}`;
    assert.deepEqual([info.reserved_name, info.name_verified, info.redirect_host], [name, verified, new URL(redirect).host], why);
    const verifier = randomBytes(32).toString("base64url");
    const code = new URL((await decide(query(reg.body.client_id, redirect, verifier), true)).body.redirect_to).searchParams.get("code")!;
    assert.equal((await token({ grant_type: "authorization_code", code, code_verifier: verifier })).status, 200);
    const app = (await web(h, u, "/tokens")).body.apps.find((g: any) => g.client_id === reg.body.client_id);
    assert.deepEqual([app.name, app.name_unverified], [name, !verified], `${why}: on Connect apps`);
  }
});

test("a registration sent as a form follows the same rules", async () => {
  const form = (...uris: string[]) => new URLSearchParams([["client_name", "Form app"], ...uris.map(x => ["redirect_uris", x])]);
  const ok = await register(form(CURSOR, A, B), { form: true });
  assert.deepEqual([ok.status, ok.body.redirect_uris], [201, [A, B]]);
  const none = await register(form(CURSOR, "javascript:x"), { form: true });
  assert.deepEqual([none.status, none.body.error_description], [400, NONE_LEFT]);
  // One address in a form is a text, not a list. Refused, as before.
  const one = await register(form(A), { form: true });
  assert.deepEqual([one.status, one.body.error_description], [400, MALFORMED]);
});

test("an app registered before this change works as it did", async () => {
  // Straight into the table, as a registration made earlier left it.
  const id = `smb_client_old_${randomBytes(6).toString("hex")}`;
  const { error } = await admin().from("oauth_clients").insert({ client_id: id, client_name: "Older app", redirect_uris: [A, B] });
  assert.equal(error, null);
  for (const redirect of [A, B]) {
    const verifier = randomBytes(32).toString("base64url");
    const q = query(id, redirect, verifier);
    assert.equal((await open(q)).status, 302);
    const no = new URL((await decide(q, false)).body.redirect_to);
    assert.deepEqual([no.origin + no.pathname, no.searchParams.get("error")], [redirect, "access_denied"]);
    const code = new URL((await decide(q, true)).body.redirect_to).searchParams.get("code")!;
    assert.equal((await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: redirect })).status, 200);
  }
  assert.equal(await (await open(query(id, "https://elsewhere.example.com/cb"))).text(), `Cannot connect: ${NOT_REGISTERED}`);
});

test("registering is still limited per address, whatever the answer", async () => {
  const from = "203.0.113.251";
  const seen: number[] = [];
  for (let i = 0; i < 31; i++)
    seen.push((await register({ client_name: "Busy app", redirect_uris: i % 2 ? [CURSOR] : [CURSOR, A] }, { from })).status);
  assert.deepEqual(seen, [...Array.from({ length: 30 }, (_, i) => i % 2 ? 400 : 201), 429]);
});
