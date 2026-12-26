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
// - Off. A read alone can't rule out a yes that is still being saved, from here
//   or from another window. A yes needs a ticket (openai_consent_check), so off
//   is said only when a read shows that nobody holds a good one, or that the
//   last one handed out is this page's own. Otherwise the page asks for a new
//   ticket first, which cancels the one before it, and then looks whether it is
//   still the last. While the card stays on screen it looks again and again
//   (openai_consent_look, which waits for a yes that is being saved), and
//   another window's ticket is left alone: a yes given there is a later one.
// - Failures. Each account's last failed answer is told over every screen, once,
//   until it is acknowledged or a later answer of that account is saved. They
//   are kept for this tab, so leaving the app and coming back loses nothing; an
//   answer still on its way when the page goes is told as not known.

/** What the server says about an account's answer (src/openai-consent.ts). */
export interface OpenAIAnswer {
  state: "none" | "agreed" | "declined" | "withdrawn" | "unknown"; version: string;
  allowed: boolean; ask: boolean; clearing: boolean;
  /** The number of the last ticket handed out, and whether a yes could still be saved with it. */
  rev: number; open: boolean;
}
/** The same from a check, with this page's new ticket unless it is on. */
export type Checked = OpenAIAnswer & { ticket: string | null };

/** How long the page waits for an answer or a check, all in all; how often the
 *  card reads it again while it is on screen, and how long for. Only its
 *  patience: what may be said never depends on it. Tests change them. */
export const consentClock = { answerMs: 20_000, pollMs: 5_000, lookMs: 7_000 };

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
  /** It is off, and no yes given before this was read can turn it on: only then may the page say so. */
  off: boolean;
  /** The ticket a yes goes with; null until the page has one. */
  ticket: string | null;
}
/** A no as it was sent. `id` makes it count once however often it arrives; `seen` is the last ticket this page
 *  knew of, sent only when a lost no is finished later: a yes given with a newer one stays. */
export interface Stop { id: string; source: "notice" | "settings"; lang: string; seen: number }

/** back: when it may last have changed unseen, by someone coming back or a read that failed.
 *  mine: this page's own ticket. said: it was found to be off for certain, and every read since said off too.
 *  tries: tickets asked for in a row without getting there. gaveUp: that didn't work, and nobody has asked again. */
interface Account { turn: number; openai?: OpenAIAnswer; unsure: boolean; sending: number; reading: number; working: number; back: number; mine: { rev: number; ticket: string } | null; said: boolean; tries: number; gaveUp: boolean }
/** `unsettled`: the server may still save an answer whose reply was lost; `stop` is that answer, if it was a no. */
interface Kept { notice?: Notice; sending?: { stopping: Stopping; stop?: Stop }; unsettled?: { stop?: Stop } }
/** Two windows that keep taking each other's ticket stop after this many, and it can't be told. */
const TRIES = 3;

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
  if (!a) accounts.set(account, a = { turn: 0, unsure: false, sending: 0, reading: 0, working: 0, back: 0, mine: null, said: false, tries: 0, gaveUp: false });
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
  }
  keep(); changed();
}
/** How the page reads /me again, for the account it shows. */
export const readConsentWith = (fn: () => void) => { read = fn; };
const again = (a: Account) => { a.gaveUp = false; a.tries = 0; };
/** Someone asks again, or comes back: what failed is tried again. */
export function checkConsent(account: string) { again(of(account)); changed(); read(); }

/** From now on it isn't known, until it is read again. */
function lose(a: Account) { a.unsure = true; a.said = false; }
/** The person is back at this page: another one may have changed the answer. Until it is read again, it isn't known. */
export function cameBack(account: string) { const a = of(account); a.back = a.turn = ++turn; lose(a); again(a); changed(); }

/** What the server said becomes what is known. A check's own reply isn't enough to say off: another window may have
 *  taken a newer ticket while it was on its way. With `following`, one of the card's repeated looks, somebody else's
 *  ticket changes nothing. */
function learn(a: Account, openai: OpenAIAnswer | undefined, unsure: boolean, from: "read" | "check" | "following") {
  a.openai = openai;
  if (!openai?.open) a.mine = null;
  const off = !unsure && !!openai && !openai.allowed && openai.state !== "unknown";
  a.said = off && from !== "check" && (!openai.open || openai.rev === a.mine?.rev || (from === "following" && a.said));
  a.unsure = unsure;
  if (a.said || openai?.allowed) a.tries = 0;
}

export interface Read { turn: number; page: number; account: string | null }
/** Call it before asking the server how it is, as `account`, and then exactly one of the two below.
 *  `quiet`: it is one of the looks the card repeats while it is on screen, so the page doesn't say that it is checking. */
