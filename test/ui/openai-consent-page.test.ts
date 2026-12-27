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
const REAL = 20_000;
consentClock.answerMs = REAL;
// Read again only when a test says so.
const NEVER = 1e9;
consentClock.pollMs = NEVER;

let db = new ConsentModel(V);
/** Only an answer that is never replied to runs into this, in real time. */
const answerIn = async (ms: number, fn: () => Promise<void>) => { consentClock.answerMs = ms; try { await fn(); } finally { consentClock.answerMs = REAL; } };
/** What the server does with the next answer, and when. */
type Fate = "saved" | "refused" | "fails, not saved" | "fails, but saved" | "fails, held up in the database" | "reply lost, not saved" | "reply lost, but saved" | "reply lost, held up in the database" | "reply lost, arrives after all" | "no reply in time, but saved";
let fate: Fate = "saved";
/** Holds the next answer, or the next /me, until it is let go. */
let holdAnswer: Promise<void> | null = null, holdMe: Promise<void> | null = null, holdCheck: Promise<void> | null = null, holdReply: Promise<void> | null = null;
/** An answer held up in the database: a check or a look waits for a yes, and the same no sent again waits for the first. Null when nothing is. */
let inDb: (() => void) | null = null;
/** Answers still on their way when the page has long gone on: they arrive at the end of quiet(). */
let stragglers: (() => void)[] = [];
/** "no reply in time, but saved" is saved as it arrives. Saved only when it is let go, a slow machine's page may have
 *  given up before that and asked for a new ticket, which rightly rules a yes out: another case altogether. */
let savedAtOnce = false;
/** Reading, or checking, fails until this is put back. */
let meFails = false, checkFails = false, checks = 0, looks = 0;
/** answers: as the person gave them. finished: a lost no sent again by the page itself. */
let answers = 0, finished = 0, onboarded = true;
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };
/** A no the page has sent before is that one being finished: it is the very same request. */
const triedNos = new Set<string>();
const again = (b: any) => b.agree === false && triedNos.size === triedNos.add(b.id).size;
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
  const letIn = () => { const held = inDb; inDb = null; held?.(); };
  if (path === "/openai-consent/check") {
    checks++;
    const b = JSON.parse(String(init.body)), h = holdCheck; holdCheck = null; await h;
    if (b.account !== who) return json({ error: "this page shows another account", code: "account_changed" }, 409);
    if (checkFails) return json({ error: "internal error" }, 500);
    letIn();
    const told = json(db.check(who!)), late = holdReply; holdReply = null; await late;
    return told;
  }
  if (path !== "/openai-consent") return;
  if (init.body === undefined) {
    looks++;
    if (!who) return json({ error: "unauthorized" }, 401);
    if (meFails) throw new TypeError("fetch failed");
    if (checkFails) return json({ error: "internal error" }, 500);
    letIn();
    return json(db.view(who));
  }
  if (again(JSON.parse(String(init.body)))) {
    finished++;
    const h = holdCheck; holdCheck = null; await h;
    if (checkFails) return json({ error: "internal error" }, 500);
    letIn();
    return json(db.answer(who!, JSON.parse(String(init.body)))!);
  }
  answers++;
  const b = JSON.parse(String(init.body)), mine = fate, h = holdAnswer;
  holdAnswer = null;
  const save = () => db.answer(who!, b);
  const early = mine === "no reply in time, but saved" && savedAtOnce;
  if (early) save();
  await h;
  switch (mine) {
    case "saved": { const v = save(); return v ? json(v) : json({ error: OUTDATED, code: "answer_outdated" }, 409); }
    case "refused": return json({ error: "too many requests" }, 429);
    case "fails, not saved": return json({ error: "internal error" }, 500);
    case "fails, but saved": save(); return json({ error: "internal error" }, 500);
    case "fails, held up in the database": inDb = save; return json({ error: "internal error" }, 500);
    case "reply lost, not saved": throw new TypeError("fetch failed");
    case "reply lost, but saved": save(); throw new TypeError("fetch failed");
    case "reply lost, held up in the database": inDb = save; throw new TypeError("fetch failed");
    case "reply lost, arrives after all": stragglers.push(save); throw new TypeError("fetch failed");
    case "no reply in time, but saved": if (!early) save(); return new Promise((_, no) => { (init.signal as AbortSignal).addEventListener("abort", () => no(new Error("aborted"))); if (init.signal!.aborted) no(new Error("aborted")); });
  }
};
const FATES: Record<Fate, { how: "ok" | "refused" | "unsure"; saves: boolean; why: string | null }> = {
  "saved": { how: "ok", saves: true, why: null },
  "refused": { how: "refused", saves: false, why: "too many requests" },
  "fails, not saved": { how: "unsure", saves: false, why: "internal error" },
  "fails, but saved": { how: "unsure", saves: true, why: "internal error" },
  "fails, held up in the database": { how: "unsure", saves: true, why: "internal error" },
  "reply lost, not saved": { how: "unsure", saves: false, why: ERR.network },
  "reply lost, but saved": { how: "unsure", saves: true, why: ERR.network },
  "reply lost, held up in the database": { how: "unsure", saves: true, why: ERR.network },
  // A yes is ruled out by then; a no was saved as it was finished.
  "reply lost, arrives after all": { how: "unsure", saves: false, why: ERR.network },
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
  fate = "saved"; holdAnswer = holdMe = holdCheck = holdReply = null; inDb = null; stragglers = []; meFails = checkFails = false; answers = finished = checks = looks = 0; here = A;
  if (!started) { started = true; await startApp({ url: `https://brain.example.test${path}`, session: s, openaiConsentVersion: V }); }
  // This made-up server never saves the tour or the Terms, so a skipped tour, or what a sign-up form ticked, would wait here for good and change how the next page opens.
  else { await unmount(); store(s); sessionStorage.clear(); for (const k of Object.keys(localStorage)) if (/^pending-(?:tour-done-|legal-accept$)/.test(k)) localStorage.removeItem(k); window.history.replaceState(null, "", path); await mount(); }
}
/** The page loaded again, with what this tab kept. */
const reload = async (path?: string) => { await unmount(); if (path) window.history.replaceState(null, "", path); await mount(); };
after(async () => { if (started) await stopApp(); });

