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
//   (another one may have been used), and after a read that failed.
// - Settling. A read alone can't rule out a yes that is still on its way, from
//   here or from another window. So after a lost reply, and before the page
//   says off, it asks the server to settle: from then on no yes given earlier
//   can be saved. `mark` is what ties this together: it changes with every
//   answer and every settling, and a yes counts only while it is unchanged.
// - Failures. Each account's last failed answer is told over every screen, once,
//   until it is acknowledged or a later answer of that account is saved. They
//   are kept for this tab, so leaving the app and coming back loses nothing; an
//   answer still on its way when the page goes is told as not known.

/** What the server says about an account's answer (src/openai-consent.ts). */
export interface OpenAIAnswer {
  state: "none" | "agreed" | "declined" | "withdrawn" | "unknown"; version: string;
  allowed: boolean; ask: boolean; clearing: boolean; mark: string | null;
}

/** How long the page waits for an answer, or for settling, all in all. Only its
 *  patience: nothing that is said depends on it. Tests shorten it. */
export const consentClock = { answerMs: 20_000 };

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
  /** It is off, and no yes given before can turn it on any more: only then may the page say so. */
  off: boolean;
}
/** A no whose reply was lost, as it was sent. */
export interface Stop { source: "notice" | "settings"; lang: string; mark: string | null }

/** back: when it may last have changed unseen, by someone coming back or a read that failed.
 *  settled: the mark at which earlier answers were last ruled out. gaveUp: that failed, and nobody has asked again. */
interface Account { turn: number; openai?: OpenAIAnswer; unsure: boolean; sending: number; reading: number; settling: number; back: number; settled?: string | null; gaveUp: boolean }
/** `unsettled`: the server may still save an answer whose reply was lost; `stop` is that answer, if it was a no. */
interface Kept { notice?: Notice; sending?: { stopping: Stopping; stop?: Stop }; unsettled?: { stop?: Stop } }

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
  if (!a) accounts.set(account, a = { turn: 0, unsure: false, sending: 0, reading: 0, settling: 0, back: 0, gaveUp: false });
  return a;
};
function keep() {
  for (const [id, k] of Object.entries(kept)) if (!k.notice && !k.sending && !k.unsettled) delete kept[id];
  try {
    if (Object.keys(kept).length) sessionStorage.setItem(KEPT, JSON.stringify(kept)); else sessionStorage.removeItem(KEPT);
  } catch { /* private mode: they last as long as the page */ }
}

/** A page starts: nothing is known yet but what this tab kept. */
export function startConsent() {
  page++; accounts = new Map(); kept = {};
  try { kept = JSON.parse(sessionStorage.getItem(KEPT) ?? "{}") ?? {}; } catch { kept = {}; }
  if (typeof kept !== "object" || Array.isArray(kept)) kept = {};
  for (const [account, k] of Object.entries(kept)) {
    if (k.sending) {
      k.notice = { account, stopping: k.sending.stopping, how: "lost", reason: null };
      k.unsettled = { stop: k.sending.stop };
      delete k.sending;
    }
    if (k.unsettled) of(account).unsure = true;
  }
  keep(); changed();
}
/** How the page reads /me again, for the account it shows. */
export const readConsentWith = (fn: () => void) => { read = fn; };
/** Someone asks again, or comes back: what failed is tried again. */
export function checkConsent(account: string) { of(account).gaveUp = false; changed(); read(); }

/** The person is back at this page: another one may have changed the answer. Until it is read again, it isn't known. */
export function cameBack(account: string) { const a = of(account); a.back = a.turn = ++turn; a.unsure = true; a.gaveUp = false; changed(); }

export interface Read { turn: number; page: number; account: string | null }
/** Call it before asking the server for /me, as `account`, and then exactly one of the two below. */
export function readStarted(account: string | null = null): Read {
  if (account) { of(account).reading++; if (of(account).unsure) changed(); }
  return { turn: ++turn, page, account };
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
    a.turn = r.turn; a.openai = openai;
    // After a lost reply this isn't the truth yet, only enough to show the place where it will be said.
    if (!kept[account]?.unsettled) a.unsure = openai?.state === "unknown";
    // The server answers again: what failed is worth another try.
    a.gaveUp = false;
  }
  changed();
}
/** It couldn't be read, so what was last known may be out of date. */
export function readFailed(r: Read) {
  if (!readOver(r) || !r.account) return;
  const a = of(r.account);
  if (r.turn >= a.turn) { a.back = a.turn = r.turn; a.unsure = true; }
  changed();
}

