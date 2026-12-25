// The owner's answer about OpenAI: the words they agree to, a box on the
// sign-up form, a question in the app for anyone who hasn't answered, and the
// card under Privacy & data where the answer can be changed. The server keeps
// the answer and holds to it; nothing here decides what is sent.
import { useState } from "react";
import { api, openaiConsentVersion, type Me } from "./api";
import { DisclaimerText } from "./disclaimer";
import { useT, type Lang } from "./i18n";
import { ErrorNote } from "./ui";

// A box ticked on the sign-up form waits here until that account's session
// starts. It holds the address it was ticked for, so it never speaks for
// another account signed in from the same tab.
const PENDING = "pending-openai-agree";
const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function rememberSignupAgree(email: string, agreed: boolean, lang: Lang) {
  try {
    if (agreed && openaiConsentVersion) sessionStorage.setItem(PENDING, JSON.stringify({ email, version: openaiConsentVersion, lang }));
    else sessionStorage.removeItem(PENDING);
  } catch { /* private mode: the app asks instead */ }
}
export function forgetSignupAgree() {
  try { sessionStorage.removeItem(PENDING); } catch { /* nothing was kept */ }
}

/** Sends the box ticked at sign-up, if one waits for this very account. The
 *  server takes it only from an account that has given no answer yet. Lost or
 *  refused, it is simply not a yes: the app asks. */
export async function sendSignupAgree(email: string | null | undefined): Promise<void> {
  try {
    const raw = sessionStorage.getItem(PENDING);
    sessionStorage.removeItem(PENDING);
    if (!raw || !email) return;
    const p = JSON.parse(raw) as { email?: string; version?: string; lang?: string };
    if (typeof p.email !== "string" || !sameAddress(p.email, email) || p.version !== openaiConsentVersion) return;
    await api("/openai-consent", { body: { agree: true, version: p.version, source: "signup", lang: p.lang } });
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

function useAnswer(source: "notice" | "settings", version: string, onChange: () => void | Promise<void>) {
  const { t, lang } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function answer(agree: boolean) {
    setBusy(true); setError(null);
    try { await api("/openai-consent", { body: { agree, version, source, lang } }); await onChange(); }
    catch (e: any) { setError(e?.message ?? t.failed); }
    finally { setBusy(false); }
  }
  return { busy, error, answer };
}

/** The question, for whoever hasn't answered the current wording. The app
 *  works meanwhile; until they agree nothing goes to OpenAI. */
export function OpenAIQuestion({ me, onChange }: { me: Me; onChange: () => void | Promise<void> }) {
  const { t } = useT();
  const { busy, error, answer } = useAnswer("notice", openaiConsentVersion, onChange);
  if (!me.openai?.ask) return null;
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
export function OpenAICard({ me, onChange }: { me: Me; onChange: () => void | Promise<void> }) {
  const { t } = useT();
  const { busy, error, answer } = useAnswer("settings", openaiConsentVersion, onChange);
  const o = me.openai;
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
