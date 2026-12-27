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
/** In small steps: the page draws at the end of each. */
const settle = async (ms = 60) => { for (const end = Date.now() + ms; Date.now() < end;) await act(async () => { await sleep(Math.min(20, Math.max(1, end - Date.now()))); }); };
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
      mine.go(); await until("the sign-in", () => kept()?.[1] === "sid-late"); await until("its page", () => what === "reset link" || what === "confirmation link" || shows() === EMAIL); await settle();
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

/** Shorter waits, so that a storage far behind doesn't take minutes to test. */
async function hurried(run: () => Promise<void>) {
  const usual = { ...fake.apiModule.switchSettings }; Object.assign(fake.apiModule.switchSettings, { waitMs: 200, everyMs: 20, laterMs: 40 });
  try { await run(); } finally { Object.assign(fake.apiModule.switchSettings, usual); }
}
const storageEvent = () => act(async () => { window.dispatchEvent(new window.StorageEvent("storage", { key: STORAGE_KEY }) as any); await sleep(80); });
/** Every request but B's, and those sent as nobody. */
const notB = () => fake.calls.filter(c => whoSent(c.auth)?.sub !== B).map(c => `${c.method} ${c.path} as ${whoSent(c.auth)?.sub ?? "nobody"}`);

for (const [what, n] of Object.entries(NEWS)) for (const from of [null, first]) for (const how of ["with an event", "with none", "never"])
  test(`${what} the storage shows long after the wait (${how}), over ${from ? "another account" : "the sign-in form"}: nothing is sent as the account before, and the page follows`, async () => {
    if (!n.s() && !from) return;   // nobody was signed in
    const s = n.s();
    await hurried(async () => {
      await open("/todos", from?.()); fake.calls = []; fake.logoutCalls = [];
      const errors = await watched(async () => {
        await elsewhere(n.event, s); await settle(700); assert.equal(shows(), "nothing known", "nobody is shown"); assert.ok(byTest("catching-up"), "it says why, and offers to reload");
        // What the page does by itself when it is looked at again, the auth client's own news of the old sign-in included.
        await act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as any); window.dispatchEvent(new window.Event("pageshow") as any); if (from) await auth()._notifyAllSubscribers("SIGNED_IN", from(), false); await sleep(60); });
        await storageEvent(); assert.ok(byTest("catching-up"), "an event that changed nothing ends nothing");
        assert.deepEqual(fake.calls, [], "nothing is sent at all");
        if (how === "never") return;
        put(s); if (how === "with an event") await storageEvent(); else await settle(150);
        assert.equal(shows(), n.email); assert.equal(!!byTest("catching-up"), false); assert.equal(sessionStorage.getItem("password-recovery"), what === "a reset link" ? B : null);
      });
      assert.deepEqual(errors, []); assert.deepEqual(notB(), []); assert.deepEqual(fake.logoutCalls, []);
    });
  });

test("a window that opens says again who is signed in, and another account signs in there at once: the page never goes back to the account before", async () => hurried(async () => {
  await open("/todos", first()); fake.calls = [];
  await act(async () => { await auth()._notifyAllSubscribers("SIGNED_IN", first(), false); await auth()._notifyAllSubscribers("SIGNED_IN", second(), false); });
  await settle(500); assert.ok(byTest("catching-up")); assert.deepEqual(fake.calls, []); put(second()); await settle(150); assert.equal(shows(), OTHER_EMAIL); assert.deepEqual(notB(), []);
}));

test("newer news ends the wait for older, and a sign-in that came and left again leaves the form", async () => hurried(async () => {
  await open("/todos", first()); await elsewhere("SIGNED_IN", second()); await elsewhere("SIGNED_IN", third()); put(third()); await settle(400); assert.equal(shows(), EMAIL); assert.deepEqual(kept(), [A, "sid-elsewhere"]);
  await open("/"); await elsewhere("SIGNED_IN", second()); await elsewhere("SIGNED_OUT", null); await settle(400); assert.equal(shows(), null);
}));

