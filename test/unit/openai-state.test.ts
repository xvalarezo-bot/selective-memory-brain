// What the page may say about OpenAI, in every order things can happen: up to
// two answers with every outcome, a slow read of /me placed at every point
// around them, reads and checks that work, fail or drag on, the page reloaded
// at every point, another tab changing the answer at every point before the
// person comes back, or with this page in view and reading after it, and another tab's yes, given before all of this, arriving
// at every point. One rule, checked after every step: the page never says on
// while the account hasn't agreed, nor off while it has. Pure state, no page;
// the server is consent-model.ts, which the real one is held to.
//
// Then Privacy & data opened here while a yes from another window is looked
// for, given, taken by the database and committed, each at every point between
// two of this page's own requests, their answers and their replies.
//
// One case is left, on the safe side, and counted: a no whose reply was lost,
// and that this page couldn't finish either, arrives only after a newer yes
// from another tab. A no counts, so nothing is sent, and this page says on
// until it next reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { acknowledge, answerStarted, cameBack, checkConsent, consentOf, noticesNow, readConsentWith, readFailed, readFinished, readStarted, askStarted, startConsent, toAsk, type HowItFailed, type OpenAIAnswer, type Read, type Stop, type Stopping } from "../../web/src/openai-state.js";
import { ConsentModel } from "../e2e/consent-model.js";

const items = new Map<string, string>();
(globalThis as any).sessionStorage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); }, removeItem: (k: string) => { items.delete(k); } };

const A = "account-a", B = "account-b";
const V = "v";
const answer = (agreed: boolean, state?: "unknown"): OpenAIAnswer => ({ state: state ?? (agreed ? "agreed" : "withdrawn"), version: V, allowed: !state && agreed, ask: false, clearing: false, rev: 1, open: false });
const claim = (id = A) => { const v = consentOf(id); return !v || v.busy || v.unsure ? "none" : v.openai.allowed ? "on" : v.off ? "off" : "none"; };

