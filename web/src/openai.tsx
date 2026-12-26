// The owner's answer about OpenAI: the words they agree to, the question for
// anyone who hasn't answered (on a new account's first screen, and then in the
// app), and the card under Privacy & data where the answer can be changed. The server keeps
// the answer and holds to it; nothing here decides what is sent.
//
// An answer belongs to the account and the sign-in session that showed the
// question. It is sent only while both are still the ones in place, and it
// names the account, so the server refuses it for any other. What the page may
// say about it, and what became of an answer that failed, is openai-state.ts.
import { useEffect, useSyncExternalStore } from "react";
import { ApiError, api, openaiConsentVersion, type Dispatch, type OpenAIAnswer } from "./api";
import { DisclaimerText } from "./disclaimer";
import { useT } from "./i18n";
import { acknowledge, answerStarted, cameBack, checkConsent, consentClock, consentOf, consentVersion, noticesNow, askStarted, readFailed, readFinished, readStarted, subscribeConsent, toAsk, type Checked, type HowItFailed, type Notice, type Stop, type Stopping } from "./openai-state";

/** The account and sign-in session a screen is showing. `live` says whether the
 *  app still shows them; moving to another screen doesn't stop an answer. */
export type AnswerAs = Required<Dispatch>;

/** What a failed request says about the answer it carried. */
function howItFailed(e: unknown): HowItFailed {
  if (!(e instanceof ApiError)) return "lost";
  if (e.kind === "changed" || e.kind === "signedOut" || e.code === "account_changed") return "switched";
  if (e.kind === "session" || e.kind === "service") return "refused";
  return e.kind === "http" && e.status >= 400 && e.status < 500 ? "refused" : "lost";
}

type Yes = { ticket: string; source: Stop["source"]; lang: string };
/** Sends one answer for the account in `as`, or nothing at all: a yes with the
 *  page's ticket, which the server refuses once something changed since, or a
 *  no with an id of its own. Whatever comes of it goes to openai-state.ts,
 *  wherever the page is by then. */
async function sendAnswer(as: AnswerAs, what: { yes: Yes } | { no: Stop }, stopping: Stopping): Promise<boolean> {
  const account = as.as.userId;
  const answer = answerStarted(account, stopping, "no" in what ? what.no : undefined);
  const body = "yes" in what ? { agree: true, ...what.yes } : { ...stopBody(what.no), seen: undefined };
  try { answer.saved(await api<OpenAIAnswer>("/openai-consent", { ...as, body: { ...body, version: openaiConsentVersion, account }, withinMs: consentClock.answerMs })); return true; }
  catch (e) {
    answer.failed(howItFailed(e), e instanceof ApiError ? e.message : null);
    // What the page showed was out of date.
    if (e instanceof ApiError && e.code === "answer_outdated") { cameBack(account); checkConsent(account); }
    return false;
  }
}
const stopBody = ({ id, source, lang, seen }: Stop) => ({ agree: false, id, source, lang, seen });

/** Asks the server whatever the page needs to tell how it is: after a lost
 *  reply on any screen, and with `offering` before it says off or offers a yes. */
export function useSettled(as: AnswerAs | null, offering: boolean) {
  const version = useSyncExternalStore(subscribeConsent, consentVersion);
  useEffect(() => {
    const account = as?.as.userId, what = account && toAsk(account, offering);
    if (!what) return;
    const asked = askStarted(account, what);
    (what === "look" ? api<OpenAIAnswer>("/openai-consent", { ...as, withinMs: consentClock.lookMs })
      : what === "check" ? api<Checked>("/openai-consent/check", { ...as, body: { account }, withinMs: consentClock.answerMs })
      : api<OpenAIAnswer>("/openai-consent", { ...as, body: { ...stopBody(what.stop), version: openaiConsentVersion, account }, withinMs: consentClock.answerMs })
    ).then(asked.done, asked.failed);
  }, [as, offering, version]);
}

/** While the card is on screen it is read again and again: an answer given in
 *  another window or on another device shows here within seconds. */
function useKeptFresh(as: AnswerAs) {
  useEffect(() => {
    let waiting = false;
    const timer = setInterval(async () => {
      if (waiting || document.visibilityState !== "visible" || !as.live()) return;
      waiting = true;
      const read = readStarted(as.as.userId, true);
      try { readFinished(read, as.as.userId, await api<OpenAIAnswer>("/openai-consent", { ...as, withinMs: consentClock.lookMs })); }
      catch { readFailed(read); }
      waiting = false;
    }, consentClock.pollMs);
    return () => clearInterval(timer);
  }, [as]);
}

/** Failed answers, over every screen, the sign-in form included: the account on
 *  the page now may say something else about OpenAI, and that is not the answer
 *  the person gave. It never names the account. */
