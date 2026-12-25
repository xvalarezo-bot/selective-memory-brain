// What the page may say about OpenAI, in every order things can happen: up to
// two answers with every outcome, a slow read of /me placed at every point
// around them, reads that work or don't, and the page reloaded at every point.
// One rule, checked after every step: the page never says on while the account
// hasn't agreed, nor off while it has. Pure state, a made-up clock, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { acknowledge, answerStarted, consentClock, consentOf, noticesNow, readConsentWith, readFinished, readStarted, startConsent, type HowItFailed, type Read } from "../../web/src/openai-state.js";

const items = new Map<string, string>();
(globalThis as any).sessionStorage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); }, removeItem: (k: string) => { items.delete(k); } };
let now = 1_000_000;
let timers: { at: number; fn: () => void }[] = [];
consentClock.now = () => now;
consentClock.later = (fn, ms) => { timers.push({ at: now + ms, fn }); };
const pass = (ms: number) => { now += ms; const due = timers.filter(t => t.at <= now); timers = timers.filter(t => t.at > now); for (const t of due) t.fn(); };

const A = "account-a", B = "account-b";
const V = "v";
const answer = (agreed: boolean, state?: "unknown") => ({ state: state ?? (agreed ? "agreed" as const : "withdrawn" as const), version: V, allowed: !state && agreed, ask: false, clearing: false });
const claim = (id = A) => { const v = consentOf(id); return !v || v.busy || v.unsure ? "none" : v.openai.allowed ? "on" : "off"; };

/** What can come of an answer: how it ends for the page, and when the server saves it, if it does. */
const OUTCOMES = {
  "saved": { how: null, saves: "before" }, "refused": { how: "refused", saves: null }, "stopped by a switch": { how: "switched", saves: null },
  "no reply, not saved": { how: "lost", saves: null }, "no reply, saved before": { how: "lost", saves: "before" }, "no reply, saved after the page gave up": { how: "lost", saves: "after" },
} as const satisfies Record<string, { how: HowItFailed | null; saves: "before" | "after" | null }>;
type Outcome = keyof typeof OUTCOMES;

interface Run { steps: number; bad: string[] }
/** Plays one history. `slow` is where a slow read starts, is answered by the
 *  server and arrives; `reload` is where the page is loaded again. */
function play(first: boolean, outcomes: Outcome[], slow: [number, number, number] | null, readsWork: boolean, reload: number | null): Run {
  items.clear(); timers = []; startConsent();
  let truth = first, step = 0;
  const bad: string[] = [], log: string[] = [];
  let slowRead: Read | null = null, slowSaw = false;
  const check = (what: string) => {
    log.push(`${what}:${claim()}`);
    if (claim() === "on" && !truth) bad.push(`says on, but it's off, after ${log.join(" ")}`);
    if (claim() === "off" && truth) bad.push(`says off, but it's on, after ${log.join(" ")}`);
  };
  const freshRead = () => { if (readsWork) readFinished(readStarted(), A, answer(truth)); };
  readConsentWith(freshRead);
  readFinished(readStarted(), A, answer(truth));
  check("read");
  /** Everything that isn't the answers happens between two of their steps. */
  const between = () => {
    if (reload === step) { startConsent(); check("reload"); freshRead(); check("read after it"); }
    if (slow) {
      if (slow[0] === step) slowRead = readStarted();
      if (slow[1] === step) slowSaw = truth;
      if (slow[2] === step) { readFinished(slowRead!, A, answer(slowSaw)); check("slow read"); }
    }
    step++;
  };
  let last: { how: HowItFailed | null; stopping: boolean } | null = null;
  let gone = false;
  for (const o of outcomes) {
    const { how, saves } = OUTCOMES[o];
    // The buttons don't work while the page is busy.
    if (consentOf(A)?.busy) pass(consentClock.settleMs);
    const agree = !truth, stopping = !agree;
    const page = step, sent = answerStarted(A, stopping);
    check(`press ${o}`); between();
    if (saves === "before") truth = agree;
    check("server"); between();
    if (how) sent.failed(how, null); else sent.saved(answer(truth));
    gone = reload !== null && reload >= page && reload < step;
    last = gone ? { how: "lost", stopping } : { how, stopping };
    check("reply"); between();
    if (saves === "after") { pass(consentClock.settleMs - 1); truth = agree; check("late save"); }
    between();
    pass(consentClock.settleMs); check("settled"); between();
  }
  const notices = noticesNow();
  const want = last?.how ? [{ account: A, stopping: last.stopping, how: last.how, reason: null }] : [];
  if (JSON.stringify(notices) !== JSON.stringify(want)) bad.push(`notices ${JSON.stringify(notices)}, wanted ${JSON.stringify(want)}, after ${log.join(" ")}`);
  // In the end a read that works settles it.
  readFinished(readStarted(), A, answer(truth));
  if (claim() !== (truth ? "on" : "off")) bad.push(`never settles: ${claim()}`);
  return { steps: step, bad };
}

