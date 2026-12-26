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
// On top of the rule, exactly() says for every cell how many tries leave, which
// one is saved, and the very words on the page. The last tests make the server
// lie, to show that a wrong outcome turns the table red.
//
// The made-up server here takes any answer from anyone, so this is the web
// app's own protection alone. The server's is openai-consent-table.test.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, mount, sleep, startApp, stopApp, unmount, until, click, byTest, whoSent, EMAIL, OTHER_EMAIL, OTHER_USER_ID, STORAGE_KEY, USER_ID } from "../e2e/fake-app.js";

const V = "test-openai";
const { STRINGS } = await import("../../web/src/i18n.ts" as string) as { STRINGS: any };
const WORDS = STRINGS.en;
type State = "none" | "agreed" | "declined" | "withdrawn";
type SignedIn = ReturnType<typeof fakeSession> | null;
const idOf = (s: SignedIn) => { const w = s && whoSent(`Bearer ${s.access_token}`)!; return w ? { sub: w.sub, sid: w.session_id } : null; };
const same = (a: ReturnType<typeof idOf>, b: ReturnType<typeof idOf>) => !!a && !!b && a.sub === b.sub && a.sid === b.sid;

const ACTIONS = {
  "a new account's first screen, yes": { path: "/welcome", from: "none", agree: true, button: "openai-agree" },
  "the question, yes": { path: "/memories", from: "none", agree: true, button: "openai-agree" },
  "the question, no": { path: "/memories", from: "none", agree: false, button: "openai-decline" },
  "settings, yes": { path: "/privacy", from: "declined", agree: true, button: "openai-agree" },
  "settings, stop": { path: "/privacy", from: "agreed", agree: false, button: "openai-stop" },
} as const satisfies Record<string, { path: string; from: State; agree: boolean; button: string }>;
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
let arrived: { sub?: string; sid?: string; account: unknown; saved: boolean; body: any }[];
/** Set only to show that the table notices: a server that gets it wrong. */
type Lie = "saves it for the other account" | "saves it for both" | "saves nothing and says it did" | "saves the opposite answer";
let lie: Lie | null = null;
const after_ = (a: boolean, was: State): State => (a ? "agreed" : was === "agreed" ? "withdrawn" : "declined");
let onArrival: ((auth: string | null, save: () => void) => Response | Promise<Response> | undefined) | null = null;
/** Whoever looked has a ticket until an answer is saved. What becomes of tickets between windows is openai-consent-page.test.ts's. */
let looked = new Set<string>();
const view = (state: State, who: string) => ({ state, version: V, allowed: state === "agreed", ask: state === "none", clearing: false, rev: 1, open: state !== "agreed" && looked.has(who) });
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unauthorized = () => json({ error: "unauthorized" }, 401);
/** No's that got here, and were answered with anything but a 401: one that comes again is being finished by its page. */
const triedNos = new Set<string>();
fake.api = async (path, init) => {
  const auth = new Headers(init.headers).get("Authorization");
  const who = whoSent(auth);
  if (path === "/disclaimer/accept") { return json({}, 201); }
  if (path === "/me") {
    if (!who) return unauthorized();
    const told = lie === "saves nothing and says it did" && arrived.length ? after_(arrived[0].body.agree, held[who.sub]) : held[who.sub];
    return json(fakeMe({ id: who.sub, email: who.sub === USER_ID ? EMAIL : OTHER_EMAIL, openai: view(told, who.sub) }));
  }
  if (path === "/openai-consent/check") { if (!who) return unauthorized(); looked.add(who.sub); return json({ ...view(held[who.sub], who.sub), ticket: held[who.sub] === "agreed" ? null : `ticket of ${who.sub}` }); }
  if (path !== "/openai-consent") return;
  if (init.body === undefined) return who ? json(view(held[who.sub], who.sub)) : unauthorized();
  const body = JSON.parse(String(init.body));
  // A lost no being finished: here it only says how things are. That it is saved is openai-consent-page.test.ts's too.
  if (who && triedNos.has(body.id)) return json(view(held[who.sub], who.sub));
  const entry = { sub: who?.sub, sid: who?.session_id, account: body.account, saved: false, body };
  arrived.push(entry);
  if (!who) return unauthorized();
  const save = () => {
    const theOther = who.sub === USER_ID ? OTHER_USER_ID : USER_ID;
    entry.saved = lie !== "saves nothing and says it did";
    const agree = lie === "saves the opposite answer" ? !body.agree : body.agree;
    if (lie === "saves it for the other account" || lie === "saves it for both") held[theOther] = after_(agree, held[theOther]);
    looked.delete(who.sub);
    if (lie !== "saves it for the other account" && entry.saved) held[who.sub] = after_(agree, held[who.sub]);
  };
  let instead: Awaited<ReturnType<NonNullable<typeof onArrival>>>;
  try { instead = await onArrival?.(auth, save); } finally { if (!body.agree && instead?.status !== 401) triedNos.add(body.id); }
  if (instead) return instead;
  save();
  return json(view(held[who.sub], who.sub));
};

