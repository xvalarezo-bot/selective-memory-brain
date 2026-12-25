// The owner's answer about OpenAI: the words they agree to, a box on the
// sign-up form, a question in the app for anyone who hasn't answered, and the
// card under Privacy & data where the answer can be changed. The server keeps
// the answer and holds to it; nothing here decides what is sent.
//
// An answer belongs to the account and the sign-in session that showed the
// question. It is sent only while both are still the ones in place, and it
// names the account, so the server refuses it for any other. An answer that
// was stopped this way is saved for nobody, and the person is told so on
// whatever screen the app shows next.
import { useState, useSyncExternalStore } from "react";
import { ApiError, api, openaiConsentVersion, type Dispatch, type Me } from "./api";
import { DisclaimerText } from "./disclaimer";
import { useT, type Lang } from "./i18n";
import { ErrorNote } from "./ui";

/** The account and sign-in session a screen is showing. `live` says whether the
 *  app still shows them; moving to another screen doesn't stop an answer. */
export type AnswerAs = Required<Dispatch>;

/** An answer that isn't known to be saved, and the sign-in it was for. */
interface NotSaved { account: string; stopping: boolean; sure: boolean; live: () => boolean }
let notSaved: NotSaved | null = null;
const listeners = new Set<() => void>();
function setNotSaved(n: NotSaved | null) { notSaved = n; for (const l of listeners) l(); }
/** What to say over every screen now. While the page still shows the sign-in the
 *  answer was for, a failure is said right where it was given; once the page
 *  moves on, that place is gone and it is said here. */
const toSay = () => (notSaved && (notSaved.sure || !notSaved.live()) ? notSaved : null);
/** The sign-in the page shows has changed (App.tsx). */
export const signInShown = () => setNotSaved(notSaved);
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** Sends one answer for the account in `as`, or nothing at all. True once it is
 *  saved. False when the sign-in changed or ended first: AnswerNotSaved then
 *  says so. Any other failure is thrown, for the screen that asked to show. */
async function sendAnswer(as: AnswerAs, body: { agree: boolean; version: string; source: "signup" | "notice" | "settings"; lang?: string }, stopping = false): Promise<boolean> {
  const account = as.as.userId;
  if (notSaved?.account === account) setNotSaved(null);
  try { await api("/openai-consent", { ...as, body: { ...body, account } }); }
  catch (e) {
    // Stopped before it was sent, or refused by the server: certainly not saved.
    const sure = e instanceof ApiError && (e.kind === "changed" || e.kind === "signedOut" || e.code === "account_changed");
    setNotSaved({ account, stopping, sure, live: as.live });
    // Any other failure is said where it was asked, for as long as that is on the page.
    if (!sure && as.live()) throw e;
    return false;
  }
  return true;
}

/** Shown over every screen, the sign-in form included, until it is dismissed:
 *  the account on the page now may say something else about OpenAI, and that is
 *  not the answer the person gave. It never names the other account. */
export function AnswerNotSaved() {
  const { t } = useT();
  const n = useSyncExternalStore(subscribe, toSay);
  if (!n) return null;
  return <div className="notice warn deletion-check" role="alert" data-testid="openai-not-saved">
    <p>{!n.sure ? t.openai.notSure : n.stopping ? t.openai.notStopped : t.openai.notSaved}</p>
    <div className="actions"><button className="btn small" onClick={() => setNotSaved(null)} data-testid="openai-not-saved-ok">{t.openai.understood}</button></div>
  </div>;
}

// A box ticked on the sign-up form waits here until that account's session
// starts. It holds the id of the account the sign-up made, so it never speaks
// for another account signed in from the same tab, whatever its address.
const PENDING = "pending-openai-agree";
/** A sign-up with the box ticked, until the auth server has said which account it made. */
let signingUp: Promise<unknown> | null = null;

/** Runs a sign-up and, if the box was ticked, keeps the yes for the account it
 *  made. `accountOf` gives that account's id, or null when none was made. */
export async function signUpAgreeing<T>(agreed: boolean, lang: Lang, signUp: () => Promise<T>, accountOf: (r: T) => string | null | undefined): Promise<T> {
  try { sessionStorage.removeItem(PENDING); } catch { /* nothing was kept */ }
  if (!agreed || !openaiConsentVersion) return signUp();
  const run = (async () => {
    const r = await signUp();
    const account = accountOf(r);
    if (account) try { sessionStorage.setItem(PENDING, JSON.stringify({ account, version: openaiConsentVersion, lang })); } catch { /* private mode: the app asks instead */ }
    return r;
  })();
  // A sign-up that starts the session at once does so before it returns; sendSignupAgree waits for this.
  const settled = run.then(() => {}, () => {});
  signingUp = settled;
  void settled.then(() => { if (signingUp === settled) signingUp = null; });
  return run;
}

