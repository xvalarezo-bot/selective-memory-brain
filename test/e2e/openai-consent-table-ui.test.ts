// Every way to answer about OpenAI, crossed with every way the sign-in can
// change around it, at every moment it can change. One rule for every cell,
// worked out from what happened and never written per cell:
//
// - An answer reaches the server only as the account and sign-in session whose
//   page asked, at most once per press, and names that account. Nobody else's
//   answer changes.
// - The page never says something was saved when it wasn't, and never says for
//   certain that it wasn't when it was. Not saved is always visible.
// - With the same sign-in still in place, the answer is saved.
//
// The made-up server here takes any answer from anyone, so this is the web
// app's own protection alone. The server's is openai-consent-table.test.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, mount, sleep, startApp, stopApp, unmount, until, click, byTest, whoSent, EMAIL, OTHER_EMAIL, OTHER_USER_ID, STORAGE_KEY, SUPABASE, USER_ID } from "./fake-app.js";

const V = "test-openai";
type State = "none" | "agreed" | "declined" | "withdrawn";
type SignedIn = ReturnType<typeof fakeSession> | null;
const idOf = (s: SignedIn) => { const w = s && whoSent(`Bearer ${s.access_token}`)!; return w ? { sub: w.sub, sid: w.session_id } : null; };
const same = (a: ReturnType<typeof idOf>, b: ReturnType<typeof idOf>) => !!a && !!b && a.sub === b.sub && a.sid === b.sid;

const ACTIONS = {
  "the box at sign-up": { path: "/", from: "none", agree: true, button: null },
  "the question, yes": { path: "/memories", from: "none", agree: true, button: "openai-agree" },
  "the question, no": { path: "/memories", from: "none", agree: false, button: "openai-decline" },
  "settings, yes": { path: "/privacy", from: "declined", agree: true, button: "openai-agree" },
  "settings, stop": { path: "/privacy", from: "agreed", agree: false, button: "openai-stop" },
} as const satisfies Record<string, { path: string; from: State; agree: boolean; button: string | null }>;
type Action = keyof typeof ACTIONS;

/** What the sign-in in this browser becomes. */
const CHANGES = {
  "nothing changes": () => A,
  "another account signs in": () => fakeSession({ other: true }),
  "signed out": () => null,
  "signed out, then the same account again": () => fakeSession({ sid: "sid-2", n: 20 }),
  "the same sign-in gets a new token": () => fakeSession({ n: 30 }),
} satisfies Record<string, () => SignedIn>;
type Change = keyof typeof CHANGES;

/** When it changes. */
const MOMENTS = ["before the press", "between the press and the sign-in being read", "after the sign-in is read, before it is sent",
  "while it is on its way", "while it is on its way, and the reply is lost", "after a 401, before the refresh", "during the refresh after a 401",
  "as the refresh after a 401 is refused", "after a failed try, before the next press"] as const;
type Moment = typeof MOMENTS[number];

const A = fakeSession();
let held: Record<string, State>;
let arrived: { sub?: string; sid?: string; account: unknown; saved: boolean }[];
let onArrival: ((auth: string | null, save: () => void) => Response | Promise<Response> | undefined) | null = null;
let accept: (() => Promise<void>) | null = null;
const view = (state: State) => ({ state, version: V, allowed: state === "agreed", ask: state === "none", clearing: false });
const unauthorized = () => json({ error: "unauthorized" }, 401);
fake.api = async (path, init) => {
  const auth = new Headers(init.headers).get("Authorization");
  const who = whoSent(auth);
  if (path === "/disclaimer/accept") { await accept?.(); return json({}, 201); }
  if (path === "/me") return who ? json(fakeMe({ id: who.sub, email: who.sub === USER_ID ? EMAIL : OTHER_EMAIL, openai: view(held[who.sub]) })) : unauthorized();
  if (path !== "/openai-consent") return;
  const body = JSON.parse(String(init.body));
  const entry = { sub: who?.sub, sid: who?.session_id, account: body.account, saved: false };
  arrived.push(entry);
  if (!who) return unauthorized();
  const save = () => { entry.saved = true; held[who.sub] = body.agree ? "agreed" : held[who.sub] === "agreed" ? "withdrawn" : "declined"; };
  const instead = await onArrival?.(auth, save);
  if (instead) return instead;
  save();
  return json(view(held[who.sub]));
};

