// A new password ends every token the account's apps hold, however it is
// changed, and approving an app needs a recent sign-in. The real server and a
// local Supabase; every account, app and token is made up.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { admin, freshSignIn, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";
import { pkceChallenge } from "../../src/oauth.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let h: Harness;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer();
});
after(async () => { await h.stop(); });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** One psql session running `sql`. `ready` resolves once it has printed "ready". */
function session(sql: string) {
  const p = spawn("psql", [dbUrl, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "", ready!: () => void;
  const started = new Promise<void>(r => { ready = r; });
  p.stdout.on("data", d => { out += d; if (/ready/.test(out)) ready(); });
  p.stderr.on("data", d => { err += d; });
  const done = new Promise<string>((resolve, reject) => {
    p.on("error", reject);
    p.on("close", code => code === 0 ? resolve(out.trim()) : reject(new Error(`psql ${code}: ${err}`)));
  });
  p.stdin.end(sql);
  return { ready: started, done };
}

/** An OAuth app, a way to ask for approval of it as `u`, and its token calls. */
async function app(hh: Harness = h) {
  const reg = await (await fetch(`${hh.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic app", redirect_uris: [REDIRECT] }) })).json();
  const decide = async (u: User, approve: boolean, init: { reauth?: "none"; headers?: Record<string, string> } = {}) => {
    const verifier = randomBytes(32).toString("base64url");
    const r = await web(hh, u, "/oauth/decision", { ...init, body: {
      client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: pkceChallenge(verifier), code_challenge_method: "S256", state: "s",
      approve, access: "write", accept: DISCLAIMER_VERSION, lang: "en" } });
    const to = r.status === 200 ? new URL(r.body.redirect_to).searchParams : new URLSearchParams();
    return { ...r, code: to.get("code") ?? "", denied: to.get("error"), verifier };
  };
  const token = async (form: Record<string, string>) => {
    const r = await fetch(`${hh.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: reg.client_id, ...form }) });
    return { status: r.status, body: await r.json() };
  };
  const exchange = (a: { code: string; verifier: string }) => token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, redirect_uri: REDIRECT });
  const refresh = (refresh_token: string) => token({ grant_type: "refresh_token", refresh_token });
  const connect = async (u: User) => { const t = await exchange(await decide(u, true)); assert.equal(t.status, 200, JSON.stringify(t.body)); return t.body as { access_token: string; refresh_token: string }; };
  return { decide, exchange, refresh, connect };
}
/** What /mcp answers a token. */
const mcpStatus = async (token: string) => (await fetch(`${h.base}/mcp`, { method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status;
const live = async (u: User) => {
  const { data, error } = await admin().from("access_tokens").select("id").eq("owner_id", u.id).is("revoked_at", null);
  assert.equal(error, null);
  return data!.length;
};
/** A browser signed in as `u`, apart from the one it signed up in. */
async function browser(u: User) {
  const sb = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await sb.auth.signInWithPassword({ email: u.email, password: u.password! });
  assert.equal(error, null);
  return sb;
}
const newPassword = () => `pw-${randomUUID()}`;

test("approving an app needs a recent sign-in, saying no doesn't", async () => {
  const short = await startServer({ reauthWindowMs: 3000 });
  try {
    const u = await signUp(); const other = await signUp();
    const a = await app(short);
    await sleep(4500);
    const stale = await a.decide(u, true, { reauth: "none" });
    assert.equal(stale.status, 403);
    assert.equal(stale.body.code, "reauth_required");
    const { count } = await admin().from("oauth_codes").select("code_hash", { count: "exact", head: true }).eq("owner_id", u.id);
    assert.equal(count, 0, "nothing was approved");
    for (const bad of [await freshSignIn(other), "junk"])
      assert.equal((await a.decide(u, true, { reauth: "none", headers: { "X-Reauth": bad } })).body.code, "reauth_required", "only this account's own fresh sign-in counts");
    const no = await a.decide(u, false, { reauth: "none" });
    assert.equal(no.status, 200);
    assert.equal(no.denied, "access_denied");
    const yes = await a.decide(u, true, { reauth: "none", headers: { "X-Reauth": await freshSignIn(u) } });
    assert.equal(yes.status, 200, JSON.stringify(yes.body));
    assert.equal((await a.exchange(yes)).status, 200, "and the app connects");
  } finally { await short.stop(); }
});

test("turning Review off needs a recent sign-in; turning it on, pausing and onboarding don't", async () => {
  const short = await startServer({ reauthWindowMs: 3000 });
  try {
    const u = await signUp({ review: "default" });
    await sleep(4500);
    const set = (body: object, headers = {}) => web(short, u, "/settings", { method: "PATCH", body, reauth: "none", headers });
    const review = async () => (await web(short, u, "/me")).body.settings.review_writes;
    for (const body of [{ review_writes: false }, { review_writes: false, paused: true }]) {
      const r = await set(body);
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "reauth_required");
    }
    assert.deepEqual((await web(short, u, "/me")).body.settings, { paused: false, onboarded: false, review_writes: true }, "nothing changed, the rest of the request included");
    for (const body of [{ review_writes: true }, { paused: true }, { paused: false }, { onboarded: true }]) assert.equal((await set(body)).status, 200, JSON.stringify(body));
    assert.equal(await review(), true);
    assert.equal((await set({ review_writes: false }, { "X-Reauth": await freshSignIn(u) })).status, 200);
    assert.equal(await review(), false);
    assert.equal((await set({ review_writes: false })).status, 200, "already off: nothing to guard");
    assert.equal((await set({ review_writes: true })).status, 200);
    assert.equal(await review(), true);
  } finally { await short.stop(); }
});

test("a pause sent while Review is being turned on doesn't put it back to off", async () => {
  const u = await signUp();   // Review is off
  await Promise.all([web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } }),
    ...Array.from({ length: 10 }, (_, i) => web(h, u, "/settings", { method: "PATCH", body: { paused: i % 2 === 0 } }))]);
  assert.equal((await web(h, u, "/me")).body.settings.review_writes, true);
});