const said = () => [...document.querySelectorAll('[data-testid="openai-not-saved"] p')].map(p => p.textContent);
const state = () => byTest("openai-state")?.textContent ?? null;
const bad: string[] = [];
let cellName = "", trail: string[] = [];
const no = (ok: unknown, what: string) => { if (!ok) bad.push(`${cellName}: ${what} | after ${trail.join(" > ")} | it is ${db.state(here)}, page: ${said().join(" / ") || "no note"}; ${state() ?? "no card"}; ${byTest("openai-question") ? "asks" : "doesn't ask"}`); };
/** The rule, after every step. */
function step(what: string) { trail.push(what); rule(); }
function rule() {
  const t = document.body.textContent!, may = db.may(here);
  no(may || !(t.includes(W.isOn) || t.includes("recall sends text to OpenAI")), "says on, and it is off");
  no(!may || !(t.includes(W.isOff) || t.includes(W.leftover)), "says off, and it is on");
  no(new Set(said()).size === said().length, "says a failure twice");
}
/** Waits until the page has gone quiet, and then lets what was still on its way arrive. The rule holds after that too. */
const quiet = async () => {
  await act(async () => {
    const now = () => `${fake.calls.length} ${answers} ${finished} ${checks} ${looks} ${document.body.textContent}`, from = Date.now();
    for (let was = now(), still = 0; still < 4 || consentOf(here)?.busy === "saving";) {
      if (Date.now() - from > 3000) { no(false, "never goes quiet"); return; }
      await sleep(1); const n = now(); still = n === was ? still + 1 : 0; was = n;
    }
  });
  rule();
  for (const arrives of stragglers.splice(0)) { arrives(); rule(); }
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
const next = () => click(byTest("tour-skip") ?? button(STRINGS.en.onboarding.next) ?? button(STRINGS.en.onboarding.skip));
const WAYS: Record<string, { app: (at: string) => Promise<void>; first: () => Promise<void> }> = {
  "stays": { app: async () => {}, first: async () => {} },
  "goes to another screen": { app: () => go("/todos"), first: next },
  "goes away and comes back": { app: async at => { await go("/todos"); await go(at); }, first: async () => { await next(); await next(); await click(byTest("onboarding-finish")); } },
  "goes to Admin": { app: () => go("/admin"), first: async () => { await next(); await next(); } },
  "leaves the app and opens it again": { app: () => reload(), first: () => reload() },
};
const button_ = (id: string) => { const b = byTest(id) as HTMLButtonElement | null; return b && !b.disabled && b; };
const setUp = (from: boolean | null, owners = [A]) => {
  db = new ConsentModel(V);
  for (const o of owners) if (from !== null) { db.answer(o, { agree: from, source: "settings", lang: "en" }); }
};
const OUTDATED = "this was answered or opened somewhere else after the page showed it, so this yes was not saved";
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
      await until("the button", () => button_(a.press)); step("open");
      const held = gate(); fate = f; holdAnswer = held.p;
      const loadedWhileOut = when === "while it is on its way" && way.startsWith("leaves");
      // Opened again before it was saved is what that way is about.
      savedAtOnce = !loadedWhileOut;
      await answerIn(f === "no reply in time, but saved" ? 60 : 20_000, () => click(byTest(a.press))); step("press");
      const move = () => (first ? WAYS[way].first() : WAYS[way].app(a.at));
      if (when === "while it is on its way") { await move(); step("moved"); }
      await act(async () => { held.open(); await sleep(1); }); step("reply");
      await quiet(); step("quiet");
      if (when === "after the reply") { await move(); step("moved"); await quiet(); step("quiet"); }
      // Gone while the answer was out: the page can only say it doesn't know.
      const note = loadedWhileOut ? (stopping ? W.notSureStop : W.notSure)("") : noteFor(f, stopping);
      const elsewhere = window.location.pathname === "/admin";
      exactly({ notes: [note], ...(elsewhere ? { shown: "nothing" as const } : {}) });
      // A no whose reply was lost is saved in the end, however it was lost: the page finishes it.
      // Opened again while it was still on its way: checked or finished then, so a yes is ruled out and a no is saved, whatever came of it after that.
      const saves = loadedWhileOut ? !a.agree : FATES[f].saves || (!a.agree && FATES[f].how === "unsure");
      const want = saves ? (a.agree ? "agreed" : a.from ? "withdrawn" : "declined") : a.from === null ? "none" : a.from ? "agreed" : "declined";
      no(db.state(A) === want && db.may(A) === (want === "agreed"), `the row, wanted ${want}`);
      no(JSON.stringify(db.log.slice(kept)) === JSON.stringify(saves ? [{ owner: A, state: want, version: V, source: a.source, lang: "en" }] : []), "the record");
      no(answers === 1, `${answers} answers sent`);
      // Only a lost no is sent again, and once.
      no(finished === (!a.agree && (loadedWhileOut || FATES[f].how === "unsure") ? 1 : 0), `finished ${finished} times`);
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

const ANSWERS: Fate[] = ["saved", "refused", "reply lost, arrives after all", "reply lost, but saved"];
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
      await until("something to press", () => button_("openai-stop") || button_("openai-agree"));
      const stop = byTest("openai-stop"), agree = byTest("openai-agree");
      const held = gate(); fate = f; holdAnswer = held.p;
      await click(stop ?? agree); step(`press ${stop ? "stop" : "yes"}`);
      await arrive(i ? "after the second is sent" : "while the first is on its way");
      await act(async () => { held.open(); await sleep(1); }); step("reply");
      await quiet(); step("quiet");
      note = noteFor(f, !!stop);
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
    await switchTo(fakeSession({ other: true })); here = B; await until("B's question", () => byTest("openai-question") && button_("openai-agree")); step("B is here"); exactly({ notes: [a] });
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
    // A stop whose reply was lost was saved once A was back here, so the next answer is a yes; after the others it is the stop again.
    fate = "saved"; await go("/privacy"); await quiet(); const again = FATES[one as Fate]?.how === "unsure";
    await click(byTest(again ? "openai-agree" : "openai-stop")); await quiet(); step("A answers again"); exactly({ notes: [null, left[1]] });
    no(db.may(A) === again && db.may(B) === (two === "saved"), "who may");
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
  for (const where of ["reading the sign-in", "sending it", "refreshing the sign-in", "reading the reply"]) {
    cells++; cellName = where; trail = [];
    setUp(false); onboarded = true;
    await open("/privacy"); await until("the card", () => button_("openai-agree"));
    const held = gate(), storage = auth().storage, read = storage.getItem, wasApi = fake.api, wasRefresh = fake.refresh;
    let went = 0;
    fake.api = async (path, init) => {
      if (path !== "/openai-consent" || init.body === undefined) return wasApi(path, init);
      went++;
      if (where === "sending it") { await held.p; throw new TypeError("fetch failed"); }
      if (where === "refreshing the sign-in") return json({ error: "unauthorized" }, 401);
      const reply = (await wasApi(path, init))!;
      return new Response(new ReadableStream({ start(c) { void held.p.then(async () => { c.enqueue(new Uint8Array(await reply.arrayBuffer())); c.close(); }); } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    if (where === "refreshing the sign-in") { auth().lastRefreshFailure = null; fake.refresh = async () => { await held.p; return json(fakeSession({ n: 1 })); }; }
    // The sign-in the answer goes out on is the next one to be read, once.
    if (where === "reading the sign-in") Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: (k: string) => {
      if (k !== STORAGE_KEY) return read.call(storage, k);
      Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: read });
      return held.p.then(() => read.call(storage, k));
    } });
    const from = Date.now();
    try {
      await answerIn(60, () => click(byTest("openai-agree")));
      await until("told", () => said().length); step("given up");
      no(Date.now() - from < 1500, "it took too long to give up");
      const sentBy = went;
      await act(async () => { held.open(); await sleep(15); }); step("let go");
      no(went === sentBy && went === (where === "reading the sign-in" ? 0 : 1), `${went} went out`);
    } finally { Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: read }); fake.api = wasApi; fake.refresh = wasRefresh; }
    await quiet(); step("quiet");
    // Checking was held up with it: it can't tell until asked again.
    if (byTest("openai-check")) { no(state() === W.unknown, "it should say it can't tell"); await click(byTest("openai-check")); await quiet(); step("Check again"); }
    exactly({ notes: [W.notSure(ERR.timeout)] });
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
  await click(byTest("accept-terms")); await click(byTest("accept-privacy"));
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
    no(!answers && db.state(A) === "none" && !db.log.length && !db.may(A), "signing up recorded something");
    const screens: [string, (() => Promise<void>) | null][] = [["the first step", next], ["the second step", next], ["the last step", () => click(byTest("onboarding-finish"))], ["after the introduction", null]];
    let done = false;
    for (const [screen, onward] of screens) {
      exactly({ notes: [], shown: done ? "nothing" : "question" });
      if (screen === answersAt) {
        await click(button_("openai-agree") || null); await quiet(); step(`yes at ${screen}`); done = true;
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
  const held = gate(), finishing = gate(); holdAnswer = held.p; holdCheck = finishing.p;
  await click(byTest("openai-stop")); await reload();
  await until("the card again", () => state());
  assert.equal(state(), W.checking);
  assert.equal((byTest("openai-stop") as HTMLButtonElement).disabled, true);
  assert.deepEqual(said(), [W.notSureStop("")]);
  await go("/todos"); await go("/privacy"); await act(() => sleep(5));
  assert.equal(state(), W.checking, "a read alone says nothing for certain");
  await act(async () => { finishing.open(); await sleep(3); });
  await quiet(); exactly({ notes: [W.notSureStop("")] });
  assert.equal(state(), W.isOff, "the lost no was saved as it was finished");
  // The first one gets there after all: the same no, so nothing changes.
  await act(async () => { held.open(); await sleep(3); }); await quiet();
  exactly({ notes: [W.notSureStop("")] });
  assert.deepEqual([db.log.length, bad], [2, []]);
});