const auth = () => fake.apiModule.supabase.auth;
const store = (s: SignedIn) => { if (s) auth().storage.setItem(STORAGE_KEY, JSON.stringify(s)); else auth().storage.removeItem(STORAGE_KEY); };
const inStorage = () => JSON.parse(auth().storage.getItem(STORAGE_KEY) ?? "null") as SignedIn;
/** The sign-in the page last heard of: the one its question belongs to. */
let shown: SignedIn;
const hear = async (s: SignedIn, event = s ? "SIGNED_IN" : "SIGNED_OUT") => { shown = s; await auth()._notifyAllSubscribers(event, s, false); };
/** Runs `then` around the next read of the stored sign-in. */
let readHook = 0;
function atNextRead(before: boolean, then: () => void) {
  const storage = auth().storage, inner = storage.getItem;
  Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: (k: string) => {
    if (k !== STORAGE_KEY) return inner.call(storage, k);
    readHook++;
    Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: inner });
    if (before) { then(); return inner.call(storage, k); }
    const was = inner.call(storage, k);
    then();
    return was;
  } });
}

let started = false;
async function openAt(path: string, s: SignedIn) {
  if (!started) { started = true; await startApp({ url: `https://brain.example.test${path}`, session: s, openaiConsentVersion: V }); return; }
  store(s); sessionStorage.clear();
  window.history.replaceState(null, "", path);
  await mount();
}
after(async () => { if (started) { await mount(); await stopApp(); } });
/** Waits until the page has gone quiet: no request, refresh or answer for ten turns in a row. */
const settle = () => act(async () => {
  const busy = () => `${fake.calls.length} ${fake.refreshCalls} ${arrived.filter(x => x.saved).length} ${document.body.textContent}`;
  for (let was = busy(), quiet = 0; quiet < 10;) { await sleep(1); const now = busy(); quiet = now === was ? quiet + 1 : 0; was = now; }
});

/** Signs up as A through the real form, with the box ticked, up to "check your email". */
async function signUpTicked() {
  const inner = globalThis.fetch;
  const patched = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    return url.startsWith(`${SUPABASE}/auth/v1/signup`) ? json({ ...A.user, identities: [{ id: "x" }] }) : inner(input, init);
  }) as typeof fetch;
  globalThis.fetch = patched; (window as any).fetch = patched;
  try {
    await until("the form", () => byTest("beta-signin"));
    await click([...document.querySelectorAll('[role="tab"]')][1] as HTMLElement);
    for (const [type, v] of [["email", EMAIL], ["password", "correct horse battery staple"]]) await act(async () => {
      const el = document.querySelector(`input[type="${type}"]`) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, v);
      el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
    });
    await click(byTest("beta-accept")!);
    await click(await until("the box", () => byTest("openai-box")));
    await click(document.querySelector('button[type="submit"]') as HTMLElement);
    await until("asked to confirm", () => byTest("confirm-note"));
  } finally { globalThis.fetch = inner; (window as any).fetch = inner; }
}

const SURE = /was not saved for any account|was not stopped/, UNSURE = /couldn't tell whether/;
/** What the page tells the person now. */
const page = () => ({
  note: byTest("openai-not-saved")?.textContent ?? null,
  asks: !!byTest("openai-question"),
  state: byTest("openai-state")?.textContent ?? null,
  failure: !!document.querySelector('[data-testid="openai-question"] [role="alert"], [data-testid="openai-card"] [role="alert"]'),
});

