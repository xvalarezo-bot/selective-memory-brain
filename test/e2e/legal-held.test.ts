// What a ticked box, the tour and the accept screen may never do, in the real
// app (simulated browser) on a real server and database: count for another
// address, outlive a day, come back after they were done, or stand between a
// person and their own data. Synthetic accounts only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createClient } from "@supabase/supabase-js";
import { createElement, act } from "react";
import { pkceChallenge } from "../../src/oauth.js";
import { trackedFetch } from "./in-flight.js";
import { admin, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../src/legal-consent.js";

const nodeFetch = globalThis.fetch;
/** The server asks for the password again this long after a sign-in. */
const STALE_MS = 3000;
let h: Harness, App: any, createRoot: any, auth: any, legal: any, disclaimer: any;
let root: { render(n: unknown): void; unmount(): void } | null = null;
const tracked = trackedFetch(((input: any, init?: any) => nodeFetch(input, init)) as typeof fetch);
/** Requests the page sent, as "METHOD path"; and the paths that are answered with a failure instead. */
/** What the page's requests were answered with, as "STATUS METHOD path". */
let answers: string[] = [];
let sent: string[] = [], broken: string[] = [];
/** The first answer to this path is held, saved on the server already, until it is let go. */
let held: { path: string; reached: boolean; wait: Promise<void> } | null = null;

before(async () => {
  h = await startServer({ reauthWindowMs: STALE_MS });
  GlobalRegistrator.register({ url: `${h.base}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  globalThis.fetch = ((input: any, init?: any) => {
    const url = String(input?.url ?? input), path = url.replace(h.base, "").replace(h.cfg.supabaseUrl, "");
    sent.push(`${(init?.method ?? "GET").toUpperCase()} ${path}`);
    if (broken.some(b => path.startsWith(b))) return Promise.reject(new TypeError("synthetic: no connection"));
    const h1 = held && !held.reached && path.startsWith(held.path) ? held : null;
    const answer = tracked.fetch(url.startsWith("/") ? `${h.base}${url}` : input, init).then(r => { answers.push(`${r.status} ${(init?.method ?? "GET").toUpperCase()} ${path}`); return r; });
    return h1 ? answer.then(async r => { h1.reached = true; await h1.wait; return r; }) : answer;
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base, disclaimerVersion: DISCLAIMER_VERSION, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION };
  ({ App } = await import("../../web/src/App.tsx" as string));
  auth = (await import("../../web/src/api.ts" as string)).supabase.auth;
  legal = await import("../../web/src/legal-accept.tsx" as string);
  disclaimer = await import("../../web/src/disclaimer.tsx" as string);
  ({ createRoot } = await import("react-dom/client"));
  document.body.innerHTML = '<div id="root"></div>';
});
after(async () => {
  await close();
  // Every request a screen started is answered, and the code after it has run, while the window is still there.
  await tracked.idle(() => act(async () => { await sleep(50); }));
  await auth.stopAutoRefresh(); auth.broadcastChannel?.close();
  globalThis.fetch = nodeFetch;
  await GlobalRegistrator.unregister();
  await h.stop();
});
beforeEach(async () => { broken = []; held = null; await close(); await auth.signOut({ scope: "local" }); localStorage.clear(); sessionStorage.clear(); });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; ;) {
    const v = fn(); if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n---\n${document.body.textContent?.slice(0, 1200)}`);
    await act(async () => { await sleep(30); });
  }
}
async function close() { if (root) await act(async () => root!.unmount()); root = null; }
/** The page opened again: everything the app kept in memory is drawn from nothing. */
async function load(path = "/") {
  await close();
  window.history.replaceState({}, "", path);
  root = createRoot(document.getElementById("root")!);
  await act(async () => { root!.render(createElement(App)); });
}
const $ = (id: string) => document.querySelector(`[data-testid="${id}"]`) as any;
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const click = async (el: any) => { assert.ok(el, "nothing to press"); await act(async () => { el.click(); }); };
const press = async (label: string) => click(await until(`button ${label}`, () => { const b = button(label); return b && !b.disabled && b; }));
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
  });
}
const emailBox = () => document.querySelector('input[type="email"]') as HTMLInputElement;
const signInAs = async (u: User) => { const { error } = await auth.signInWithPassword({ email: u.email, password: u.password }); assert.ifError(error); };
const accepts = async (u: User) => (await admin().from("legal_acceptances").select("id").eq("owner_id", u.id)).data!.length;
const betaAccepts = async (u: User) => (await admin().from("disclaimer_acceptances").select("id").eq("owner_id", u.id)).data!.length;