test("Supabase Auth itself signs the other browsers out when the password changes", async () => {
  const u = await signUp();
  const sb = await browser(u);
  assert.equal((await web(h, u, "/me")).status, 200);
  assert.equal((await sb.auth.updateUser({ password: newPassword(), current_password: u.password } as any)).error, null);
  assert.equal((await web(h, u, "/me")).status, 401);
});

// Each way of changing a password that isn't this app's own page still ends the tokens.
const ways: [string, (u: User) => Promise<void>][] = [
  ["by the signed-in person", async u => {
    const { error } = await (await browser(u)).auth.updateUser({ password: newPassword(), current_password: u.password } as any);
    assert.equal(error, null);
  }],
  ["after a reset link", async u => {
    const { data: link, error: e } = await admin().auth.admin.generateLink({ type: "recovery", email: u.email });
    assert.equal(e, null);
    const sb = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    assert.equal((await sb.auth.verifyOtp({ token_hash: link.properties!.hashed_token, type: "recovery" })).error, null);
    assert.equal(await mcpAlive(u), true, "opening the link alone ends nothing");
    assert.equal((await sb.auth.updateUser({ password: newPassword() })).error, null);
  }],
  ["by an administrator", async u => { assert.equal((await admin().auth.admin.updateUserById(u.id, { password: newPassword() })).error, null); }],
  ["in the database", async u => { await session(`update auth.users set encrypted_password = 'synthetic' where id = '${u.id}';`).done; }],
];
const mcpAlive = async (u: User) => (await live(u)) > 0;
for (const [how, change] of ways) test(`a password changed ${how} ends personal tokens, app connections and approvals under way, for that account only`, async () => {
  const u = await signUp(); const other = await signUp();
  const a = await app();
  const personal = (await personalToken(h, u)).token;
  const conn = await a.connect(u);
  const pending = await a.decide(u, true);
  const theirs = (await personalToken(h, other)).token;
  assert.deepEqual([await mcpStatus(personal), await mcpStatus(conn.access_token)], [200, 200]);
  await change(u);
  assert.deepEqual([await mcpStatus(personal), await mcpStatus(conn.access_token)], [401, 401]);
  const back = await a.refresh(conn.refresh_token);
  assert.equal(back.status, 400, "the app can't renew its way back in");
  assert.equal(back.body.error, "invalid_grant");
  assert.equal((await a.exchange(pending)).status, 400, "an approval that wasn't used yet is spent");
  assert.equal(await live(u), 0);
  assert.equal(await mcpStatus(theirs), 200, "another account's token goes on");
});