/** What can come of an answer: how it ends for the page, and when it gets to the server, if it does. */
const OUTCOMES = {
  "saved": { how: null, saves: "before" }, "refused": { how: "refused", saves: null }, "stopped by a switch": { how: "switched", saves: null },
  "no reply, never arrives": { how: "lost", saves: null }, "no reply, arrived before": { how: "lost", saves: "before" }, "no reply, arrives after the page gave up": { how: "lost", saves: "after" },
} as const satisfies Record<string, { how: HowItFailed | null; saves: "before" | "after" | null }>;
type Outcome = keyof typeof OUTCOMES;
/** What the page asks for by itself (a check, a lost no finished): at once; the reply only at the next step; the whole of it only at the next step; or never. */
const SETTLES = ["works", "replies late", "is done late", "fails"] as const;
interface History {
  first: boolean; outcomes: Outcome[]; readsWork: boolean; settles: typeof SETTLES[number];
  /** Where a slow read starts, is answered by the server and arrives. */
  slow?: [number, number, number];
  /** Where the page is loaded again; where another tab changes the answer and the person comes back here; where another tab's older yes arrives;
   *  where another window changes the answer with this one in view, and this page then reads for reasons of its own. */
  reload?: number; elsewhere?: number; stray?: number; unseen?: number;
}
let lateNos = 0;
/** Plays one history. */
function play({ first, outcomes, readsWork, settles, slow, reload, elsewhere, stray, unseen }: History): string[] {
  items.clear(); startConsent();
  const server = new ConsentModel(V), say = (agree: boolean, over: { ticket?: string; id?: string } = {}) => server.answer(A, { agree, source: "settings", lang: "en", ...over });
  say(true); if (!first) say(false);
  // Another window's, from before all of this.
  const older = server.check(A).ticket ?? "none";
  let step = 0, slowRead: Read | null = null, slowSaw = server.view(A), wantsRead = false, lateSettle: (() => void) | null = null;
  const bad: string[] = [], log: string[] = [];
  const check = (what: string) => {
    log.push(`${what}:${claim()}`);
    if (claim() === "on" && !server.may(A)) bad.push(`says on, but it's off, after ${log.join(" ")}`);
    if (claim() === "off" && server.may(A)) bad.push(`says off, but it's on, after ${log.join(" ")}`);
  };
  /** `meanwhile`: what else arrives before it is answered. */
  const freshRead = (meanwhile = () => {}) => { const r = readStarted(A); check("reading"); meanwhile(); if (readsWork) readFinished(r, A, server.view(A)); else readFailed(r); check(readsWork ? "read" : "read fails"); };
  readConsentWith(() => { wantsRead = true; });
  /** What the app does by itself: read when it is asked to, and ask what toAsk says (openai.tsx), with Privacy & data open. */
  const app = (mode = settles) => {
    for (let i = 0; ; i++) {
      if (i > 20) { bad.push(`never comes to rest, after ${log.slice(-12).join(" ")}`); return; }
      if (wantsRead) { wantsRead = false; freshRead(); continue; }
      const what = toAsk(A, true);
      if (!what) return;
      const q = askStarted(A, what); check("asking");
      const run = () => (what === "check" ? server.check(A) : what === "look" ? server.view(A) : server.answer(A, { agree: false, ...what.stop })!);
      if (mode === "works") q.done(run());
      else if (mode === "fails") q.failed();
      else { const now = mode === "replies late" ? run() : null; lateSettle = () => { q.done(now ?? run()); check("told late"); }; return; }
      check("told");
    }
  };
  const lateArrives = () => { const l = lateSettle; lateSettle = null; l?.(); };
  readFinished(readStarted(A), A, server.view(A)); check("read"); app();
  const slowArrives = () => { if (slowRead) { readFinished(slowRead, A, slowSaw); slowRead = null; check("slow read"); } };
  /** Everything that isn't the answers happens between two of their steps. */
  const between = () => {
    if (stray === step) { say(true, { ticket: older }); check("another tab's older yes arrives"); }
    if (elsewhere === step) { say(!server.may(A)); cameBack(A); check("back from another tab"); freshRead(() => { if (slow && slow[1] < step && slow[2] === step) slowArrives(); }); }
    if (unseen === step) { const r = readStarted(A); say(!server.may(A)); if (readsWork) readFinished(r, A, server.view(A)); else readFailed(r); check("read after another window changed it"); }
    if (reload === step) { startConsent(); lateSettle = null; wantsRead = false; check("reload"); freshRead(); check("read after it"); }
    if (slow) {
      if (slow[0] === step) slowRead = readStarted(A);
      if (slow[1] === step) slowSaw = server.view(A);
      if (slow[2] === step) slowArrives();
    }
    // What settling says arrives after all that.
    lateArrives(); app();
    step++;
  };
  let last: { how: HowItFailed | null; stopping: Stopping } | null = null;
  for (const o of outcomes) {
    const { how, saves } = OUTCOMES[o];
    // The buttons don't work while the page is busy.
    for (let i = 0; i < 5 && (lateSettle || consentOf(A)?.busy); i++) { lateArrives(); app(); }
    const v = consentOf(A);
    // While it can't tell, only a no can be given.
    const agree = !!v && !v.unsure && !v.openai.allowed, stopping: Stopping = agree || !v ? false : v.unsure ? "unknown" : v.openai.allowed ? "on" : false;
    const page = step, ticket = v?.ticket ?? "none", stop: Stop = { id: `mine-${step}`, source: "settings", lang: "en", seen: v?.openai.rev ?? 0 };
    if (agree && v && !v.busy && !v.ticket) bad.push(`offers a yes with no ticket for it, after ${log.join(" ")}`);
    const over = agree ? { ticket } : { id: stop.id };
    const sent = answerStarted(A, stopping, agree ? undefined : stop);
    check(`press ${agree ? "yes" : "no"}, ${o}`); between();
    const told = saves === "before" ? say(agree, over) : server.view(A);
    check("server"); between();
    // A yes given on a page that was out of date by then is refused, and the page reads again.
    const really = how ?? (told ? null : "refused");
    if (really) sent.failed(really, null); else { sent.saved(told!); check("told"); if (slow && slow[1] < step && slow[2] === step) slowArrives(); freshRead(); }
    if (!how && really) { cameBack(A); checkConsent(A); }
    const gone = reload !== undefined && reload >= page && reload < step;
    last = gone ? { how: "lost", stopping } : { how: really, stopping };
    check("reply"); app(); between();
    if (saves === "after") {
      const was = server.may(A); say(agree, over);
      if (!agree && was && !server.may(A) && (elsewhere ?? unseen) !== undefined) { lateNos++; cameBack(A); freshRead(); }
      check("arrives late");
    }
    between(); between();
  }
  const notices = noticesNow();
  const want = last?.how ? [{ account: A, stopping: last.stopping, how: last.how, reason: null }] : [];
  if (JSON.stringify(notices) !== JSON.stringify(want)) bad.push(`notices ${JSON.stringify(notices)}, wanted ${JSON.stringify(want)}, after ${log.join(" ")}`);
  // In the end reading and settling that work say exactly how it is.
  lateArrives(); checkConsent(A); wantsRead = false;
  readFinished(readStarted(A), A, server.view(A)); check("last read"); app("works");
  if (claim() !== (server.may(A) ? "on" : "off")) bad.push(`never settles: ${claim()}, after ${log.join(" ")}`);
  return bad;
}

