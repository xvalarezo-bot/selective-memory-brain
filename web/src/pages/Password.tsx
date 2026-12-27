import { useEffect, useState, type FormEvent } from "react";
import { checkPassword, press, savePassword, signOut, supabase, useApi, type Api, type Press } from "../api";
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

/** What a new password disconnects: the account's connected AI apps and personal tokens. */
interface Connected { apps: number; tokens: number }
/** Counted on the server, without the ones that have expired; null when it couldn't be asked. */
async function connected(api: Api): Promise<Connected | null> {
  try {
    const { live } = await api<{ live?: { apps: number; personal: number } }>("/tokens");
    return live ? { apps: live.apps, tokens: live.personal } : null;
  } catch { return null; }
}
/** How it went for the apps and tokens: all disconnected, some still there, or it couldn't be checked. */
type Ended = "none" | "left" | "unknown";
/** What is known once a new password is saved. */
interface Saved { ended: Ended; othersOut: boolean }

/** Ends the account's sessions in every other browser. False when that couldn't be confirmed. */
async function signOutOthers(p: Press): Promise<boolean> {
  // Named by its own token: another account's sessions elsewhere are never ended, whoever signs in meanwhile.
  try { return !(await supabase.auth.admin.signOut((await p.session())!.access_token, "others")).error; } catch { return false; }
}

/** Says before the password is saved what saving it disconnects. */
function DisconnectsNote() {
  const { t } = useT();
  const api = useApi();
  const [now, setNow] = useState<Connected | null>(null);
  useEffect(() => { let live = true; void connected(api).then(c => { if (live) setNow(c); }); return () => { live = false; }; }, [api]);
  return <p className="muted small" data-testid="password-disconnects">{t.auth.disconnects}{now && <> {t.auth.connectedNow(now.apps, now.tokens)}</>}</p>;
}
/** Says the password is saved and what it ended, claiming only what was confirmed. `done` is the full sentence for when all of it was. */
function SavedNote({ saved, done, testId }: { saved: Saved; done: string; testId: string }) {
  const { t } = useT();
  const [othersOut, setOthersOut] = useState(saved.othersOut);
  const [busy, setBusy] = useState(false);
  async function again() { setBusy(true); setOthersOut(await signOutOthers(press())); setBusy(false); }
  return <>
    <p className="ok" role="status" data-testid={testId}>{othersOut ? done : t.auth.savedHere}</p>
    {!othersOut && (
      <div className="notice warn stack" role="alert" data-testid="password-others">
        <p>{t.auth.othersUnchecked}</p>
        <div className="actions"><button type="button" className="btn" disabled={busy} onClick={again}>{t.errors.retry}</button></div>
      </div>
    )}
    {saved.ended === "none"
      ? <p className="ok" role="status" data-testid="password-ended">{t.auth.disconnected}</p>
      : <p className="notice warn" role="alert" data-testid="password-ended">{saved.ended === "left" ? t.auth.stillConnected : t.auth.disconnectUnchecked}</p>}
  </>;
}

/** Saves a new password, then ends every other session of the account: whoever
 *  had the old password (or an old session) is signed out everywhere else.
 *  The database disconnects the account's AI apps and personal tokens in the
 *  same step as the change (20270117000000); what is left is counted
 *  afterwards, so the page never says they are gone when they aren't.
 *  `p`: every step is for the account the button was pressed on, or isn't taken. */
async function saveNewPassword(p: Press, password: string, currentPassword?: string, onSaved?: () => void): Promise<Saved> {
  const mine = await p.session();   // never another account's password
  if (!mine) throw new Error("Auth session missing!");
  await savePassword(mine, password, currentPassword);
  onSaved?.();
  // The password is already changed, so a failure from here on is said, not thrown.
  const othersOut = await signOutOthers(p);
  const left = await connected(p.api);
  return { othersOut, ended: !left ? "unknown" : left.apps + left.tokens > 0 ? "left" : "none" };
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
  const [saved, setSaved] = useState<Saved | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = newPasswordProblem(t, next, again);
    if (problem) { setError(problem); return; }
    const p = press();
    setBusy(true); setError(null);
    // The mark that asks for a new password goes the moment it is saved, before the
    // message: a reload, or another tab, must not ask again.
    try { setSaved(await saveNewPassword(p, next, undefined, onSaved)); }
    catch (err) { setError(serverProblem(t, err)); }
    finally { setBusy(false); }
  }

  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="recover-page">
        <div className="card-top"><Brand /><LangToggle /></div>
        <h1>{t.auth.recoverTitle}</h1>
        {saved ? <>
          <SavedNote saved={saved} done={t.auth.recovered} testId="recover-saved" />
          <div className="actions"><button className="btn primary" onClick={onDone}>{t.auth.continue}</button></div>
        </> : <>
          <p className="lead">{t.auth.recoverLead(email)}</p>
          <form onSubmit={submit} className="stack">
            <PasswordField label={t.auth.newPassword} value={next} onChange={setNext} autoComplete="new-password" minLength={NEW_PASSWORD_MIN} />
            <PasswordField label={t.auth.repeatPassword} value={again} onChange={setAgain} autoComplete="new-password" minLength={NEW_PASSWORD_MIN} />
            <DisconnectsNote />
            <ErrorNote error={error} />
            <button className="btn primary" disabled={busy} type="submit">{t.auth.savePassword}</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => { void signOut("local"); }}>{t.auth.cancelRecover}</button>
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
  const [saved, setSaved] = useState<Saved | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setNote(null); setSaved(null);
    const problem = newPasswordProblem(t, next, again);
    if (problem) { setError(problem); return; }
    const p = press();
    setBusy(true); setError(null);
    try {
      if (!(await checkPassword(email, current))) { setError(t.auth.wrongCurrent); return; }
      const after = await saveNewPassword(p, next, current);
      setCurrent(""); setNext(""); setAgain("");
      setSaved(after);
    } catch (err) { setError(serverProblem(t, err)); }
    finally { setBusy(false); }
  }

  async function emailReset() {
    setBusy(true); setError(null); setNote(null); setSaved(null);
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
        {!saved && <DisconnectsNote />}
        <ErrorNote error={error} />
        {note && <p className="ok" role="status" data-testid="password-note">{note}</p>}
        {saved && <SavedNote saved={saved} done={t.auth.changed} testId="password-note" />}
        <div className="actions"><button className="btn primary" disabled={busy} type="submit">{t.auth.changePassword}</button></div>
      </form>
      <p className="muted small">{t.auth.noPassword}</p>
      <div className="actions"><button type="button" className="btn" disabled={busy} onClick={emailReset}>{t.auth.sendResetToMe}</button></div>
    </div>
  );
}
