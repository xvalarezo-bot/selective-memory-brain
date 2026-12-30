// A password reset link signs the person in only to choose a new password. Every
// window of the browser knows that, however it comes to the sign-in: the one that
// opened the link, a reloaded one, a new one, one that waited or slept. Until the
// password is saved nothing else goes out for that account, and once the reset is
// over, in any way, no window asks for it again.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, mount, unmount, sleep, startApp, stopApp, until, click, button, byTest, whoSent, writesTo, EMAIL, OTHER_EMAIL, OTHER_USER_ID as B, STORAGE_KEY, SUPABASE, USER_ID as A } from "../e2e/fake-app.js";
import { MIN_AGE, PRIVACY_VERSION, TERMS_VERSION } from "../../src/legal-versions.js";

const HASH = "a".repeat(56), MARK = "password-recovery";
const first = () => fakeSession({ sid: "sid-first" }), reset = (n = 7) => fakeSession({ n, sid: sid() }), other = () => fakeSession({ other: true }), plain = () => fakeSession({ n: 9, sid: "sid-plain" });
/** Each link makes a sign-in session of its own. */
let links = 0; const sid = () => `sid-reset-${links}`;
const auth = () => fake.apiModule.supabase.auth;
/** In small steps: the page draws at the end of each. */
const settle = async (ms = 60) => { for (const end = Date.now() + ms; Date.now() < end;) await act(async () => { await sleep(Math.min(20, Math.max(1, end - Date.now()))); }); };
const elsewhere = async (e: string, s: object | null) => { const c = new BroadcastChannel(STORAGE_KEY); await act(async () => { c.postMessage({ event: e, session: s }); await sleep(40); }); c.close(); };
const put = (s: object | null) => { if (s) localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); else localStorage.removeItem(STORAGE_KEY); };
const sidHere = () => { const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"); return s && whoSent(`Bearer ${s.access_token}`)!.session_id; };

/** What the auth server answers to a link, a password or a refresh. */
let answers: { verify: () => Response; password: () => Response; refresh: () => Response };
let inner: typeof fetch, saves = 0, reloads = 0;
const wrapped = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input), what = url.replace(`${SUPABASE}/auth/v1`, "");
  if (what.startsWith("/verify")) return answers.verify();
  if (what.startsWith("/token?grant_type=password")) return answers.password();
  if (what.startsWith("/token?grant_type=refresh_token")) return answers.refresh();
  if (what.startsWith("/user") && init.method === "PUT") saves++;
  return inner(input, init);
}) as typeof fetch;
/** An account that has done nothing yet, and one that uses the app. */
const ACCOUNTS: Record<string, object> = { "an account that uses the app": {}, "an account that hasn't finished the introduction": { settings: { paused: false, onboarded: false, review_writes: false }, tour_done: false } };
let mine: object = {}, theirs: object = {}, refuses = false, failing = false;
before(async () => {
  await startApp({ url: "https://brain.example.test/", openaiConsentVersion: "test", before: () => { Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => wrapped, set: f => { if (f !== wrapped) inner = f; } }); } });
  Object.assign(fake.apiModule.switchSettings, { waitMs: 200, everyMs: 20, laterMs: 40, newsMs: 60 });
  window.location.reload = (() => { reloads++; }) as any;
});
after(async () => { const real = inner; Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: real }); await stopApp(); });
fake.api = (path, init) => {
  const who = whoSent(new Headers(init.headers).get("Authorization"))?.sub; if (refuses) return json({ error: "ended" }, 401);
  if (failing && path.startsWith("/openai-consent")) return json({ error: "x" }, 500);
  return path === "/me" ? json(fakeMe(who === A ? { id: A, email: EMAIL, ...mine } : { id: who, email: OTHER_EMAIL, ...theirs }))
    : path === "/profile" ? json({ username: who === A ? "pat_example" : "sam_example", previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: false })
    : init.method !== "GET" ? json({}) : undefined;
};