async function cell(name: Action, moment: Moment, change: Change, heard: boolean): Promise<string[]> {
  const a = ACTIONS[name], signup = a.button === null;
  held = { [USER_ID]: a.from, [OTHER_USER_ID]: a.from }; arrived = []; onArrival = null; accept = null;
  const to = CHANGES[change]();
  let pending: Promise<void> | null = null;
  const turn = () => {
    if (change === "nothing changes") return;
    store(to);
    if (heard) pending = hear(to, change === "the same sign-in gets a new token" ? "TOKEN_REFRESHED" : undefined);
  };
  let refreshed = 1, refusals = 0;
  // The client remembers a refused refresh for a while; each cell asks afresh.
  if (started) auth().lastRefreshFailure = null;
  fake.refresh = () => json(fakeSession({ n: ++refreshed }));

  // Up to the moment of the press. For the box at sign-up that is A's session
  // starting, held at the notice that is accepted just before the box is sent.
  let release = () => {};
  shown = null;
  if (signup) {
    await openAt(a.path, null);
    await signUpTicked();
    let waiting = false;
    accept = () => { waiting = true; return new Promise<void>(r => { release = r; }); };
    if (moment === "before the press" && heard) { await act(async () => { turn(); await pending; }); if (!same(idOf(shown), idOf(A)) && shown) release(); }
    if (!shown || moment !== "before the press" || !heard) {
      if (!(moment === "before the press" && heard && change === "signed out")) { store(A); await act(async () => { await hear(A); }); }
    }
    if (shown) await until("the notice", () => waiting);
    if (moment === "before the press" && !heard) turn();
  } else {
    await openAt(a.path, A);
    shown = A;
    await until("the button", () => byTest(a.button));
    if (moment === "before the press") await act(async () => { turn(); await pending; });
    if (moment === "before the press" && heard && to) await until("the button for whoever is here now", () => byTest(a.button));
  }

  const target = idOf(shown);
  const before = { ...held };
  const press = async () => { if (signup) await act(async () => { release(); }); else if (byTest(a.button!)) await click(byTest(a.button!)); };
  let reply = () => {};
  switch (moment) {
    case "between the press and the sign-in being read": atNextRead(true, turn); break;
    case "after the sign-in is read, before it is sent": atNextRead(false, turn); break;
    case "while it is on its way": onArrival = (_, save) => new Promise(r => { reply = () => { reply = () => {}; save(); r(json(view(held[target!.sub]))); }; }); break;
    case "while it is on its way, and the reply is lost": onArrival = (_, save) => new Promise((_r, no) => { reply = () => { reply = () => {}; save(); no(new TypeError("fetch failed")); }; }); break;
    case "after a 401, before the refresh": onArrival = h => (whoSent(h)!.n === 0 ? (turn(), unauthorized()) : undefined); break;
    case "during the refresh after a 401":
      onArrival = h => (whoSent(h)!.n === 0 ? unauthorized() : undefined);
      fake.refresh = () => { turn(); return json(fakeSession({ n: ++refreshed })); }; break;
    case "as the refresh after a 401 is refused":
      onArrival = h => (whoSent(h)!.n === 0 ? unauthorized() : undefined);
      fake.refresh = () => { refusals++; turn(); return json({ code: "refresh_token_not_found", error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" }, 400); }; break;
    case "after a failed try, before the next press": onArrival = () => json({ error: "try later" }, 503); break;
  }
  readHook = 0;
  let presses = target ? 1 : 0;
  await press();
  await settle();
  if (moment.startsWith("while it is on its way")) { await act(async () => { turn(); await pending; }); await act(async () => { reply(); await sleep(5); }); }
  let failedShown = true;
  if (moment === "after a failed try, before the next press") {
    failedShown = signup ? page().asks : page().failure;
    onArrival = null;
    await act(async () => { turn(); await pending; });
    // The page now belongs to whoever it heard of; only the first asker's press is this cell's.
    if (!signup && same(idOf(shown), target)) { presses++; await press(); }
  }
  await settle();

  const bad: string[] = [];
  const no = (ok: unknown, what: string) => { if (!ok) bad.push(`${what} | arrived ${JSON.stringify(arrived)} held ${JSON.stringify(held)} page ${JSON.stringify(page())}`); };
  const want: State = a.agree ? "agreed" : a.from === "agreed" ? "withdrawn" : "declined";
  const audit = (when: string) => {
    const saved = arrived.filter(x => x.saved).length > 0;
    const p = page();
    for (const x of arrived) {
      no(target && x.sub === target.sub && x.sid === target.sid, `${when}: sent as a sign-in that wasn't asked`);
      no(x.account === x.sub, `${when}: names another account`);
    }
    no(arrived.filter(x => x.saved).length <= presses, `${when}: saved more than once`);
    for (const id of [USER_ID, OTHER_USER_ID]) no(held[id] === (saved && id === target?.sub ? want : before[id]), `${when}: the answer of ${id === target?.sub ? "the asker" : "someone else"} is wrong`);
    const here = same(idOf(shown), target);
    // For the instant before the page hears that the sign-in changed, it holds
    // back a question it can't be sure is this account's. The box at sign-up has
    // no other place to say anything; it is said as soon as the page hears.
    const moving = signup && here && !same(idOf(inStorage()), target);
    if (saved) no(!p.note || !SURE.test(p.note), `${when}: says it wasn't saved, but it was`);
    else if (target) {
      if (here) {
        no(p.asks || p.note || p.failure || moving, `${when}: not saved, and nothing says so`);
        no(!p.state || !(a.agree ? /You agreed/ : /None of your text/).test(p.state), `${when}: shows the new answer, which wasn't saved`);
      } else no(p.note && (SURE.test(p.note) || UNSURE.test(p.note)), `${when}: not saved, the page moved on, and nothing says so`);
    }
  };
  // Each cell really is the moment it says.
  if (MOMENTS.indexOf(moment) >= 3) assert.ok(arrived.length > 0, "the first try reached the server");
  if (moment === MOMENTS[1] || moment === MOMENTS[2]) assert.equal(readHook, 1, "the sign-in was read, and changed at that moment");
  if (moment === MOMENTS[6] || moment === MOMENTS[7]) assert.ok(refreshed > 1 || refusals > 0, "the refresh was asked for");
  no(failedShown, "the failed try wasn't shown");
  audit("before the page hears of it");
  // Every page hears of it in the end.
  const now = inStorage();
  if (!same(idOf(now), idOf(shown)) || !!now !== !!shown) { await act(async () => { await hear(now); }); await settle(); audit("after the page hears of it"); }
  // Nothing changed for the asker: then it has to have worked.
  const sameSignIn = change === "nothing changes" || change === "the same sign-in gets a new token";
  if (sameSignIn && moment !== "as the refresh after a 401 is refused" && !(moment === "during the refresh after a 401" && change !== "nothing changes")
    && !(signup && moment === "after a failed try, before the next press")) no(arrived.some(x => x.saved), "the same sign-in throughout, and still not saved");
  if (byTest("openai-not-saved-ok")) await click(byTest("openai-not-saved-ok"));
  await unmount();
  return bad;
}

// The box at sign-up waits while the email is confirmed, which can happen anywhere.
const CONFIRMED: Record<string, { tab: () => Promise<void>; saved: boolean; asks: boolean }> = {
  "in another tab of this browser": { tab: async () => { store(A); await act(async () => { await hear(A); }); }, saved: true, asks: false },
  "in this very tab, which loads the app again": { tab: async () => { await unmount(); store(A); shown = A; await mount(); }, saved: true, asks: false },
  "in another browser, then signed in here": { tab: async () => { store(fakeSession({ sid: "sid-9", n: 9 })); await act(async () => { await hear(fakeSession({ sid: "sid-9", n: 9 })); }); }, saved: true, asks: false },
  "in another browser, which never saw the box": { tab: async () => { await unmount(); sessionStorage.clear(); store(A); shown = A; await mount(); }, saved: false, asks: true },
  "for another account, in another tab": { tab: async () => { const o = fakeSession({ other: true }); store(o); await act(async () => { await hear(o); }); }, saved: false, asks: true },
  "for another account first, then for this one": { tab: async () => { for (const s of [fakeSession({ other: true }), A]) { store(s); await act(async () => { await hear(s); }); await settle(); } }, saved: false, asks: true },
};

let cells = 0;
for (const [where, c] of Object.entries(CONFIRMED)) test(`the box at sign-up, the email confirmed ${where}`, async () => {
  cells++;
  held = { [USER_ID]: "none", [OTHER_USER_ID]: "none" }; arrived = []; onArrival = null; accept = null; shown = null;
  await openAt("/", null);
  await signUpTicked();
  await c.tab();
  await until("the app", () => document.querySelector(".shell"));
  await settle();
  assert.deepEqual(held, { [USER_ID]: c.saved ? "agreed" : "none", [OTHER_USER_ID]: "none" });
  assert.deepEqual(arrived.map(x => [x.sub, x.sid, x.account]), c.saved ? [[USER_ID, idOf(shown)!.sid, USER_ID]] : []);
  assert.equal(!!byTest("openai-question"), c.asks, "whoever has no answer saved is asked");
  await unmount();
});
for (const name of Object.keys(ACTIONS) as Action[]) for (const moment of MOMENTS)
  test(`${name}: ${moment}`, async () => {
    const failed: string[] = [];
    for (const change of Object.keys(CHANGES) as Change[]) for (const heard of change === "nothing changes" ? [false] : [false, true]) {
      cells++;
      for (const b of await cell(name, moment, change, heard)) failed.push(`${change}${heard ? ", heard at once" : ""}: ${b}`);
    }
    assert.deepEqual(failed, []);
  });
test("the table is complete", () => { assert.equal(cells, 5 * 9 * 9 + 6); });
