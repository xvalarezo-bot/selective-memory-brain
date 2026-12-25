// What the page says about OpenAI while someone moves around it: every answer
// with everything that can come of it, crossed with where the person goes and
// when; slow, older reads of /me against newer answers; failures of two
// accounts; and brand-new accounts. After every step, in every cell: the page
// never says on while text may not go to OpenAI, nor off while it may. In the
// end, exactly: the words on the page, the row, the record, and whether text may go.
// The real app in a made-up browser, against consent-model.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, go, json, mount, sleep, startApp, stopApp, unmount, until, click, byTest, button, whoSent, EMAIL, OTHER_EMAIL, OTHER_USER_ID as B, STORAGE_KEY, SUPABASE, USER_ID as A } from "../e2e/fake-app.js";
import { ConsentModel } from "../e2e/consent-model.js";

const V = "test-openai";
const { STRINGS } = await import("../../web/src/i18n.ts" as string) as { STRINGS: any };
const W = STRINGS.en.openai, ERR = STRINGS.en.errors;
const { consentClock, consentOf } = await import("../../web/src/openai-state.ts" as string);
/** The page's and the server's clock, moved by hand: `due` is what waits for it, on either side. */
let T = 0, due: { at: number; fn: () => void }[] = [];
const ANSWER = 80, SETTLE = 100, REAL = 20_000;
Object.assign(consentClock, { answerMs: REAL, settleMs: SETTLE, now: () => T, later: (fn: () => void, ms: number) => { due.push({ at: T + ms, fn }); } });
/** Moves on to the next thing that waits. */
const next_ = () => { due.sort((a, b) => a.at - b.at); const d = due.shift(); if (d) { T = Math.max(T, d.at); d.fn(); } return !!d; };

let db = new ConsentModel(V);
/** Only an answer that is never replied to runs into this, in real time. */
const answerIn = async (ms: number, fn: () => Promise<void>) => { consentClock.answerMs = ms; try { await fn(); } finally { consentClock.answerMs = REAL; } };
/** What the server does with the next answer, and when. */
type Fate = "saved" | "not even asked" | "refused" | "fails, not saved" | "fails, but saved" | "fails, saved at the last moment" | "reply lost, not saved" | "reply lost, but saved" | "reply lost, saved at the last moment" | "reply lost, arrives after its time" | "no reply in time, but saved";
let fate: Fate = "saved";
/** Holds the next answer, or the next /me, until it is let go. */
let holdAnswer: Promise<void> | null = null, holdMe: Promise<void> | null = null, holdBy: Promise<void> | null = null;
/** Reading /me fails until this is put back. */
let meFails = false;
let answers = 0, onboarded = true;
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
fake.api = async (path, init) => {
  const who = whoSent(new Headers(init.headers).get("Authorization"))?.sub;
  if (path === "/disclaimer/accept") return json({}, 201);
  if (path === "/settings") { onboarded = true; return json({ paused: false, onboarded: true, review_writes: false }); }
  if (path === "/me") {
    if (!who) return json({ error: "unauthorized" }, 401);
    const reply = json(fakeMe({ is_admin: true, id: who, email: who === A ? EMAIL : OTHER_EMAIL, openai: db.view(who), settings: { paused: false, onboarded, review_writes: false }, recall_notice: db.may(who) ? { provider: "openai", from: "2026-12-20T00:00:00Z" } : undefined }));
    const h = holdMe; holdMe = null; await h;
    if (meFails) throw new TypeError("fetch failed");
    return reply;
  }
  if (path === "/openai-consent/by") { const h = holdBy; holdBy = null; const by = T + ANSWER; await h; if (fate === "not even asked") throw new TypeError("fetch failed"); return json({ by }); }
  if (path !== "/openai-consent") return;
  answers++;
  const b = JSON.parse(String(init.body)), mine = fate, h = holdAnswer;
  holdAnswer = null;
  await h;
  const save = () => db.answer(who!, b, T), saveAt = (at: number) => { due.push({ at, fn: save }); };
  switch (mine) {
    case "saved": return json(save());
    case "refused": return json({ error: "too many requests" }, 429);
    case "fails, not saved": return json({ error: "internal error" }, 500);
    case "fails, but saved": save(); return json({ error: "internal error" }, 500);
    case "fails, saved at the last moment": saveAt(b.by - 1); return json({ error: "internal error" }, 500);
    case "reply lost, not saved": throw new TypeError("fetch failed");
    case "reply lost, but saved": save(); throw new TypeError("fetch failed");
    case "reply lost, saved at the last moment": saveAt(b.by - 1); throw new TypeError("fetch failed");
    case "reply lost, arrives after its time": saveAt(T + 3 * SETTLE); throw new TypeError("fetch failed");
    case "no reply in time, but saved": save(); return new Promise((_, no) => { (init.signal as AbortSignal).addEventListener("abort", () => no(new Error("aborted"))); });
  }
};
const FATES: Record<Fate, { how: "ok" | "refused" | "unsure"; saves: boolean; why: string | null }> = {
  "saved": { how: "ok", saves: true, why: null },
  "not even asked": { how: "refused", saves: false, why: ERR.network },
  "refused": { how: "refused", saves: false, why: "too many requests" },
  "fails, not saved": { how: "unsure", saves: false, why: "internal error" },
  "fails, but saved": { how: "unsure", saves: true, why: "internal error" },
  "fails, saved at the last moment": { how: "unsure", saves: true, why: "internal error" },
  "reply lost, not saved": { how: "unsure", saves: false, why: ERR.network },
  "reply lost, but saved": { how: "unsure", saves: true, why: ERR.network },
  "reply lost, saved at the last moment": { how: "unsure", saves: true, why: ERR.network },
  "reply lost, arrives after its time": { how: "unsure", saves: false, why: ERR.network },
  "no reply in time, but saved": { how: "unsure", saves: true, why: ERR.timeout },
};
const noteFor = (f: Fate, stopping: boolean, why = FATES[f].why): string | null => FATES[f].how === "ok" ? null
  : FATES[f].how === "refused" ? (stopping ? W.refusedStop : W.refused)(why) : (stopping ? W.notSureStop : W.notSure)(why ?? "");