async function open(path: string, session: object | null = null) {
  answers = { verify: () => json(reset()), password: () => json(plain()), refresh: () => json(reset(8)) };
  await settle(); await unmount(); localStorage.clear(); sessionStorage.clear(); if (session) put(session);
  window.history.replaceState(null, "", path); await mount(); await settle();
}
const asks = () => !!byTest("recover-page"), waits = () => !!byTest("catching-up");
/** The app or its introduction, for this account. */
const inside = () => !!document.querySelector(".shell") || /Save one thing|Welcome|tour/i.test(document.body.textContent!) || !!byTest("tour");
/** A reset link opened and tapped in this window. */
async function resetsHere(over: object | null = null) {
  links++;
  await open(`/auth/confirm?token_hash=${HASH}&type=recovery`, over); await click(byTest("confirm-button")); await until("the new password's screen", asks); await settle();
}
/** The page is loaded again: `tab` is this window with what it kept for itself, or another one. */
async function loads(tab: "this window" | "another window") { await unmount(); if (tab === "another window") sessionStorage.clear(); window.history.replaceState(null, "", "/"); await mount(); await settle(120); }
async function type(el: Element, value: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value); el.dispatchEvent(new window.Event("input", { bubbles: true }) as any); });
}
async function savesPassword() { for (const el of document.querySelectorAll('[data-testid="recover-page"] input')) await type(el, "a-new-password-1"); await click(document.querySelector('[data-testid="recover-page"] button[type="submit"]')); await until("saved", () => byTest("recover-saved")); }
/** What this browser still has to send for the account, once it may. */
const owes = () => {
  localStorage.setItem(`pending-tour-done-${A}`, "1"); localStorage.setItem("pending-legal-accept", JSON.stringify({ email: EMAIL, terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE, lang: "en", at: Date.now() }));
  sessionStorage.setItem("pending-disclaimer-accept", JSON.stringify({ version: "test", lang: "en", email: EMAIL }));
};
/** What another window that opened a reset link leaves in this browser. */
async function leftByReset(): Promise<[string, string][]> { await resetsHere(); return Object.entries({ ...localStorage }) as [string, string][]; }
const land = (left: [string, string][]) => { for (const [k, v] of left) localStorage.setItem(k, v); };
/** All that went out as the account, but what the new password's own screen reads. */
const sent = () => fake.calls.filter(c => c.path !== "/tokens").map(c => `${c.method} ${c.path} as ${whoSent(c.auth)?.sub === A ? "it" : whoSent(c.auth)?.sub === B ? "another" : "nobody"}`);

