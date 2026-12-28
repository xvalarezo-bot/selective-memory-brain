// H1: a link to this site that carries someone else's session in its address
// (#access_token=...&refresh_token=...) must not sign the visitor in to that
// account, and must not replace the account they are signed in to.
//
// These tests run the real, pinned @supabase/supabase-js and auth-js in a
// simulated browser (happy-dom) against the real local Supabase auth server,
// with the client made exactly as the app makes it (startAuth). Nothing about
// auth-js is mocked. The Chrome test file repeats the two attacks on the built
// app in a real browser.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { acceptTerms, admin } from "./harness.js";

const URL_ = process.env.SUPABASE_URL!;
const ANON = process.env.SUPABASE_ANON_KEY!;
const SITE = "http://127.0.0.1:3000";

let startAuth: typeof import("../../web/src/auth-url.ts").startAuth;
let victim: { id: string; email: string; session: Session };
let attacker: { id: string; email: string; session: Session };
const clients: SupabaseClient[] = [];

async function account(label: string) {
  const email = `${label}-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  await acceptTerms(data.user.id);
  const node = createClient(URL_, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const s = await node.auth.signInWithPassword({ email, password });
  if (s.error || !s.data.session) throw s.error ?? new Error("no session");
  return { id: data.user!.id, email, session: s.data.session };
}

/** The address an attacker would send: their own live session in the fragment. */
function attackLink(path: string, where: "hash" | "query" = "hash") {
  const p = new URLSearchParams({
    access_token: attacker.session.access_token, refresh_token: attacker.session.refresh_token,
    expires_in: "3600", expires_at: String(Math.floor(Date.now() / 1000) + 3600), token_type: "bearer", type: "magiclink",
  });
  return where === "hash" ? `${SITE}${path}#${p}` : `${SITE}${path}?${p}`;
}

function go(url: string) { (window as any).happyDOM.setURL(url); }

type Calls = string[];
/** The app's client, made the way the app makes it, on its own storage key. */
function appClient(storageKey: string, calls: Calls = [], answer?: (url: string) => Response | undefined) {
  const { client, linkProblem, recoveryCode } = startAuth(auth => {
    const c = createClient(URL_, ANON, { auth: { ...auth, storageKey }, global: {
      fetch: (input: any, init?: any) => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push(url);
        return Promise.resolve(answer?.(url) ?? fetch(input, init));
      },
    } });
    clients.push(c);
    return c;
  });
  return { client, linkProblem, recoveryCode };
}

/** A client with the settings the app used before this fix: implicit flow, sessions read from the URL. */
function oldClient(storageKey: string) {
  const c = createClient(URL_, ANON, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey } });
  clients.push(c);
  return c;
}

const key = () => `sb-test-${randomUUID()}`;
const stored = (k: string) => window.localStorage.getItem(k);

