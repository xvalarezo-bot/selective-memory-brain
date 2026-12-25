// What this page may say about an account's answer about OpenAI, and what it
// still owes the person about answers that went wrong. The only place that
// decides either; the screens in openai.tsx just show it.
//
// - Order. Every read of /me and every answer takes a turn when it starts. What
//   is known is never replaced by something that started before it was known, so
//   a slow, older reply can't put back an answer that has changed since.
// - Not knowing. The page says on or off only from what the server said after
//   the last thing that may have changed it. It says neither while an answer is
//   on its way or its outcome isn't known, after someone comes back to the tab
//   (another one may have been used), and after a read that failed. After an
//   answer whose outcome isn't known, only a read that started once the server
//   can't save that answer any more counts.
// - Failures. Each account's last failed answer is told over every screen, once,
//   until it is acknowledged or a later answer of that account is saved. They
//   are kept for this tab, so leaving the app and coming back loses nothing; an
//   answer still on its way when the page goes is told as not known.

/** What the server says about an account's answer (src/openai-consent.ts). */
export interface OpenAIAnswer {
  state: "none" | "agreed" | "declined" | "withdrawn" | "unknown"; version: string;
  allowed: boolean; ask: boolean; clearing: boolean;
}

/** answerMs: how long an answer has, from the moment the server said by when it
 *  has to arrive (ANSWER_MS in src/openai-consent.ts). The page gives up on the
 *  whole request then, and the server refuses it. settleMs: that, and what it
 *  can take to finish one that came just in time (waiting for a lock, 4 seconds
 *  at most, and the two clocks). `now` never jumps, as a wall clock can. Tests
 *  change these. */
export const consentClock = { answerMs: 20_000, settleMs: 26_000, now: () => performance.now(), later: (fn: () => void, ms: number): unknown => setTimeout(fn, ms + 5) };

/** switched: the sign-in changed before it was sent. refused: certainly not
 *  saved. lost: no answer came, or the server couldn't say; it may have been
 *  saved, or still be. */
export type HowItFailed = "switched" | "refused" | "lost";
/** What a no was to stop, as far as the page knew: sending that was on, or that may have been. False for any other answer. */
export type Stopping = false | "on" | "unknown";
export interface Notice { account: string; stopping: Stopping; how: HowItFailed; reason: string | null }
export interface ConsentView {
  /** What was last known. Not to be shown as true while busy or unsure. */
  openai: OpenAIAnswer;
  /** An answer is on its way, or the truth is being read or waited for: nothing can be answered now. */
  busy: "saving" | "checking" | null;
  /** Something may have changed it and the truth hasn't been read since, or the server couldn't read it. */
  unsure: boolean;
}

interface Account { turn: number; openai?: OpenAIAnswer; unsure: boolean; settles: number; sending: number; reading: number; back: number }
/** `unsettled`: the server may still save an answer whose reply was lost. */
interface Kept { notice?: Notice; sending?: { stopping: Stopping }; unsettled?: boolean }

const KEPT = "openai-answers";
let accounts = new Map<string, Account>();
let kept: Record<string, Kept> = {};
let turn = 0, version = 0, page = 0;
let read: () => void = () => {};
const listeners = new Set<() => void>();
const changed = () => { version++; for (const l of listeners) l(); };
export const subscribeConsent = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
/** Moves whenever anything here does. */
export const consentVersion = () => version;

const of = (account: string): Account => {
  let a = accounts.get(account);
  if (!a) accounts.set(account, a = { turn: 0, unsure: false, settles: 0, sending: 0, reading: 0, back: 0 });
  return a;
};
function keep() {
  for (const [id, k] of Object.entries(kept)) if (!k.notice && !k.sending && !k.unsettled) delete kept[id];
  try {
    if (Object.keys(kept).length) sessionStorage.setItem(KEPT, JSON.stringify(kept)); else sessionStorage.removeItem(KEPT);
  } catch { /* private mode: they last as long as the page */ }
}
/** From now on only a read that starts at `settles` or later says what is true. */
function lose(account: string, settles: number) {
  const a = of(account), mine = page;
  a.turn = ++turn; a.unsure = true; a.settles = settles;
  kept[account] = { ...kept[account], unsettled: true };
  consentClock.later(() => { if (mine === page) { changed(); read(); } }, Math.max(0, settles - consentClock.now()));
}