// ------------------------------------------------ boxes belong to one address
const BOXES = ["beta-accept", "accept-terms", "accept-privacy"];
const ticked = () => BOXES.map(id => ($(id) ? !!$(id).checked : null));
const tab = (label: string) => click([...document.querySelectorAll('[role="tab"]')].find(b => b.textContent === label));
/** What a person can do between ticking and sending, and whether the boxes may still be ticked after it. */
const CHANGES: Record<string, { keep: boolean; said?: boolean; run: () => Promise<void> }> = {
  "nothing": { keep: true, run: async () => {} },
  "another email": { keep: false, said: true, run: () => type(emailBox(), "second@example.com") },
  "one letter more": { keep: false, said: true, run: () => type(emailBox(), "first@example.comm") },
  "another email and back": { keep: false, said: true, run: async () => { await type(emailBox(), "second@example.com"); await type(emailBox(), "first@example.com"); } },
  "an empty email and back": { keep: false, said: true, run: async () => { await type(emailBox(), ""); await type(emailBox(), "first@example.com"); } },
  "the same email in capitals and with a space": { keep: true, run: () => type(emailBox(), "First@Example.com ") },
  "another password": { keep: true, run: () => type(document.querySelector('input[autocomplete="new-password"]') as HTMLInputElement, "another long password") },
  "Sign in and back": { keep: false, run: async () => { await tab("Sign in"); await tab("Create account"); } },
  "Forgot password and back": { keep: false, run: async () => { await tab("Sign in"); await press("Forgot your password?"); await press("Back to sign in"); await tab("Create account"); } },
};
for (const path of ["/", "/connect?client_id=x"]) test(`boxes ticked for one address never stand for another (${path})`, async () => {
  for (const [what, { keep, said, run }] of Object.entries(CHANGES)) {
    localStorage.clear(); await load(path);
    await until("the form", () => $("beta-signin")); await tab("Create account");
    await type(emailBox(), "first@example.com");
    await type(document.querySelector('input[autocomplete="new-password"]') as HTMLInputElement, "correct horse battery staple");
    assert.deepEqual(ticked(), [false, false, false], "they start empty");
    for (const id of BOXES) await click($(id));
    assert.deepEqual(ticked(), [true, true, true]);
    await run();
    assert.deepEqual(ticked(), [keep, keep, keep], what);
    assert.equal(!!$("boxes-cleared"), !!said, `${what}: said why`);
    if (keep) continue;
    // Sent like this, no account is made and nothing waits for one.
    sent = []; await act(async () => { document.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as any); });
    assert.deepEqual(sent.filter(s => s.includes("/auth/v1/")), [], `${what}: nothing was sent`);
    assert.equal(localStorage.getItem("pending-legal-accept"), null, what);
  }
});

test("on the sign-in form too: another email or another form empties the beta box", async () => {
  for (const change of [() => type(emailBox(), "second@example.com"), async () => { await tab("Create account"); await tab("Sign in"); }]) {
    await load(); await until("the form", () => $("beta-signin"));
    await type(emailBox(), "first@example.com"); await click($("beta-accept"));
    await change();
    assert.equal($("beta-accept").checked, false);
  }
});

test("a corrected typo asks again, and says why", async () => {
  await load(); await until("the form", () => $("beta-signin")); await tab("Create account");
  await type(emailBox(), "first@gmial.com");
  for (const id of BOXES) await click($(id));
  await click($("email-suggestion").querySelector("button"));
  assert.equal(emailBox().value, "first@gmail.com");
  assert.deepEqual(ticked(), [false, false, false]);
  assert.match($("boxes-cleared").textContent, /The email changed/);
  await click($("accept-terms"));
  assert.ok(!$("boxes-cleared"), "gone once they tick again");
});