export function AnswerNotSaved() {
  const { t } = useT();
  useSyncExternalStore(subscribeConsent, consentVersion);
  const notices = noticesNow();
  if (!notices.length) return null;
  const say = (n: Notice) => {
    // That it stayed on is said only of sending the page knew was on.
    if (n.how === "switched") return n.stopping === "on" ? t.openai.notStopped : n.stopping ? t.openai.notStoppedUnsure : t.openai.notSaved;
    if (n.how === "refused") return (n.stopping === "on" ? t.openai.refusedStop : n.stopping ? t.openai.refusedStopUnsure : t.openai.refused)(n.reason ?? "");
    return n.stopping ? t.openai.notSureStop(n.reason ?? "") : t.openai.notSure(n.reason ?? "");
  };
  return <div className="deletion-check answers">
    {notices.map(n => <div key={n.account} className="notice warn" role="alert" data-testid="openai-not-saved">
      <p>{say(n)}</p>
      <div className="actions"><button className="btn small" onClick={() => acknowledge(n.account)} data-testid="openai-not-saved-ok">{t.openai.understood}</button></div>
    </div>)}
  </div>;
}

/** What agreeing means, and what not agreeing means. */
function OpenAIWords() {
  const { t, lang } = useT();
  return <>
    <p>{t.openai.what}</p>
    <p><DisclaimerText text={t.openai.otherwise} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
  </>;
}

/** `as` is the sign-in on the page. */
interface Asking { as: AnswerAs; onChange: () => void | Promise<void> }

/** What may be said about this account now. */
export function useConsent(account: string | undefined) {
  useSyncExternalStore(subscribeConsent, consentVersion);
  return account ? consentOf(account) : null;
}
function useAnswer(source: "notice" | "settings", { as, onChange }: Asking) {
  const { lang } = useT();
  const view = useConsent(as.as.userId);
  async function answer(agree: boolean) {
    // Stopping, or possibly: what the person wants to hear about if it fails.
    const stopping = agree || !view ? false : view.unsure ? "unknown" : view.openai.allowed ? "on" : false;
    const ticket = view?.ticket;
    if (agree && !ticket) return;
    if (await sendAnswer(as, agree ? { yes: { ticket: ticket!, source, lang } } : { no: { id: crypto.randomUUID(), source, lang, seen: view?.openai.rev ?? 0 } }, stopping)) await onChange();
  }
  return { view, answer };
}

/** The question, for whoever hasn't answered the current wording. The app
 *  works meanwhile; until they agree nothing goes to OpenAI. `inside`: within
 *  another card, as on the first screen. */
export function OpenAIQuestion({ inside, ...p }: Asking & { inside?: boolean }) {
  const { t } = useT();
  const { view, answer } = useAnswer("notice", p);
  useSettled(p.as, !!view?.openai.ask);
  if (!view?.openai.ask || (view.unsure && !view.busy)) return null;
  const off = !!view.busy;
  return (
    <section className={inside ? "beta-note stack" : "card stack"} aria-labelledby="openai-question" data-testid="openai-question">
      <h2 id="openai-question">{t.openai.title}</h2>
      <OpenAIWords />
      <div className="actions">
        <button className="btn" disabled={off || !view.ticket} data-testid="openai-agree" onClick={() => void answer(true)}>{t.openai.agree}</button>
        <button className="btn" disabled={off} data-testid="openai-decline" onClick={() => void answer(false)}>{t.openai.decline}</button>
      </div>
    </section>
  );
}

/** Privacy & data: the answer now, and the way to change it. It says on or off
 *  only while that is known. */
export function OpenAICard(p: Asking) {
  const { t } = useT();
  const { view, answer } = useAnswer("settings", p);
  useSettled(p.as, true);
  useKeptFresh(p.as);
  if (!view) return null;
  const { openai: o, unsure, busy } = view;
  // While the question is on the page, it is the place to answer.
  if (o.ask && (busy || !unsure)) return null;
  const known = !busy && !unsure;
  return (
    <div className="card stack" data-testid="openai-card">
      <h2>{t.openai.title}</h2>
      <p role="status" data-testid="openai-state"><strong>{busy === "saving" ? t.openai.saving : busy ? t.openai.checking
        : unsure ? t.openai.unknown : o.allowed ? t.openai.isOn : t.openai.isOff}</strong></p>
      <OpenAIWords />
      {known && o.allowed && <p>{t.openai.stopBody}</p>}
      {known && o.clearing && <p className="notice warn">{t.openai.leftover}</p>}
      <div className="actions">
        {unsure && !busy && <button className="btn" data-testid="openai-check" onClick={() => checkConsent(p.as.as.userId)}>{t.openai.checkAgain}</button>}
        {o.allowed || unsure
          ? <button className="btn" disabled={!!busy} data-testid="openai-stop" onClick={() => void answer(false)}>{t.openai.stop}</button>
          : <button className="btn" disabled={!!busy || !view.ticket} data-testid="openai-agree" onClick={() => void answer(true)}>{t.openai.agree}</button>}
        {known && o.clearing && <button className="btn" data-testid="openai-finish" onClick={() => void answer(false)}>{t.openai.finish}</button>}
      </div>
    </div>
  );
}
