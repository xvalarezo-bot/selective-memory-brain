import { useEffect, useState, type ReactNode } from "react";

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

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn small" onClick={async () => {
      await navigator.clipboard?.writeText(text).catch(() => {});
      setDone(true); setTimeout(() => setDone(false), 1500);
    }}>{done ? "Copied" : label}</button>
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

export function CueEditor({ cues, onChange }: { cues: string[]; onChange: (c: string[]) => void }) {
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
            <button type="button" aria-label={`Remove cue ${c}`} onClick={() => onChange(cues.filter(x => x !== c))}>×</button>
          </span>
        ))}
      </div>
      <input
        placeholder="Add a cue and press Enter"
        value={draft}
        aria-label="New cue"
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } }}
        onBlur={add}
      />
    </div>
  );
}