const auth = () => fake.apiModule.supabase.auth;
const store = (s: object | null) => { if (s) auth().storage.setItem(STORAGE_KEY, JSON.stringify(s)); else auth().storage.removeItem(STORAGE_KEY); };
const hear = (s: object | null) => act(async () => { await auth()._notifyAllSubscribers(s ? "SIGNED_IN" : "SIGNED_OUT", s, false); });
const switchTo = async (s: object | null) => { store(s); await hear(s); };
let here = A;
let started = false;
/** The app opened afresh, nothing kept from before. */
async function open(path: string, s: object | null = fakeSession()) {
  fate = "saved"; holdAnswer = holdMe = holdBy = null; meFails = false; answers = 0; here = A; T = 0; due = [];
  if (!started) { started = true; await startApp({ url: `https://brain.example.test${path}`, session: s, openaiConsentVersion: V }); }
  else { await unmount(); store(s); sessionStorage.clear(); window.history.replaceState(null, "", path); await mount(); }
}
/** The page loaded again, with what this tab kept. */
const reload = async (path?: string) => { await unmount(); if (path) window.history.replaceState(null, "", path); await mount(); };
after(async () => { if (started) await stopApp(); });

const said = () => [...document.querySelectorAll('[data-testid="openai-not-saved"] p')].map(p => p.textContent);
const state = () => byTest("openai-state")?.textContent ?? null;
const bad: string[] = [];
let cellName = "", trail: string[] = [];
const no = (ok: unknown, what: string) => { if (!ok) bad.push(`${cellName}: ${what} | after ${trail.join(" > ")} | row ${db.rows.get(here)?.state ?? "none"}, page: ${said().join(" / ") || "no note"}; ${state() ?? "no card"}; ${byTest("openai-question") ? "asks" : "doesn't ask"}`); };
/** The rule, after every step. */
function step(what: string) { trail.push(what); rule(); }
function rule() {
  const t = document.body.textContent!, may = db.may(here);
  no(may || !(t.includes(W.isOn) || t.includes("recall sends text to OpenAI")), "says on, and it is off");
  no(!may || !(t.includes(W.isOff) || t.includes(W.leftover)), "says off, and it is on");
  no(new Set(said()).size === said().length, "says a failure twice");
}
/** Waits until the page has gone quiet, moving the clock on as long as anything waits for it. The rule holds at each of those moments too. */
const quiet = async () => {
  for (;;) {
    await act(async () => {
      const now = () => `${fake.calls.length} ${answers} ${document.body.textContent}`, from = Date.now();
      for (let was = now(), still = 0; still < 4 || consentOf(here)?.busy === "saving";) {
        if (Date.now() - from > 3000) { no(false, "never goes quiet"); return; }
        await sleep(1); const n = now(); still = n === was ? still + 1 : 0; was = n;
      }
    });
    if (!due.length) return;
    rule(); await act(async () => { next_(); });
  }
};
/** Exactly this, in the end. */
function exactly(want: { notes: (string | null)[]; shown?: "card" | "question" | "nothing" }) {
  no(JSON.stringify(said()) === JSON.stringify(want.notes.filter(Boolean)), `notes, wanted ${JSON.stringify(want.notes.filter(Boolean))}`);
  const v = db.view(here), shown = want.shown ?? (v.ask ? "question" : window.location.pathname === "/privacy" ? "card" : "nothing");
  no(!!byTest("openai-question") === (shown === "question"), `the question should ${shown === "question" ? "" : "not "}show`);
  no(state() === (shown === "card" ? (v.allowed ? W.isOn : W.isOff) : null), "the card is wrong");
}