// ------------------------------------------------ every way a window comes to the sign-in
const COMES: Record<string, (left: [string, string][]) => Promise<void>> = {
  "the window that opened the link, reloaded": async () => { await resetsHere(); owes(); fake.calls = []; await loads("this window"); },
  "another window, reloaded or new": async left => { await open("/"); land(left); owes(); fake.calls = []; await loads("another window"); },
  "a window that waits, reloaded by its own button": async left => {
    await open("/todos", other()); await elsewhere("PASSWORD_RECOVERY", reset(10)); await settle(320); assert.ok(waits());
    const n = reloads; await click(button("Reload the page")); assert.equal(reloads, n + 1); land(left); owes(); fake.calls = []; await loads("this window");
  },
  "a window that waits, reloaded by the browser": async left => { await open("/todos", other()); await elsewhere("PASSWORD_RECOVERY", reset(10)); await settle(320); land(left); owes(); fake.calls = []; await loads("another window"); },
  "a window that waits, and then can read it": async left => { await open("/todos", other()); await elsewhere("PASSWORD_RECOVERY", reset(10)); await settle(320); owes(); fake.calls = []; land(left); await settle(150); },
  "a window that hears of a sign-in, and not of which kind": async left => { await open("/todos", other()); owes(); fake.calls = []; land(left); await elsewhere("SIGNED_IN", reset(10)); await settle(150); },
  "a window that only hears when it was written": async left => {
    await open("/todos", other()); owes(); fake.calls = []; land(left);
    const c = new BroadcastChannel(`${STORAGE_KEY}-order`); await act(async () => { c.postMessage({ key: `${A}:${sid()}`, at: Date.now() }); await sleep(5); }); c.close(); await settle(200);
  },
  "a window that finds it by a request": async left => { await open("/todos", other()); land(left); owes(); fake.calls = []; await act(async () => { fake.apiModule.followIfChanged(new fake.apiModule.ApiError("x", 0, "changed")); await sleep(5); }); await settle(150); },
  "the same account's app in another window": async left => { await open("/todos", first()); owes(); fake.calls = []; land(left); await elsewhere("PASSWORD_RECOVERY", reset(10)); await settle(150); },
  "after its token was refreshed": async left => { await open("/"); land(left); put(reset(8)); owes(); fake.calls = []; await loads("another window"); await elsewhere("TOKEN_REFRESHED", reset(9)); await settle(); },
};
for (const [who, me] of Object.entries(ACCOUNTS)) for (const [how, come] of Object.entries(COMES))
  test(`${how}, ${who}: it asks for the new password, sends nothing else, and goes on once it is saved`, async () => {
    mine = me; const left = await leftByReset(); await come(left); await settle(300);   // past the time after which ticks go out
    assert.ok(asks(), document.body.textContent!.slice(0, 200)); assert.equal(inside(), false); assert.equal(waits(), false);
    assert.deepEqual(sent(), []); assert.ok(localStorage.getItem(`pending-tour-done-${A}`), "what waits is still there");
    await savesPassword(); assert.equal(localStorage.getItem(MARK), null); assert.ok(asks(), "the message stays until it is read");
    await click(button("Continue to the app") ?? document.querySelector('[data-testid="recover-page"] .actions button')); await until("the app", inside); assert.equal(asks(), false);
    // What waited goes out now, for this account.
    await until("what was ticked", () => sent().includes("POST /legal/accept as it")); await until("the tour", () => sent().includes("POST /onboarding/tour as it")); assert.deepEqual(sent().filter(s => !s.endsWith("as it")), []);
    for (const tab of ["this window", "another window"] as const) { await loads(tab); assert.equal(asks(), false, `${tab}, loaded again`); assert.equal(inside(), true); }
  });

