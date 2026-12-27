// A sign-in is pressed (or its email link opened), and before the auth server's
// answer arrives another account signs in to this browser. The late answer must
// not take that account's place: not in storage, not on the page, and nothing is
// sent as either account because of it. Every way a sign-in gets stored is here.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, mount, unmount, sleep, startApp, stopApp, until, click, byTest, whoSent, EMAIL, OTHER_EMAIL, OTHER_USER_ID as B, STORAGE_KEY, SUPABASE, USER_ID as A } from "../e2e/fake-app.js";
import { STRINGS } from "../../web/src/i18n.js";

/** The sign-in that answers late, as A, in a session of its own. */
const late = () => fakeSession({ n: 7, sid: "sid-late" }), first = () => fakeSession({ sid: "sid-first" }), second = () => fakeSession({ other: true }), third = () => fakeSession({ n: 3, sid: "sid-elsewhere" });
const HASH = "a".repeat(56), VERIFIER = `${STORAGE_KEY}-code-verifier`;
type Held = { is: RegExp; hit: boolean; go: () => void; wait: Promise<void> };
/** The link the page was opened from. */
let link: Held;
let held: Held | null = null;
const hold = (is: RegExp) => { let go!: () => void; const wait = new Promise<void>(r => { go = r; }); held = { is, hit: false, go, wait }; };
const auth = () => fake.apiModule.supabase.auth;
const kept = () => { const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"); return s && [s.user.id, whoSent(`Bearer ${s.access_token}`)!.session_id]; };
const settle = (ms = 60) => act(async () => { await sleep(ms); });
const elsewhere = async (e: string, s: object | null) => { const c = new BroadcastChannel(STORAGE_KEY); await act(async () => { c.postMessage({ event: e, session: s }); await sleep(40); }); c.close(); };
const comes = async (s: object, heard = true) => { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); if (heard) await elsewhere("SIGNED_IN", s); };
const leaves = async () => { localStorage.removeItem(STORAGE_KEY); await elsewhere("SIGNED_OUT", null); };

let failing = false;
let inner: typeof fetch;
const wrapped = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input), what = url.replace(`${SUPABASE}/auth/v1`, "");
  let answer: Response | null = null;
  if (/^\/(?:token|signup|verify)/.test(what)) { answer = failing ? json({ code: 403, error_code: "otp_expired", msg: "expired" }, 403) : json(late()); if (held && !held.hit && held.is.test(what)) { const h = held; h.hit = true; await h.wait; } return answer; }
  return inner(input, init);
}) as typeof fetch;

before(async () => {
  // The first page of this file is a sign-in link asked for in this browser: it is exchanged as the app starts, once per page load.
  hold(/grant_type=pkce/); link = held!;
  const opening = startApp({ url: "https://brain.example.test/?code=00000000-0000-4000-8000-0000000000cc", before: () => {
    localStorage.setItem(VERIFIER, JSON.stringify(`${"v".repeat(56)}/recovery`));
    Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => wrapped, set: f => { if (f !== wrapped) inner = f; } });
  } });
  await opening;
});
after(async () => { const real = inner; Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: real }); await stopApp(); });
fake.api = (path, init) => {
  const who = whoSent(new Headers(init.headers).get("Authorization"))?.sub;
  return path === "/me" ? json(fakeMe({ id: who, email: who === A ? EMAIL : OTHER_EMAIL }))
    : path === "/profile" ? json({ username: who === A ? "pat_example" : "sam_example", previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: false }) : undefined;
};

