import { useEffect, useState, type FormEvent } from "react";
import { linkProblem, supabase } from "../api";
import type { LinkProblem } from "../auth-url";
import { Brand, ErrorNote, LangToggle } from "../ui";
import { MemoryGraph } from "../MemoryGraph";
import { useT } from "../i18n";
import { ACCESSIBILITY_PATH, DisclaimerText, PRIVACY_PATH, TERMS_PATH, legalHref, rememberSigninAccept } from "../disclaimer";

export function AuthPage({ intro, note: waiting }: { intro?: boolean; note?: string }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<LinkProblem | null>(null);
  const [accepted, setAccepted] = useState(false);
  const { t, lang } = useT();
  useEffect(() => { let live = true; void linkProblem.then(p => { if (live) setProblem(p); }); return () => { live = false; }; }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!accepted) { setError(t.beta.acceptFirst); return; }
    setBusy(true); setError(null); setNote(null);
    // The accept is recorded once the session starts (the server needs to know who accepted).
    rememberSigninAccept(lang);
    try {
      if (mode === "signup") {
        const { data, error } = await supabase.auth.signUp({
          email, password, options: { emailRedirectTo: window.location.href },
        });
        if (error) throw error;
        if (!data.session) setNote(t.checkEmail);
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err: any) {
      setError(err?.message ?? t.failed);
    } finally { setBusy(false); }
  }

  async function magicLink() {
    if (!email) { setError(t.emailFirst); return; }
    if (!accepted) { setError(t.beta.acceptFirst); return; }
    setBusy(true); setError(null);
    rememberSigninAccept(lang);
    const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: window.location.href } });
    setBusy(false);
    if (error) setError(error.message); else setNote(t.linkSent);
  }

  const form = (
    <>
      {waiting && <p className="notice" role="status" data-testid="auth-waiting">{waiting}</p>}
      {problem && <p className="notice warn" role="alert" data-testid="link-problem">{t.link[problem]}</p>}
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "active" : ""} onClick={() => setMode("signin")}>{t.signIn}</button>
        <button role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>{t.createAccount}</button>
      </div>
      <form onSubmit={submit} className="stack">
        <label>{t.email}<input type="email" required autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} /></label>
        <label>{t.password}<input type="password" required minLength={8} autoComplete={mode === "signup" ? "new-password" : "current-password"}
          value={password} onChange={e => setPassword(e.target.value)} /></label>
        {mode === "signup" && <p className="muted small" data-testid="min-age">{t.beta.minAge}</p>}
        <section className="beta-note" aria-label={t.beta.region} data-testid="beta-signin">
          <p><DisclaimerText text={t.beta.signin} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
          <label className="check">
            <input type="checkbox" required checked={accepted} onChange={e => setAccepted(e.target.checked)} data-testid="beta-accept" />
            <span>{t.beta.acceptSignin}</span>
          </label>
        </section>
        <ErrorNote error={error} />
        {note && <p className="ok" role="status">{note}</p>}
        <button className="btn primary" disabled={busy} type="submit">{mode === "signup" ? t.createAccount : t.signIn}</button>
        {mode === "signin" && <button type="button" className="btn ghost" disabled={busy} onClick={magicLink}>{t.magicLink}</button>}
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
      <nav className="landing-legal small" aria-label={t.legal.nav}>
        <a href={legalHref(PRIVACY_PATH, lang)}>{t.beta.privacy}</a>
        <a href={legalHref(TERMS_PATH, lang)}>{t.beta.terms}</a>
        <a href={legalHref(ACCESSIBILITY_PATH, lang)}>{t.legal.accessibility}</a>
      </nav>
      </div>
    </main>
  );
}