// ------------------------------------------------ no window stays on that screen once the reset is over
/** The password form of the sign-in page, for the first account. */
async function signsIn() {
  await until("the form", () => document.querySelector(".auth-card form")); await click([...document.querySelectorAll('[role="tab"]')].find(b => b.textContent === "Sign in"));
  await type(document.querySelector('input[type="email"]')!, EMAIL); await type(document.querySelector('input[type="password"]')!, "a-long-password-1");
  for (const box of document.querySelectorAll('.auth-card input[type="checkbox"]')) await click(box);
  await click(document.querySelector('.auth-card form button[type="submit"]')); await settle(120);
}
const says = (m: object) => act(async () => { const c = new BroadcastChannel(MARK); c.postMessage(m); await sleep(20); c.close(); });
/** The other window's change of the mark, as the browser tells this one. */
const unmarked = async () => { const oldValue = localStorage.getItem(MARK); localStorage.removeItem(MARK); await act(async () => { window.dispatchEvent(new window.StorageEvent("storage", { key: MARK, oldValue, newValue: null }) as any); await sleep(5); }); };
/** What ends it, and who is here after it: the account in the app, another account, or nobody. */
const ENDS: Record<string, { run: () => Promise<void>; now: "it" | "another" | "nobody" }> = {
  "saved in another window": { now: "it", run: async () => { await says({ type: "recovery-done", userId: A, key: `${A}:${sid()}` }); await unmarked(); } },
  "saved in another window, and only its message comes": { now: "it", run: () => says({ type: "recovery-done", userId: A, key: `${A}:${sid()}` }) },
  "saved in another window, and only the storage says so": { now: "it", run: unmarked },
  "saved in a window that has an app from before this": { now: "it", run: () => says({ type: "recovery-done", userId: A }) },
  "cancelled": { now: "nobody", run: async () => { await click([...document.querySelectorAll('[data-testid="recover-page"] button')].at(-1)); } },
  "signed out in another window": { now: "nobody", run: async () => { put(null); await elsewhere("SIGNED_OUT", null); } },
  "the sign-in has ended on the server": { now: "nobody", run: async () => { answers.refresh = () => json({ code: 400, error_code: "refresh_token_not_found", msg: "gone" }, 400); refuses = true; try { await act(async () => { await fake.apiModule.api("/tokens").catch(() => {}); }); } finally { refuses = false; } } },
  "another account signs in in another window": { now: "another", run: async () => { put(other()); await elsewhere("SIGNED_IN", other()); } },
  "the same account signs in with a password in another window": { now: "it", run: async () => { put(plain()); await elsewhere("SIGNED_IN", plain()); } },
  "the same account signs in with a password, and no news comes": { now: "it", run: async () => { put(plain()); await act(async () => { fake.apiModule.followIfChanged(new fake.apiModule.ApiError("x", 0, "changed")); await sleep(5); }); } },
};
for (const [who, me] of Object.entries(ACCOUNTS)) for (const [how, end] of Object.entries(ENDS))
  test(`${how}, ${who}: no window asks any more, nor when it signs in again`, async () => {
    mine = me; await resetsHere(); await end.run(); await settle(200);
    const right = (when: string) => { assert.equal(asks(), false, when); assert.equal(waits(), false, when); assert.equal(end.now === "nobody" ? !!document.querySelector(".auth-card") : inside(), true, `${when}: ${document.body.textContent!.slice(0, 120)}`); };
    right("at once"); if (end.now === "nobody" && how !== "signed out in another window") assert.equal(localStorage.getItem(MARK), null, "nothing of it stays in the browser");
    // Late news of the link starts nothing again.
    if (end.now === "it" && sidHere() === sid()) { await elsewhere("PASSWORD_RECOVERY", reset()); await settle(150); right("the link's news, heard late"); assert.equal(localStorage.getItem(MARK), null); }
    for (const tab of ["this window", "another window"] as const) { await loads(tab); right(`${tab}, loaded again`); }
    await act(async () => { await auth().signOut({ scope: "local" }); }); await settle(); await signsIn(); await until("the app", inside); assert.equal(asks(), false, "signed in with the password"); assert.equal(sidHere(), "sid-plain");
    await loads("another window"); assert.equal(asks(), false);
  });

test("the second link's reset is not ended by late news of the first one's", async () => {
  mine = {}; await resetsHere(); const one = sid(); await savesPassword(); await resetsHere(); assert.notEqual(sid(), one);
  await says({ type: "recovery-done", userId: A, key: `${A}:${one}` }); await settle(); assert.ok(asks()); assert.equal(localStorage.getItem(MARK), `${A}:${sid()}`);
  await says({ type: "recovery-done", userId: B, key: `${B}:x` }); await says({ type: "recovery-done", userId: B }); for (const m of [null, "x", { type: "recovery-done" }, { type: "x", userId: A }]) await says(m as any);
  await settle(); assert.ok(asks()); await loads("another window"); assert.ok(asks());
});

test("a link that doesn't work, or whose answer comes after another account signed in, asks nobody for a new password", async () => {
  mine = {}; await open(`/auth/confirm?token_hash=${HASH}&type=recovery`); answers.verify = () => json({ code: 403, error_code: "otp_expired", msg: "expired" }, 403);
  await click(byTest("confirm-button")); await until("said", () => byTest("confirm-problem")); assert.equal(localStorage.getItem(MARK), null); await loads("this window"); assert.equal(asks(), false);
  links++; await open(`/auth/confirm?token_hash=${HASH}&type=recovery`); answers.verify = () => { put(other()); return json(reset()); };
  await click(byTest("confirm-button")); await settle(200); assert.equal(asks(), false); assert.equal(localStorage.getItem(MARK), null); assert.match(document.body.textContent!, /sam_example/);
});

test("a window whose app is from before this leaves no mark: what it says of the link is enough, and is kept for the next", async () => {
  mine = {}; links++; await open("/todos", other()); fake.calls = []; put(reset()); await elsewhere("PASSWORD_RECOVERY", reset()); await settle(150);
  assert.ok(asks()); assert.deepEqual(sent(), []); assert.equal(localStorage.getItem(MARK), `${A}:${sid()}`); await loads("another window"); assert.ok(asks());
});