/** Sends the box ticked at sign-up, if one waits for the account whose session
 *  has started. The server takes it only from an account that has given no
 *  answer yet. Lost or refused, it is simply not a yes: the app asks. */
export async function sendSignupAgree(as: AnswerAs | null): Promise<void> {
  try {
    if (signingUp) await Promise.race([signingUp, new Promise(r => setTimeout(r, 1000))]);
    const raw = sessionStorage.getItem(PENDING);
    sessionStorage.removeItem(PENDING);
    if (!raw || !as) return;
    const p = JSON.parse(raw) as { account?: string; version?: string; lang?: string };
    if (p.account !== as.as.userId || p.version !== openaiConsentVersion) return;
    await sendAnswer(as, { agree: true, version: p.version, source: "signup", lang: p.lang });
  } catch { /* not recorded: the app asks */ }
}

/** What agreeing means, and what not agreeing means. */
export function OpenAIWords() {
  const { t, lang } = useT();
  return <>
    <p>{t.openai.what}</p>
    <p><DisclaimerText text={t.openai.otherwise} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
  </>;
}

function useAnswer(source: "notice" | "settings", { me, as, onChange }: Asking) {
  const { t, lang } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function answer(agree: boolean) {
    setBusy(true); setError(null);
    try { if (await sendAnswer(as, { agree, version: openaiConsentVersion, source, lang }, !agree && !!me.openai?.allowed)) await onChange(); }
    catch (e: any) { setError(e?.message ?? t.failed); }
    finally { setBusy(false); }
  }
  return { busy, error, answer };
}

/** `as` is the sign-in on the page. Give the component a key that names it, so
 *  another sign-in is asked afresh. */
interface Asking { me: Me; as: AnswerAs; onChange: () => void | Promise<void> }
/** What the page knows is this account's own: right after a switch it may still be another's. */
const about = ({ me, as }: Asking) => (me.id === as.as.userId ? me.openai : undefined);

/** The question, for whoever hasn't answered the current wording. The app
 *  works meanwhile; until they agree nothing goes to OpenAI. */
export function OpenAIQuestion(p: Asking) {
  const { t } = useT();
  const { busy, error, answer } = useAnswer("notice", p);
  if (!about(p)?.ask) return null;
  return (
    <section className="card stack" aria-labelledby="openai-question" data-testid="openai-question">
      <h2 id="openai-question">{t.openai.title}</h2>
      <OpenAIWords />
      <ErrorNote error={error} />
      <div className="actions">
        <button className="btn" disabled={busy} data-testid="openai-agree" onClick={() => void answer(true)}>{t.openai.agree}</button>
        <button className="btn" disabled={busy} data-testid="openai-decline" onClick={() => void answer(false)}>{t.openai.decline}</button>
      </div>
    </section>
  );
}

/** Privacy & data: the answer now, and the way to change it. */
export function OpenAICard(p: Asking) {
  const { t } = useT();
  const { busy, error, answer } = useAnswer("settings", p);
  const o = about(p);
  // While the question is on the page, it is the place to answer.
  if (!o || o.ask) return null;
  return (
    <div className="card stack" data-testid="openai-card">
      <h2>{t.openai.title}</h2>
      <p role="status" data-testid="openai-state"><strong>{o.state === "unknown" ? t.openai.unknown : o.allowed ? t.openai.isOn : t.openai.isOff}</strong></p>
      <OpenAIWords />
      {o.allowed && <p>{t.openai.stopBody}</p>}
      {o.clearing && <p className="notice warn">{t.openai.leftover}</p>}
      <ErrorNote error={error} />
      {o.state !== "unknown" && <div className="actions">
        {o.allowed
          ? <button className="btn" disabled={busy} data-testid="openai-stop" onClick={() => void answer(false)}>{busy ? t.openai.saving : t.openai.stop}</button>
          : <button className="btn" disabled={busy} data-testid="openai-agree" onClick={() => void answer(true)}>{busy ? t.openai.saving : t.openai.agree}</button>}
        {o.clearing && <button className="btn" disabled={busy} data-testid="openai-finish" onClick={() => void answer(false)}>{t.openai.finish}</button>}
      </div>}
    </div>
  );
}