const all = Object.keys(OUTCOMES) as Outcome[];
/** Every pair of answers, or one alone, with reads and settling of every kind. */
function* bases(): Generator<{ base: Omit<History, "slow">; steps: number; name: string }> {
  for (const first of [true, false]) for (const readsWork of [true, false]) for (const settles of SETTLES) for (const a of all) for (const b of [null, ...all]) {
    const outcomes = b ? [a, b] : [a];
    yield { base: { first, outcomes, readsWork, settles }, steps: outcomes.length * 5, name: `${first ? "on" : "off"}, ${outcomes.join(", then ")}, reads ${readsWork ? "work" : "fail"}, settling ${settles}` };
  }
}
const BASES = 2 * 2 * 4 * 6;
test("in every order, the page never says on while it's off, nor off while it's on", () => {
  let runs = 0; const bad: string[] = [];
  for (const { base, steps, name } of bases()) for (let s = 0; s < steps; s++) for (let n = s; n < steps; n++) for (let f = n; f < steps; f++) {
    runs++;
    for (const x of play({ ...base, slow: [s, n, f] })) bad.push(`${name}, slow read ${s}-${n}-${f}: ${x}`);
  }
  assert.deepEqual(bad.slice(0, 5), []);
  assert.equal(runs, BASES * (35 + 6 * 220));
});
for (const [what, at] of [["the page loaded again at every point, an answer on its way included", "reload"], ["another tab changes the answer at every point, and the person comes back here", "elsewhere"],
  ["another tab's yes, given before Privacy was opened here, arrives at every point", "stray"],
  ["another window changes the answer at every point while this one is in view and reads after it", "unseen"]] as const) test(what, () => {
  let runs = 0; const bad: string[] = [];
  for (const { base, steps, name } of bases()) for (let e = 0; e < steps; e++) {
    runs++;
    for (const x of play({ ...base, [at]: e })) bad.push(`${name}, ${at} at ${e}: ${x}`);
  }
  assert.deepEqual(bad.slice(0, 5), []);
  // With one answer, a slow read as well.
  for (const { base, steps, name } of bases()) if (steps === 5) for (let e = 0; e < 5; e++) for (let s = 0; s < 5; s++) for (let n = s; n < 5; n++) for (let f = n; f < 5; f++) {
    runs++;
    for (const x of play({ ...base, [at]: e, slow: [s, n, f] })) bad.push(`${name}, ${at} at ${e}, slow read ${s}-${n}-${f}: ${x}`);
  }
  assert.deepEqual(bad.slice(0, 5), []);
  assert.equal(runs, BASES * (5 + 6 * 10) + BASES * 5 * 35);
  assert.equal(lateNos > 0, at === "elsewhere" || at === "unseen", "only another tab's newer yes can meet a late no");
  lateNos = 0;
});