/** Whether a reply to something that began at `began` may be out of date already: the person came back
 *  meanwhile, or a read that began later failed or says otherwise. Which came last can't be told from here. */
const overtaken = (a: Account, began: number, openai: OpenAIAnswer) => a.back > began || (a.turn > began && a.openai?.mark !== openai.mark);

/** An answer goes out: `stop` is all of it, if it is a no. Then exactly one of the two when it is over. */
export function answerStarted(account: string, stopping: Stopping, stop?: Stop) {
  const a = of(account), mine = page, began = ++turn;
  a.sending++;
  kept[account] = { ...kept[account], sending: { stopping, stop } };
  keep(); changed();
  const over = () => { a.sending--; if (!a.sending) delete kept[account]?.sending; };
  return {
    /** Read /me again after it: that says how it is if this was overtaken. */
    saved(openai: OpenAIAnswer) {
      if (mine !== page) return;
      over();
      a.unsure = openai.state === "unknown" || overtaken(a, began, openai);
      a.turn = ++turn; a.openai = openai; a.gaveUp = false;
      // If this says off, it is after a no, and that ruled out everything before it.
      a.settled = openai.mark;
      delete kept[account]?.notice; delete kept[account]?.unsettled;
      keep(); changed();
    },
    failed(how: HowItFailed, reason: string | null) {
      if (mine !== page) return;
      over();
      kept[account] = { ...kept[account], notice: { account, stopping, how, reason } };
      if (how === "lost") { a.turn = ++turn; a.unsure = true; a.gaveUp = false; kept[account].unsettled = { stop }; }
      keep(); changed();
    },
  };
}

/** Whether the server has to settle this account's answers now, and the no that was lost, if one was.
 *  `off`: the page is about to say that it is off. */
export function toSettle(account: string, off: boolean): { stop?: Stop } | null {
  const a = accounts.get(account);
  if (!a?.openai || a.sending || a.settling || a.gaveUp) return null;
  if (kept[account]?.unsettled) return kept[account].unsettled!;
  return off && !a.unsure && !a.openai.allowed && !a.openai.ask && a.settled !== a.openai.mark ? {} : null;
}
/** Settling starts; then exactly one of the two when it is over. */
export function settleStarted(account: string) {
  const a = of(account), mine = page, began = ++turn;
  a.settling++; changed();
  return {
    done(openai: OpenAIAnswer) {
      if (mine !== page) return;
      a.settling--;
      const again = overtaken(a, began, openai);
      a.turn = ++turn; a.openai = openai; a.settled = openai.mark; a.unsure = again || openai.state === "unknown";
      delete kept[account]?.unsettled;
      keep(); changed();
      if (again) read();
    },
    failed() {
      if (mine !== page) return;
      a.settling--; a.unsure = true; a.gaveUp = true; changed();
    },
  };
}

/** What the page may show for this account; null while nothing is known, or on a server that never uses OpenAI. */
export function consentOf(account: string): ConsentView | null {
  const a = accounts.get(account);
  if (!a?.openai) return null;
  const waiting = a.unsure && (a.reading > 0 || (!!kept[account]?.unsettled && !a.gaveUp));
  const busy = a.sending ? "saving" : waiting ? "checking" : null;
  return { openai: a.openai, busy, unsure: a.unsure, off: !busy && !a.unsure && !a.openai.allowed && a.settled === a.openai.mark };
}
/** Failed answers nobody has acknowledged, oldest account first. */
export const noticesNow = (): Notice[] => Object.values(kept).flatMap(k => (k.notice ? [k.notice] : []));
export function acknowledge(account: string) { delete kept[account]?.notice; keep(); changed(); }