test("a screen's request pressed as the account before, and going on during the wait, isn't sent", async () => {
  await open("/todos", first()); const { useApi } = fake.apiModule; let held: any; const { createElement } = await import("react"), { createRoot } = await import("react-dom/client");
  const at = document.createElement("div"), root = createRoot(at); await act(async () => { root.render(createElement(() => { held = useApi(); return null; })); });
  await elsewhere("SIGNED_IN", second()); fake.calls = []; await assert.rejects(held("/todos", { body: { text: "x" } }), (e: any) => e.kind === "changed"); assert.deepEqual(fake.calls, []);
  put(second()); await settle(150); await act(async () => root.unmount());
});

// ------------------------------------------------ two sign-ins at almost the same moment
const accepts = () => fake.calls.filter(c => /accept/.test(c.path)).map(c => [c.path, whoSent(c.auth)!.sub]);
/** This window signs in as A, a new account with everything ticked, and its answer comes now. */
async function signsUp() {
  hold(/grant_type=password/); const mine = held!; await open("/");
  const legal = await import("../../web/src/legal-accept.tsx" as string); legal.rememberSignupLegal(EMAIL, "en");
  await form("Sign in"); await until("the request", () => mine.hit); fake.calls = []; return () => mine.go();
}
for (const lag of [0, 120, 700]) test(`another window's sign-in lands just after this one's, readable ${lag} ms later: nothing is accepted for this one, and the page follows`, async () => hurried(async () => {
  const answer = await signsUp(), unwatch = await watched(async () => {
    await act(async () => { answer(); while (kept()?.[0] !== A) await sleep(1); await sleep(5); });
    if (!lag) put(second()); await elsewhere("SIGNED_IN", second());
    // Once B is announced, no deadline allows acceptance for A.
    if (lag) { await settle(lag); assert.deepEqual(accepts(), []); put(second()); }
    await settle(400);
  });
  assert.deepEqual(unwatch, []); assert.equal(shows(), OTHER_EMAIL); assert.deepEqual(kept(), [B, "sid-other"]); assert.equal(!!byTest("beta-gate"), false);
  { assert.deepEqual(accepts(), []); assert.equal(JSON.parse(localStorage.getItem("pending-legal-accept")!).email, EMAIL, "what was ticked waits for its own account"); }
}));

test("a conflicting announcement never matching storage stays blocked after the deadline", async () => hurried(async () => {
  const answer = await signsUp();
  await act(async () => { answer(); while (kept()?.[0] !== A) await sleep(1); }); await elsewhere("SIGNED_IN", second()); await settle(900);
  assert.equal(shows(), "nothing known"); assert.deepEqual(kept(), [A, "sid-late"]); assert.deepEqual(accepts(), []); assert.ok(byTest("catching-up"));
}));

test("conflicting news between a local write and its notification stays blocked", async () => hurried(async () => {
  const answer = await signsUp(), { subscribeKept } = await import("../../web/src/late-signin.ts" as string); let told = false;
  // Said as the sign-in is written, before the auth client says anything of it.
  const stop = subscribeKept(() => { if (!told && kept()?.[0] === A) { told = true; void auth()._notifyAllSubscribers("SIGNED_IN", second(), false); } });
  try { answer(); await until("the writing", () => told); await settle(900); } finally { stop(); }
  assert.equal(shows(), "nothing known"); assert.deepEqual(kept(), [A, "sid-late"]); assert.deepEqual(accepts(), []); assert.ok(byTest("catching-up"));
}));

test("two conflicting remote sign-ins do not authorize a fallback to the first", async () => hurried(async () => {
  await open("/"); await act(async () => { put(second()); await auth()._notifyAllSubscribers("SIGNED_IN", second(), false); await auth()._notifyAllSubscribers("SIGNED_IN", first(), false); });
  await settle(500); assert.equal(shows(), "nothing known"); assert.ok(byTest("catching-up"));
}));

test("another account takes this one's place, and no news comes: nothing is accepted for this one, and the page follows with no error", async () => {
  const answer = await signsUp(), errors = await watched(async () => { answer(); await until("the writing", () => kept()?.[0] === A); put(second()); await until("the page", () => shows() === OTHER_EMAIL); await settle(); });
  assert.deepEqual(errors, []); assert.deepEqual(accepts(), []);
});