const ACTIONS = {
  "the question, yes": { at: "/memories", from: null, agree: true, press: "openai-agree", source: "notice" },
  "the question, no": { at: "/memories", from: null, agree: false, press: "openai-decline", source: "notice" },
  "the first screen, yes": { at: "/welcome", from: null, agree: true, press: "openai-agree", source: "notice" },
  "the first screen, no": { at: "/welcome", from: null, agree: false, press: "openai-decline", source: "notice" },
  "settings, yes": { at: "/privacy", from: false, agree: true, press: "openai-agree", source: "settings" },
  "settings, stop": { at: "/privacy", from: true, agree: false, press: "openai-stop", source: "settings" },
} as const;
type Action = keyof typeof ACTIONS;
/** Where the person goes. On the first screen that is the introduction's own steps. */
const next = () => click(button(STRINGS.en.onboarding.next) ?? button(STRINGS.en.onboarding.skip));
const WAYS: Record<string, { app: (at: string) => Promise<void>; first: () => Promise<void> }> = {
  "stays": { app: async () => {}, first: async () => {} },
  "goes to another screen": { app: () => go("/todos"), first: next },
  "goes away and comes back": { app: async at => { await go("/todos"); await go(at); }, first: async () => { await next(); await next(); await click(byTest("onboarding-finish")); } },
  "goes to Admin": { app: () => go("/admin"), first: async () => { await next(); await next(); } },
  "leaves the app and opens it again": { app: () => reload(), first: () => reload() },
};
const setUp = (from: boolean | null, owners = [A]) => {
  db = new ConsentModel(V);
  for (const o of owners) if (from !== null) { db.answer(o, { agree: from, source: "settings", lang: "en" }); }
};
let cells = 0;
for (const name of Object.keys(ACTIONS) as Action[]) for (const when of ["while it is on its way", "after the reply"])
  test(`${name}, and going somewhere ${when}`, async () => {
    bad.length = 0;
    const a = ACTIONS[name], first = a.at === "/welcome", stopping = name === "settings, stop";
    for (const f of Object.keys(FATES) as Fate[]) for (const way of Object.keys(WAYS)) {
      cells++; cellName = `${f}, ${way}`; trail = [];
      setUp(a.from); onboarded = !first;
      const kept = db.log.length;
      await open(a.at);
      await until("the button", () => byTest(a.press)); step("open");
      const held = gate(); fate = f; if (f === "not even asked") holdBy = held.p; else holdAnswer = held.p;
      await answerIn(f === "no reply in time, but saved" ? 60 : 20_000, () => click(byTest(a.press))); step("press");
      const move = () => (first ? WAYS[way].first() : WAYS[way].app(a.at));
      const loadedWhileOut = when === "while it is on its way" && way.startsWith("leaves");
      if (when === "while it is on its way") { await move(); step("moved"); }
      await act(async () => { held.open(); await sleep(1); }); step("reply");
      await quiet(); step("quiet");
      if (when === "after the reply") { await move(); step("moved"); await quiet(); step("quiet"); }
      // Gone while the answer was out: the page can only say it doesn't know.
      const note = loadedWhileOut ? (stopping ? W.notSureStop : W.notSure)("") : noteFor(f, stopping);
      const elsewhere = window.location.pathname === "/admin";
      exactly({ notes: [note], ...(elsewhere ? { shown: "nothing" as const } : {}) });
      const want = FATES[f].saves ? (a.agree ? "agreed" : a.from ? "withdrawn" : "declined") : a.from === null ? null : a.from ? "agreed" : "declined";
      no((db.rows.get(A)?.state ?? null) === want && db.may(A) === (want === "agreed"), `the row, wanted ${want}`);
      no(JSON.stringify(db.log.slice(kept)) === JSON.stringify(FATES[f].saves ? [{ owner: A, state: want, version: V, source: a.source, lang: "en" }] : []), "the record");
      no(answers === (f === "not even asked" ? 0 : 1), `${answers} answers sent`);
      // Then Privacy & data says how it is, and once acknowledged the note is gone for good.
      onboarded = true;
      if (first) await reload("/privacy"); else await go("/privacy");
      await quiet(); step("privacy"); exactly({ notes: [note] });
      if (note) { await click(byTest("openai-not-saved-ok")); step("OK"); exactly({ notes: [] }); }
      await reload(); await quiet(); step("opened again"); exactly({ notes: [] });
      await switchTo(null); step("signed out"); no(!said().length, "raised again at an ordinary sign-out");
    }
    assert.deepEqual(bad, []);
  });