test("signing in, signing out and other account changes end no tokens", async () => {
  const u = await signUp();
  const t = (await personalToken(h, u)).token;
  const conn = await (await app()).connect(u);
  const sb = await browser(u);
  assert.equal((await sb.auth.updateUser({ data: { synthetic: true } })).error, null);
  assert.equal((await admin().auth.admin.updateUserById(u.id, { email: `moved-${u.email}`, email_confirm: true })).error, null);
  await sb.auth.signOut({ scope: "local" });
  assert.deepEqual([await mcpStatus(t), await mcpStatus(conn.access_token)], [200, 200]);
});

test("apps can be connected again with the new password", async () => {
  const u = await signUp();
  await personalToken(h, u);
  const sb = await browser(u);
  const password = newPassword();
  assert.equal((await sb.auth.updateUser({ password, current_password: u.password } as any)).error, null);
  const after: User = { ...u, password, jwt: (await sb.auth.getSession()).data.session!.access_token };
  assert.equal(await mcpStatus((await personalToken(h, after)).token), 200, "the same name is free again");
  assert.equal(await mcpStatus((await (await app()).connect(after)).access_token), 200);
});

test("if the tokens can't be ended the password isn't changed, and the person is told", async () => {
  const u = await signUp();
  const t = (await personalToken(h, u)).token;
  const name = `synthetic_refusal_${randomUUID().replaceAll("-", "")}`;
  await session(`create function public.${name}() returns trigger language plpgsql as $$ begin raise exception 'synthetic failure'; end $$;
    create trigger ${name} before update on public.access_tokens for each row when (old.owner_id = '${u.id}' and new.revoked_at is not null) execute function public.${name}();`).done;
  try {
    const { error } = await (await browser(u)).auth.updateUser({ password: newPassword(), current_password: u.password } as any);
    assert.ok(error, "the change is refused, not half done");
    await browser(u);   // the old password still signs in
    assert.equal(await mcpStatus(t), 200);
  } finally { await session(`drop trigger ${name} on public.access_tokens; drop function public.${name}();`).done; }
});

/** A password change held open at the database for a while, as Supabase Auth makes it: the new password, and the other sessions ended with it. */
const slowChange = (u: User) => session(`begin;
  update auth.users set encrypted_password = 'synthetic' where id = '${u.id}';
  delete from auth.sessions where user_id = '${u.id}';
  select 'ready'; select pg_sleep(1.5); commit;`);

test("nothing asked for while the password is being changed outlives the change", async () => {
  const a = await app();
  const attempts: [string, (u: User) => Promise<() => Promise<{ status: number; body: any }>>][] = [
    ["a new personal token", async u => () => web(h, u, "/tokens", { body: { name: "Synthetic race", scope: "write" }, reauth: "none" })],
    ["an approval", async u => () => a.decide(u, true, { reauth: "none" })],
    ["an approval being used", async u => { const d = await a.decide(u, true); return () => a.exchange(d); }],
    ["a connection being renewed", async u => { const c = await a.connect(u); return () => a.refresh(c.refresh_token); }],
  ];
  await Promise.all(attempts.map(async ([what, prepare]) => {
    const u = await signUp();
    const go = await prepare(u);
    const change = slowChange(u);
    await change.ready;
    const r = await go();
    await change.done;
    assert.ok(r.status === 400 || r.status === 401, `${what}: ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.token ?? r.body.access_token ?? r.body.redirect_to, undefined, `${what}: nothing was handed over`);
    assert.equal(await live(u), 0, `${what}: no token is left`);
    const { data } = await admin().from("oauth_codes").select("code_hash").eq("owner_id", u.id).is("used_at", null);
    assert.deepEqual(data, [], `${what}: no approval is left`);
  }));
});