/** Another window's answer, or another window opening Privacy & data. Nothing tells this page. */
const OTHERS: Record<string, () => void> = {
  "a no in another tab": () => { db.answer(A, { agree: false, source: "settings", lang: "en" }); },
  "a yes and then a no in another tab": () => { db.answer(A, { agree: true, source: "settings", lang: "en" }); db.answer(A, { agree: false, source: "settings", lang: "en" }); },
  "Privacy opened in another tab": () => { db.check(A); },
};
for (const name of ["the question, yes", "the first screen, yes", "settings, yes"] as Action[]) test(`${name}: refused when something newer happened in another tab, and the page then says how it is`, async () => {
  bad.length = 0;
  for (const [what, happens] of Object.entries(OTHERS)) for (const when of ["before the press", "while it is on its way"]) {
    cells++; cellName = `${what}, ${when}`; trail = [];
    const a = ACTIONS[name]; setUp(a.from); onboarded = a.at !== "/welcome";
    await open(a.at); await until("the button", () => button_(a.press)); await quiet(); step("open");
    if (when === "before the press") happens();
    const held = gate(); holdAnswer = held.p; await click(byTest(a.press)); step("press");
    if (when !== "before the press") happens();
    const kept = db.log.length;
    await act(async () => { held.open(); await sleep(1); }); await quiet(); step("reply");
    exactly({ notes: [W.refused(OUTDATED)] });
    no(!db.may(A) && db.log.length === kept, "the older yes was saved");
    // Given again on what the page shows now, it is saved, and the note goes.
    onboarded = true; if (a.at === "/welcome") await reload("/privacy"); else await go("/privacy");
    await quiet(); await click(byTest("openai-agree")); await quiet(); step("yes again");
    exactly({ notes: [] }); no(db.may(A), "the new yes counts");
  }
  assert.deepEqual(bad, []);
});