/** This page opens Privacy & data. Between any two of the moments a request of its own is sent, answered and heard
 *  back, another window looks (and has a ticket), its owner says yes, the database takes it, and it is committed:
 *  `at` says when each is, counted in those moments. `steal`: when a third window looks too. */
type Lock = "is waited for" | "is given up on";
let laterYes = 0;
function duel(start: "none" | "declined" | "withdrawn", at: number[], lock: Lock, steal?: number): string[] {
  items.clear(); startConsent(); readConsentWith(() => { wantsRead = true; });
  const server = new ConsentModel(V), bad: string[] = [], log: string[] = [];
  if (start !== "none") { if (start === "withdrawn") server.answer(A, { agree: true, source: "settings", lang: "en" }); server.answer(A, { agree: false, source: "settings", lang: "en" }); }
  let now = 0, next = 0, ticket = "none", commit: (() => void) | null = null, wantsRead = false, given = -1, heardAt = -1, offFrom = -1, landed = false;
  const say = (what: string) => {
    const c = claim(); log.push(`${what}:${c}`);
    if (c !== "off") offFrom = -1; else if (offFrom < 0) offFrom = heardAt;
    if (c === "on" && !server.may(A)) bad.push(`says on, and it is off, after ${log.join(" ")}`);
    // A yes given after this page was told is a later one: this page hears of it the next time it reads. An earlier one must not land.
    if (c === "off" && server.may(A)) { if (given >= offFrom && landed) laterYes++; else bad.push(`says off, and a yes given before that landed, after ${log.join(" ")}`); }
  };
  const theirs = [
    () => { ticket = server.check(A).ticket ?? "none"; say("they look"); }, () => { given = now; say("they say yes"); },
    () => { commit = server.begin(A, { ticket, source: "settings", lang: "en" }); say(commit ? "the database has it" : "refused"); }, () => { if (commit) { commit(); landed = true; } commit = null; say("committed"); }];
  const due = (until = now) => { while (next < 4 && at[next] <= until) theirs[next++](); };
  const tick = () => { due(); if (steal === now) { if (!commit) server.check(A); say("a third window looks"); } now++; };
  /** One request of this page's, with whatever happens around it. */
  const request = (locks: boolean, run: () => any, done: (r: any) => void, failed: () => void) => {
    tick();
    if (locks && commit) { if (lock === "is given up on") { failed(); say("gave up"); return; } due(at[3]); }
    const r = run(), when = now; tick(); heardAt = when; done(r); say("heard"); tick();
  };
  const read = (quiet = false) => { const r = readStarted(A, quiet); request(quiet, () => server.view(A), o => readFinished(r, A, o), () => readFailed(r)); };
  const rest = () => {
    for (let i = 0; ; i++) {
      if (i > 25) { bad.push(`never comes to rest, after ${log.slice(-12).join(" ")}`); return; }
      if (wantsRead) { wantsRead = false; read(); continue; }
      const what = toAsk(A, true);
      if (!what) return;
      const q = askStarted(A, what); say(`asks to ${what === "look" || what === "check" ? what : "stop"}`);
      request(true, () => (what === "check" ? server.check(A) : server.view(A)), q.done, q.failed);
    }
  };
  read(); rest();
  // The card reads again every few seconds for as long as it is on screen.
  while (now <= MOMENTS) { read(true); rest(); }
  due(99); say("in the end"); read(true); rest(); read(true); rest();
  if (claim() !== (server.may(A) ? "on" : "off")) bad.push(`in the end ${claim()}, after ${log.join(" ")}`);
  return bad;
}
/** Enough for this page to open, look, check and look again, and then to read twice more. */
const MOMENTS = 17;
test("Privacy opened here while another window's yes is looked for, given, taken and committed, each at every moment", () => {
  let runs = 0; const bad: string[] = [];
  for (const start of ["none", "declined", "withdrawn"] as const) for (const lock of ["is waited for", "is given up on"] as Lock[])
    for (let a = 0; a <= MOMENTS; a++) for (let b = a; b <= MOMENTS; b++) for (let c = b; c <= MOMENTS; c++) for (let d = c; d <= MOMENTS; d++) {
      runs++;
      for (const x of duel(start, [a, b, c, d], lock)) bad.push(`${start}, ${a}-${b}-${c}-${d}, a lock ${lock}: ${x}`);
    }
  assert.deepEqual(bad.slice(0, 5), []);
  assert.equal(runs, 3 * 2 * 5985);
  assert.ok(laterYes > 0, "a yes given after this page said off did land in some");
});
test("the same with a third window that looks at any moment too", () => {
  let runs = 0; const bad: string[] = [];
  for (const lock of ["is waited for", "is given up on"] as Lock[]) for (let s = 0; s <= MOMENTS; s++)
    for (let a = 0; a <= MOMENTS; a++) for (let c = a; c <= MOMENTS; c++) for (let d = c; d <= MOMENTS; d++) {
      runs++;
      for (const x of duel("declined", [a, a, c, d], lock, s)) bad.push(`${a}-${a}-${c}-${d}, third at ${s}, a lock ${lock}: ${x}`);
    }
  assert.deepEqual(bad.slice(0, 5), []);
  assert.equal(runs, 2 * 18 * 1140);
});

