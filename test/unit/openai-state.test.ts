// What the page may say about OpenAI, in every order things can happen: up to
// two answers with every outcome, a slow read of /me placed at every point
// around them, reads and settling that work, fail or drag on, the page reloaded
// at every point, another tab changing the answer at every point before the
// person comes back, or with this page in view and reading after it, and another tab's yes, given before all of this, arriving
// at every point. One rule, checked after every step: the page never says on
// while the account hasn't agreed, nor off while it has. Pure state, no page;
// the server is consent-model.ts, which the real one is held to.
//
// One case is left, on the safe side, and counted: a no whose reply was lost
// arrives only after a newer yes from another tab. A no always counts, so
// nothing is sent, and this page says on until it next reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { acknowledge, answerStarted, cameBack, checkConsent, consentOf, noticesNow, readConsentWith, readFailed, readFinished, readStarted, settleStarted, startConsent, toSettle, type HowItFailed, type Read, type Stopping } from "../../web/src/openai-state.js";
import { ConsentModel } from "../e2e/consent-model.js";

const items = new Map<string, string>();
(globalThis as any).sessionStorage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); }, removeItem: (k: string) => { items.delete(k); } };

const A = "account-a", B = "account-b";
const V = "v";
const answer = (agreed: boolean, state?: "unknown") => ({ state: state ?? (agreed ? "agreed" as const : "withdrawn" as const), version: V, allowed: !state && agreed, ask: false, clearing: false, mark: "a mark" });
const claim = (id = A) => { const v = consentOf(id); return !v || v.busy || v.unsure ? "none" : v.openai.allowed ? "on" : v.off ? "off" : "none"; };

/** What can come of an answer: how it ends for the page, and when it gets to the server, if it does. */
const OUTCOMES = {
  "saved": { how: null, saves: "before" }, "refused": { how: "refused", saves: null }, "stopped by a switch": { how: "switched", saves: null },
  "no reply, never arrives": { how: "lost", saves: null }, "no reply, arrived before": { how: "lost", saves: "before" }, "no reply, arrives after the page gave up": { how: "lost", saves: "after" },
} as const satisfies Record<string, { how: HowItFailed | null; saves: "before" | "after" | null }>;
type Outcome = keyof typeof OUTCOMES;
/** Settling: at once; the reply only at the next step; the whole of it only at the next step; or never. */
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
  const server = new ConsentModel(V), say = (agree: boolean, mark?: string | null) => server.answer(A, { agree, source: "settings", lang: "en", mark });
  say(true); if (!first) say(false);
  const older = server.mark(A);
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
  /** What the app does by itself: read when it is asked to, settle when it is needed (openai.tsx), with Privacy & data open. */
  const app = (mode = settles) => {
    for (let i = 0; ; i++) {
      if (i > 20) { bad.push(`never comes to rest, after ${log.slice(-12).join(" ")}`); return; }
      if (wantsRead) { wantsRead = false; freshRead(); continue; }
      const what = toSettle(A, true);
      if (!what) return;
      const s = settleStarted(A), run = () => server.settle(A, what.stop); check("settling");
      if (mode === "works") s.done(run());
      else if (mode === "fails") s.failed();
      else { const now = mode === "replies late" ? run() : null; lateSettle = () => { s.done(now ?? run()); check("settled"); }; return; }
      check("settled");
    }
  };
  const lateArrives = () => { const l = lateSettle; lateSettle = null; l?.(); };
  readFinished(readStarted(A), A, server.view(A)); check("read"); app();
  const slowArrives = () => { if (slowRead) { readFinished(slowRead, A, slowSaw); slowRead = null; check("slow read"); } };
  /** Everything that isn't the answers happens between two of their steps. */
  const between = () => {
    if (stray === step) { say(true, older); check("another tab's older yes arrives"); }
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
    const mark = v?.openai.mark ?? null, page = step;
    const sent = answerStarted(A, stopping, agree ? undefined : { source: "settings", lang: "en", mark });
    check(`press ${agree ? "yes" : "no"}, ${o}`); between();
    const told = saves === "before" ? say(agree, mark) : server.view(A);
    check("server"); between();
    // A yes given on a page that was out of date by then is refused, and the page reads again.
    const really = how ?? (told ? null : "refused");
    if (really) sent.failed(really, null); else { sent.saved(told!); check("told"); if (slow && slow[1] < step && slow[2] === step) slowArrives(); freshRead(); }
    if (!how && really) { cameBack(A); checkConsent(A); }
    const gone = reload !== undefined && reload >= page && reload < step;
    last = gone ? { how: "lost", stopping } : { how: really, stopping };
    check("reply"); app(); between();
    if (saves === "after") {
      const was = server.may(A); say(agree, mark);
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

test("the server is asked to settle only when that is needed", () => {
  const fresh = (openai: object) => { items.clear(); startConsent(); readFinished(readStarted(A), A, { ...answer(false), ...openai }); };
  fresh({}); assert.deepEqual([toSettle(A, false), toSettle(A, true), toSettle(B, true)], [null, {}, null], "off, and only where that is about to be said");
  fresh({ allowed: true, state: "agreed" }); assert.equal(toSettle(A, true), null, "on");
  fresh({ ask: true, state: "none" }); assert.equal(toSettle(A, true), null, "the question shows instead, and settling would refuse a yes to it from another window");
  fresh({ state: "unknown" }); assert.equal(toSettle(A, true), null, "not known: it has to be read first");
  fresh({}); const sent = answerStarted(A, false); assert.equal(toSettle(A, true), null, "an answer of this very page is on its way");
  sent.failed("lost", null); assert.deepEqual(toSettle(A, false), { stop: undefined }, "its reply was lost: wherever the page is");
  const one = settleStarted(A); assert.equal(toSettle(A, true), null, "once at a time");
  one.failed(); assert.equal(toSettle(A, true), null, "not over and over");
  checkConsent(A); assert.deepEqual(toSettle(A, true), { stop: undefined }, "until someone asks again");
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
