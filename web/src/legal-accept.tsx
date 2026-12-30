// Accepting the Terms and the Privacy Policy: two separate boxes, each with
// its link, on the sign-up form, on the screen a new account sees when nothing
// was recorded yet, and in the note an older account sees.
import { useState } from "react";
import { MIN_AGE, PRIVACY_VERSION, TERMS_VERSION } from "../../src/legal-versions";
import { api, press, type Api } from "./api";
import { PRIVACY_PATH, TERMS_PATH, legalHref } from "./disclaimer";
import { useT, type Lang } from "./i18n";
import { useTheme } from "./theme";
import { sameEmail } from "./account";

export interface Ticks { terms: boolean; privacy: boolean }
export const NO_TICKS: Ticks = { terms: false, privacy: false };

/** The two boxes. Both start empty, each is ticked by itself, and the links open beside the form. */
export function LegalBoxes({ ticks, onChange }: { ticks: Ticks; onChange: (t: Ticks) => void }) {
  const { t, lang } = useT();
  const [theme] = useTheme();
  const link = (path: string, words: string) =>
    <a href={legalHref(path, lang, theme)} target="_blank" rel="noopener">{words}<span className="sr-only"> {t.legal.newTab}</span></a>;
  return <fieldset className="legal-boxes">
    <legend className="sr-only">{t.legal.boxes}</legend>
    <label className="check">
      <input type="checkbox" required checked={ticks.terms} onChange={e => onChange({ ...ticks, terms: e.target.checked })} data-testid="accept-terms" />
      <span>{t.legal.agreeTerms} {link(TERMS_PATH, t.beta.terms)}.</span>
    </label>
    <label className="check">
      <input type="checkbox" required checked={ticks.privacy} onChange={e => onChange({ ...ticks, privacy: e.target.checked })} data-testid="accept-privacy" />
      <span>{t.legal.agreePrivacy} {link(PRIVACY_PATH, t.beta.privacy)}.</span>
    </label>
  </fieldset>;
}

/** What the boxes above say, built in with their words: never what the server says now, which can be newer than this page. */
const SHOWN = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE };
export function acceptLegal(account: string, screen: "signup" | "gate" | "notice", lang: Lang, send: Api) {
  return send("/legal/accept", { body: { account, ...SHOWN, screen, lang } });
}

// The boxes are ticked before the account has a session, so what was ticked
// waits in this browser for the first sign-in of that same address: the
// confirmation email usually opens another tab. It is never used for anyone
// else. After a day it counts for nothing and is erased: by a page that is
// open, or as soon as the app opens again, signed in or not.
const PENDING = "pending-legal-accept";
const KEEP_MS = 24 * 3600_000;
interface Waiting { email?: unknown; terms?: unknown; privacy?: unknown; min_age?: unknown; lang?: unknown; at: number }
let over: ReturnType<typeof setTimeout> | undefined;

/** What waits in this browser, erased first if its day is over or it can't be read. */
function waiting(now: number): Waiting | null {
  let raw: string | null;
  try { raw = localStorage.getItem(PENDING); } catch { return null; }
  if (raw === null) return null;
  try {
    const p = JSON.parse(raw) as Waiting | null;
    if (p && typeof p.at === "number" && now - p.at < KEEP_MS && p.at <= now + 60_000) return p;
  } catch { /* unreadable: erased below */ }
  forgetSignupLegal();
  return null;
}
/** Erases what has waited a day, and comes back by itself for what hasn't yet. Run as the app opens, whenever it is looked at again, and when another window changes it. */
export function expireSignupLegal(now = Date.now()) {
  clearTimeout(over);
  const p = waiting(now);
  if (!p) return;
  over = setTimeout(() => expireSignupLegal(), Math.max(0, p.at + KEEP_MS - now) + 1);
  (over as { unref?: () => void }).unref?.();   // a test's process doesn't wait for it
}
export function rememberSignupLegal(email: string, lang: Lang, now = Date.now()) {
  try { localStorage.setItem(PENDING, JSON.stringify({ email: email.trim(), ...SHOWN, lang, at: now })); }
  catch { /* no storage: the first screen asks */ }
  expireSignupLegal();
}
/** With `email`, only what that address ticked. */
export function forgetSignupLegal(email?: string | null) {
  try {
    if (email !== undefined && !sameEmail(String(waiting(Date.now())?.email ?? ""), email)) return;
    localStorage.removeItem(PENDING);
  } catch { /* nothing kept */ }
}

/** Records what this address ticked at sign-up, if anything. True if it did. If it can't, the first screen asks.
 *  `stays`: says, before anything is sent, whether this sign-in is still the one here. */
export async function sendSignupLegal(account: string, email: string | null | undefined, now = Date.now(), stays = async () => true): Promise<boolean> {
  const p = waiting(now);
  if (!p || typeof p.email !== "string" || !sameEmail(p.email, email)) return false;   // ticked for another address: not this account's
  // Other wording was on the form, or a page that didn't say which age it showed: it counts for nothing now.
  if (p.terms !== SHOWN.terms || p.privacy !== SHOWN.privacy || p.min_age !== SHOWN.min_age) { forgetSignupLegal(); return false; }
  if (!await stays()) return false;
  try { await acceptLegal(account, "signup", p.lang === "es" ? "es" : "en", api); forgetSignupLegal(email); return true; } catch { return false; /* the first screen asks */ }
}

/** For an account from before the boxes, or after the documents changed: the
 *  same two boxes in a note that can be put aside. Nothing is blocked. */
export function LegalNote({ account, onAccepted }: { account: string; onAccepted: () => Promise<void> | void }) {
  const { t, lang } = useT();
  const [ticks, setTicks] = useState(NO_TICKS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [later, setLater] = useState(false);
  if (later) return null;
  return <form className="notice stack" aria-label={t.legal.noteTitle} data-testid="legal-note" onSubmit={async e => {
    e.preventDefault();
    if (!ticks.terms || !ticks.privacy) { setError(t.legal.tickBoth); return; }
    const p = press();
    setBusy(true); setError(null);
    try { await acceptLegal(account, "notice", lang, p.api); if (p.live()) await onAccepted(); }
    catch (err: any) { setError(err?.message ?? t.failed); }
    setBusy(false);
  }}>
    <p><strong>{t.legal.noteTitle}</strong> {t.legal.noteBody}</p>
    <LegalBoxes ticks={ticks} onChange={setTicks} />
    {error && <p className="error" role="alert">{error}</p>}
    <div className="actions">
      <button className="btn small primary" type="submit" disabled={busy}>{t.beta.accept}</button>
      <button className="btn small ghost" type="button" disabled={busy} onClick={() => setLater(true)}>{t.legal.later}</button>
    </div>
  </form>;
}
