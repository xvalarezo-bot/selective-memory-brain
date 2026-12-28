// The tap-to-confirm page (/auth/confirm) that the confirmation and reset emails
// open. Drives the real React app in a simulated browser (happy-dom) against the
// real server and local Supabase. Each test opens the link as a fresh browser
// would: no session and no PKCE code verifier in storage, as when the email is
// opened in a mail app or on another device. Tokens come from the auth admin
// API, never from a delivered email; every address is a made-up @example.com one.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createClient } from "@supabase/supabase-js";
import { createElement, act } from "react";
import { startServer, admin, type Harness } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const webDir = path.resolve("dist/web");
const nodeFetch = globalThis.fetch;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;
/** Every call the page makes to the auth server's verify endpoint, in order. */
const verifyCalls: string[] = [];
/** When set, answers the page's verify calls in place of the auth server. */
let verifyHook: ((input: any, init?: any) => Promise<Response>) | null = null;

before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer(existsSync(path.join(webDir, "index.html")) ? { webDir } : {});
  GlobalRegistrator.register({ url: `${h.base}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.includes("/auth/v1/verify")) { verifyCalls.push(url); if (verifyHook) return verifyHook(input, init); }
    return nodeFetch(typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input, init);
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base, disclaimerVersion: DISCLAIMER_VERSION };
  appSupabase = (await import("../../web/src/api.ts" as string)).supabase;
  const { createRoot } = await import("react-dom/client");
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
});
after(async () => {
  await act(async () => root.unmount());
  await appSupabase.auth.stopAutoRefresh();
  appSupabase.auth.broadcastChannel?.close();
  globalThis.fetch = nodeFetch;
  await GlobalRegistrator.unregister();
  await h.stop();
});

// ------------------------------------------------------------------ helpers
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n---\n${document.body.textContent?.slice(0, 1500)}`);
    await act(async () => { await sleep(50); });
  }
}
const byTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
async function tap(id: string) {
  const b = await until(`button ${id}`, () => { const x = byTestId(id) as HTMLButtonElement | null; return x && !x.disabled ? x : null; });
  await act(async () => { b.click(); });
}
async function type(label: string, value: string) {
  const el = await until(`field ${label}`, () => {
    const l = [...document.querySelectorAll("label")].find(x => x.textContent?.trim().startsWith(label));
    return (l?.querySelector("input") ?? (l?.htmlFor ? document.getElementById(l.htmlFor) : null)) as HTMLInputElement | null;
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
const syntheticEmail = (tag: string) => `${tag}-${randomUUID()}@example.com`;
const link = (tokenHash: string, type: string) => `/auth/confirm?token_hash=${encodeURIComponent(tokenHash)}&type=${type}`;

/** Storage keys that would let this browser finish a PKCE link or are a session. */
const authKeys = () => Object.keys(window.localStorage).filter(k => /code-verifier|auth-token/.test(k));

/** Opens `path` the way a browser that never visited the site would: signed out,
 *  nothing in storage, and the app started fresh on that address. */
async function openFresh(path: string) {
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
  window.localStorage.clear();
  window.sessionStorage.clear();
  assert.deepEqual(authKeys(), [], "no session and no code verifier in this browser");
  window.history.replaceState({}, "", path);
  const { App } = await import("../../web/src/App.tsx" as string);
  const { createRoot } = await import("react-dom/client");
  await act(async () => root.unmount());
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
}
const session = async () => (await appSupabase.auth.getSession()).data.session;

/** A new account waiting for its confirmation, and the token its email would carry. */
async function unconfirmedAccount() {
  const email = syntheticEmail("confirm");
  const { data, error } = await admin().auth.admin.generateLink({ type: "signup", email, password: `pw-${randomUUID()}` });
  assert.equal(error, null);
  assert.equal(data.user.email_confirmed_at ?? null, null);
  return { id: data.user.id, email, tokenHash: data.properties.hashed_token };
}
/** A confirmed account, and the token a password reset email for it would carry. */
async function resetFor(password = `old-${randomUUID()}`) {
  const email = syntheticEmail("reset");
  const { data: u, error: ue } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  assert.equal(ue, null);
  const { data, error } = await admin().auth.admin.generateLink({ type: "recovery", email });
  assert.equal(error, null);
  return { id: u.user!.id, email, password, tokenHash: data.properties.hashed_token };
}
const confirmed = async (id: string) => !!(await admin().auth.admin.getUserById(id)).data.user?.email_confirmed_at;
async function passwordWorks(email: string, password: string) {
  const sb = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (!error) await sb.auth.signOut({ scope: "local" });
  return !error;
}
/** Runs one statement on the local database. */
function sql(statement: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("psql", [dbUrl, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", d => out += d);
    p.stderr.on("data", d => err += d);
    p.on("error", reject);
    p.on("close", code => code === 0 ? resolve(out.trim()) : reject(new Error(`psql ${code}: ${err}`)));
  });
}
const uuid = (id: string) => { assert.match(id, /^[0-9a-f-]{36}$/); return id; };

// -------------------------------------------------------------------- tests
test("the app keeps the PKCE flow for in-browser sign-in", () => {
  assert.equal(appSupabase.auth.flowType, "pkce");
});

test("a confirmation link in a fresh browser: nothing is used until the tap, then the beta notice and onboarding", async () => {
  const acct = await unconfirmedAccount();
  await openFresh(link(acct.tokenHash, "email"));
  await until("confirm page", () => byTestId("confirm-button"));
  assert.match(byTestId("confirm-page")!.textContent ?? "", /Confirm your email/);
  // Left open, the page uses nothing.
  verifyCalls.length = 0;
  await act(async () => { await sleep(800); });
  assert.deepEqual(verifyCalls, [], "no call to the auth server before the tap");
  assert.equal(await confirmed(acct.id), false);
  assert.equal(await session(), null);

  await tap("confirm-button");
  // This browser never saw the sign-up, so the beta notice comes first, then onboarding.
  await until("beta notice", () => byTestId("beta-gate"));
  assert.equal(verifyCalls.length, 1);
  assert.equal(await confirmed(acct.id), true);
  assert.equal((await session())?.user.email, acct.email);
  assert.doesNotMatch(window.location.href, /token_hash|type=/, "the token left the address");
  await tap("accept-terms"); await tap("accept-privacy");
  await tap("beta-accept");
  await until("onboarding", () => window.location.pathname === "/welcome" && document.body.textContent?.includes("How it works"));
});

test("the older type=signup name works too", async () => {
  const acct = await unconfirmedAccount();
  await openFresh(link(acct.tokenHash, "signup"));
  await tap("confirm-button");
  await until("beta notice", () => byTestId("beta-gate"));
  assert.equal(await confirmed(acct.id), true);
});

test("a reset link in a fresh browser goes to the new-password screen, and the new password works", async () => {
  const acct = await resetFor();
  await openFresh(link(acct.tokenHash, "recovery"));
  await until("confirm page", () => byTestId("confirm-button"));
  assert.match(byTestId("confirm-page")!.textContent ?? "", /Reset your password/);
  assert.equal(await session(), null);

  await tap("confirm-button");
  await until("new-password screen", () => byTestId("recover-page"));
  assert.match(byTestId("recover-page")!.textContent ?? "", new RegExp(acct.email.replace(/[.+]/g, "\\$&")));
  assert.doesNotMatch(window.location.href, /token_hash/);
  const next = `new-${randomUUID()}`;
  await type("New password", next);
  await type("Repeat new password", next);
  await act(async () => { (document.querySelector('[data-testid="recover-page"] button[type="submit"]') as HTMLButtonElement).click(); });
  await until("saved", () => byTestId("recover-saved"));
  assert.equal(await passwordWorks(acct.email, next), true);
  assert.equal(await passwordWorks(acct.email, acct.password), false, "the old password no longer works");
});

test("a reset link opened where another account is signed in says so, and the tap switches to the link's account", async () => {
  const other = await resetFor();
  const acct = await resetFor();
  await openFresh("/");
  await act(async () => { await appSupabase.auth.signInWithPassword({ email: other.email, password: other.password }); });
  window.history.replaceState({}, "", link(acct.tokenHash, "recovery"));
  const { App } = await import("../../web/src/App.tsx" as string);
  await act(async () => root.unmount());
  document.body.innerHTML = '<div id="root"></div>';
  const { createRoot } = await import("react-dom/client");
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
  const note = await until("signed-in note", () => byTestId("confirm-signed-in"));
  assert.ok(note.textContent?.includes(other.email));
  await tap("confirm-button");
  await until("new-password screen", () => byTestId("recover-page"));
  assert.equal((await session())?.user.email, acct.email);
});

test("an expired reset link says so, signs nobody in, and leads to a new reset", async () => {
  const acct = await resetFor();
  await sql(`update auth.users set recovery_sent_at = now() - interval '2 hours' where id = '${uuid(acct.id)}'`);
  await openFresh(link(acct.tokenHash, "recovery"));
  await tap("confirm-button");
  const problem = await until("problem", () => byTestId("confirm-problem"));
  assert.equal(problem.dataset.problem, "expired");
  assert.match(problem.textContent ?? "", /expired or was already used/);
  assert.equal(await session(), null);
  assert.equal(byTestId("confirm-button"), null, "no button to tap a dead link again");
  assert.doesNotMatch(window.location.href, /token_hash/);
  await tap("confirm-new-reset");
  await until("reset form", () => byTestId("reset-form"));
  assert.equal(window.location.search, "", "the reset form's ?mode=reset doesn't stay in the address");
});

test("an expired confirmation link says so and leads to sign in", async () => {
  const acct = await unconfirmedAccount();
  await sql(`update auth.users set confirmation_sent_at = now() - interval '2 days' where id = '${uuid(acct.id)}'`);
  await openFresh(link(acct.tokenHash, "email"));
  await tap("confirm-button");
  const problem = await until("problem", () => byTestId("confirm-problem"));
  assert.equal(problem.dataset.problem, "expired");
  assert.match(problem.textContent ?? "", /If you already confirmed your email, sign in/);
  assert.equal(await confirmed(acct.id), false);
  assert.equal(await session(), null);
  await tap("confirm-sign-in");
  await until("sign-in form", () => byTestId("beta-signin"));
});

test("a used link can't be used again, in this browser or another", async () => {
  const acct = await unconfirmedAccount();
  await openFresh(link(acct.tokenHash, "email"));
  await tap("confirm-button");
  await until("beta notice", () => byTestId("beta-gate"));

  // The same email opened again on another device.
  await openFresh(link(acct.tokenHash, "email"));
  await tap("confirm-button");
  const problem = await until("problem", () => byTestId("confirm-problem"));
  assert.equal(problem.dataset.problem, "expired");
  assert.equal(await session(), null, "a used link signs nobody in");

  const reset = await resetFor();
  await openFresh(link(reset.tokenHash, "recovery"));
  await tap("confirm-button");
  await until("new-password screen", () => byTestId("recover-page"));
  await openFresh(link(reset.tokenHash, "recovery"));
  await tap("confirm-button");
  assert.equal((await until("problem", () => byTestId("confirm-problem"))).dataset.problem, "expired");
  assert.equal(await session(), null);
});

test("a mail scanner's GET of the link, and a page load with no tap, leave the link unused", async () => {
  const acct = await resetFor();
  const address = `${h.base}${link(acct.tokenHash, "recovery")}`;
  verifyCalls.length = 0;
  // A scanner fetches the address (following redirects), twice, and checks it with HEAD.
  for (const method of ["GET", "GET", "HEAD"]) {
    const r = await nodeFetch(address, { method, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; LinkScanner/1.0)" } });
    if (existsSync(path.join(webDir, "index.html"))) {
      assert.equal(r.status, 200);
      if (method === "GET") assert.match(await r.text(), /<div id="root">/, "the server answers with the app, nothing else");
    } else await r.arrayBuffer();
  }
  // A scanner that runs the page but taps nothing.
  await openFresh(link(acct.tokenHash, "recovery"));
  await until("confirm page", () => byTestId("confirm-button"));
  await act(async () => { await sleep(1000); });
  assert.deepEqual(verifyCalls, [], "nothing reached the auth server");
  assert.equal(await session(), null);

  // The person opens it later in their own browser: it still works.
  await openFresh(link(acct.tokenHash, "recovery"));
  await tap("confirm-button");
  await until("new-password screen", () => byTestId("recover-page"));
  assert.equal(verifyCalls.length, 1);
});

test("an incomplete link says so, calls nothing, and leads to sign in", async () => {
  verifyCalls.length = 0;
  for (const bad of ["/auth/confirm?type=email", `/auth/confirm?token_hash=${"a".repeat(56)}`, `/auth/confirm?token_hash=${"a".repeat(56)}&type=magiclink`]) {
    await openFresh(bad);
    await until("invalid note", () => byTestId("confirm-invalid"));
    assert.equal(byTestId("confirm-button"), null);
  }
  assert.deepEqual(verifyCalls, []);
  await tap("confirm-sign-in");
  await until("sign-in form", () => byTestId("beta-signin"));
});

test("a Site URL saved with a slash at its end (//auth/confirm): confirm, reset and an expired link all work", async () => {
  // The email's address is then http://host//auth/confirm?…, and the page's path is "//auth/confirm".
  const twoSlashes = (tokenHash: string, type: string) => `${h.base}/${link(tokenHash, type)}`;

  const acct = await unconfirmedAccount();
  await openFresh(twoSlashes(acct.tokenHash, "email"));
  assert.equal(window.location.pathname, "//auth/confirm");
  await tap("confirm-button");
  await until("beta notice", () => byTestId("beta-gate"));
  assert.equal(await confirmed(acct.id), true);
  assert.equal(byTestId("confirm-problem"), null);
  assert.equal(new URL(window.location.href).origin, new URL(h.base).origin);
  assert.doesNotMatch(window.location.href, /token_hash/);

  const reset = await resetFor();
  await openFresh(twoSlashes(reset.tokenHash, "recovery"));
  await tap("confirm-button");
  await until("new-password screen", () => byTestId("recover-page"));
  assert.equal((await session())?.user.email, reset.email);

  const old = await resetFor();
  await sql(`update auth.users set recovery_sent_at = now() - interval '2 hours' where id = '${uuid(old.id)}'`);
  await openFresh(twoSlashes(old.tokenHash, "recovery"));
  await tap("confirm-button");
  const problem = await until("problem", () => byTestId("confirm-problem"));
  assert.equal(problem.dataset.problem, "expired");
  assert.equal(byTestId("confirm-button"), null);
  assert.doesNotMatch(window.location.href, /token_hash/);
  await tap("confirm-new-reset");
  await until("reset form", () => byTestId("reset-form"));
});

test("no answer from the auth server: the page cancels the request, stops waiting and says the link may have been used", async () => {
  // (Read loosely, so the test also runs, and fails on the hang itself, where the setting doesn't exist yet.)
  const confirmSettings = (await import("../../web/src/api.ts" as string)).confirmSettings ?? { timeoutMs: 0 };
  const before = confirmSettings.timeoutMs;
  const acct = await resetFor();
  let cancelled = false;
  confirmSettings.timeoutMs = 400;
  verifyHook = (_input, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => { cancelled = true; reject(new DOMException("The operation was aborted.", "AbortError")); });
  });
  try {
    await openFresh(link(acct.tokenHash, "recovery"));
    await tap("confirm-button");
    const problem = await until("problem", () => byTestId("confirm-problem"), 4000);
    assert.equal(problem.dataset.problem, "timeout");
    assert.equal(cancelled, true, "the request itself was cancelled, not just ignored");
    assert.match(problem.textContent ?? "", /isn't clear whether this link was used/);
    assert.doesNotMatch(problem.textContent ?? "", /wasn't used/);
    assert.ok(byTestId("confirm-new-reset"), "a way out besides the button");
    assert.equal((byTestId("confirm-button") as HTMLButtonElement).disabled, false, "the button can be tapped again");
  } finally { verifyHook = null; confirmSettings.timeoutMs = before; }
  // The cancelled request never reached the server, so the next tap works.
  await tap("confirm-button");
  await until("new-password screen", () => byTestId("recover-page"));
});

test("a lost answer: the server used the link, and the page says it may have been, not that it wasn't", async () => {
  const acct = await unconfirmedAccount();
  verifyHook = async (input, init) => {
    const r = await nodeFetch(input, init);
    await r.arrayBuffer();
    throw new TypeError("Failed to fetch");
  };
  try {
    await openFresh(link(acct.tokenHash, "email"));
    await tap("confirm-button");
    const problem = await until("problem", () => byTestId("confirm-problem"));
    assert.equal(problem.dataset.problem, "network");
    assert.equal(await confirmed(acct.id), true, "the server did use the link");
    assert.match(problem.textContent ?? "", /isn't clear whether your email was confirmed/);
    assert.doesNotMatch(problem.textContent ?? "", /wasn't used/);
  } finally { verifyHook = null; }
  // Tapped again, the link shows as used, and the message points to signing in.
  await tap("confirm-button");
  const again = await until("used", () => byTestId("confirm-problem")?.dataset.problem === "expired" ? byTestId("confirm-problem") : null);
  assert.match(again.textContent ?? "", /sign in with your password/);
  await tap("confirm-sign-in");
  await until("sign-in form", () => byTestId("beta-signin"));
});