export function readStarted(account: string | null = null, quiet = false): Read & { quiet: boolean } {
  if (account && !quiet) { of(account).reading++; if (of(account).unsure) changed(); }
  return { turn: ++turn, page, account, quiet };
}
function readOver(r: Read & { quiet?: boolean }) {
  if (r.page !== page) return false;
  if (r.account && !r.quiet) of(r.account).reading--;
  return true;
}
export function readFinished(r: Read & { quiet?: boolean }, account: string, openai: OpenAIAnswer | undefined) {
  if (!readOver(r)) return;
  const a = of(account);
  if (r.turn >= a.turn) {
    a.turn = r.turn;
    // After a lost reply this isn't the truth yet, only enough to show the place where it will be said.
    learn(a, openai, !!kept[account]?.unsettled || openai?.state === "unknown", r.quiet ? "following" : "read");
    // The server answers again: what failed is worth another try.
    if (a.gaveUp) again(a);
  }
  changed();
}
/** It couldn't be read, so what was last known may be out of date. */
export function readFailed(r: Read) {
  if (!readOver(r) || !r.account) return;
  const a = of(r.account);
  if (r.turn >= a.turn) { a.back = a.turn = r.turn; lose(a); }
  changed();
}

/** Whether a reply to something that began at `began` may be out of date already: the person came back
 *  meanwhile, or a read that began later failed or says otherwise. Which came last can't be told from here. */
const overtaken = (a: Account, began: number, o: OpenAIAnswer) => a.back > began
  || (a.turn > began && (a.openai?.state !== o.state || a.openai.rev !== o.rev || a.openai.open !== o.open));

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
      learn(a, openai, openai.state === "unknown" || overtaken(a, began, openai), "read");
      a.turn = ++turn; again(a);
      delete kept[account]?.notice; delete kept[account]?.unsettled;
      keep(); changed();
    },
    failed(how: HowItFailed, reason: string | null) {
      if (mine !== page) return;
      over();
      kept[account] = { ...kept[account], notice: { account, stopping, how, reason } };
      if (how === "lost") { a.turn = ++turn; lose(a); again(a); kept[account].unsettled = { stop }; }
      keep(); changed();
    },
  };
}

/** What the page has to ask the server now so that it can tell how it is: to
 *  finish a no whose reply was lost, for a new ticket, or just how it is.
 *  `offering`: the page is about to say that it is off, or to offer a yes. */
export function toAsk(account: string, offering: boolean): { stop: Stop } | "check" | "look" | null {
  const a = accounts.get(account);
  if (!a?.openai || a.sending || a.working || a.gaveUp) return null;
  const lost = kept[account]?.unsettled;
  if (lost) return lost.stop ? { stop: lost.stop } : "check";
  if (!offering || a.unsure || a.openai.allowed || a.openai.state === "unknown") return null;
  if (a.said) return a.mine ? null : "check";
  return a.openai.open && a.openai.rev === a.mine?.rev ? "look" : "check";
}
/** One of those starts; then exactly one of the two when it is over. */
export function askStarted(account: string, what: { stop: Stop } | "check" | "look") {
  const a = of(account), mine = page, began = ++turn;
  a.working++;
  if (what === "check") a.tries++;
  changed();
  return {
    done(openai: OpenAIAnswer & { ticket?: string | null }) {
      if (mine !== page) return;
      a.working--;
      const late = overtaken(a, began, openai);
      if (what !== "look") delete kept[account]?.unsettled;
      if (what === "check") a.mine = openai.ticket ? { rev: openai.rev, ticket: openai.ticket } : null;
      learn(a, openai, late || openai.state === "unknown", what === "check" ? "check" : "read");
      a.turn = ++turn;
      if (!a.said && !openai.allowed && a.tries >= TRIES && what === "look") { lose(a); a.gaveUp = true; }
      keep(); changed();
      if (late) read();
    },
    failed() {
      if (mine !== page) return;
      a.working--; lose(a); a.gaveUp = true; changed();
    },
  };
}

/** What the page may show for this account; null while nothing is known, or on a server that never uses OpenAI. */
export function consentOf(account: string): ConsentView | null {
  const a = accounts.get(account);
  if (!a?.openai) return null;
  const waiting = a.unsure ? a.reading > 0 || (!!kept[account]?.unsettled && !a.gaveUp) : !a.openai.allowed && !a.said;
  const busy = a.sending ? "saving" : waiting ? "checking" : null;
  return { openai: a.openai, busy, unsure: a.unsure, off: !busy && !a.unsure && a.said, ticket: a.mine?.ticket ?? null };
}
/** Failed answers nobody has acknowledged, oldest account first. */
export const noticesNow = (): Notice[] => Object.values(kept).flatMap(k => (k.notice ? [k.notice] : []));
export function acknowledge(account: string) { delete kept[account]?.notice; keep(); changed(); }