test("coming back to a window that asks for the new password reads and sends nothing", async () => {
  // An answer about OpenAI whose reply was lost: it goes out again when the person is back.
  mine = { openai: { state: "agreed", version: "test", allowed: true, ask: false, clearing: false, rev: 1, open: false } }; const left = await leftByReset();
  await unmount(); localStorage.clear(); sessionStorage.setItem("openai-answers", JSON.stringify({ [A]: { unsettled: { stop: { source: "settings", lang: "en" } } } }));
  failing = true; put(first()); window.history.replaceState(null, "", "/todos"); await mount(); await settle(150);
  try {
    const back = async () => { await act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as any); }); await settle(150); };
    fake.calls = []; await back(); assert.ok(sent().some(c => /openai-consent/.test(c)) && sent().includes("GET /me as it"), "before the link, both go out");
    land(left); await elsewhere("PASSWORD_RECOVERY", reset()); await settle(150); assert.ok(asks()); fake.calls = []; await back(); assert.deepEqual(sent(), []);
  } finally { failing = false; }
});

test("a new token for the sign-in itself ends nothing", async () => {
  mine = {}; await resetsHere(); await act(async () => { await auth().refreshSession(); }); await settle(); assert.equal(whoSent(`Bearer ${JSON.parse(localStorage.getItem(STORAGE_KEY)!).access_token}`)!.n, 8, "it has the new token");
  assert.ok(asks()); await loads("another window"); assert.ok(asks()); assert.equal(localStorage.getItem(MARK), `${A}:${sid()}`);
});

test("a reset's link leaves its mark before its sign-in, and a confirmation link leaves none", async () => {
  mine = {}; links++; const real = localStorage, order = writesTo(MARK);
  try { await resetsHere(); assert.equal(order[0], `${MARK}, with ${STORAGE_KEY} absent`, "for a reset's link the mark is there first"); } finally { Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: real }); }
  links++; await open(`/auth/confirm?token_hash=${HASH}&type=email`); await click(byTest("confirm-button")); await until("the app", inside); assert.equal(asks(), false); assert.equal(localStorage.getItem(MARK), null);
});

test("the mark is there before the sign-in is, and goes only after it: no window reads the sign-in without it", async () => {
  const { guardSignIns } = await import("../../web/src/late-signin.ts" as string), log: string[] = [];
  const g = guardSignIns(() => {}, () => {}, (s: any, before: any) => { log.push(`written ${s?.user.id ?? "nobody"} over ${before?.user.id ?? "nobody"}, stored ${JSON.parse(localStorage.getItem("k2") ?? "null")?.user.id ?? "nobody"}`); }, () => { log.push(`reset, stored ${localStorage.getItem("k2")}`); });
  g.keepsUnder("k2"); await g.watch(`${SUPABASE}/auth/v1/verify`, null, async () => json(reset()), true);
  g.storage.setItem("k2", JSON.stringify(reset())); g.storage.setItem("k2", JSON.stringify(reset())); g.storage.setItem("k2-code-verifier", "x"); g.storage.removeItem("k2-code-verifier"); g.storage.removeItem("k2");
  assert.deepEqual(log, ["reset, stored null", `written ${A} over nobody, stored ${A}`, `written ${A} over ${A}, stored ${A}`, `written nobody over ${A}, stored nobody`]);
});

test("a tab that was choosing a new password when the app was updated goes on, and an old mark of anyone else's goes", async () => {
  mine = {}; await open("/", first()); assert.equal(asks(), false);
  await unmount(); sessionStorage.setItem(MARK, A); await mount(); await settle(); assert.ok(asks()); assert.equal(sessionStorage.getItem(MARK), null);
  await loads("another window"); assert.ok(asks()); await savesPassword(); await loads("this window"); assert.equal(asks(), false);
  for (const old of [B, "1", ""]) { await open("/", plain()); await unmount(); sessionStorage.setItem(MARK, old); await mount(); await settle(); assert.equal(asks(), false); assert.equal(sessionStorage.getItem(MARK), null); assert.equal(localStorage.getItem(MARK), null); }
});