async function type(el: Element, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
  });
}
async function form(tab: string) {
  await until("the form", () => document.querySelector(".auth-card form"));
  await click([...document.querySelectorAll('[role="tab"]')].find(b => b.textContent === tab));
  await type(document.querySelector('input[type="email"]')!, EMAIL); await type(document.querySelector('input[type="password"]')!, "a-long-password-1");
  for (const box of document.querySelectorAll('.auth-card input[type="checkbox"]')) await click(box);
  await click(document.querySelector('.auth-card form button[type="submit"]'));
}
async function open(path: string, session: object | null = null) {
  link.go(); await settle(); await unmount(); localStorage.clear(); sessionStorage.clear(); if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  const { tellKept } = await import("../../web/src/late-signin.ts" as string); tellKept(false);
  window.history.replaceState(null, "", path); await mount(); await settle();
}
interface Way { first: RegExp; start: () => Promise<unknown>; refresh?: true; already?: true }
const WAYS: Record<string, Way> = {
  "password": { first: /grant_type=password/, start: async () => { await open("/"); await form("Sign in"); } },
  "new account": { first: /^\/signup/, start: async () => { await open("/"); await form("Create account"); } },
  "confirmation link": { first: /^\/verify/, start: async () => { await open(`/auth/confirm?token_hash=${HASH}&type=email`); await click(byTest("confirm-button")); } },
  "reset link": { first: /^\/verify/, start: async () => { await open(`/auth/confirm?token_hash=${HASH}&type=recovery`); await click(byTest("confirm-button")); } },
  // The sign-in in place asks for a new token of its own: that one is A's from the start.
  "refreshed token": { first: /grant_type=refresh_token/, refresh: true, already: true, start: async () => { await open("/todos", fakeSession({ sid: "sid-late" })); void auth().refreshSession(); } },
};
/** Who comes before the answer does, and who is there after it. */
const COMES: Record<string, { change: () => Promise<void>; now: unknown[] | null; email: string | null }> = {
  "another window signs in": { change: () => comes(second()), now: [B, "sid-other"], email: OTHER_EMAIL },
  "another window signs in, and this page hasn't heard": { change: () => comes(second(), false), now: [B, "sid-other"], email: OTHER_EMAIL },
  "another window signs in, then signs out": { change: async () => { await comes(second()); await leaves(); }, now: null, email: null },
};
/** Who the page shows: the account's name on it, or the sign-in form. */
const shows = () => /sam[_.]example/.test(document.body.textContent!) ? OTHER_EMAIL : /pat[_.]example/.test(document.body.textContent!) ? EMAIL : document.querySelector(".auth-card") ? null : "nothing known";
const W = STRINGS.en.auth, note = () => byTest("other-kept")?.querySelector("p")!.textContent ?? null;
const ended = () => fake.logoutCalls.map(c => [whoSent(c.auth)!.session_id, c.scope]);

