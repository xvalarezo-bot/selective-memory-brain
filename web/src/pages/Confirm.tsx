import { useState, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { verifyEmailLink } from "../api";
import { isSignedInElsewhere } from "../auth-url";
import { clearConfirmLink, confirmProblem, isRecoveryLink, readConfirmLink, type ConfirmLink, type ConfirmProblem } from "../confirm-link";
import { useT } from "../i18n";
import { Brand, LangToggle, navigate } from "../ui";

/**
 * The page the confirmation and password reset emails open (see confirm-link.ts).
 * It reads the link from the address and waits: only a tap on the button uses
 * the link, so a mail scanner that opens the address leaves it unused. After the
 * tap, a confirmed email goes on into the app (the beta notice and onboarding
 * come first for a new account), and a reset link goes to the new-password screen.
 */
export function ConfirmPage({ session, onRecovery }: { session: Session | null; onRecovery: (userId: string) => void }) {
  const { t } = useT();
  // Read once, when the page opens: the address is cleared after a try.
  const [link] = useState<ConfirmLink | null>(() => readConfirmLink(window.location.href));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ConfirmProblem | null>(null);

  async function confirm() {
    if (!link || busy) return;
    setBusy(true); setProblem(null);
    const { session: signedIn, error, timedOut } = await verifyEmailLink(link.tokenHash, link.type);
    if (signedIn && !error) {
      // Marked before the address changes, so the next screen is the new-password one.
      if (isRecoveryLink(link)) onRecovery(signedIn.user.id);
      clearConfirmLink();
      navigate("/");
      return;
    }
    // The link is used, and the account that signed in meanwhile stays: the notice over the app says so.
    if (isSignedInElsewhere(error)) { clearConfirmLink(); navigate("/"); return; }
    const failed: ConfirmProblem = timedOut ? "timeout" : confirmProblem(error);
    // A used or expired link can't be tried again: it leaves the address. After
    // a rate limit, a lost answer or no answer in time, the button stays for
    // another tap; the message says when the link may already have been used.
    if (failed === "expired") clearConfirmLink();
    setProblem(failed);
    setBusy(false);
  }

  if (!link) return (
    <Frame>
      <h1>{t.confirm.invalidTitle}</h1>
      <p className="error" role="alert" data-testid="confirm-invalid">{t.confirm.invalid}</p>
      <div className="actions"><WayOut session={session} recovery={false} /></div>
    </Frame>
  );

  const recovery = isRecoveryLink(link);
  const used = problem === "expired";
  const message = problem === "expired" ? (recovery ? t.confirm.expiredRecovery : t.confirm.expiredEmail)
    : problem === "network" ? (recovery ? t.confirm.networkRecovery : t.confirm.networkEmail)
    : problem === "timeout" ? (recovery ? t.confirm.timeoutRecovery : t.confirm.timeoutEmail)
    : problem ? t.confirm[problem] : null;
  return (
    <Frame>
      <h1>{recovery ? t.confirm.recoveryTitle : t.confirm.emailTitle}</h1>
      {!used && <p className="lead">{recovery ? t.confirm.recoveryLead : t.confirm.emailLead}</p>}
      {!used && session?.user.email && <p className="muted small" data-testid="confirm-signed-in">{t.confirm.signedInAs(session.user.email)}</p>}
      {message && <p className={used ? "notice warn" : "error"} role="alert" data-testid="confirm-problem" data-problem={problem ?? undefined}>{message}</p>}
      {busy && <p className="muted" role="status">{t.confirm.working}</p>}
      <div className="actions">
        {!used && <button type="button" className="btn primary" disabled={busy} data-testid="confirm-button" onClick={() => { void confirm(); }}>
          {recovery ? t.confirm.recoveryButton : t.confirm.emailButton}
        </button>}
        {problem && <WayOut session={session} recovery={recovery} />}
      </div>
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="confirm-page">
        <div className="card-top"><Brand /><LangToggle /></div>
        {children}
      </div>
    </main>
  );
}

/** Where to go when the link can't be used: into the app when signed in here,
 *  otherwise to sign in, or straight to the reset form for a reset link. */
function WayOut({ session, recovery }: { session: Session | null; recovery: boolean }) {
  const { t } = useT();
  const go = (to: string) => { clearConfirmLink(); navigate(to); };
  if (session) return <button type="button" className="btn" data-testid="confirm-open-app" onClick={() => go("/")}>{t.confirm.openApp}</button>;
  if (recovery) return <button type="button" className="btn" data-testid="confirm-new-reset" onClick={() => go("/?mode=reset")}>{t.confirm.newReset}</button>;
  return <button type="button" className="btn" data-testid="confirm-sign-in" onClick={() => go("/")}>{t.confirm.goSignIn}</button>;
}