const ANSWERS: Fate[] = ["saved", "refused", "reply lost, arrives after its time", "reply lost, but saved"];
for (const from of [true, false]) test(`a slow, older /me against newer answers, starting ${from ? "on" : "off"}`, async () => {
  bad.length = 0;
  for (const one of ANSWERS) for (const two of [null, ...ANSWERS]) for (const arrives of ["while the first is on its way", "after the first", "after the second is sent", "in the end"]) {
    if (!two && arrives === "after the second is sent") continue;
    cells++; cellName = `${one}${two ? `, then ${two}` : ""}, the read arrives ${arrives}`; trail = [];
    setUp(from); onboarded = true;
    await open("/todos"); await until("the app", () => document.querySelector(".shell")); await quiet();
    const slow = gate(); holdMe = slow.p; await go("/privacy"); step("slow read starts");
    const arrive = async (at: string) => { if (at === arrives) { await act(async () => { slow.open(); await sleep(3); }); step("slow read arrives"); } };
    let note: string | null = null;
    for (const [i, f] of ([one, two].filter(Boolean) as Fate[]).entries()) {
      const stop = byTest("openai-stop"), agree = byTest("openai-agree");
      const held = gate(); fate = f; holdAnswer = held.p;
      await click(stop ?? agree); step(`press ${stop ? "stop" : "yes"}`);
      await arrive(i ? "after the second is sent" : "while the first is on its way");
      await act(async () => { held.open(); await sleep(1); }); step("reply");
      await quiet(); step("quiet"); note = noteFor(f, !!stop);
      if (!i) await arrive("after the first");
    }
    await arrive("in the end"); await quiet(); step("quiet");
    exactly({ notes: [note] });
    await go("/todos"); await go("/privacy"); await quiet(); step("away and back"); exactly({ notes: [note] });
  }
  assert.deepEqual(bad, []);
});