/** A page starts: nothing is known yet but what this tab kept. */
export function startConsent() {
  page++; accounts = new Map(); kept = {};
  try { kept = JSON.parse(sessionStorage.getItem(KEPT) ?? "{}") ?? {}; } catch { kept = {}; }
  if (typeof kept !== "object" || Array.isArray(kept)) kept = {};
  for (const [account, k] of Object.entries(kept)) {
    if (k.sending) {
      k.notice = { account, stopping: k.sending.stopping, how: "lost", reason: null };
      k.unsettled = true;
      delete k.sending;
    }
    // Its time ran on another page's clock: all of it again.
    if (k.unsettled) lose(account, consentClock.now() + consentClock.settleMs);
  }
  keep(); changed();
}
/** How the page reads /me again, for the account it shows. */
export const readConsentWith = (fn: () => void) => { read = fn; };
export const checkConsent = () => read();

/** The person is back at this page: another one may have changed the answer. Until it is read again, it isn't known. */
export function cameBack(account: string) { const a = of(account); a.back = a.turn = ++turn; a.unsure = true; changed(); }

export interface Read { turn: number; at: number; page: number; account: string | null }
/** Call it before asking the server for /me, as `account`, and then exactly one of the two below. */
export function readStarted(account: string | null = null): Read {
  if (account) { of(account).reading++; if (of(account).unsure) changed(); }
  return { turn: ++turn, at: consentClock.now(), page, account };
}
function readOver(r: Read) {
  if (r.page !== page) return false;
  if (r.account) of(r.account).reading--;
  return true;
}
export function readFinished(r: Read, account: string, openai: OpenAIAnswer | undefined) {
  if (!readOver(r)) return;
  const a = of(account);
  if (r.turn >= a.turn) {
    // Too early to be the truth, but enough to show the place where it will be said.
    if (a.unsure && r.at < a.settles) { if (!a.openai && openai) a.openai = openai; }
    else {
      a.turn = r.turn; a.openai = openai; a.unsure = openai?.state === "unknown"; a.settles = 0;
      if (kept[account]?.unsettled) { delete kept[account].unsettled; keep(); }
    }
  }
  changed();
}
/** It couldn't be read, so what was last known may be out of date. */
export function readFailed(r: Read) {
  if (!readOver(r) || !r.account) return;
  const a = of(r.account);
  if (r.turn >= a.turn) { a.turn = r.turn; a.unsure = true; }
  changed();
}

/** An answer was given. sent() once the server said by when it has to arrive, just
 *  before it goes out; then exactly one of the other two when it is over. */
export function answerStarted(account: string, stopping: Stopping) {
  const a = of(account), mine = page, began = ++turn;
  let from = consentClock.now();
  a.sending++;
  kept[account] = { ...kept[account], sending: { stopping } };
  keep(); changed();
  const over = () => { a.sending--; if (!a.sending) delete kept[account]?.sending; };
  return {
    sent() { from = consentClock.now(); },
    /** Read /me again after it: that settles it when the person came back meanwhile, so this may be out of date already. */
    saved(openai: OpenAIAnswer) {
      if (mine !== page) return;
      over();
      a.turn = ++turn; a.openai = openai; a.unsure = openai.state === "unknown" || a.back > began; a.settles = 0;
      delete kept[account]?.notice; delete kept[account]?.unsettled;
      keep(); changed();
    },
    failed(how: HowItFailed, reason: string | null) {
      if (mine !== page) return;
      over();
      kept[account] = { ...kept[account], notice: { account, stopping, how, reason } };
      if (how === "lost") lose(account, from + consentClock.settleMs);
      keep(); changed();
    },
  };
}

/** What the page may show for this account; null while nothing is known, or on a server that never uses OpenAI. */
export function consentOf(account: string): ConsentView | null {
  const a = accounts.get(account);
  if (!a?.openai) return null;
  const busy = a.sending ? "saving" : a.unsure && (a.reading > 0 || consentClock.now() < a.settles) ? "checking" : null;
  return { openai: a.openai, busy, unsure: a.unsure };
}
/** Failed answers nobody has acknowledged, oldest account first. */
export const noticesNow = (): Notice[] => Object.values(kept).flatMap(k => (k.notice ? [k.notice] : []));
export function acknowledge(account: string) { delete kept[account]?.notice; keep(); changed(); }
