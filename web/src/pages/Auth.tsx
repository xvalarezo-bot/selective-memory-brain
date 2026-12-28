import { useEffect, useState, type FormEvent } from "react";
import { linkProblem, supabase } from "../api";
import { isSignedInElsewhere, type LinkProblem } from "../auth-url";
import { Brand, ErrorNote, LangToggle, PasswordField } from "../ui";
import { NEW_PASSWORD_MIN, authKind, hidesAccount, noAnswer, returnUrl, sameEmail, signUpOutcome, suggestEmail } from "../account";
import { MemoryGraph } from "../MemoryGraph";
import { useT } from "../i18n";
import { DisclaimerText, LegalLinks, rememberSigninAccept } from "../disclaimer";
import { LegalBoxes, NO_TICKS, forgetSignupLegal, rememberSignupLegal } from "../legal-accept";

type Mode = "signin" | "signup" | "reset";
/** What the form says after it was sent, and the buttons that go with it. */
type Outcome =
  | { kind: "exists"; email: string }      // sign-up with an address that already has an account
  | { kind: "confirm"; email: string }     // a new account waits for its confirmation link
  | { kind: "resent"; email: string }      // the confirmation link was sent again
  | { kind: "unconfirmed"; email: string } // the right password, but the address isn't confirmed yet
  | { kind: "invalid" }                    // email and password don't match
  | { kind: "link"; email: string }        // a sign-in link was asked for
  | { kind: "reset"; email: string };      // a reset link was asked for