test("two accounts' failures: both stay, in order, until each is acknowledged, whatever the other does", async () => {
  bad.length = 0;
  const firsts = ["the sign-in changes first", "refused", "fails, not saved", "reply lost, not saved"] as const, seconds: Fate[] = ["saved", "refused", "fails, not saved", "reply lost, not saved"];
  for (const one of firsts) for (const two of seconds) for (const ok of ["neither", "the first", "the second", "both"]) {
    cells++; cellName = `A: ${one}, B: ${two}, acknowledges ${ok}`; trail = [];
    setUp(true); onboarded = true;
    await open("/privacy"); await until("the card", () => byTest("openai-stop"));
    if (one === "the sign-in changes first") store(fakeSession({ other: true })); else fate = one;
    await click(byTest("openai-stop")); await quiet(); step("A presses stop");
    const a = one === "the sign-in changes first" ? W.notStopped : noteFor(one, true);
    await switchTo(fakeSession({ other: true })); here = B; await until("B's question", () => byTest("openai-question")); step("B is here"); exactly({ notes: [a] });
    fate = two; await click(byTest("openai-agree")); await quiet(); step("B says yes");
    const b = noteFor(two, false);
    exactly({ notes: [a, b] });
    const oks = () => [...document.querySelectorAll('[data-testid="openai-not-saved-ok"]')];
    if (ok === "the second" || ok === "both") { if (b) await click(oks()[1]); step("OK to B's"); }
    if (ok === "the first" || ok === "both") { await click(oks()[0]); step("OK to A's"); }
    const left = [ok === "the first" || ok === "both" ? null : a, ok === "the second" || ok === "both" ? null : b];
    exactly({ notes: left });
    await go("/todos"); step("away"); exactly({ notes: left });
    await reload(); await quiet(); step("opened again"); exactly({ notes: left });
    await switchTo(fakeSession({ sid: "sid-3", n: 3 })); here = A; await quiet(); step("A is back"); exactly({ notes: left });
    // A's next answer that is saved settles A's, and only A's.
    fate = "saved"; await go("/privacy"); await quiet(); await click(byTest("openai-stop")); await quiet(); step("A stops"); exactly({ notes: [null, left[1]] });
    no(db.may(A) === false && db.may(B) === (two === "saved"), "who may");
  }
  assert.deepEqual(bad, []);
});

/** The person comes back to this tab. */
const back = () => act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as any); await sleep(1); });
for (const from of [true, false]) test(`another tab ${from ? "stops it" : "agrees"}, and the person comes back to Privacy: nothing is said until it is read`, async () => {
  bad.length = 0;
  for (const read of ["works", "fails", "fails, then works on Check again", "fails, and they answer"]) for (const at of ["/privacy", "/todos"]) {
    cells++; cellName = `reading it ${read}, at ${at}`; trail = [];
    setUp(from); onboarded = true;
    await open(at); await until("the app", () => document.querySelector(".shell")); await quiet(); step("open");
    db.answer(A, { agree: !from, source: "settings", lang: "en" });
    const held = gate(); holdMe = held.p; meFails = read !== "works";
    await back(); step("back");
    if (at === "/privacy") { no(state() === W.checking, "it should say it is checking"); no((byTest("openai-stop") as HTMLButtonElement)?.disabled, "nothing can be answered meanwhile"); }
    await act(async () => { held.open(); await sleep(1); }); await quiet(); step("read");
    if (at !== "/privacy") { await go("/privacy"); await quiet(); step("privacy"); }
    if (read === "works") { exactly({ notes: [] }); continue; }
    no(state() === W.unknown && !!byTest("openai-check") && !!byTest("openai-stop") && !byTest("openai-agree"), "it should say it can't tell, and offer a no");
    if (read === "fails") continue;
    if (read === "fails, and they answer") {
      // Refused: it was never known to be on, so it isn't said that it stayed on.
      fate = "refused"; await click(byTest("openai-stop")); await quiet(); step("stop, refused");
      no(JSON.stringify(said()) === JSON.stringify([W.refusedStopUnsure("too many requests")]), "the warning"); no(state() === W.unknown, "still unknown");
      store(fakeSession({ other: true })); fate = "saved"; await click(byTest("openai-stop")); await quiet(); step("stop, on another sign-in");
      no(JSON.stringify(said()) === JSON.stringify([W.notStoppedUnsure]), "the warning"); no(state() === W.unknown, "still unknown");
      store(fakeSession()); await click(byTest("openai-stop")); await quiet(); step("stop"); meFails = false;
      // The answer itself is the server's word, even while /me can't be read before it.
      await go("/todos"); await go("/privacy"); await quiet(); step("privacy again"); exactly({ notes: [] }); no(!db.may(A), "it is off"); continue;
    }
    meFails = false; await click(byTest("openai-check")); await quiet(); step("Check again"); exactly({ notes: [] });
  }
  assert.deepEqual(bad, []);
});

