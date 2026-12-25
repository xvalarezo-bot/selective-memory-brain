// What this page may say about an account's answer about OpenAI, and what it
// still owes the person about answers that went wrong. The only place that
// decides either; the screens in openai.tsx just show it.
//
// - Order. Every read of /me and every answer takes a turn when it starts. What
//   is known is never replaced by something that started before it was known, so
//   a slow, older reply can't put back an answer that has changed since.
// - Not knowing. While an answer is on its way, and after one whose outcome was
//   lost, the page doesn't say on or off. It says so again only from a read that
//   started once the server must have finished with that answer.
// - Failures. Each account's last failed answer is told over every screen, once,
//   until it is acknowledged or a later answer of that account is saved. They
//   are kept for this tab, so leaving the app and coming back loses nothing; an
//   answer still on its way when the page goes is told as not known.

/** What the server says about an account's answer (src/openai-consent.ts). */
export interface OpenAIAnswer {
  state: "none" | "agreed" | "declined" | "withdrawn" | "unknown"; version: string;
  allowed: boolean; ask: boolean; clearing: boolean;
}

/** The server is done with an answer this long after the page lost sight of it
 *  (it gives up on saving within 5 seconds: src/openai-consent.ts). Tests change these. */
export const consentClock = { settleMs: 10_000, now: () => Date.now(), later: (fn: () => void, ms: number): unknown => setTimeout(fn, ms) };

/** switched: the sign-in changed before it was sent. refused: certainly not
 *  saved. lost: no answer came, or the server couldn't say; it may have been
 *  saved, or still be. */
export type HowItFailed = "switched" | "refused" | "lost";
export interface Notice { account: string; stopping: boolean; how: HowItFailed; reason: string | null }
export interface ConsentView {
  /** What was last known. Not to be shown as true while busy or unsure. */
  openai: OpenAIAnswer;
  /** An answer is on its way, or the server may still be at one: nothing can be answered now. */
  busy: "saving" | "checking" | null;
  /** An answer went wrong and the truth hasn't been read since, or the server couldn't read it. */
  unsure: boolean;
}

interface Account { turn: number; openai?: OpenAIAnswer; unsure: boolean; settles: number; sending: number }
/** `settles`: until then the server may still save an answer whose reply was lost. */
interface Kept { notice?: Notice; sending?: { stopping: boolean }; settles?: number }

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
  if (!a) accounts.set(account, a = { turn: 0, unsure: false, settles: 0, sending: 0 });
  return a;
};
function keep() {
  for (const [id, k] of Object.entries(kept)) if (!k.notice && !k.sending && !k.settles) delete kept[id];
  try {
    if (Object.keys(kept).length) sessionStorage.setItem(KEPT, JSON.stringify(kept)); else sessionStorage.removeItem(KEPT);
  } catch { /* private mode: they last as long as the page */ }
}
/** From now on only a read that starts at `settles` or later says what is true. */
function lose(account: string, settles: number) {
  const a = of(account), mine = page;
  a.turn = ++turn; a.unsure = true; a.settles = settles;
  if (settles > consentClock.now()) kept[account] = { ...kept[account], settles };
  consentClock.later(() => { if (mine === page) { changed(); read(); } }, Math.max(0, settles - consentClock.now()));
}

/** A page starts: nothing is known yet but what this tab kept. */
export function startConsent() {
  page++; accounts = new Map(); kept = {};
  try { kept = JSON.parse(sessionStorage.getItem(KEPT) ?? "{}") ?? {}; } catch { kept = {}; }
  if (typeof kept !== "object" || Array.isArray(kept)) kept = {};
  const now = consentClock.now(), latest = now + consentClock.settleMs;
  for (const [account, k] of Object.entries(kept)) {
    if (k.sending) {
      k.notice = { account, stopping: !!k.sending.stopping, how: "lost", reason: null };
      k.settles = latest;
      delete k.sending;
    }
    const settles = Math.min(Number(k.settles) || 0, latest);
    delete k.settles;
    if (settles > now) lose(account, settles);
  }
  keep(); changed();
}
/** How the page reads /me again, for the account it shows. */
export const readConsentWith = (fn: () => void) => { read = fn; };
export const checkConsent = () => read();

export interface Read { turn: number; at: number; page: number }
/** Call it before asking the server for /me, and readFinished with what came. */
export const readStarted = (): Read => ({ turn: ++turn, at: consentClock.now(), page });
export function readFinished(r: Read, account: string, openai: OpenAIAnswer | undefined) {
  const a = of(account);
  if (r.page !== page || r.turn < a.turn) return;
  if (a.unsure && r.at < a.settles) {
    // Too early to be the truth, but enough to show the place where it will be said.
    if (!a.openai && openai) { a.openai = openai; changed(); }
    return;
  }
  a.turn = r.turn; a.openai = openai; a.unsure = openai?.state === "unknown"; a.settles = 0;
  if (kept[account]?.settles) { delete kept[account].settles; keep(); }
  changed();
}

/** An answer is about to be sent. Exactly one of the two is called when it is over. */
export function answerStarted(account: string, stopping: boolean) {
  const a = of(account), mine = page;
  a.sending++;
  kept[account] = { ...kept[account], sending: { stopping } };
  keep(); changed();
  const over = () => { a.sending--; if (!a.sending) delete kept[account]?.sending; };
  return {
    saved(openai: OpenAIAnswer) {
      if (mine !== page) return;
      over();
      a.turn = ++turn; a.openai = openai; a.unsure = openai.state === "unknown"; a.settles = 0;
      delete kept[account]?.notice; delete kept[account]?.settles;
      keep(); changed();
    },
    failed(how: HowItFailed, reason: string | null) {
      if (mine !== page) return;
      over();
      kept[account] = { ...kept[account], notice: { account, stopping, how, reason } };
      if (how === "lost") lose(account, consentClock.now() + consentClock.settleMs);
      keep(); changed();
    },
  };
}

/** What the page may show for this account; null while nothing is known, or on a server that never uses OpenAI. */
export function consentOf(account: string): ConsentView | null {
  const a = accounts.get(account);
  if (!a?.openai) return null;
  const busy = a.sending ? "saving" : a.unsure && consentClock.now() < a.settles ? "checking" : null;
  return { openai: a.openai, busy, unsure: a.unsure };
}
/** Failed answers nobody has acknowledged, oldest account first. */
export const noticesNow = (): Notice[] => Object.values(kept).flatMap(k => (k.notice ? [k.notice] : []));
export function acknowledge(account: string) { delete kept[account]?.notice; keep(); changed(); }