test("a beta notice accepted for one address in this tab isn't recorded for whoever signs in next", async () => {
  const u = await signUp({ disclaimer: "none", legal: "none" });
  disclaimer.rememberSigninAccept("en", "someone-else@example.com");
  await signInAs(u); await load();
  await until("the accept screen", () => $("beta-gate"));
  assert.equal(await betaAccepts(u), 0);
  assert.equal(sessionStorage.getItem("pending-disclaimer-accept"), null, "and it is dropped");
  // The person's own still counts, however they wrote their address.
  disclaimer.rememberSigninAccept("en", ` ${u.email.toUpperCase()}`);
  await load();
  await until("only the two boxes are left", () => $("beta-gate") && !document.querySelector(".beta-note"));
  assert.equal(await betaAccepts(u), 1);
});

// ------------------------------------------------ what waits, waits a day at most
const DAY = 24 * 3600_000;
const pending = (age: number, email = "first@example.com") => legal.rememberSignupLegal(email, "en", Date.now() - age);
const waits = (key = "pending-legal-accept") => localStorage.getItem(key) !== null;

test("ticks and a friend's code that wait in the browser are erased after a day, signed out, without a sign-in", async () => {
  for (const path of ["/", "/connect?client_id=x", "/auth/confirm?token_hash=x&type=email"]) for (const [age, kept] of [[DAY + 1000, false], [DAY, false], [DAY - 60_000, true], [-3600_000, false]] as const) {
    localStorage.clear(); pending(age);
    localStorage.setItem("pending-invite", JSON.stringify({ code: "A".repeat(43), until: Date.now() - age + DAY }));
    await load(path);
    assert.equal(waits(), kept, `${path}, ${age / 3600_000} h old`);
    if (age >= 0) assert.equal(waits("pending-invite"), kept, `${path}, a code ${age / 3600_000} h old`);
  }
  for (const junk of ["", "{", "null", "[]", "{}", '{"at":"yesterday"}']) {
    localStorage.setItem("pending-legal-accept", junk); await load();
    assert.equal(waits(), false, `unreadable: ${junk}`);
  }
});

test("a page left open past the day erases them by itself, and so does coming back to it", async () => {
  pending(DAY - 400); await load();
  assert.ok(waits());
  await until("the day is over", () => !waits(), 3000);
  // Asleep in a drawer, its timer never ran: the next look at the page does it.
  pending(0); await load();
  localStorage.setItem("pending-legal-accept", JSON.stringify({ ...JSON.parse(localStorage.getItem("pending-legal-accept")!), at: Date.now() - DAY }));
  await act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as any); });
  assert.equal(waits(), false);
});

test("another account's sign-in leaves a fresh one waiting for its own address, and erases an old one", async () => {
  const u = await signUp();
  await signInAs(u);
  const before_ = await accepts(u);
  for (const [age, kept] of [[1000, true], [DAY + 1000, false]] as const) {
    pending(age, "someone-else@example.com"); await load();
    await until("the app", () => $("tour") || document.querySelector(".shell"));
    assert.equal(waits(), kept);
  }
  assert.equal(await accepts(u), before_);
});

// ------------------------------------------------ the tour, once per account
const onTour = () => until("the introduction", () => ($("tour") ? "tour" : document.body.textContent!.includes("Your first memory") && document.querySelector(".progress") && document.querySelector('form input') ? "memory" : null));
test("the tour, finished or skipped, doesn't come back for that account: not on a reload, not in another browser", async () => {
  for (const how of ["skipped", "finished"]) {
    const u = await signUp(), other = await signUp();
    await signInAs(u); await load();
    assert.equal(await onTour(), "tour");
    await press("Next");
    // Left halfway: it is not done yet.
    await load(); assert.equal(await onTour(), "tour", "left halfway, it is still there");
    if (how === "skipped") await click($("tour-skip")); else for (let i = 0; i < 4; i++) await press("Next");
    await until("the first memory", () => !$("tour"));
    // At once, with nothing else done: the introduction itself isn't finished.
    await load(); assert.equal(await onTour(), "memory", `${how}, then a reload`);
    assert.equal((await web(h, u, "/me")).body.settings.onboarded, false);
    await load("/memories"); assert.equal(await onTour(), "memory", "from another address of the app");
    localStorage.clear(); await signInAs(u); await load(); assert.equal(await onTour(), "memory", "in another browser");
    await auth.signOut({ scope: "local" }); await signInAs(other); await load();
    assert.equal(await onTour(), "tour", "another account in this browser still gets its own");
    // Skipping it changes no other setting: Review stays as it was.
    assert.deepEqual((await web(h, other, "/me")).body.settings, (await web(h, u, "/me")).body.settings);
  }
});

