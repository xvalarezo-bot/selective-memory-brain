// Drives the real React app in a simulated browser (happy-dom) against the real
// server and local Supabase: the ways back into an account and the sign-up traps.
// Every address is a made-up @example.com one; no test needs an email delivered.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createClient } from "@supabase/supabase-js";
import { createElement, act } from "react";
import { startServer, acceptTerms, admin, type Harness } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const nodeFetch = globalThis.fetch;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;
/** Answers an auth server call in place of the server, to stand in for a rate limit. */
let answer: ((url: string) => Response | "network" | undefined) | null = null;

before(async () => {
  h = await startServer();
  GlobalRegistrator.register({ url: `${h.base}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    const stubbed = answer?.(url);
    if (stubbed === "network") return Promise.reject(new TypeError("fetch failed"));
    if (stubbed) return Promise.resolve(stubbed);
    return nodeFetch(typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input, init);
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base, disclaimerVersion: DISCLAIMER_VERSION };
  const appPath = "../../web/src/App.tsx";
  const { App } = await import(appPath);
  appSupabase = (await import("../../web/src/api.ts" as string)).supabase;
  const { createRoot } = await import("react-dom/client");
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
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
const text = () => document.body.textContent ?? "";
const see = (s: string | RegExp) => until(`text ${s}`, () => (typeof s === "string" ? text().includes(s) : s.test(text())));
const byTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
function button(label: string | RegExp, selector = "button"): HTMLButtonElement | null {
  return [...document.querySelectorAll(selector)].find(b => typeof label === "string" ? b.textContent?.trim() === label : label.test(b.textContent ?? "")) as HTMLButtonElement ?? null;
}
async function click(label: string | RegExp, selector = "button") {
  const b = await until(`button ${label}`, () => { const x = button(label, selector); return x && !x.disabled ? x : null; });
  await act(async () => { b.click(); });
}
function field(label: string): HTMLInputElement {
  const l = [...document.querySelectorAll("label")].find(x => x.textContent?.trim().startsWith(label));
  const el = l?.querySelector("input") ?? (l?.htmlFor ? document.getElementById(l.htmlFor) : null);
  if (!el) throw new Error(`no field ${label}`);
  return el as HTMLInputElement;
}
async function type(label: string, value: string) {
  const el = await until(`field ${label}`, () => { try { return field(label); } catch { return null; } });
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function submit(buttonLabel: string) {
  await click(buttonLabel, 'button[type="submit"]');
}
async function tick() {
  const box = await until("beta accept box", () => byTestId("beta-accept") as HTMLInputElement | null);
  if (!box.checked) await act(async () => { box.click(); });
  assert.ok(box.checked);
  // The sign-up form has two more: the Terms and the Privacy Policy.
  for (const id of ["accept-terms", "accept-privacy"]) {
    const b = byTestId(id) as HTMLInputElement | null;
    if (b && !b.checked) await act(async () => { b.click(); });
  }
}
async function go(path: string) {
  await act(async () => { window.history.pushState({}, "", path); window.dispatchEvent(new window.PopStateEvent("popstate")); });
}
async function signOutApp() {
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
  await until("sign-in form", () => button("Sign in", 'button[role="tab"]'));
  // Start the next sign-in from the landing address, not from where the last account was (such as /welcome).
  await go("/");
}
/** What the auth server says to a second email for the same address too soon. */
function cooldown(path: string) {
  return (url: string) => url.includes(`/auth/v1/${path}`)
    ? new Response(JSON.stringify({ code: 429, error_code: "over_email_send_rate_limit", msg: "For security purposes, you can only request this after 37 seconds." }),
      { status: 429, headers: { "Content-Type": "application/json" } })
    : undefined;
}
/** The auth server failing while it sends the email (a 500 with a JSON body, or a 502 page). */
function sendFails(path: string, status: 500 | 502) {
  return (url: string) => url.includes(`/auth/v1/${path}`)
    ? (status === 500
      ? new Response(JSON.stringify({ code: 500, error_code: "unexpected_failure", msg: "Error sending recovery email" }), { status, headers: { "Content-Type": "application/json" } })
      : new Response("<html>Bad Gateway</html>", { status, statusText: "Bad Gateway", headers: { "Content-Type": "text/html" } }))
    : undefined;
}
/** The request never reaching the auth server. */
function offline(path: string) {
  return (url: string) => url.includes(`/auth/v1/${path}`) ? "network" as const : undefined;
}
/** The app as a reload starts it: a fresh render, with what this tab kept. */
async function reload() {
  const { App } = await import("../../web/src/App.tsx" as string);
  const { createRoot } = await import("react-dom/client");
  await act(async () => root.unmount());
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
}
/** Opens a real reset token for `email` in the app, as the reset email's link would. */
async function openResetLink(email: string) {
  const { data: link, error: e } = await admin().auth.admin.generateLink({ type: "recovery", email });
  assert.equal(e, null);
  await act(async () => {
    const { error } = await appSupabase.auth.verifyOtp({ token_hash: link.properties.hashed_token, type: "recovery" });
    assert.equal(error, null);
  });
  return await until("new-password screen", () => byTestId("recover-page"));
}
const syntheticEmail = (tag: string) => `${tag}-${randomUUID()}@example.com`;
/** An account made straight in Supabase, as an older account would be, already confirmed. */
async function existingAccount(password: string, opts: { onboarded?: boolean } = {}) {
  const email = syntheticEmail("acct");
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error(`create user: ${error.message}`);
  await acceptTerms(data.user.id);
  if (opts.onboarded) {
    const { error: e } = await admin().from("brain_settings").upsert({ owner_id: data.user.id, onboarded: true }, { onConflict: "owner_id" });
    if (e) throw new Error(`onboarded: ${e.message}`);
  }
  return { id: data.user.id, email };
}
/** A separate browser for the same account, to check what still works there. */
function otherBrowser() {
  return createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}
async function passwordWorks(email: string, password: string) {
  const sb = otherBrowser();
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (!error) await sb.auth.signOut({ scope: "local" });
  return !error;
}
async function accountExists(email: string) {
  for (let page = 1; ; page++) {
    const { data, error } = await admin().auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`list users: ${error.message}`);
    if (data.users.some(u => u.email === email)) return true;
    if (data.users.length < 1000) return false;
  }
}

// -------------------------------------------------------------------- tests
test("the password box can be shown and hidden, and only a new password has a minimum length", async () => {
  await see("A private memory for your AI apps");
  const input = field("Password");
  const toggle = byTestId("beta-signin")!.closest("form")!.querySelector(".pw-toggle") as HTMLButtonElement;
  assert.equal(input.type, "password");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(toggle.getAttribute("aria-label"), "Show password");
  assert.equal(toggle.getAttribute("aria-controls"), input.id);
  await act(async () => { toggle.click(); });
  assert.equal(field("Password").type, "text");
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(toggle.textContent, "Hide");
  await act(async () => { toggle.click(); });
  assert.equal(field("Password").type, "password");
  // Sign-in takes any length, so an older, shorter password still gets through the form.
  assert.equal(field("Password").getAttribute("minlength"), null);
  await click("Create account", 'button[role="tab"]');
  assert.equal(field("Password").getAttribute("minlength"), "8");
  await click("Sign in", 'button[role="tab"]');
  assert.equal(field("Password").getAttribute("minlength"), null);
});

test("an older account with a short password still signs in", async () => {
  const short = `s${randomUUID().slice(0, 5)}`; // 6 characters: shorter than a new password may be
  const acct = await existingAccount(short, { onboarded: true });
  await type("Email", acct.email);
  await type("Password", short);
  await tick();
  await submit("Sign in");
  await until("app", () => document.querySelector(".shell"));
  assert.equal((await appSupabase.auth.getSession()).data.session?.user.email, acct.email);
  await signOutApp();
});

test("sign-up with an address that already has an account says so and sends nothing", async () => {
  const acct = await existingAccount(`pw-${randomUUID()}`);
  await click("Create account", 'button[role="tab"]');
  await type("Email", acct.email);
  await see("This makes a new, empty account for");
  await type("Password", "a brand new password");
  await tick();
  await submit("Create account");
  const note = await until("exists note", () => byTestId("signup-exists"));
  assert.match(note.textContent ?? "", /no new account was made and no email was sent/);
  assert.equal(byTestId("confirm-note"), null, "no 'check your email' when no email went out");
  assert.doesNotMatch(text(), /confirmation link to|is on its way/);
  assert.equal((await appSupabase.auth.getSession()).data.session, null, "nobody was signed in");
  assert.equal(localStorage.getItem("pending-legal-accept"), null, "boxes ticked for an account that wasn't made are nobody's");
  // The way out: sign in instead, with the address kept.
  await click("Sign in instead");
  assert.equal(button("Sign in", 'button[role="tab"]')?.getAttribute("aria-selected"), "true");
  assert.equal(field("Email").value, acct.email);

  // A wrong password says what to do next, and offers a reset.
  await type("Password", "not the password");
  await tick();
  await submit("Sign in");
  const wrong = await until("wrong password note", () => byTestId("signin-invalid"));
  assert.match(wrong.textContent ?? "", /don't match an account/);
  await click("Reset my password");
  await until("reset form", () => byTestId("reset-form"));
  assert.equal(field("Email").value, acct.email, "the reset form keeps the address");
  await click("Back to sign in");
  await until("sign-in tab", () => button("Sign in", 'button[role="tab"]'));
});

test("a mistyped address is caught before it makes a new, empty account", async () => {
  await click("Create account", 'button[role="tab"]');
  const name = `typo${randomUUID().slice(0, 8)}`;
  await type("Email", `${name}@gmial.com`);
  const hint = await until("suggestion", () => byTestId("email-suggestion"));
  assert.match(hint.textContent ?? "", new RegExp(`Did you mean ${name}@gmail\\.com\\?`));
  await type("Password", "a long enough password");
  await tick();
  await submit("Create account");
  await see("Check the email address first");
  assert.equal(await accountExists(`${name}@gmial.com`), false, "nothing was made while the address was in doubt");
  await click(`Use ${name}@gmail.com`);
  assert.equal(field("Email").value, `${name}@gmail.com`);
  assert.equal(byTestId("email-suggestion"), null);
  // Keeping what was typed is a choice too, and the suggestion stays away for that address.
  await type("Email", `${name}@gmial.com`);
  await until("suggestion again", () => byTestId("email-suggestion"));
  await click("Keep what I typed");
  assert.equal(byTestId("email-suggestion"), null);
  assert.match(byTestId("signup-for")?.textContent ?? "", new RegExp(`new, empty account for ${name}@gmial\\.com`));
  await click("Sign in", 'button[role="tab"]');
});

test("a sign-in link never makes an account, and says the same whether or not one exists", async () => {
  const unknown = syntheticEmail("nobody");
  await type("Email", unknown);
  await tick();
  await click("Email me a sign-in link");
  const note = await until("link note", () => byTestId("link-note"));
  assert.match(note.textContent ?? "", new RegExp(`If an account uses ${unknown.replace(/[.+]/g, "\\$&")}`));
  assert.match(note.textContent ?? "", /never makes a new account/);
  assert.equal(await accountExists(unknown), false, "the link did not create an empty account");
});

test("forgot password asks for an address and never says whether it has an account", async () => {
  const unknown = syntheticEmail("nobody");
  await click("Forgot your password?");
  await until("reset form", () => byTestId("reset-form"));
  await type("Email", unknown);
  await submit("Email me a reset link");
  const note = await until("reset note", () => byTestId("reset-note"));
  assert.match(note.textContent ?? "", /If an account uses .+, a reset link is on its way/);
  assert.equal(await accountExists(unknown), false);
  await click("Back to sign in");
  await until("sign-in tab", () => button("Sign in", 'button[role="tab"]'));
});

test("a password reset link opens a new-password screen first, and the new password ends other sessions", async () => {
  const old = `old-${randomUUID()}`;
  const acct = await existingAccount(old);
  // Another browser is signed in with the old password.
  const elsewhere = otherBrowser();
  const { data: before, error: e1 } = await elsewhere.auth.signInWithPassword({ email: acct.email, password: old });
  assert.equal(e1, null);
  const otherRefresh = before.session!.refresh_token;

  // The reset link's token, as the email would carry it, opened in the app.
  const page = await openResetLink(acct.email);
  assert.match(page.textContent ?? "", new RegExp(`password reset link for ${acct.email.replace(/[.+]/g, "\\$&")}`));
  assert.equal(byTestId("beta-gate"), null, "nothing else opens before the new password");
  // A reload keeps the screen: the tab remembers it opened a reset link, for this account.
  assert.equal(sessionStorage.getItem("password-recovery"), acct.id);
  await reload();
  await until("new-password screen after a reload", () => byTestId("recover-page"));

  // The browser itself holds back a new password under 8 characters.
  assert.equal(field("New password").getAttribute("minlength"), "8");
  assert.equal(field("Repeat new password").getAttribute("minlength"), "8");
  const next = `new-${randomUUID()}`;
  await type("New password", next);
  await type("Repeat new password", `${next}x`);
  await submit("Save new password");
  await see("The two new passwords don't match.");
  await type("Repeat new password", next);
  // Other tabs hear that the new password is saved.
  const heard: unknown[] = [];
  const tabs = new BroadcastChannel("password-recovery");
  tabs.onmessage = (e: MessageEvent) => { heard.push(e.data); };
  await submit("Save new password");
  await until("saved", () => byTestId("recover-saved"));
  // Cleared the moment it was saved, while the success message still shows.
  assert.equal(sessionStorage.getItem("password-recovery"), null);
  await until("other tabs told", () => heard.length > 0);
  tabs.close();
  assert.deepEqual(heard, [{ type: "recovery-done", userId: acct.id }]);
  // A reload on the success message doesn't ask for a new password again.
  await reload();
  // The account is new here, so the app goes on to its first screen: onboarding, the notice or the app.
  await until("app after a reload", () => !byTestId("recover-page") && (byTestId("signed-in-email") || byTestId("beta-gate") || document.querySelector(".shell") || byTestId("beta-accept")));
  assert.equal(byTestId("recover-page"), null);

  assert.equal(await passwordWorks(acct.email, next), true, "the new password signs in");
  assert.equal(await passwordWorks(acct.email, old), false, "the old password no longer does");
  const { error: refresh } = await elsewhere.auth.refreshSession({ refresh_token: otherRefresh });
  assert.ok(refresh, "the other browser's session was ended");
  await signOutApp();
});

test("a new password saved in another tab ends the new-password screen in this one, for the same account only", async () => {
  const acct = await existingAccount(`old-${randomUUID()}`);
  await openResetLink(acct.email);
  const otherTab = new BroadcastChannel("password-recovery");
  // Another account's tab finishing changes nothing here.
  otherTab.postMessage({ type: "recovery-done", userId: randomUUID() });
  await act(async () => { await sleep(200); });
  assert.ok(byTestId("recover-page"), "still asking: that was another account");
  assert.equal(sessionStorage.getItem("password-recovery"), acct.id);
  // The same account saved its new password in another tab.
  otherTab.postMessage({ type: "recovery-done", userId: acct.id });
  await until("left the new-password screen", () => !byTestId("recover-page"));
  otherTab.close();
  assert.equal(sessionStorage.getItem("password-recovery"), null);
  await reload();
  await act(async () => { await sleep(200); });
  assert.equal(byTestId("recover-page"), null, "a reload doesn't bring it back");
  await signOutApp();
});

test("a reset mark left in the tab for one account never applies to another that signs in", async () => {
  const pw = `pw-${randomUUID()}`;
  const acct = await existingAccount(pw, { onboarded: true });
  sessionStorage.setItem("password-recovery", randomUUID());
  await type("Email", acct.email);
  await type("Password", pw);
  await tick();
  await submit("Sign in");
  await until("app", () => document.querySelector(".shell"));
  assert.equal(byTestId("recover-page"), null);
  assert.equal(sessionStorage.getItem("password-recovery"), null, "the other account's mark was cleared");
  await signOutApp();
});

test("a resend cooldown reads the same as any other request on reset and sign-in link", async () => {
  const someone = syntheticEmail("cooldown");
  try {
    answer = cooldown("recover");
    await click("Forgot your password?");
    await until("reset form", () => byTestId("reset-form"));
    await type("Email", someone);
    await submit("Email me a reset link");
    const reset = await until("reset note", () => byTestId("reset-note"));
    assert.match(reset.textContent ?? "", /If an account uses .+, a reset link is on its way/);
    assert.doesNotMatch(text(), /Too many tries|37 seconds|security purposes/);
    await click("Back to sign in");

    answer = cooldown("otp");
    await type("Email", someone);
    await tick();
    await click("Email me a sign-in link");
    const link = await until("link note", () => byTestId("link-note"));
    assert.match(link.textContent ?? "", /If an account uses .+, a sign-in link is on its way/);
    assert.doesNotMatch(text(), /Too many tries|37 seconds|security purposes/);
  } finally { answer = null; }
});

test("a server error while sending reads the same as a sent link on reset and sign-in link", async () => {
  const someone = syntheticEmail("send-error");
  try {
    for (const status of [500, 502] as const) {
      answer = sendFails("recover", status);
      await click("Forgot your password?");
      await until("reset form", () => byTestId("reset-form"));
      await type("Email", someone);
      await submit("Email me a reset link");
      const reset = await until("reset note", () => byTestId("reset-note"));
      assert.match(reset.textContent ?? "", /If an account uses .+, a reset link is on its way/);
      assert.doesNotMatch(text(), /Error sending|Bad Gateway|unexpected_failure|Something went wrong/i);
      await click("Back to sign in");

      answer = sendFails("otp", status);
      await type("Email", someone);
      await tick();
      await click("Email me a sign-in link");
      const link = await until("link note", () => byTestId("link-note"));
      assert.match(link.textContent ?? "", /If an account uses .+, a sign-in link is on its way/);
      assert.doesNotMatch(text(), /Error sending|Bad Gateway|unexpected_failure|Something went wrong/i);
    }

    // A request that never reached the server says nothing about the address, so it is told as a connection problem.
    answer = offline("otp");
    await type("Email", someone);
    await tick();
    await click("Email me a sign-in link");
    await until("connection note", () => text().includes("Couldn't reach the server, so nothing was sent."));
    assert.equal(byTestId("link-note"), null);
  } finally { answer = null; }
});

test("Profile changes the password with the current one, and refuses a wrong current one", async () => {
  const first = `pw-${randomUUID()}`;
  const acct = await existingAccount(first, { onboarded: true });
  await type("Email", acct.email);
  await type("Password", first);
  await tick();
  await submit("Sign in");
  await until("app", () => document.querySelector(".shell"));
  await go("/profile");
  const card = await until("password card", () => byTestId("profile-password"));
  assert.match(card.textContent ?? "", /Email me a reset link/);
  const next = `changed-${randomUUID()}`;
  await type("Current password", "not my password");
  await type("New password", next);
  await type("Repeat new password", next);
  await submit("Change password");
  await see("Your current password isn't right.");
  assert.equal(await passwordWorks(acct.email, first), true, "nothing changed");

  await type("Current password", first);
  await type("New password", next);
  await type("Repeat new password", next);
  await submit("Change password");
  const note = await until("changed note", () => byTestId("password-note"));
  assert.match(note.textContent ?? "", /Password changed/);
  assert.equal((await appSupabase.auth.getSession()).data.session?.user.email, acct.email, "this browser stays signed in");
  // Signed in, a rate limit is said as one: the account is already known to be theirs.
  try {
    answer = cooldown("recover");
    await click("Email me a reset link");
    await see("Too many tries for now. Wait a minute, then try again.");
  } finally { answer = null; }
  assert.equal(await passwordWorks(acct.email, next), true);
  assert.equal(await passwordWorks(acct.email, first), false);
  await signOutApp();
});