test("a tab whose timers sleep follows as soon as the browser says the storage changed", async () => hurried(async () => {
  Object.assign(fake.apiModule.switchSettings, { everyMs: 60_000 }); await open("/todos", first()); await elsewhere("SIGNED_IN", second());
  put(second()); await storageEvent(); assert.equal(shows(), OTHER_EMAIL);
}));

test("an answer that comes while another account's sign-in is heard of but not readable yet takes nobody's place", async () => {
  for (const way of ["password", "refreshed token"]) {
    hold(WAYS[way].first); const mine = held!; await WAYS[way].start(); await until("the request", () => mine.hit); const raw = () => localStorage.getItem(STORAGE_KEY), was = raw();
    await elsewhere("SIGNED_IN", second()); fake.calls = []; mine.go(); await settle(120); assert.equal(raw(), was, "not stored over what is on its way");
    put(second()); await settle(200); assert.equal(shows(), OTHER_EMAIL); assert.deepEqual(notB(), []);
  }
});

test("Accept pressed for an account that isn't the one here any more: nothing is accepted, and the page follows", async () => {
  const usual = fake.api; let accepted = false;
  fake.api = (path, init) => { const who = whoSent(new Headers(init.headers).get("Authorization"))?.sub; if (/accept/.test(path)) accepted = true;
    return path === "/me" && who === A ? json(fakeMe({ legal: { blocked: true, ask: false, terms: "t", privacy: "p" } })) : usual(path, init); };
  try {
    await open("/", first()); await until("the gate", () => byTest("beta-gate")); for (const box of document.querySelectorAll('.legal-boxes input')) await click(box);
    await comes(second(), false); fake.calls = []; await click(byTest("beta-accept")); await settle(150);
    assert.equal(accepted, false); assert.equal(!!byTest("beta-gate"), false, "the gate doesn't stay"); assert.equal(shows(), OTHER_EMAIL); assert.deepEqual(notB(), []);
  } finally { fake.api = usual; }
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

// PR103 review: independently delayed notifications and storage visibility.
test("acceptance waits beyond a 425 ms broadcast and 500 ms storage delay", async () => {
  const answer = await signsUp();
  answer(); await until("A stored", () => kept()?.[0] === A);
  await settle(425); await elsewhere("SIGNED_IN", second());
  assert.deepEqual(accepts(), [], "the losing sign-in must not accept before hearing B");
  await settle(75); put(second()); await settle(200);
  assert.deepEqual(accepts(), []); assert.equal(shows(), OTHER_EMAIL);
});

test("after C is announced, intermediate storage B never sends requests", async () => hurried(async () => {
  await open("/todos", first()); fake.calls = [];
  await elsewhere("SIGNED_IN", second()); await elsewhere("SIGNED_IN", third());
  put(second()); await storageEvent(); await settle(300);
  assert.equal(fake.calls.length, 0, "B is superseded even though it just became readable");
  assert.ok(byTest("catching-up"));
  put(third()); await storageEvent(); await settle(100);
  assert.equal(shows(), EMAIL);
  assert.equal(fake.calls.some(c => whoSent(c.auth)?.sub === B), false);
}));

test("a confirming window ignores the previous session rebroadcast on visibility", async () => hurried(async () => {
  await open("/todos", first()); await comes(second()); await settle(350); fake.calls = [];
  await act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as any); });
  await elsewhere("SIGNED_IN", first()); await settle(400);
  assert.equal(shows(), OTHER_EMAIL); assert.equal(!!byTest("catching-up"), false);
  assert.deepEqual(notB(), []);
}));

test("duplicate announcements preserve the original waiting deadline", async () => hurried(async () => {
  await open("/todos", first()); fake.calls = [];
  await elsewhere("SIGNED_IN", second()); await settle(100);
  await elsewhere("SIGNED_IN", second()); await settle(100);
  assert.ok(byTest("catching-up"), "the original deadline exposes Reload");
  assert.deepEqual(fake.calls, []);
  put(second()); await storageEvent(); assert.equal(shows(), OTHER_EMAIL);
}));
