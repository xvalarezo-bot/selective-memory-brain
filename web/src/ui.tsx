import { useEffect, useState, type ReactNode } from "react";
import { LANGS, useT } from "./i18n";

export function navigate(to: string) {
  window.history.pushState({}, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const on = () => setPath(window.location.pathname);
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  return path;
}

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return <a href={to} className={className} onClick={e => { e.preventDefault(); navigate(to); }}>{children}</a>;
}

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const { t } = useT();
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn small" onClick={async () => {
      await navigator.clipboard?.writeText(text).catch(() => {});
      setDone(true); setTimeout(() => setDone(false), 1500);
    }}>{done ? t.ui.copied : label ?? t.ui.copy}</button>
  );
}

export function CodeLine({ text, testId }: { text: string; testId?: string }) {
  return (
    <div className="codeline">
      <code data-testid={testId}>{text}</code>
      <CopyButton text={text} />
    </div>
  );
}

export function ErrorNote({ error }: { error: string | null }) {
  return error ? <p className="error" role="alert">{error}</p> : null;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><h3>{title}</h3>{children}</div>;
}

/** A quiet line while a page's data is on its way. */
export function Loading() {
  const { t } = useT();
  return <p className="loading" role="status"><span className="loading-dots" aria-hidden="true"><i /><i /><i /></span>{t.shell.loading}</p>;
}

/** The brand mark: three memories on a thread, one awake. */
export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path d="M4 17 L11 6 L20 13 L4 17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" opacity=".55" />
      <circle cx="4" cy="17" r="2.4" fill="currentColor" />
      <circle cx="11" cy="6" r="2.4" fill="currentColor" />
      <circle className="logo-wake" cx="20" cy="13" r="3.2" />
    </svg>
  );
}

export function Brand({ big }: { big?: boolean }) {
  return <div className={big ? "brand big" : "brand"}><Logo /> Selective Memory</div>;
}

export function CueEditor({ cues, onChange }: { cues: string[]; onChange: (c: string[]) => void }) {
  const { t } = useT();
  const [draft, setDraft] = useState("");
  const add = () => {
    const v = draft.trim();
    if (v && !cues.some(c => c.toLowerCase() === v.toLowerCase()) && cues.length < 12) onChange([...cues, v]);
    setDraft("");
  };
  return (
    <div className="cues-editor">
      <div className="chips">
        {cues.map(c => (
          <span className="chip" key={c}>{c}
            <button type="button" aria-label={t.ui.removeCue(c)} onClick={() => onChange(cues.filter(x => x !== c))}>
              <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><path d="M2 2 L10 10 M10 2 L2 10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
            </button>
          </span>
        ))}
      </div>
      <input
        placeholder={t.ui.cuePlaceholder}
        value={draft}
        aria-label={t.ui.newCue}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } }}
        onBlur={add}
      />
    </div>
  );
}

/** EN / ES. The choice is saved in this browser and applies to every page. */
export function LangToggle() {
  const { t, lang, setLang } = useT();
  return (
    <div className="seg lang" role="group" aria-label={t.language}>
      {LANGS.map(l => <button key={l} type="button" lang={l} aria-pressed={lang === l} className={lang === l ? "active" : ""} onClick={() => setLang(l)}>{l.toUpperCase()}</button>)}
    </div>
  );
}

/** Who is signed in, with a way out, on screens that act for that account. */
export function SignedInAs({ email, onSignOut }: { email: string | null | undefined; onSignOut: () => void }) {
  const { t } = useT();
  return (
    <div className="signed-in" data-testid="signed-in-as">
      <p>{t.account.signedInAs} <strong data-testid="signed-in-email">{email ?? "?"}</strong></p>
      <p className="muted small">{t.account.notYou} <button type="button" className="btn ghost small" onClick={onSignOut}>{t.account.signOut}</button></p>
    </div>
  );
}