export function AuthPage({ intro, note: waiting, onDismissNote }: { intro?: boolean; note?: string; onDismissNote?: () => void }) {
  // A reset link that had expired sends the person here with ?mode=reset: the reset form opens at once.
  const [mode, setModeState] = useState<Mode>(() => new URLSearchParams(window.location.search).get("mode") === "reset" ? "reset" : "signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [problem, setProblem] = useState<LinkProblem | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [ticks, setTicks] = useState(NO_TICKS);
  // The boxes were emptied because the email changed: said beside them until one is ticked again.
  const [cleared, setCleared] = useState(false);
  // The address the person said to keep although it looks mistyped.
  const [keptAsTyped, setKeptAsTyped] = useState<string | null>(null);
  const { t, lang } = useT();
  useEffect(() => { let live = true; void linkProblem.then(p => { if (live) setProblem(p); }); return () => { live = false; }; }, []);
  // The ?mode=reset has done its work; it doesn't stay in the address (or in links sent back to it).
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("mode") !== "reset") return;
    url.searchParams.delete("mode");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, []);

  // A tick is about the address and the form it was made on (the Terms box says
  // "I'm 13 or older"): with another address, or another form, every box starts empty.
  const emptyBoxes = () => { setAccepted(false); setTicks(NO_TICKS); };
  const changeEmail = (to: string) => {
    if (!sameEmail(to, email)) {
      if (accepted || ticks.terms || ticks.privacy) setCleared(true);
      emptyBoxes();
    }
    setEmail(to);
  };
  const setMode = (m: Mode) => {
    if (m !== mode) { emptyBoxes(); setCleared(false); }
    setModeState(m); setError(null); setOutcome(null);
  };
  const typed = email.trim();
  const suggestion = mode === "signup" && keptAsTyped !== typed ? suggestEmail(typed) : null;
  /** The words for an auth error, from its code; the server's own words only when nothing fits. */
  const say = (err: unknown) => {
    switch (authKind(err)) {
      case "rate": return t.auth.rate;
      case "weak": return t.auth.weak(NEW_PASSWORD_MIN);
      case "same": return t.auth.same;
      default: return (err as { message?: string } | null)?.message || t.failed;
    }
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (mode === "reset") return sendReset();
    if (!accepted) { setError(t.beta.acceptFirst); return; }
    if (mode === "signup" && !(ticks.terms && ticks.privacy)) { setError(t.legal.tickBoth); return; }
    if (suggestion) { setError(t.auth.typoFirst); return; }
    if (mode === "signup" && password.length < NEW_PASSWORD_MIN) { setError(t.auth.tooShort(NEW_PASSWORD_MIN)); return; }
    setBusy(true); setError(null); setOutcome(null);
    // The accept is recorded once the session starts (the server needs to know who accepted).
    rememberSigninAccept(lang, typed);
    try {
      if (mode === "signup") {
        // Kept before the request: an account that needs no confirmation is signed in before the answer is back.
        rememberSignupLegal(typed, lang);
        const { data, error } = await supabase.auth.signUp({
          email: typed, password, options: { emailRedirectTo: returnUrl(window.location.href) },
        });
        // The account was made, but someone else signed in here first: what was ticked waits for its own first sign-in.
        if (isSignedInElsewhere(error)) return;
        // No new account came of it, so what was ticked here is nobody's.
        if (error || signUpOutcome(data) === "exists") forgetSignupLegal(typed);
        if (error) {
          if (authKind(error) === "exists") { setOutcome({ kind: "exists", email: typed }); return; }
          throw error;
        }
        const next = signUpOutcome(data);
        // "signed-in": the app takes over as the session starts.
        if (next !== "signed-in") setOutcome({ kind: next, email: typed });
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email: typed, password });
        if (error) {
          if (isSignedInElsewhere(error)) return;
          const kind = authKind(error);
          if (kind === "invalid") { setOutcome({ kind: "invalid" }); return; }
          if (kind === "unconfirmed") { setOutcome({ kind: "unconfirmed", email: typed }); return; }
          throw error;
        }
      }
    } catch (err: any) {
      setError(say(err));
    } finally { setBusy(false); }
  }

  async function magicLink() {
    if (!typed) { setError(t.emailFirst); return; }
    if (!accepted) { setError(t.beta.acceptFirst); return; }
    setBusy(true); setError(null); setOutcome(null);
    rememberSigninAccept(lang, typed);
    // A sign-in link never makes an account: a mistyped address must not become a new, empty one.
    const { error } = await supabase.auth.signInWithOtp({
      email: typed, options: { shouldCreateUser: false, emailRedirectTo: returnUrl(window.location.href) },
    });
    setBusy(false);
    // An address with no account, a resend cooldown or a server error while sending gets
    // the same words as a sent link: only addresses with an account can hit the last two.
    if (error && !hidesAccount(error)) setError(noAnswer(error) ? t.auth.noConnection : say(error));
    else setOutcome({ kind: "link", email: typed });
  }

  async function sendReset() {
    if (!typed) { setError(t.emailFirst); return; }
    setBusy(true); setError(null); setOutcome(null);
    const { error } = await supabase.auth.resetPasswordForEmail(typed, { redirectTo: returnUrl(window.location.href) });
    setBusy(false);
    if (error && !hidesAccount(error)) setError(noAnswer(error) ? t.auth.noConnection : say(error));
    else setOutcome({ kind: "reset", email: typed });
  }

  async function resend(address: string) {
    setBusy(true); setError(null);
    const { error } = await supabase.auth.resend({ type: "signup", email: address, options: { emailRedirectTo: returnUrl(window.location.href) } });
    setBusy(false);
    if (error) setError(say(error)); else setOutcome({ kind: "resent", email: address });
  }

  const goTo = (m: Mode) => { setMode(m); };
  const resultNote = outcome && (() => {
    switch (outcome.kind) {
      case "exists": return (
        <div className="notice warn" role="status" data-testid="signup-exists">
          <p>{t.auth.exists(outcome.email)}</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => goTo("signin")}>{t.auth.signInInstead}</button>
            <button type="button" className="btn" onClick={() => goTo("reset")}>{t.auth.resetInstead}</button>
          </div>
        </div>);
      case "confirm": case "resent": case "unconfirmed": return (
        <div className={`notice${outcome.kind === "unconfirmed" ? " warn" : ""}`} role="status" data-testid="confirm-note">
          <p>{outcome.kind === "confirm" ? t.auth.confirmSent(outcome.email) : outcome.kind === "resent" ? t.auth.resent(outcome.email) : t.auth.unconfirmed}</p>
          <div className="actions">
            <button type="button" className="btn" disabled={busy} onClick={() => resend(outcome.email)}>{t.auth.resend}</button>
            {outcome.kind !== "unconfirmed" && <button type="button" className="btn ghost" onClick={() => { setOutcome(null); setPassword(""); emptyBoxes(); }}>{t.auth.changeEmail}</button>}
          </div>
        </div>);
      case "invalid": return (
        <div className="notice warn" role="alert" data-testid="signin-invalid">
          <p>{t.auth.invalid}</p>
          <div className="actions"><button type="button" className="btn" onClick={() => goTo("reset")}>{t.auth.resetInstead}</button></div>
        </div>);
      case "link": return <p className="ok" role="status" data-testid="link-note">{t.auth.linkSent(outcome.email)}</p>;
      case "reset": return <p className="ok" role="status" data-testid="reset-note">{t.auth.resetSent(outcome.email)}</p>;
    }
  })();

  const emailField = (
    <label>{t.email}<input type="email" required autoComplete="email" value={email}
      onChange={e => { changeEmail(e.target.value); setOutcome(null); }} /></label>
  );

  const form = mode === "reset" ? (
    <>
      <div className="stack" style={{ gap: ".35rem" }}>
        <h2>{t.auth.resetTitle}</h2>
        <p className="muted">{t.auth.resetLead}</p>
      </div>
      <form onSubmit={submit} className="stack" data-testid="reset-form">
        {emailField}
        <ErrorNote error={error} />
        {resultNote}
        <button className="btn primary" disabled={busy} type="submit">{t.auth.sendReset}</button>
        <button type="button" className="btn ghost" onClick={() => setMode("signin")}>{t.auth.backToSignIn}</button>
      </form>
    </>
  ) : (
    <>
      {waiting && <p className="notice" role="status" data-testid="auth-waiting">{waiting}
        {/* A friend's code waits on this device: a way to set it aside without signing in. */}
        {onDismissNote && <> <button type="button" className="btn small ghost" data-testid="auth-waiting-dismiss" onClick={onDismissNote}>{t.add.notNow}</button></>}</p>}
      {problem && <p className="notice warn" role="alert" data-testid="link-problem">{t.link[problem]}</p>}
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "active" : ""} onClick={() => setMode("signin")}>{t.signIn}</button>
        <button role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>{t.createAccount}</button>
      </div>
      <form onSubmit={submit} className="stack">
        {emailField}
        {suggestion && (
          <div className="notice warn" role="status" data-testid="email-suggestion">
            <p>{t.auth.typo(suggestion)}</p>
            <div className="actions">
              <button type="button" className="btn" onClick={() => { changeEmail(suggestion); setError(null); }}>{t.auth.useSuggestion(suggestion)}</button>
              <button type="button" className="btn ghost" onClick={() => { setKeptAsTyped(typed); setError(null); }}>{t.auth.keepTyped}</button>
            </div>
          </div>
        )}
        {mode === "signup" && typed.includes("@") && !suggestion && <p className="muted small" data-testid="signup-for">{t.auth.newAccountFor(typed)}</p>}
        {/* Sign-in takes a password of any length, so an older, shorter one still works. */}
        <PasswordField label={t.password} value={password} onChange={setPassword}
          autoComplete={mode === "signup" ? "new-password" : "current-password"} minLength={mode === "signup" ? NEW_PASSWORD_MIN : undefined} />
        <section className="beta-note" aria-label={t.beta.region} data-testid="beta-signin">
          <p><DisclaimerText text={t.beta.signin} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
          <label className="check">
            <input type="checkbox" required checked={accepted} onChange={e => { setAccepted(e.target.checked); setCleared(false); }} data-testid="beta-accept" />
            <span>{t.beta.acceptSignin}</span>
          </label>
        </section>
        {mode === "signup" && <LegalBoxes ticks={ticks} onChange={to => { setTicks(to); setCleared(false); }} />}
        {cleared && <p className="muted small" role="status" data-testid="boxes-cleared">{t.legal.cleared}</p>}
        <ErrorNote error={error} />
        {resultNote}
        <button className="btn primary" disabled={busy} type="submit">{mode === "signup" ? t.createAccount : t.signIn}</button>
        {mode === "signin" && <button type="button" className="btn ghost" disabled={busy} onClick={magicLink}>{t.magicLink}</button>}
        {mode === "signin" && <button type="button" className="btn ghost" onClick={() => setMode("reset")}>{t.auth.forgot}</button>}
      </form>
      <p className="muted small">{t.private}</p>
    </>
  );

  // The sign-in an app asks for (intro set) stays a plain form.
  if (intro) return (
    <main className="center-page">
      <div className="card narrow">
        <div className="card-top"><Brand big /><LangToggle /></div>
        <p className="lead">{t.consent.intro}</p>
        {form}
      </div>
    </main>
  );

  // The landing page: the thesis, the web that shows it, and the way in.
  return (
    <main className="landing">
      <header className="landing-top"><Brand big /><LangToggle /></header>
      <div className="landing-copy">
        <h1 className="hero-title">{t.tagline}</h1>
        <p className="hero-sub">{t.handoff}</p>
        <p className="lead">{t.lead}</p>
      </div>
      <MemoryGraph t={t} />
      <div className="card auth-card">
        {form}
      </div>
      <div className="landing-apps">
      <p className="muted small">{t.apps}</p>
      <LegalLinks />
      </div>
    </main>
  );
}