for (const from of [true, false]) test(`another window ${from ? "stops it" : "agrees"} while this one is in view, and the next read here fails: Privacy no longer goes by the old answer`, async () => {
  bad.length = 0; cells++; cellName = "in view all along"; trail = [];
  setUp(from); onboarded = true;
  await open("/privacy"); await until("the card", () => byTest("openai-card")); await quiet(); exactly({ notes: [] });
  db.answer(A, { agree: !from, source: "settings", lang: "en" }); meFails = true;
  await go("/todos"); await quiet(); await go("/privacy"); await quiet(); step("away and back, unread");
  no(state() === W.unknown, "it should say it can't tell");
  assert.deepEqual(bad, []);
});

test("one limit for the whole answer: held up anywhere, the page gives up in time, and nothing goes out after that", async () => {
  bad.length = 0;
  for (const where of ["asking by when", "reading the sign-in", "sending it", "refreshing the sign-in", "reading the reply"]) {
    cells++; cellName = where; trail = [];
    setUp(false); onboarded = true;
    await open("/privacy"); await until("the card", () => byTest("openai-agree"));
    const held = gate(), storage = auth().storage, read = storage.getItem, wasApi = fake.api, wasRefresh = fake.refresh;
    let went = 0;
    if (where === "asking by when") holdBy = held.p;
    fake.api = async (path, init) => {
      if (path !== "/openai-consent") {
        const reply = await wasApi(path, init);
        // The next sign-in to be read is the one the answer goes out on.
        if (path === "/openai-consent/by" && where === "reading the sign-in") Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: (k: string) => (k === STORAGE_KEY ? held.p.then(() => read.call(storage, k)) : read.call(storage, k)) });
        return reply;
      }
      went++;
      if (where === "sending it") { await held.p; throw new TypeError("fetch failed"); }
      if (where === "refreshing the sign-in") return json({ error: "unauthorized" }, 401);
      const reply = (await wasApi(path, init))!;
      return new Response(new ReadableStream({ start(c) { void held.p.then(async () => { c.enqueue(new Uint8Array(await reply.arrayBuffer())); c.close(); }); } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    if (where === "refreshing the sign-in") { auth().lastRefreshFailure = null; fake.refresh = async () => { await held.p; return json(fakeSession({ n: 1 })); }; }
    const from = Date.now();
    try {
      await answerIn(60, () => click(byTest("openai-agree")));
      await until("told", () => said().length); step("given up");
      no(Date.now() - from < 1500, "it took too long to give up");
      const sentBy = went;
      await act(async () => { held.open(); await sleep(15); }); step("let go");
      no(went === sentBy && went === (where === "asking by when" || where === "reading the sign-in" ? 0 : 1), `${went} went out`);
    } finally { Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: read }); fake.api = wasApi; fake.refresh = wasRefresh; }
    await quiet(); step("quiet");
    exactly({ notes: [where === "asking by when" ? W.refused(ERR.timeout) : W.notSure(ERR.timeout)] });
    no(db.may(A) === (where === "reading the reply"), "who may");
  }
  assert.deepEqual(bad, []);
});