before(async () => {
  GlobalRegistrator.register({ url: `${SITE}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  startAuth = (await import("../../web/src/auth-url.ts" as string)).startAuth;
  victim = await account("victim");
  attacker = await account("attacker");
});
beforeEach(() => go(`${SITE}/`));
after(async () => {
  for (const c of clients) {
    await c.auth.stopAutoRefresh();
    (c.auth as any).broadcastChannel?.close();
  }
  await GlobalRegistrator.unregister();
});

test("the old settings let a #access_token link sign you in as someone else (the bug)", async () => {
  // Shown so the tests below mean something: with the old options the real
  // auth-js takes the attacker's session from the fragment and clears it.
  const k = key();
  go(attackLink("/memories"));
  const c = oldClient(k);
  const { data } = await c.auth.getSession();
  assert.equal(data.session?.user.id, attacker.id);
  assert.equal(window.location.hash, "");
});

test("signed in: a #access_token link leaves your session as it was", async () => {
  const k = key();
  // A session saved by the old client (the format is unchanged), as a signed-in visitor has today.
  const before = oldClient(k);
  await before.auth.setSession({ access_token: victim.session.access_token, refresh_token: victim.session.refresh_token });
  await before.auth.stopAutoRefresh();
  const saved = stored(k);
  assert.ok(saved?.includes(victim.id));

  go(attackLink("/connect"));
  const { client, linkProblem } = appClient(k);
  assert.equal(await linkProblem, "refused");
  const { data } = await client.auth.getSession();
  assert.equal(data.session?.user.id, victim.id, "the attacker's link replaced the session");
  assert.equal(data.session?.user.email, victim.email);
  assert.ok(!stored(k)?.includes(attacker.id));
  assert.equal(window.location.hash, "", "the tokens stay in the address");
  assert.equal(window.location.pathname, "/connect");
  // And the session still works against the server.
  const { data: u, error } = await client.auth.getUser();
  assert.equal(error, null);
  assert.equal(u.user?.id, victim.id);
});

test("signed out: a #access_token link signs nobody in", async () => {
  const k = key();
  go(attackLink("/"));
  const { client, linkProblem } = appClient(k);
  assert.equal(await linkProblem, "refused");
  const { data } = await client.auth.getSession();
  assert.equal(data.session, null);
  assert.equal(stored(k), null);
  assert.equal(window.location.hash, "");
});

test("the same tokens in the query string are refused too", async () => {
  const k = key();
  go(attackLink("/welcome", "query"));
  const { client, linkProblem } = appClient(k);
  assert.equal(await linkProblem, "refused");
  assert.equal((await client.auth.getSession()).data.session, null);
  assert.equal(window.location.search, "");
  assert.equal(window.location.pathname, "/welcome");
});

test("the refusal doesn't lean on the scrub: auth-js itself takes no session from the fragment", async () => {
  // Make the client with the app's options but skip the address scrub, as if it
  // had a bug: the client still must not sign in from the fragment.
  const k = key();
  go(attackLink("/"));
  const { AUTH_OPTIONS } = await import("../../web/src/auth-url.ts" as string);
  const c = createClient(URL_, ANON, { auth: { ...AUTH_OPTIONS, storageKey: k } });
  clients.push(c);
  assert.equal((await c.auth.getSession()).data.session, null);
  assert.equal(stored(k), null);
  // Nor does it lean on flowType: the detectSessionInUrl function alone closes the token path.
  const k2 = key();
  go(attackLink("/"));
  const c2 = createClient(URL_, ANON, { auth: { ...AUTH_OPTIONS, flowType: "implicit", storageKey: k2 } });
  clients.push(c2);
  assert.equal((await c2.auth.getSession()).data.session, null);
  assert.equal(stored(k2), null);
});

test("a ?code= link opened where it wasn't asked for says so and changes nothing", async () => {
  const k = key();
  const calls: Calls = [];
  go(`${SITE}/connect?client_id=abc&code=${randomUUID()}`);
  const { client, linkProblem } = appClient(k, calls);
  assert.equal(await linkProblem, "other-device");
  assert.equal((await client.auth.getSession()).data.session, null);
  assert.equal(window.location.search, "?client_id=abc", "the code stays in the address");
  assert.ok(!calls.some(u => u.includes("grant_type=pkce")), "no exchange was tried without a verifier");
});

test("a ?code= link in the browser that asked for it is exchanged by PKCE; a bad one keeps your session", async () => {
  const k = key();
  const before = oldClient(k);
  await before.auth.setSession({ access_token: victim.session.access_token, refresh_token: victim.session.refresh_token });
  await before.auth.stopAutoRefresh();
  // What signInWithOtp leaves behind in this browser under PKCE.
  window.localStorage.setItem(`${k}-code-verifier`, JSON.stringify("v".repeat(56)));
  const calls: Calls = [];
  go(`${SITE}/memories?code=${randomUUID()}`);
  const { client, linkProblem } = appClient(k, calls);
  assert.equal(await linkProblem, "failed");
  assert.ok(calls.some(u => u.includes("/auth/v1/token?grant_type=pkce")), `expected a PKCE exchange, saw ${calls.join(", ")}`);
  assert.equal(window.location.search, "");
  assert.equal((await client.auth.getSession()).data.session?.user.id, victim.id);
});

/** The auth server's answer to a good PKCE exchange: a real session for `who`. */
function exchangeAnswer(session: Session) {
  return (url: string) => url.includes("/auth/v1/token?grant_type=pkce")
    ? new Response(JSON.stringify(session), { status: 200, headers: { "Content-Type": "application/json" } })
    : undefined;
}

test("a password reset link exchanged by PKCE is known as one, so the app asks for a new password first", async () => {
  // resetPasswordForEmail keeps its verifier marked "/recovery". The exchange
  // answer stands in for the email round trip, which the tests can't make.
  const reset = await account("reset");
  for (const slot of ["legacy", "flow"] as const) {
    const k = key();
    const flow = randomUUID();
    const verifier = JSON.stringify(`${"v".repeat(56)}/recovery`);
    window.localStorage.setItem(slot === "flow" ? `${k}-flow-${flow}-code-verifier` : `${k}-code-verifier`, verifier);
    go(`${SITE}/profile?code=${randomUUID()}${slot === "flow" ? `&sb_flow_id=${flow}` : ""}`);
    const { client, linkProblem, recoveryCode } = appClient(k, [], exchangeAnswer(reset.session));
    assert.equal(await linkProblem, null, slot);
    assert.equal(recoveryCode, true, slot);
    assert.equal((await client.auth.getSession()).data.session?.user.id, reset.id, slot);
    assert.equal(window.location.search, "", `${slot}: the code leaves the address`);
    assert.equal(window.location.pathname, "/profile");
  }
});

test("a sign-in link's code is not taken for a reset, and a failed reset link opens nothing", async () => {
  const someone = await account("signin");
  const k = key();
  window.localStorage.setItem(`${k}-code-verifier`, JSON.stringify("v".repeat(56)));
  go(`${SITE}/memories?code=${randomUUID()}`);
  const ok = appClient(k, [], exchangeAnswer(someone.session));
  assert.equal(await ok.linkProblem, null);
  assert.equal(ok.recoveryCode, false, "a sign-in link is not a reset");
  assert.equal((await ok.client.auth.getSession()).data.session?.user.id, someone.id);

  // A reset link whose code the server refuses (used, expired, made up): no session, no new-password screen.
  const k2 = key();
  window.localStorage.setItem(`${k2}-code-verifier`, JSON.stringify(`${"v".repeat(56)}/recovery`));
  go(`${SITE}/profile?code=${randomUUID()}`);
  const bad = appClient(k2);
  assert.equal(await bad.linkProblem, "failed");
  assert.equal(bad.recoveryCode, true, "it says what the code is for; without a session there is nothing to mark");
  assert.equal((await bad.client.auth.getSession()).data.session, null);
});

test("an expired email link says so", async () => {
  const k = key();
  go(`${SITE}/#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`);
  const { client, linkProblem } = appClient(k);
  assert.equal(await linkProblem, "expired");
  assert.equal(window.location.hash, "");
  assert.equal((await client.auth.getSession()).data.session, null);
});

test("an ordinary address is left alone", async () => {
  const k = key();
  go(`${SITE}/connect?client_id=abc&state=xyz`);
  const { linkProblem } = appClient(k);
  assert.equal(await linkProblem, null);
  assert.equal(window.location.search, "?client_id=abc&state=xyz");
});