test("the server is asked only for what is needed, and an answer goes with what the page has", () => {
  const fresh = (openai: object) => { items.clear(); startConsent(); readFinished(readStarted(A), A, { ...answer(false), ...openai }); };
  const checked = (rev: number, over = {}) => askStarted(A, "check").done({ ...answer(false), rev, open: true, ticket: `t${rev}`, ...over });
  fresh({}); assert.deepEqual([toAsk(A, false), toAsk(A, true), toAsk(B, true), claim()], [null, "check", null, "off"], "off for certain, and a ticket is needed only where a yes is offered");
  checked(2); assert.deepEqual([toAsk(A, true), claim(), consentOf(A)!.ticket], ["look", "none", "t2"], "somebody else may have looked while that was on its way");
  const looks = (rev: number) => askStarted(A, "look").done({ ...answer(false), rev, open: true });
  looks(2); assert.deepEqual([toAsk(A, true), claim(), consentOf(A)!.ticket], [null, "off", "t2"]);
  // Somebody looked after that: while the card stays on screen that is no reason to take the ticket back, or to stop saying off.
  readFinished(readStarted(A, true), A, { ...answer(false), rev: 3, open: true }); assert.deepEqual([toAsk(A, true), claim()], [null, "off"]);
  readFinished(readStarted(A), A, { ...answer(false), rev: 3, open: true }); assert.deepEqual([toAsk(A, true), claim()], ["check", "none"], "but a page that is opened makes sure");
  readFinished(readStarted(A, true), A, { ...answer(false), rev: 3, open: true }); assert.deepEqual([toAsk(A, true), claim()], ["check", "none"], "and until it has, following isn't enough");
  cameBack(A); assert.equal(claim(), "none"); readFinished(readStarted(A), A, { ...answer(false), rev: 3, open: true });
  assert.deepEqual([toAsk(A, true), claim(), consentOf(A)!.busy], ["check", "none", "checking"], "but whoever comes back doesn't hear off while somebody else holds a good one");
  checked(4); assert.deepEqual([toAsk(A, true), claim()], ["look", "none"], "a check alone isn't enough: its reply may have been overtaken");
  looks(4); assert.deepEqual([toAsk(A, true), claim()], [null, "off"]);
  // Out of date by the time it is heard: it counts for nothing, for the card that follows either.
  fresh({ open: true }); checked(2); const late = askStarted(A, "look"); cameBack(A); late.done({ ...answer(false), rev: 2, open: true }); assert.equal(claim(), "none");
  readFinished(readStarted(A, true), A, { ...answer(false), rev: 3, open: true }); assert.deepEqual([toAsk(A, true), claim()], ["check", "none"]);
  // Two windows that keep taking each other's ticket.
  fresh({ open: true }); for (const rev of [2, 4, 6]) { assert.equal(toAsk(A, true), "check"); checked(rev); assert.equal(toAsk(A, true), "look"); looks(rev + 1); }
  assert.deepEqual([toAsk(A, true), claim(), consentOf(A)!.unsure], [null, "none", true], "it stops, and can't tell");
  readFinished(readStarted(A, true), A, { ...answer(false), rev: 7, open: true }); assert.equal(toAsk(A, true), "check", "until the next read works");
  checked(8); looks(9); assert.equal(toAsk(A, true), "check", "and then it has all its tries again");
  // So it does once it got there.
  checked(10); looks(10); assert.equal(claim(), "off");
  for (const rev of [12, 14]) { readFinished(readStarted(A), A, { ...answer(false), rev: rev - 1, open: true }); checked(rev); looks(rev + 1); assert.equal(toAsk(A, true), "check"); }
  fresh({ allowed: true, state: "agreed" }); assert.equal(toAsk(A, true), null, "on");
  fresh({ ask: true, state: "none", rev: 0 }); assert.equal(toAsk(A, true), "check", "the question offers a yes too");
  fresh({ state: "unknown" }); assert.equal(toAsk(A, true), null, "not known: it has to be read first");
  const stop: Stop = { id: "x", source: "settings", lang: "en", seen: 1 };
  fresh({}); const sent = answerStarted(A, false, stop); assert.equal(toAsk(A, true), null, "an answer of this very page is on its way");
  sent.failed("lost", null); assert.deepEqual(toAsk(A, false), { stop }, "its reply was lost: wherever the page is, the very same one is finished");
  const one = askStarted(A, { stop }); assert.equal(toAsk(A, true), null, "once at a time");
  one.failed(); assert.equal(toAsk(A, true), null, "not over and over");
  checkConsent(A); assert.deepEqual(toAsk(A, true), { stop }, "until someone asks again");
  fresh({}); answerStarted(A, false).failed("lost", null); assert.equal(toAsk(A, false), "check", "a lost yes is only looked for");
});
test("two accounts' failures stand side by side, each until it is acknowledged or that account's answer is saved", () => {
  const hows: HowItFailed[] = ["switched", "refused", "lost"];
  let runs = 0;
  for (const a of hows) for (const b of hows) for (const firstId of [A, B]) for (const end of ["acknowledge", "saved", "reload", "fail again"] as const) {
    runs++;
    items.clear(); startConsent(); readConsentWith(() => {});
    const second = firstId === A ? B : A;
    answerStarted(firstId, "on").failed(a, "one");
    answerStarted(second, false).failed(b, "two");
    const both = [{ account: firstId, stopping: "on", how: a, reason: "one" }, { account: second, stopping: false, how: b, reason: "two" }];
    assert.deepEqual(noticesNow(), both);
    if (end === "reload") { startConsent(); assert.deepEqual(noticesNow(), both); }
    if (end === "acknowledge") { acknowledge(second); assert.deepEqual(noticesNow(), [both[0]]); startConsent(); assert.deepEqual(noticesNow(), [both[0]], "and it stays gone"); }
    if (end === "saved") { answerStarted(firstId, "on").saved(answer(false)); assert.deepEqual(noticesNow(), [both[1]]); }
    if (end === "fail again") {
      const again = answerStarted(firstId, "on");
      assert.deepEqual(noticesNow(), both, "still told while trying again");
      again.failed("refused", "three");
      assert.deepEqual(noticesNow(), [{ ...both[0], how: "refused", reason: "three" }, both[1]], "once per account");
    }
  }
  assert.equal(runs, 3 * 3 * 2 * 4);
});
test("an answer the server couldn't read, and storage that can't be read, claim nothing", () => {
  items.clear(); startConsent();
  assert.equal(consentOf(A), null);
  readFinished(readStarted(), A, answer(false, "unknown")); assert.equal(claim(), "none"); assert.equal(consentOf(A)!.unsure, true);
  readFinished(readStarted(), A, undefined); assert.equal(consentOf(A), null, "a server that never uses OpenAI");
  for (const junk of ["{", "null", "[]", "3", '"x"', '{"account-a":{"sending":{}}}']) { items.set("openai-answers", junk); startConsent(); assert.equal(claim(), "none"); }
});