test("a new account's review stays on when the tour is the first thing saved, and the tour never traps anyone offline", async () => {
  const u = await signUp({ review: "default" });
  await signInAs(u); await load(); await onTour();
  broken = ["/api/onboarding"];
  await click($("tour-skip")); await until("on to the first memory anyway", () => !$("tour"));
  broken = [];
  assert.equal((await web(h, u, "/me")).body.tour_done, false, "not saved yet");
  await load(); assert.equal(await onTour(), "memory", "it doesn't come back");
  await until("saved by itself, now that there is a connection", () => localStorage.getItem(`pending-tour-done-${u.id}`) === null);
  assert.equal((await web(h, u, "/me")).body.tour_done, true);
  await load(); assert.equal(await onTour(), "memory");
  assert.equal((await web(h, u, "/me")).body.settings.review_writes, true);
  // The page of another account can't mark this one's.
  const other = await signUp();
  assert.equal((await web(h, other, "/onboarding/tour", { body: { account: u.id } })).status, 409);
  assert.equal((await web(h, other, "/me")).body.tour_done, false);
  assert.equal((await web(h, u, "/export")).body.brain_settings[0].tour_done, true, "the export has it");
});

// ------------------------------------------------ the ways out, without accepting
for (const [what, path, opts] of [
  ["a new account that accepted nothing", "/", { disclaimer: "none", legal: "none" }],
  ["the same, opened by an app's request", "/connect?client_id=x", { disclaimer: "none", legal: "none" }],
  ["an account that only has the beta notice left", "/", { disclaimer: "none", legal: "none", terms: true }],
] as const) test(`${what} can export and delete from the accept screen, and nothing is accepted by it`, async () => {
  const u = await signUp({ disclaimer: opts.disclaimer, legal: opts.legal });
  if ("terms" in opts) await (await import("./harness.js")).acceptTerms(u.id);
  const had = await accepts(u);
  await signInAs(u); await load(path);
  await until("the accept screen", () => $("beta-gate"));
  // Someone who comes back later: the server wants the password first, on this same screen.
  if (what.startsWith("a new")) await act(async () => { await sleep(STALE_MS + 1500); });
  let asked = 0;
  const finish = async (result: string, done: () => unknown) => {
    await until(`${result}, or the password`, () => done() || $("reauth"));
    if ($("reauth")) { asked++; await type($("reauth-password"), u.password!); await click($("reauth-confirm")); }
    await until(result, done);
  };
  let file: Blob | null = null, name = "";
  const make = URL.createObjectURL, tap = window.HTMLAnchorElement.prototype.click;
  URL.createObjectURL = ((b: Blob) => { file = b; return "blob:x"; }) as any;
  window.HTMLAnchorElement.prototype.click = function (this: any) { name = this.download; };
  try {
    await press("Export JSON");
    await finish("the file", () => file);
  } finally { URL.createObjectURL = make; window.HTMLAnchorElement.prototype.click = tap; }
  assert.match(name, /^brain-export-.*\.json$/);
  assert.equal(JSON.parse(await (file as any).text()).format, "selective-memory-brain/v2");
  assert.deepEqual([await accepts(u), await betaAccepts(u)], [had, 0], "exporting accepted nothing");
  assert.ok($("beta-gate"), "and opened nothing");

  localStorage.setItem("pending-legal-accept", JSON.stringify({ email: u.email, terms: TERMS_VERSION, privacy: PRIVACY_VERSION, lang: "en", at: Date.now() }));
  const gone = button("Delete everything")!;
  assert.equal(gone.disabled, true, "not before the phrase");
  await type(document.querySelector('input[aria-label="Type to confirm"], .danger-zone input') as HTMLInputElement, "delete my brain");
  await press("Delete everything");
  await finish("signed out", () => $("beta-signin"));
  if (what.startsWith("a new")) assert.equal(asked, 2, "the password was asked for each, on the accept screen");
  assert.ok((await admin().auth.admin.getUserById(u.id)).error, "the account is gone");
  assert.match($("auth-waiting").textContent, /Your account is deleted/);
  assert.equal(waits(), false, "nothing of it waits in the browser");
});