const auth = () => fake.apiModule.supabase.auth;
const store = (s: SignedIn) => { if (s) auth().storage.setItem(STORAGE_KEY, JSON.stringify(s)); else auth().storage.removeItem(STORAGE_KEY); };
const inStorage = () => JSON.parse(auth().storage.getItem(STORAGE_KEY) ?? "null") as SignedIn;
/** The sign-in the page last heard of: the one its question belongs to. */
let shown: SignedIn;
const hear = async (s: SignedIn, event = s ? "SIGNED_IN" : "SIGNED_OUT") => { shown = s; await auth()._notifyAllSubscribers(event, s, false); };
/** Runs `then` around the read of the stored sign-in that the answer goes out on.
  */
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
    // Long enough for a page that heard of it to have moved on by the time it would send.
    return sleep(5).then(() => was);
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
  for (let was = busy(), quiet = 0; quiet < 10 || document.body.textContent!.includes(WORDS.openai.checking);) { await sleep(1); const now = busy(); quiet = now === was ? quiet + 1 : 0; was = now; }
});

const SURE = /was not saved|was not stopped/, UNSURE = /couldn't tell whether/;
type Outcome = { tries: string; note: string | null };
/** Exactly what has to come of a cell: each try that reaches the server ("-"
 *  not saved, "+" saved), and the words over the page. */
function exactly(name: Action, moment: Moment, change: Change, heard: boolean): Outcome {
  const stop = name === "settings, stop", o = WORDS.openai;
  const switched = change !== "nothing changes" && change !== "the same sign-in gets a new token";
  const moved = stop ? o.notStopped : o.notSaved, unsure = (stop ? o.notSureStop : o.notSure) as (why: string) => string, refused = (stop ? o.refusedStop : o.refused) as (why: string) => string;
  const is = (tries: string, note: string | null = null): Outcome => ({ tries, note });
  switch (moment) {
    case "before the press":
      if (!switched) return is("+");
      if (!heard) return is("", moved);
      // The page asks whoever is here now.
      return change === "signed out" ? is("") : is("+");
    case "between the press and the sign-in being read": return switched ? is("", moved) : is("+");
    case "after the sign-in is read, before it is sent": return switched && heard ? is("", moved) : is("+");
    case "while it is on its way": return is("+");
    case "while it is on its way, and the reply is lost": return is("+", unsure(WORDS.errors.network));
    case "after a 401, before the refresh": return switched ? is("-", moved) : is("-+");
    case "during the refresh after a 401": return change === "nothing changes" ? is("-+") : is("-", refused(WORDS.errors.session));
    case "as the refresh after a 401 is refused": return is("-", moved);
    case "after a failed try, before the next press":
      if (switched && heard) return is("-", unsure("try later"));
      return switched ? is("-", moved) : is("-+");
  }
}
/** What the page tells the person now. */
const page = () => ({
  note: byTest("openai-not-saved")?.textContent ?? null,
  asks: !!byTest("openai-question"),
  state: byTest("openai-state")?.textContent ?? null,
});
const said = () => [...document.querySelectorAll('[data-testid="openai-not-saved"] p')].map(p => p.textContent);
/** What the page says is so: text goes to OpenAI, or none does. */
const claims = () => { const t = document.body.textContent!; return { on: t.includes(WORDS.openai.isOn), off: t.includes(WORDS.openai.isOff) || t.includes(WORDS.openai.leftover) }; };
/** Cells where nobody is signed in to be asked, so there is no answer to give. */
let nobodyToAsk = 0;
/** A server that refuses instead of answering, for the cells about its refusal. */
let refusal: { status: number; body: object } | null = null;