/** What the auth server says to a sign-up. */
let signedUp: object | null = null;
function answerSignUps() {
  const inner = globalThis.fetch;
  const patched = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    return signedUp && url.startsWith(`${SUPABASE}/auth/v1/signup`) ? json(signedUp) : inner(input, init);
  }) as typeof fetch;
  globalThis.fetch = patched; (window as any).fetch = patched;
}
/** Signs up through the real form. */
async function signUp(reply: object) {
  if (!signedUp) answerSignUps();
  signedUp = reply;
  await until("the form", () => byTest("beta-signin"));
  await click([...document.querySelectorAll('[role="tab"]')][1] as HTMLElement);
  no(!/OpenAI/.test(document.body.textContent!), "the sign-up form speaks of OpenAI");
  for (const [type, v] of [["email", EMAIL], ["password", "correct horse battery staple"]]) await act(async () => {
    const el = document.querySelector(`input[type="${type}"]`) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
  });
  await click(byTest("beta-accept"));
  await click(document.querySelector('button[type="submit"]'));
}
const NEW = { ...fakeSession().user, identities: [{ id: "x" }] };
/** How the first session of a new account can start. */
const STARTS: Record<string, () => Promise<void>> = {
  "at once": async () => { await signUp({ ...fakeSession(), user: NEW }); },
  "confirmed in the same tab": async () => { await signUp(NEW); await until("the note", () => byTest("confirm-note")); store(fakeSession()); await reload("/"); },
  "confirmed in another tab": async () => { await signUp(NEW); await until("the note", () => byTest("confirm-note")); await switchTo(fakeSession()); },
  "confirmed in another browser": async () => { await signUp(NEW); await until("the note", () => byTest("confirm-note")); await open("/", fakeSession({ sid: "sid-9", n: 9 })); },
};
for (const start of Object.keys(STARTS)) test(`a new account, its first session ${start}: asked on the first screen, on every step, and after`, async () => {
  bad.length = 0;
  for (const answersAt of ["the first step", "the second step", "the last step", "after the introduction", "never"]) {
    cells++; cellName = answersAt; trail = [];
    setUp(null); onboarded = false;
    await open("/", null);
    await STARTS[start]();
    await until("the first screen", () => button(STRINGS.en.onboarding.next));
    await quiet(); step("first screen");
    no(!answers && !db.rows.size && !db.log.length && !db.may(A), "signing up recorded something");
    const screens: [string, (() => Promise<void>) | null][] = [["the first step", next], ["the second step", next], ["the last step", () => click(byTest("onboarding-finish"))], ["after the introduction", null]];
    let done = false;
    for (const [screen, onward] of screens) {
      exactly({ notes: [], shown: done ? "nothing" : "question" });
      if (screen === answersAt) {
        await click(byTest("openai-agree")); await quiet(); step(`yes at ${screen}`); done = true;
        exactly({ notes: [], shown: "nothing" });
        no(onward === null || /welcome/.test(window.location.pathname), "the introduction goes on");
      }
      if (onward) { await onward(); await quiet(); step(`past ${screen}`); }
    }
    no(!!document.querySelector(".shell"), "the app opened");
    no(answers === (done ? 1 : 0) && db.log.length === (done ? 1 : 0) && db.may(A) === done, "exactly the answer given is recorded");
  }
  assert.deepEqual(bad, []);
});
test("opened again while the server may still be saving: the card says it is checking, and then how it is", async () => {
  bad.length = 0; cellName = "opened again too soon"; trail = [];
    setUp(true); onboarded = true;
    await open("/privacy"); await until("the card", () => byTest("openai-stop"));
    const held = gate(); holdAnswer = held.p;
    await click(byTest("openai-stop")); await reload();
    await until("the card again", () => state());
    assert.equal(state(), W.checking);
    assert.equal((byTest("openai-stop") as HTMLButtonElement).disabled, true);
    assert.deepEqual(said(), [W.notSureStop("")]);
    await act(async () => { held.open(); await sleep(3); });
    await go("/todos"); await go("/privacy"); await act(() => sleep(5));
    assert.equal(state(), W.checking, "a read that came too soon settles nothing");
    await quiet();
    exactly({ notes: [W.notSureStop("")] });
    assert.equal(state(), W.isOff);
    assert.deepEqual(bad, []);
});
test("the table is complete", () => { assert.equal(cells, 6 * 2 * 11 * 5 + 2 * (4 * 5 * 4 - 4) + 4 * 4 * 4 + 4 * 5 + 2 * 4 * 2 + 2 + 5); });