test("accepting on the screen itself leaves nothing waiting for that address", async () => {
  const u = await signUp({ disclaimer: "none", legal: "none" });
  broken = ["/api/legal/accept"]; pending(0, u.email);
  await signInAs(u); await load(); await until("the accept screen", () => $("beta-gate"));
  assert.ok(waits(), "it couldn't be sent, so it still waits");
  broken = [];
  await click($("accept-terms")); await click($("accept-privacy")); await click($("beta-accept"));
  await onTour();
  assert.equal(waits(), false);
  assert.equal(await accepts(u), 1);
});

test("Accept, pressed once by one account and answered after another signed in on the page, records nothing for that other account", async () => {
  const beta = async (u: User) => (await admin().from("disclaimer_acceptances").select("screen").eq("owner_id", u.id)).data!.map(r => r.screen);
  const terms = async (u: User) => (await admin().from("legal_acceptances").select("screen").eq("owner_id", u.id)).data!.map(r => r.screen);
  const [a, b] = [await signUp({ disclaimer: "none", legal: "none" }), await signUp({ disclaimer: "none", legal: "none" })];
  await signInAs(a); await load(); await until("the accept screen", () => $("accept-terms"));
  let go!: () => void; held = { path: "/api/legal/accept", reached: false, wait: new Promise<void>(r => { go = r; }) }; const first = held;
  await click($("accept-terms")); await click($("accept-privacy")); await click($("beta-accept"));
  await until("the first half saved", () => first.reached);
  await act(async () => { await signInAs(b); }); await until("the second account's empty boxes", () => $("accept-terms") && ticked().every(x => !x));
  sent = []; go(); await act(async () => { await sleep(600); });
  assert.deepEqual([await terms(a), await beta(a), await terms(b), await beta(b)], [["gate"], [], [], []], "only the first account's first half");
  assert.deepEqual(sent.filter(x => / \/api\//.test(x)), [], "and the old press asks for nothing more");
  // Back as the first: only the notice is left to accept, and it counts for that account alone.
  await act(async () => { await signInAs(a); }); await until("only the notice", () => $("beta-gate") && !$("accept-terms")); await click($("beta-accept"));
  await until("the introduction", () => $("tour"));
  assert.deepEqual([await terms(a), await beta(a), await terms(b), await beta(b)], [["gate"], ["main"], [], []]);
});

test("the beta notice's own screen asks for nothing the server refuses", async () => {
  const u = await signUp({ disclaimer: "none" }); await signInAs(u); answers = [];
  // A tour skipped offline waits for it too: it would only be refused now, and goes out once the notice is accepted.
  localStorage.setItem(`pending-tour-done-${u.id}`, "1"); await load();
  await until("the notice", () => $("beta-gate") && !$("accept-terms")); await act(async () => { await sleep(400); });
  assert.deepEqual(answers.filter(a => /^[45]/.test(a)), []);
  await click($("beta-accept")); await until("the tour saved", () => answers.includes("200 POST /api/onboarding/tour")); assert.deepEqual(answers.filter(a => /^[45]/.test(a)), []);
});

test("the accept screen of a new account asks for nothing the server refuses, and the rest is read once it is accepted", async () => {
  for (const path of ["/", "/connect?client_id=x"]) {
    const u = await signUp({ legal: "none", disclaimer: "none" }); await signInAs(u); answers = []; sent = []; await load(path);
    await until("the accept screen", () => $("accept-terms")); await act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as any); await sleep(500); });
    const refused = () => answers.filter(a => /^[45]\d\d /.test(a) && !a.includes("/oauth/client"));   // that made-up app doesn't exist
    assert.deepEqual(refused(), [], path); assert.deepEqual(sent.filter(s => s.includes("/api/profile")), [], path);
    await click($("accept-terms")); await click($("accept-privacy")); await click($("beta-accept"));
    await until("past it", () => !$("accept-terms"));
    // An app's request still has the beta notice's own box to tick, so the name waits there too.
    if (path === "/") await until("the name is read", () => answers.includes("200 GET /api/profile")); else await act(async () => { await sleep(400); });
    assert.deepEqual(refused(), [], `${path}: after it`); assert.equal(sent.some(x => x.includes("/api/profile")), path === "/"); await auth.signOut({ scope: "local" });
  }
});

