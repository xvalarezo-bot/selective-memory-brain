import { useState, type FormEvent } from "react";
import { checkPassword, supabase } from "../api";
import { NEW_PASSWORD_MIN, authKind, returnUrl } from "../account";
import { useT } from "../i18n";
import type { LinkProblem } from "../auth-url";
import { Brand, ErrorNote, LangToggle, PasswordField } from "../ui";

/** The checks both new-password forms make before asking the server. */
function newPasswordProblem(t: ReturnType<typeof useT>["t"], next: string, again: string): string | null {
  if (next.length < NEW_PASSWORD_MIN) return t.auth.tooShort(NEW_PASSWORD_MIN);
  if (next !== again) return t.auth.mismatch;
  return null;
}

function serverProblem(t: ReturnType<typeof useT>["t"], err: unknown): string {
  switch (authKind(err)) {
    case "weak": return t.auth.weak(NEW_PASSWORD_MIN);
    case "same": return t.auth.same;
    case "rate": return t.auth.rate;
    case "reauth": return t.auth.reauth;
    default: return (err as { message?: string } | null)?.message || t.failed;
  }
}

/** Saves a new password, then ends every other session of the account: whoever
 *  had the old password (or an old session) is signed out everywhere else. */
async function saveNewPassword(password: string, currentPassword?: string) {
  const { error } = await supabase.auth.updateUser(currentPassword ? { password, current_password: currentPassword } : { password });
  if (error) throw error;
  // The password is already changed; a failure here only leaves other sessions running.
  await supabase.auth.signOut({ scope: "others" }).catch(() => {});
}

/**
 * Shown after a password reset link: the person is signed in only to choose a
 * new password. Nothing else in the app opens until they save one or sign out.
 */
export function NewPasswordPage({ email, onSaved, onDone }: { email: string; onSaved: () => void; onDone: () => void }) {
  const { t } = useT();
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = newPasswordProblem(t, next, again);
    if (problem) { setError(problem); return; }
    setBusy(true); setError(null);
    // The mark that asks for a new password goes the moment it is saved, before the
    // message: a reload, or another tab, must not ask again.
    try { await saveNewPassword(next); onSaved(); setSaved(true); }
    catch (err) { setError(serverProblem(t, err)); }
    finally { setBusy(false); }
  }

  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="recover-page">
        <div className="card-top"><Brand /><LangToggle /></div>
        <h1>{t.auth.recoverTitle}</h1>
        {saved ? <>
          <p className="ok" role="status" data-testid="recover-saved">{t.auth.recovered}</p>
          <div className="actions"><button className="btn primary" onClick={onDone}>{t.auth.continue}</button></div>
        </> : <>
          <p className="lead">{t.auth.recoverLead(email)}</p>
          <form onSubmit={submit} className="stack">
            <PasswordField label={t.auth.newPassword} value={next} onChange={setNext} autoComplete="new-password" minLength={NEW_PASSWORD_MIN} />
            <PasswordField label={t.auth.repeatPassword} value={again} onChange={setAgain} autoComplete="new-password" minLength={NEW_PASSWORD_MIN} />
            <ErrorNote error={error} />
            <button className="btn primary" disabled={busy} type="submit">{t.auth.savePassword}</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => { void supabase.auth.signOut({ scope: "local" }); }}>{t.auth.cancelRecover}</button>
          </form>
        </>}
      </div>
    </main>
  );
}

/** A reset link to the signed-in account itself, back to Profile. Its rate limits are
 *  shown as they are: the person already knows the account is theirs. */
function sendResetToMe(email: string) {
  return supabase.auth.resetPasswordForEmail(email, { redirectTo: returnUrl(`${window.location.origin}/profile`) });
}

/**
 * Shown signed in when the page was opened from a link that didn't work (expired,
 * already used, opened in another browser, or refused because it tried to hand
 * over a session): says so, and offers a new reset link to this account, so a
 * link is never a silent dead end.
 */
export function LinkProblemNote({ problem, email, onDismiss }: { problem: LinkProblem; email: string; onDismiss: () => void }) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  async function resend() {
    setBusy(true); setError(null);
    const { error } = await sendResetToMe(email);
    setBusy(false);
    if (error) setError(serverProblem(t, error)); else setSent(true);
  }
  return (
    <div className="notice warn stack" role="alert" data-testid="link-problem-signed-in">
      <p>{t.link[problem]}</p>
      {sent ? <p className="ok" role="status" data-testid="link-problem-sent">{t.auth.resetSentMe(email)}</p> : <p className="muted small">{t.auth.linkProblemSignedIn}</p>}
      <ErrorNote error={error} />
      <div className="actions">
        {!sent && <button type="button" className="btn" disabled={busy} onClick={resend}>{t.auth.sendResetToMe}</button>}
        <button type="button" className="btn ghost" onClick={onDismiss}>{t.auth.dismiss}</button>
      </div>
    </div>
  );
}

/** Change the password on the Profile screen, with the current one, or email
 *  yourself a reset link when there is no current one to give. */
export function PasswordCard({ email }: { email: string }) {
  const { t } = useT();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setNote(null);
    const problem = newPasswordProblem(t, next, again);
    if (problem) { setError(problem); return; }
    setBusy(true); setError(null);
    try {
      if (!(await checkPassword(email, current))) { setError(t.auth.wrongCurrent); return; }
      await saveNewPassword(next, current);
      setCurrent(""); setNext(""); setAgain("");
      setNote(t.auth.changed);
    } catch (err) { setError(serverProblem(t, err)); }
    finally { setBusy(false); }
  }

  async function emailReset() {
    setBusy(true); setError(null); setNote(null);
    const { error } = await sendResetToMe(email);
    setBusy(false);
    if (error) setError(serverProblem(t, error)); else setNote(t.auth.resetSentMe(email));
  }

  return (
    <div className="card stack" data-testid="profile-password">
      <div className="stack" style={{ gap: ".35rem" }}>
        <h2>{t.auth.pwTitle}</h2>
        <p className="muted">{t.auth.pwLead}</p>
      </div>
      <form onSubmit={submit} className="stack">
        <PasswordField label={t.auth.currentPassword} value={current} onChange={setCurrent} autoComplete="current-password" />
        <PasswordField label={t.auth.newPassword} value={next} onChange={setNext} autoComplete="new-password" minLength={NEW_PASSWORD_MIN} />
        <PasswordField label={t.auth.repeatPassword} value={again} onChange={setAgain} autoComplete="new-password" minLength={NEW_PASSWORD_MIN} />
        <ErrorNote error={error} />
        {note && <p className="ok" role="status" data-testid="password-note">{note}</p>}
        <div className="actions"><button className="btn primary" disabled={busy} type="submit">{t.auth.changePassword}</button></div>
      </form>
      <p className="muted small">{t.auth.noPassword}</p>
      <div className="actions"><button type="button" className="btn" disabled={busy} onClick={emailReset}>{t.auth.sendResetToMe}</button></div>
    </div>
  );
}
