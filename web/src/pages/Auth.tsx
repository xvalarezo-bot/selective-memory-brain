import { useState, type FormEvent } from "react";
import { supabase } from "../api";
import { ErrorNote } from "../ui";
import { MemoryGraph } from "../MemoryGraph";

export function AuthPage({ intro }: { intro?: string }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setNote(null);
    try {
      if (mode === "signup") {
        const { data, error } = await supabase.auth.signUp({
          email, password, options: { emailRedirectTo: window.location.href },
        });
        if (error) throw error;
        if (!data.session) setNote("Check your email to confirm your address, then sign in.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err: any) {
      setError(err?.message ?? "something went wrong");
    } finally { setBusy(false); }
  }

  async function magicLink() {
    if (!email) { setError("Enter your email first."); return; }
    setBusy(true); setError(null);
    const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: window.location.href } });
    setBusy(false);
    if (error) setError(error.message); else setNote("We sent you a sign-in link.");
  }

  // The landing page shows how recall works beside the form; the sign-in an app
  // asks for (intro set) stays a plain form.
  return (
    <main className={intro ? "center-page" : "center-page landing"}>
      {!intro && <MemoryGraph />}
      <div className="card narrow">
        <div className="brand big"><span className="logo" aria-hidden>◉</span> Selective Memory</div>
        <p className="lead">{intro ?? "A private memory for your AI apps. It stays quiet until something in the conversation reminds it."}</p>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "active" : ""} onClick={() => setMode("signin")}>Sign in</button>
          <button role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>Create account</button>
        </div>
        <form onSubmit={submit} className="stack">
          <label>Email<input type="email" required autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} /></label>
          <label>Password<input type="password" required minLength={8} autoComplete={mode === "signup" ? "new-password" : "current-password"}
            value={password} onChange={e => setPassword(e.target.value)} /></label>
          <ErrorNote error={error} />
          {note && <p className="ok" role="status">{note}</p>}
          <button className="btn primary" disabled={busy} type="submit">{mode === "signup" ? "Create account" : "Sign in"}</button>
          {mode === "signin" && <button type="button" className="btn ghost" disabled={busy} onClick={magicLink}>Email me a sign-in link</button>}
        </form>
        <p className="muted small">Your memories are private to your account. Nobody else can read them.</p>
      </div>
    </main>
  );
}