/** Another window that looked before, so it has a ticket, and what it does with it here. */
const HELD_ELSEWHERE = ["is never given", "comes after this page looked", "is held up in the database", "is held up for longer than anyone waits, then Check again", "is held up for longer than anyone waits, then this page reads again by itself",
  "is held up for longer than anyone waits, then the person leaves and comes back", "is held up for longer than anyone waits, then another screen and back", "gets no answer in time, then Check again"] as const;
test("Privacy says off only once no yes given before in another window can land, and when it can't find out it says that", async () => {
  bad.length = 0;
  for (const how of HELD_ELSEWHERE) {
    cells++; cellName = `the other window's yes ${how}`; trail = [];
    setUp(false); onboarded = true;
    const ticket = db.check(A).ticket!;
    await open("/todos"); await until("the app", () => document.querySelector(".shell")); await quiet();
    no(checks === 0 && looks === 0, "asked with nobody looking");
    const save = db.begin(A, { ticket, source: "settings", lang: "en" })!, long = how.includes("longer"), late = how.startsWith("gets");
    if (how === "is held up in the database") inDb = save;
    const held = gate(); holdCheck = held.p; checkFails = long;
    if (late) consentClock.answerMs = 60;
    await go("/privacy"); await act(() => sleep(3)); step("privacy");
    no(state() === W.checking && (byTest("openai-agree") as HTMLButtonElement)?.disabled, "it should be checking");
    if (late) { await until("given up", () => state() === W.unknown); consentClock.answerMs = REAL; }
    else await act(async () => { held.open(); await sleep(1); });
    await quiet(); step("told or not");
    if (long || late) {
      no(state() === W.unknown && !!byTest("openai-check") && !!byTest("openai-stop") && !byTest("openai-agree"), "it should say it can't tell, and offer a no");
      save(); rule(); checkFails = false;
      if (how.endsWith("Check again")) await click(byTest("openai-check"));
      else if (how.endsWith("comes back")) await back();
      else if (how.endsWith("itself")) await polled(async () => { await until("read by itself", () => state() === W.isOn); });
      else { await go("/todos"); await go("/privacy"); }
      await quiet(); step("tried again"); exactly({ notes: [] }); no(db.may(A), "the yes came first, and counts"); continue;
    }
    exactly({ notes: [] }); no(db.may(A) === (how === "is held up in the database"), "who may");
    if (how === "comes after this page looked") { no(db.answer(A, { agree: true, source: "settings", lang: "en", ticket }) === null, "the older yes was saved after the page said off"); rule(); exactly({ notes: [] }); }
    // It isn't checked again while nothing changes.
    const n = checks; await go("/todos"); await go("/privacy"); await quiet(); step("away and back"); no(checks === n, "checked again for nothing"); exactly({ notes: [] });
  }
  assert.deepEqual(bad, []);
});