const all = Object.keys(OUTCOMES) as Outcome[];
test("in every order, the page never says on while it's off, nor off while it's on", () => {
  let runs = 0; const bad: string[] = [];
  for (const first of [true, false]) for (const readsWork of [true, false]) for (const a of all) for (const b of [null, ...all]) {
    const outcomes = b ? [a, b] : [a], steps = outcomes.length * 5;
    for (let s = 0; s < steps; s++) for (let n = s; n < steps; n++) for (let f = n; f < steps; f++) {
      runs++;
      for (const x of play(first, outcomes, [s, n, f], readsWork, null).bad) bad.push(`${outcomes.join(", then ")}, slow read ${s}-${n}-${f}: ${x}`);
    }
  }
  assert.deepEqual(bad.slice(0, 5), []);
  assert.equal(runs, 2 * 2 * 6 * (35 + 6 * 220));
});
test("the page loaded again at every point, an answer on its way included", () => {
  let runs = 0; const bad: string[] = [];
  for (const first of [true, false]) for (const readsWork of [true, false]) for (const a of all) for (const b of [null, ...all]) {
    const outcomes = b ? [a, b] : [a];
    for (let r = 0; r < outcomes.length * 5; r++) {
      // While the page is away an answer can only be saved inside the server's own time limit.
      runs++;
      for (const x of play(first, outcomes, null, readsWork, r).bad) bad.push(`${outcomes.join(", then ")}, loaded again at ${r}: ${x}`);
    }
  }
  assert.deepEqual(bad.slice(0, 5), []);
  assert.equal(runs, 2 * 2 * 6 * (5 + 6 * 10));
});

test("two accounts' failures stand side by side, each until it is acknowledged or that account's answer is saved", () => {
  const hows: HowItFailed[] = ["switched", "refused", "lost"];
  let runs = 0;
  for (const a of hows) for (const b of hows) for (const firstId of [A, B]) for (const end of ["acknowledge", "saved", "reload", "fail again"] as const) {
    runs++;
    items.clear(); startConsent(); readConsentWith(() => {});
    const second = firstId === A ? B : A;
    answerStarted(firstId, true).failed(a, "one");
    answerStarted(second, false).failed(b, "two");
    const both = [{ account: firstId, stopping: true, how: a, reason: "one" }, { account: second, stopping: false, how: b, reason: "two" }];
    assert.deepEqual(noticesNow(), both);
    if (end === "reload") { startConsent(); assert.deepEqual(noticesNow(), both); }
    if (end === "acknowledge") { acknowledge(second); assert.deepEqual(noticesNow(), [both[0]]); startConsent(); assert.deepEqual(noticesNow(), [both[0]], "and it stays gone"); }
    if (end === "saved") { answerStarted(firstId, true).saved(answer(false)); assert.deepEqual(noticesNow(), [both[1]]); }
    if (end === "fail again") {
      const again = answerStarted(firstId, true);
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
