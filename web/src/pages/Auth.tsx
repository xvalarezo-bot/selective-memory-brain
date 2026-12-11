import { useState, type FormEvent } from "react";
import { supabase } from "../api";
import { ErrorNote } from "../ui";
import { MemoryGraph } from "../MemoryGraph";
import { LANGS, STRINGS, useLang } from "../i18n";

export function AuthPage({ intro }: { intro?: string }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [lang, setLang] = useLang();
  const t = STRINGS[lang];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setNote(null);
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
    setBusy(true); setError(null);
    const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: window.location.href } });
    setBusy(false);
    if (error) setError(error.message); else setNote(t.linkSent);
  }

  // The landing page shows how recall works beside the form; the sign-in an app
  // asks for (intro set) stays a plain form.
  return (
    <main className={intro ? "center-page" : "center-page landing"}>
      {!intro && <MemoryGraph t={t} />}
      <div className="card narrow">
        <div className="card-top">
          <div className="brand big"><span className="logo" aria-hidden>◉</span> Selective Memory</div>
          <div className="seg lang" role="group" aria-label={t.language}>
            {LANGS.map(l => <button key={l} type="button" lang={l} aria-pressed={lang === l} className={lang === l ? "active" : ""} onClick={() => setLang(l)}>{l.toUpperCase()}</button>)}
          </div>
        </div>
        <p className="lead">{intro ?? t.lead}</p>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "active" : ""} onClick={() => setMode("signin")}>{t.signIn}</button>
          <button role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>{t.createAccount}</button>
        </div>
        <form onSubmit={submit} className="stack">
          <label>{t.email}<input type="email" required autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} /></label>
          <label>{t.password}<input type="password" required minLength={8} autoComplete={mode === "signup" ? "new-password" : "current-password"}
            value={password} onChange={e => setPassword(e.target.value)} /></label>
          <ErrorNote error={error} />
          {note && <p className="ok" role="status">{note}</p>}
          <button className="btn primary" disabled={busy} type="submit">{mode === "signup" ? t.createAccount : t.signIn}</button>
          {mode === "signin" && <button type="button" className="btn ghost" disabled={busy} onClick={magicLink}>{t.magicLink}</button>}
        </form>
        <p className="muted small">{t.private}</p>
      </div>
    </main>
  );
}