test("two windows open Privacy at once, and the other one's yes is being saved as this one hears that it is off: it doesn't say so", async () => {
  bad.length = 0;
  for (const theirs of ["is held up in the database", "is held up for longer than anyone waits", "is saved already"]) for (const from of [false, null]) {
    cells++; cellName = `${from === null ? "never answered" : "off"}, their yes ${theirs}`; trail = [];
    setUp(from); onboarded = true;
    // This page looked first; its reply is still on its way when the other window looks, and says yes.
    const reply = gate(), opened = open("/privacy"); holdReply = reply.p; await opened;
    await until("this page's check", () => checks === 1); step("privacy");
    const save = db.begin(A, { ticket: db.check(A).ticket!, source: "settings", lang: "en" })!;
    if (theirs === "is saved already") save(); else if (theirs.endsWith("database")) inDb = save; else checkFails = true;
    await act(async () => { reply.open(); await sleep(1); }); step("told it is off");
    await quiet(); step("quiet"); no(state() !== W.isOff, "says off over a yes that is being saved");
    if (checkFails) { no(from === null ? !byTest("openai-question") || !button_("openai-agree") : state() === W.unknown, "it should say it can't tell"); save(); rule(); checkFails = false; await back(); await quiet(); step("back"); }
    exactly({ notes: [] }); no(db.may(A), "their yes counts");
  }
  assert.deepEqual(bad, []);
});