test("a password sign-in answered after another account signed in on this browser: that account stays, and the late sign-in is closed on the auth server", async () => {
  const [a, b] = [await signUp(), await signUp()], key = auth.storageKey as string;
  const client = () => createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  await load(); await until("the form", () => $("beta-signin"));
  let go!: () => void; const first = held = { path: "/auth/v1/token?grant_type=password", reached: false, wait: new Promise<void>(r => { go = r; }) };
  await type(emailBox(), a.email); await type(document.querySelector('input[type="password"]') as HTMLInputElement, a.password!); await click($("beta-accept"));
  await click(document.querySelector('.auth-card form button[type="submit"]')); await until("the auth server's answer", () => first.reached);
  // Another window signs in as the second account: it writes the shared storage and tells the others.
  const { data } = await client().auth.signInWithPassword({ email: b.email, password: b.password! });
  const theirs = JSON.stringify(data.session); localStorage.setItem(key, theirs);
  const other = new BroadcastChannel(key); await act(async () => { other.postMessage({ event: "SIGNED_IN", session: data.session }); await sleep(60); }); other.close();
  sent = []; answers = []; go(); await until("the note", () => $("other-kept"));
  await until("the late one closed", () => answers.includes("204 POST /auth/v1/logout?scope=local"));
  assert.equal(localStorage.getItem(key), theirs, "the second account's sign-in, untouched");
  assert.equal((await client().auth.getUser(data.session!.access_token)).data.user?.id, b.id, "and still good");
  assert.deepEqual(await betaAccepts(a), 1, "nothing more was recorded for the first");
  assert.equal((await auth.getSession()).data.session.user.id, b.id);
});

test("an app's request: the beta box ticked by one account records nothing, and connects nothing, for the next one on the same page", async () => {
  const a = await signUp(), b = await signUp();
  const reg: any = await (await nodeFetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Synthetic app", redirect_uris: ["https://app.example.com/callback"] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://app.example.com/callback", state: "s", code_challenge: pkceChallenge("v".repeat(43)), code_challenge_method: "S256" });
  const consents = async (u: User) => (await admin().from("disclaimer_acceptances").select("screen, client_id").eq("owner_id", u.id).eq("screen", "mcp_consent")).data;
  const codes = async (u: User) => (await admin().from("oauth_codes").select("client_id").eq("owner_id", u.id)).data!.length;
  const went: string[] = [], assign = window.location.assign;
  window.location.assign = ((to: string) => { went.push(to); }) as any;
  try {
    await signInAs(a); await load(`/connect?${q}`);
    await click(await until("the box", () => $("beta-accept")));
    await act(async () => { await signInAs(b); });
    await until("the second account's page", () => $("signed-in-email")?.textContent === b.email && $("beta-accept"));
    assert.equal($("beta-accept").checked, false);
    await press("Allow read and write"); await act(async () => { await sleep(200); });
    assert.deepEqual([await consents(a), await consents(b), await codes(a), await codes(b), went], [[], [], 0, 0, []]);
    await click($("beta-accept")); await press("Allow read and write");
    await until("going back to the app", () => went.length);
    assert.deepEqual([await consents(a), await consents(b), await codes(a), await codes(b)], [[], [{ screen: "mcp_consent", client_id: reg.client_id }], 0, 1]);
  } finally { window.location.assign = assign; }
});