async function cell(name: Action, moment: Moment, change: Change, heard: boolean, refused = false): Promise<string[]> {
  const a = ACTIONS[name];
  held = { [USER_ID]: a.from, [OTHER_USER_ID]: a.from }; arrived = []; onArrival = null; looked = new Set();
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

  // Up to the moment of the press.
  await openAt(a.path, A);
  shown = A;
  await until("the button", () => byTest(a.button) && !(byTest(a.button) as HTMLButtonElement).disabled);
  if (moment === "before the press") await act(async () => { turn(); await pending; });
  if (moment === "before the press" && heard && to) await until("the button for whoever is here now", () => byTest(a.button) && !(byTest(a.button) as HTMLButtonElement).disabled);

  const target = idOf(shown);
  const before = { ...held };
  if (!target) nobodyToAsk++;
  if (refusal) { const r = refusal; onArrival = () => json(r.body, r.status); }
  // With somebody to ask, the button has to be there: click() throws if it isn't.
  const press = async () => { if (target) await click(byTest(a.button)); };
  let reply = () => {};
  switch (moment) {
    case "between the press and the sign-in being read": atNextRead(true, turn); break;
    case "after the sign-in is read, before it is sent": atNextRead(false, turn); break;
    case "while it is on its way": if (!refused) onArrival = (_, save) => new Promise(r => { reply = () => { reply = () => {}; save(); r(json(view(held[target!.sub], target!.sub))); }; }); break;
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
    failedShown = said().length === 1;
    onArrival = null;
    if (target) await until("the button again, once the page knows", () => byTest(a.button) && !(byTest(a.button) as HTMLButtonElement).disabled);
    await act(async () => { turn(); await pending; });
    // The page now belongs to whoever it heard of; only the first asker's press is this cell's.
    if (same(idOf(shown), target)) { presses++; await press(); }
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
      try { assert.deepEqual({ ...x.body, id: undefined }, { account: target?.sub, agree: a.agree, version: V, source: a.path === "/privacy" ? "settings" : "notice", lang: "en", id: undefined, ...(a.agree ? { ticket: `ticket of ${target?.sub}` } : {}) }); assert.ok(a.agree ? !("id" in x.body) : ID.test(x.body.id)); }
      catch { no(false, `${when}: the answer sent isn't exactly the one given`); }
    }
    no(arrived.filter(x => x.saved).length <= presses, `${when}: saved more than once`);
    for (const id of [USER_ID, OTHER_USER_ID]) no(held[id] === (saved && id === target?.sub ? want : before[id]), `${when}: the answer of ${id === target?.sub ? "the asker" : "someone else"} is wrong`);
    const here = same(idOf(shown), target);
    const on = shown && held[idOf(shown)!.sub] === "agreed", c = claims();
    no(!c.on || on, `${when}: says on, and it is off`);
    no(!c.off || !on, `${when}: says off, and it is on`);
    if (saved) no(!p.note || !SURE.test(p.note), `${when}: says it wasn't saved, but it was`);
    else if (target) {
      if (here) {
        no(p.asks || p.note, `${when}: not saved, and nothing says so`);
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
    && !refused) no(arrived.some(x => x.saved), "the same sign-in throughout, and still not saved");
  // Exactly this came of it, and the page in the end shows exactly what is held for whoever is here.
  const got: Outcome = { tries: arrived.map(x => (x.saved ? "+" : "-")).join(""), note: said()[0] ?? null };
  const wanted = refusal ? REFUSED[(refusal.body as any).code](name) : exactly(name, moment, change, heard);
  no(JSON.stringify(wanted) === JSON.stringify(got), `exactly: wanted ${JSON.stringify(wanted)}, got ${JSON.stringify(got)}`);
  no(said().length <= 1, "said more than once");
  const shows = now ? held[idOf(now)!.sub] : null, end = page();
  no(end.asks === (shows === "none"), `the question ${end.asks ? "shows" : "doesn't show"}, with "${shows}" held`);
  const card = a.path !== "/privacy" || !shows || shows === "none" ? null : shows === "agreed" ? WORDS.openai.isOn : WORDS.openai.isOff;
  no(end.state === card, `the card says ${JSON.stringify(end.state)}, with "${shows}" held`);
  if (!now) no(byTest("beta-signin"), "signed out, and no sign-in form");
  if (byTest("openai-not-saved-ok")) { await click(byTest("openai-not-saved-ok")); no(!said().length, "acknowledged, and still said"); }
  await unmount();
  return bad;
}

let cells = 0;
for (const name of Object.keys(ACTIONS) as Action[]) for (const moment of MOMENTS)
  test(`${name}: ${moment}`, async () => {
    const failed: string[] = [];
    for (const change of Object.keys(CHANGES) as Change[]) for (const heard of change === "nothing changes" ? [false] : [false, true]) {
      cells++;
      for (const b of await cell(name, moment, change, heard)) failed.push(`${change}${heard ? ", heard at once" : ""}: ${b}`);
    }
    assert.deepEqual(failed, []);
  });

/** What the page does with the server's refusal: only its code for another account makes it certain. */
const REFUSED: Record<string, (name: Action) => Outcome> = {
  account_changed: name => ({ tries: "-", note: name === "settings, stop" ? WORDS.openai.notStopped : WORDS.openai.notSaved }),
  something_else: name => ({ tries: "-", note: (name === "settings, stop" ? WORDS.openai.refusedStop : WORDS.openai.refused)("a made-up refusal") }),
};
for (const code of ["account_changed", "something_else"]) test(`the server refuses with the code ${code}`, async () => {
  refusal = { status: 409, body: { error: "a made-up refusal", code } };
  try {
    const failed: string[] = [];
    for (const name of Object.keys(ACTIONS) as Action[]) {
      cells++;
      for (const b of await cell(name, "while it is on its way", "nothing changes", false, true)) failed.push(`${name}: ${b}`);
    }
    assert.deepEqual(failed, []);
  } finally { refusal = null; }
});
test("the table is complete, and only the cells with nobody signed in had no answer to give", () => {
  assert.equal(cells, 5 * 9 * 9 + 2 * 5);
  assert.equal(nobodyToAsk, 5);
});

// A table that can't fail proves nothing: each of these has to turn every cell it touches red.
for (const wrong of ["saves it for the other account", "saves it for both", "saves nothing and says it did", "saves the opposite answer"] as Lie[])
  test(`the table notices a server that ${wrong}`, async () => {
    lie = wrong;
    try {
      for (const name of Object.keys(ACTIONS) as Action[]) assert.notDeepEqual(await cell(name, "between the press and the sign-in being read", "nothing changes", false), [], name);
    } finally { lie = null; }
  });