/** Lets the card read by itself, often, while `fn` runs. */
async function polled(fn: () => Promise<void>) {
  consentClock.pollMs = 10;
  // The card starts its clock as it opens.
  try { await go("/todos"); await go("/privacy"); await fn(); } finally { consentClock.pollMs = NEVER; }
}
test("while the card is on screen it follows what other windows do, by itself; elsewhere, and in a hidden tab, nothing is read", async () => {
  bad.length = 0; cells++; cellName = "on screen"; trail = [];
  setUp(false); onboarded = true;
  await open("/privacy"); await until("the card", () => button_("openai-agree"));
  await polled(async () => {
    const says = (what: string, want: string) => until(what, () => state() === want);
    await says("off", W.isOff);
    db.answer(A, { agree: true, source: "settings", lang: "en" }); await says("on, agreed elsewhere", W.isOn); step("agreed elsewhere");
    db.answer(A, { agree: false, source: "settings", lang: "en" }); await says("off, stopped elsewhere", W.isOff); step("stopped elsewhere");
    // Another window looks: this one keeps saying off, which is so, and leaves that ticket alone.
    await until("a ticket", () => button_("openai-agree"));
    const theirs = db.check(A).ticket!, n = checks, was = looks;
    await until("a few more reads", () => looks > was + 3); no(checks === n && state() === W.isOff, "it took the ticket back"); step("looked at elsewhere");
    db.answer(A, { agree: true, source: "settings", lang: "en", ticket: theirs }); await says("on", W.isOn);
    meFails = true; await says("can't tell", W.unknown); meFails = false; await says("on again, by itself", W.isOn); step("one read failed");
    // An answer of its own on its way isn't talked over.
    const held = gate(); holdAnswer = held.p; await click(byTest("openai-stop")); await act(() => sleep(40)); no(state() === W.saving, "it should be saving");
    await act(async () => { held.open(); await sleep(1); }); await says("off", W.isOff); step("stopped here");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try { await act(() => sleep(30)); const m = looks; await act(() => sleep(60)); no(looks === m, "read in a hidden tab"); } finally { delete (document as any).visibilityState; }
    await go("/todos"); await act(() => sleep(30)); const m = looks; await act(() => sleep(60)); no(looks === m, "read with the card gone");
  });
  assert.deepEqual(bad, []);
});
test("the table is complete", () => { assert.equal(cells, 6 * 2 * 10 * 5 + 2 * (4 * 5 * 4 - 4) + 4 * 4 * 4 + 4 * 5 + 2 * 4 * 2 + 2 + 4 + 3 * 3 * 2 + 8 + 3 * 2 + 1); });