test("a reset link's code answered after another account signed in: that account stays, and is not asked for a new password", async () => {
  await until("the exchange", () => link.hit); await comes(second(), false); fake.calls = []; fake.logoutCalls = [];
  link.go(); await until("the other account's app", () => shows() === OTHER_EMAIL); await settle();
  assert.deepEqual(kept(), [B, "sid-other"]); assert.deepEqual(ended(), [["sid-late", "local"]], "the unused sign-in is closed");
  assert.ok(byTest("other-kept"), "said"); assert.equal(sessionStorage.getItem("password-recovery"), null); assert.doesNotMatch(document.body.textContent!, /sign-in link didn't work/, "the link did work");
  assert.deepEqual(fake.calls.filter(c => whoSent(c.auth)?.sub !== B), []);
});

for (const [what, w] of Object.entries(WAYS)) for (const [how, c] of Object.entries(COMES))
  test(`${what}: ${how} before the answer, and the late one changes nothing`, async () => {
    hold(w.first); const mine = held!; await w.start(); await until("the request", () => mine.hit);
    await c.change(); await settle(); fake.calls = []; fake.logoutCalls = [];
    mine.go(); await settle(120);
    assert.deepEqual(kept(), c.now, "the sign-in in this browser");
    // A page that hasn't heard of the other account still shows its own, and sends nothing for either (account-switch.test.ts).
    assert.equal(shows(), w.refresh && /hasn't heard/.test(how) ? EMAIL : c.email, "the page");
    assert.deepEqual(ended(), w.refresh ? [] : [["sid-late", "local"]], "only the late sign-in is closed");
    assert.equal(note(), w.refresh ? null : c.now ? W.otherKept : W.otherLeft, "said, when somebody pressed for it, and true of who is here now");
    assert.deepEqual(fake.calls.filter(x => whoSent(x.auth)?.sub !== B), [], "nothing is sent for the late one");
    assert.equal(sessionStorage.getItem("password-recovery"), null);
  });

for (const [what, w] of Object.entries(WAYS))
  test(`${what}: with nobody else, or the same account from another window, it signs in`, async () => {
    for (const change of [async () => {}, () => comes(third())]) {
      hold(w.first); const mine = held!; await w.start(); await until("the request", () => mine.hit);
      if (!w.already) await change(); await settle(); fake.logoutCalls = [];
      mine.go(); await until("the sign-in", () => kept()?.[1] === "sid-late"); await settle();
      assert.deepEqual(kept(), [A, "sid-late"]); assert.equal(shows(), EMAIL); assert.equal(byTest("other-kept"), null); assert.deepEqual(ended(), []);
      assert.equal(sessionStorage.getItem("password-recovery"), what === "reset link" ? A : null, "only a reset link asks for a new password");
    }
  });

test("a confirmation link opened over an account that is signed in still switches to its own", async () => {
  hold(/^\/verify/); const mine = held!; await open(`/auth/confirm?token_hash=${HASH}&type=email`, second());
  await click(byTest("confirm-button")); await until("the request", () => mine.hit); mine.go();
  await until("the switch", () => kept()?.[0] === A); await settle(); assert.equal(shows(), EMAIL); assert.equal(byTest("other-kept"), null);
});

test("pressed on a form that hasn't heard that another account signed in already: that account stays, and is shown", async () => {
  await open("/"); hold(/grant_type=password/); const mine = held!; await comes(second(), false);
  await form("Sign in"); await until("the request", () => mine.hit); mine.go(); await settle(120);
  assert.deepEqual(kept(), [B, "sid-other"]); assert.equal(shows(), OTHER_EMAIL); assert.ok(byTest("other-kept"));
});

test("news of a sign-in that another account has replaced since shows the one that is here", async () => {
  held = null; await open("/"); await form("Sign in"); await until("the sign-in", () => kept()?.[1] === "sid-late"); await settle();
  const old = JSON.parse(localStorage.getItem(STORAGE_KEY)!); await comes(second());
  await act(async () => { await auth()._notifyAllSubscribers("SIGNED_IN", old, false); }); await settle(); assert.equal(shows(), OTHER_EMAIL);
});

test("a sign-in the client writes twice never takes the place of an account that came back in between", async () => {
  const { guardSignIns } = await import("../../web/src/late-signin.ts" as string), refused: string[] = [];
  localStorage.clear(); const g = guardSignIns((l: { token: string }) => refused.push(l.token)); g.keepsUnder("k");
  const put = (s: object) => g.storage.setItem("k", JSON.stringify(s)), at = () => JSON.parse(localStorage.getItem("k")!).user.id;
  put(second()); await g.watch(`${SUPABASE}/auth/v1/verify`, B, async () => json(late())); put(late()); assert.equal(at(), A, "opened over another account: it switches"); put(late());
  put(second()); assert.throws(() => put(late()), /first/); assert.equal(at(), B); assert.deepEqual(refused, [late().access_token]);
});

// ------------------------------------------------ the news comes before the storage
// In Firefox a window can hear of a sign-in before it can read it: its storage still says what was there before.
/** What the other window did, and what this browser holds once it can be read. */
const NEWS: Record<string, { event: string; s: () => object | null; email: string | null }> = {
  "a plain sign-in": { event: "SIGNED_IN", s: second, email: OTHER_EMAIL },
  "a confirmation link": { event: "SIGNED_IN", s: () => fakeSession({ other: true, n: 4, sid: "sid-link" }), email: OTHER_EMAIL },
  "a reset link": { event: "PASSWORD_RECOVERY", s: second, email: OTHER_EMAIL },
  "a sign-out": { event: "SIGNED_OUT", s: () => null, email: null },
};
const PAGES: Record<string, { at: string; s: () => object | null }> = {
  "the sign-in form": { at: "/", s: () => null }, "another account's app": { at: "/todos", s: first }, "a link's page, signed out": { at: `/auth/confirm?token_hash=${HASH}&type=email`, s: () => null },
  "a link's page, over another account": { at: `/auth/confirm?token_hash=${HASH}&type=email`, s: first },
};
const put = (s: object | null) => { if (s) localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); else localStorage.removeItem(STORAGE_KEY); };
/** Watches the page all along: an error that comes and goes counts too. */
async function watched(run: () => Promise<void>) {
  const seen = new Set<string>(), look = () => { if (byTest("start-problem") || /Couldn't check your sign-in|signed in to another account|sign-in ended/i.test(document.body.textContent!)) seen.add(document.body.textContent!.slice(0, 200)); };
  const o = new window.MutationObserver(look as any); o.observe(document.body as any, { childList: true, subtree: true, characterData: true });
  try { await run(); look(); } finally { o.disconnect(); }
  return [...seen];
}
for (const [what, n] of Object.entries(NEWS)) for (const [where, p] of Object.entries(PAGES))
  test(`${what} in another window, heard on ${where} before the storage says so: no error, and the page follows`, async () => {
    if (!n.s() && !p.s()) return;   // nobody was signed in
    await open(p.at, p.s()); const s = n.s(); fake.calls = []; fake.logoutCalls = [];
    const errors = await watched(async () => { await elsewhere(n.event, s); await settle(150); put(s); await settle(200); });
    assert.deepEqual(errors, []); assert.deepEqual(fake.logoutCalls, []);
    // Nothing goes out for the account before, or for nobody.
    assert.deepEqual(fake.calls.map(c => whoSent(c.auth)?.sub).filter(x => x !== (s ? B : "")), []);
    if (p.at === "/" || p.at === "/todos") assert.equal(shows(), n.email); else { assert.ok(byTest("confirm-button")); assert.equal(byTest("confirm-signed-in")?.textContent?.includes(OTHER_EMAIL) ?? false, !!s); }
    assert.equal(sessionStorage.getItem("password-recovery"), what === "a reset link" ? B : null);
  });

test("news the storage never confirms: the page goes by the storage, with no error, and follows it when it changes", async () => {
  const usual = { ...fake.apiModule.switchSettings }; Object.assign(fake.apiModule.switchSettings, { waitMs: 200, everyMs: 20 });
  try {
    for (const from of [null, first()]) {
      await open("/todos", from); const errors = await watched(async () => {
        await elsewhere("SIGNED_IN", second()); await settle(400); assert.equal(shows(), from ? EMAIL : null, "as stored");
        put(second()); await act(async () => { window.dispatchEvent(new window.StorageEvent("storage", { key: STORAGE_KEY }) as any); await sleep(80); }); assert.equal(shows(), OTHER_EMAIL, "once it says so");
      });
      assert.deepEqual(errors, []);
    }
    // Newer news ends the wait for older: the last one counts.
    await open("/todos", first()); await elsewhere("SIGNED_IN", second()); await elsewhere("SIGNED_IN", third()); put(third()); await settle(300); assert.equal(shows(), EMAIL); assert.deepEqual(kept(), [A, "sid-elsewhere"]);
  } finally { Object.assign(fake.apiModule.switchSettings, usual); }
});

test("a link pressed here while the news waits for the storage still gets its answer on its own page", async () => {
  await open(`/auth/confirm?token_hash=${HASH}&type=email`); hold(/^\/verify/); const mine = held!; failing = true;
  try {
    await click(byTest("confirm-button")); await until("the request", () => mine.hit); await elsewhere("SIGNED_IN", second());
    mine.go(); await settle(120); assert.equal(byTest("confirm-problem")?.dataset.problem, "expired"); put(second()); await settle(150);
    assert.equal(byTest("confirm-problem")?.dataset.problem, "expired", "and it stays"); assert.deepEqual(kept(), [B, "sid-other"]);
  } finally { failing = false; }
});

test("the notice follows who is here, and goes once a sign-in here goes through", async () => {
  hold(/grant_type=password/); const mine = held!; await WAYS.password.start(); await until("the request", () => mine.hit); await comes(second()); mine.go(); await settle(120);
  assert.equal(note(), W.otherKept); await leaves(); await settle(); assert.equal(note(), W.otherLeft);
  held = null; await form("Sign in"); await until("the sign-in", () => kept()?.[1] === "sid-late"); await settle(); assert.equal(note(), null);
});

test("what a new account ticked waits for its own first sign-in when another account stayed", async () => {
  hold(/^\/signup/); const mine = held!; await WAYS["new account"].start(); await until("the request", () => mine.hit);
  await comes(second()); mine.go(); await settle(120);
  assert.equal(JSON.parse(localStorage.getItem("pending-legal-accept")!).email, EMAIL);
});