// ------------------------------------------------ every screen against every change of the sign-in in another window
// One row for each screen that this window can be on, one column for each thing that another window does. What must be
// on the page after it is written down first; the same must be there when the page is loaded again and in a new window.
type Screen = "waiting" | "form" | "app" | "introduction" | "accept" | "reset" | "other's app" | "other's introduction" | "other's reset";
const NEW = { settings: { paused: false, onboarded: false, review_writes: false }, tour_done: true }, DUE = { disclaimer: { version: "test", accepted: false, accepted_at: null } };
const screen = (): string => {
  if (waits()) return "waiting"; if (document.querySelector(".auth-card")) return "form"; if (byTest("beta-gate")) return "accept";
  const o = /sam[_.]example/.test(document.body.textContent!) ? "other's " : ""; if (asks()) return `${o}reset`;
  if (document.querySelector(".shell")) return `${o}app`; return window.location.pathname === "/welcome" ? `${o}introduction` : `nothing known: ${document.body.textContent!.slice(0, 80)}`;
};
const keyOf = (s: any) => `${s.user.id}:${whoSent(`Bearer ${s.access_token}`)!.session_id}`;
/** What another window that stores this sign-in, or removes it, leaves behind: in the order in which the app writes (late-signin.ts). */
const writes = (s: any, isReset = false) => {
  const was = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"), marked = localStorage.getItem(MARK);
  if (isReset) localStorage.setItem(MARK, keyOf(s)); put(s);
  if (was && marked === keyOf(was) && (!s || keyOf(s) !== marked) && localStorage.getItem(MARK) === marked) localStorage.removeItem(MARK);
};
/** The screens, and how this window comes to them. `me`: what the server says of the first account. */
const SCREENS: Record<string, { me: object; opens: () => Promise<void>; on: string }> = {
  "the sign-in form": { me: {}, on: "form", opens: () => open("/") },
  "the app": { me: {}, on: "app", opens: () => open("/todos", first()) },
  "the introduction": { me: NEW, on: "introduction", opens: () => open("/", first()) },
  "the accept screen": { me: DUE, on: "accept", opens: () => open("/", first()) },
  // It heard that the first account signed in again, and can't read it.
  "the waiting message": { me: {}, on: "waiting", opens: async () => { await open("/todos", first()); await elsewhere("SIGNED_IN", fakeSession({ n: 20, sid: "sid-unread" })); await settle(260); } },
  "the new password's screen": { me: {}, on: "reset", opens: () => resetsHere() },
};
const EVENTS: Record<string, { event: string; s: () => object | null; reset?: true; theirs?: object }> = {
  "another account signs in": { event: "SIGNED_IN", s: other },
  "the same account signs in again": { event: "SIGNED_IN", s: plain },
  "a sign-out": { event: "SIGNED_OUT", s: () => null },
  "the account's reset link": { event: "PASSWORD_RECOVERY", s: () => fakeSession({ n: 30, sid: `sid-link-${links}` }), reset: true },
  "another account's reset link": { event: "PASSWORD_RECOVERY", s: () => fakeSession({ other: true, n: 31, sid: `sid-other-link-${links}` }), reset: true },
  "another account's confirmation link": { event: "SIGNED_IN", s: () => fakeSession({ other: true, n: 32, sid: "sid-confirmed" }), theirs: NEW },
  // The sign-in that is here gets its new token. With nobody signed in there is none to get.
  "a new token": { event: "TOKEN_REFRESHED", s: () => { const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"); return s && fakeSession({ n: 40, sid: sidHere() }); } },
};
// Only one can't be told at once: the sign-in that is waited for never comes, and the one that is stored gets a new token.
// The page says that it waits; loaded again it goes by what is stored, which is the app.
const WANT: Record<string, Screen[]> = {
  //                              another account  the same one    a sign-out  its reset  another's reset   another's confirmation   a new token
  "the sign-in form":          ["other's app",   "app",          "form",     "reset",   "other's reset",  "other's introduction",  "form"],
  "the app":                   ["other's app",   "app",          "form",     "reset",   "other's reset",  "other's introduction",  "app"],
  "the introduction":          ["other's app",   "introduction", "form",     "reset",   "other's reset",  "other's introduction",  "introduction"],
  "the accept screen":         ["other's app",   "accept",       "form",     "reset",   "other's reset",  "other's introduction",  "accept"],
  "the waiting message":       ["other's app",   "app",          "form",     "reset",   "other's reset",  "other's introduction",  "waiting"],
  "the new password's screen": ["other's app",   "app",          "form",     "reset",   "other's reset",  "other's introduction",  "reset"],
};
/** What each screen may send, all as the account and the sign-in that are here. Nothing that writes: nobody pressed anything. */
const MAY: Record<string, RegExp> = { form: /^$/, waiting: /^$/, app: /^GET /, introduction: /^GET /, accept: /^GET \/me$/, reset: /^GET \/tokens$/ };
const HEARD: Record<string, (event: string, s: object | null, isReset: boolean) => Promise<void>> = {
  "heard before it can be read": async (e, s, r) => { await elsewhere(e, s); await settle(40); writes(s, r); },
  "heard once it can be read": async (e, s, r) => { writes(s, r); await elsewhere(e, s); },
  "heard late, after the page says that it waits": async (e, s, r) => { await elsewhere(e, s); await settle(260); writes(s, r); },
};
for (const [where, on] of Object.entries(SCREENS)) for (const [i, [what, ev]] of Object.entries(EVENTS).entries())
  test(`${what} in another window, on ${where}: ${WANT[where][i]}`, async () => {
    const wrong: string[] = [];
    for (const [how, comes] of Object.entries(HEARD)) for (const then of ["nothing more", "loaded again", "a new window"]) {
      const at = `${how}, ${then}`; links++; mine = on.me; theirs = ev.theirs ?? {}; await on.opens(); if (screen() !== on.on) { wrong.push(`${at}: starts on ${screen()}`); continue; }
      const want = WANT[where][i] === "waiting" && then !== "nothing more" ? "app" : WANT[where][i], now = want === "form" ? null : want.startsWith("other's") ? B : A, s = ev.s();
      // Something of the account that isn't here afterwards waits in this browser: it is never sent for the one that is.
      const gone = now === A ? OTHER_EMAIL : EMAIL; localStorage.setItem("pending-legal-accept", JSON.stringify({ email: gone, terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE, lang: "en", at: Date.now() })); localStorage.setItem(`pending-tour-done-${now === A ? B : A}`, "1"); sessionStorage.setItem("pending-disclaimer-accept", JSON.stringify({ version: "test", lang: "en", email: gone }));
      if (what === "a new token" && !s) { await elsewhere("TOKEN_REFRESHED", fakeSession({ n: 40, sid: "sid-long-gone" })); await settle(20); } else { if (what === "a new token") put(s); fake.calls = []; await comes(ev.event, s, !!ev.reset); }
      const from = fake.calls.length; await settle(how.startsWith("heard late") ? 130 : 110);
      if (then !== "nothing more") await loads(then === "loaded again" ? "this window" : "another window");
      await settle(240);   // past the time after which ticks go out
      if (screen() !== want) wrong.push(`${at}: ${screen()}`);
      if (what === "a new token" && !s) continue;
      const key = s && keyOf(s), may = MAY[want.replace("other's ", "")];
      for (const c of fake.calls.slice(from)) { const w = whoSent(c.auth); if (!w || `${w.sub}:${w.session_id}` !== key || !may.test(`${c.method} ${c.path}`)) wrong.push(`${at}: ${c.method} ${c.path} as ${w ? `${w.sub === A ? "it" : "another"}:${w.session_id}` : "nobody"}`); }
      if (localStorage.getItem(MARK) !== (want.endsWith("reset") ? key : null)) wrong.push(`${at}: marked ${localStorage.getItem(MARK)}`);
    }
    assert.deepEqual(wrong, []);
  });
