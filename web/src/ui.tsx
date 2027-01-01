import { useEffect, useId, useLayoutEffect, useRef, useState, type AnchorHTMLAttributes, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { LANGS, useT } from "./i18n";
import { Icon } from "./icons";
import { THEMES, useTheme } from "./theme";
import { LOGO_BOX, LOGO_DOT, LOGO_NAME, LOGO_PATHS } from "../../src/logo";

/** Go to another screen. `replace` is for a redirect the person didn't ask for
 *  (an unknown address, the welcome screen, a code waiting to be added): it takes
 *  the place of the address they came from, so Back skips it instead of landing
 *  on an address that sends them forward again. */
/** A day in this browser's time zone, as YYYY-MM-DD. `toISOString` gives the day
 *  in UTC, which in the evening in the Americas is already tomorrow. */
export function localDay(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** True when `path` is the screen `to` or an address under it: /memories and
 *  /memories/abc, never /memoriesfoo. */
export function under(path: string, to: string) {
  return path === to || path.startsWith(to.endsWith("/") ? to : `${to}/`);
}

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  const from = window.location.pathname;
  if (opts.replace) window.history.replaceState({}, "", to);
  else window.history.pushState({}, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
  // A new screen starts at its top, as a new page would. Without this a long
  // screen left scrolled down opened the next one with its heading under the
  // sticky header. Back and Forward keep the browser's own scroll restore.
  if (new URL(to, window.location.href).pathname !== from) window.scrollTo?.({ top: 0 });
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

export function Link({ to, children, onClick, ...rest }: { to: string; children: ReactNode } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  return <a href={to} {...rest} onClick={e => {
    onClick?.(e);
    // A new tab or window (Ctrl, ⌘, Shift, middle click) goes the browser's way.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); navigate(to);
  }}>{children}</a>;
}

/**
 * Copies text to the clipboard. True only when the browser says it was copied:
 * the clipboard API first, then the older copy command. False when neither worked.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* refused or not allowed: try the older way */ }
  try {
    const box = document.createElement("textarea");
    box.value = text;
    box.setAttribute("readonly", "");
    box.style.position = "fixed"; box.style.opacity = "0";
    document.body.appendChild(box);
    box.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    box.remove();
    return ok === true;
  } catch { return false; }
}

/** Says "Copied" only when the text really was copied; otherwise says it wasn't, and how to copy it by hand. */
export function CopyButton({ text, label, onFailed }: { text: string; label?: string; onFailed?: () => void }) {
  const { t } = useT();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <>
      <button type="button" className="btn small" data-copy-state={state} onClick={async () => {
        const ok = await copyText(text);
        setState(ok ? "copied" : "failed");
        if (!ok) onFailed?.();
        setTimeout(() => setState("idle"), ok ? 1500 : 6000);
      }}>{state === "copied" ? t.ui.copied : state === "failed" ? t.ui.copyFailed : label ?? t.ui.copy}</button>
      {state === "failed" && <span className="muted small" role="alert" data-testid="copy-failed">{t.ui.copyByHand}</span>}
    </>
  );
}

export function CodeLine({ text, testId }: { text: string; testId?: string }) {
  const code = useRef<HTMLElement>(null);
  // Copying failed: select the text, so it can be copied by hand at once.
  const select = () => {
    const el = code.current, sel = window.getSelection?.();
    if (!el || !sel) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges(); sel.addRange(range);
  };
  return (
    <div className="codeline">
      <code ref={code} tabIndex={0} data-testid={testId}>{text}</code>
      <CopyButton text={text} onFailed={select} />
    </div>
  );
}

/** For a page that changes one thing at a time: while the answer to a change is
 *  awaited, nothing under this can be pressed or typed in, so there is nothing
 *  the answer could close or overwrite. What had the focus gets it back. A box
 *  that has to be answered first, such as the password prompt, goes outside. */
export function useLocked(waiting: boolean) {
  const at = useRef<Element | null>(null);
  useLayoutEffect(() => { if (waiting) at.current = document.activeElement; }, [waiting]);
  useEffect(() => {
    if (waiting) return;
    const was = at.current; at.current = null;
    if (was instanceof HTMLElement && was.isConnected && (!document.activeElement || document.activeElement === document.body)) was.focus({ preventScroll: true });
  }, [waiting]);
  return { inert: waiting, "aria-busy": waiting };
}

/** What went wrong, with a way to try again when the page's own data didn't load. */
export function ErrorNote({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  const { t } = useT();
  if (!error) return null;
  return <p className="error" role="alert">{error}
    {onRetry && <> <button type="button" className="btn small" data-testid="error-retry" onClick={onRetry}>{t.errors.retry}</button></>}</p>;
}

/** A password box with a Show / Hide button beside it. The label names the box
 *  alone, so "Show password" stays its own control. */
export function PasswordField({ label, value, onChange, autoComplete, minLength, testId }: {
  label: string; value: string; onChange: (v: string) => void;
  autoComplete: "current-password" | "new-password"; minLength?: number; testId?: string;
}) {
  const { t } = useT();
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <div className="pw-field">
      <label htmlFor={id}>{label}</label>
      <div className="pw-wrap">
        <input id={id} type={shown ? "text" : "password"} required minLength={minLength} autoComplete={autoComplete}
          autoCapitalize="none" autoCorrect="off" spellCheck={false} data-testid={testId}
          value={value} onChange={e => onChange(e.target.value)} />
        <button type="button" className="btn pw-toggle" aria-pressed={shown} aria-controls={id}
          aria-label={shown ? t.auth.hideLabel : t.auth.showLabel} onClick={() => setShown(s => !s)}>
          {shown ? t.auth.hide : t.auth.show}
        </button>
      </div>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><h3>{title}</h3>{children}</div>;
}

/** A quiet line while a page's data is on its way. */
export function Loading() {
  const { t } = useT();
  return <p className="loading" role="status"><span className="loading-dots" aria-hidden="true"><i /><i /><i /></span>{t.shell.loading}</p>;
}

/** The logo: the brain and the stacked name in one drawing. Its name is spoken from
 *  hidden text, not a label, so nothing looking for a field named "Memory" finds it. */
export function Brand({ big }: { big?: boolean }) {
  return (
    <div className={big ? "brand big" : "brand"}>
      <svg className="logo" viewBox={LOGO_BOX} aria-hidden="true" focusable="false">
        <path fill="currentColor" d={LOGO_PATHS[0]} /><circle {...LOGO_DOT} /><path fill="currentColor" d={LOGO_PATHS[1]} />
      </svg>
      <span className="sr-only">{LOGO_NAME}</span>
    </div>
  );
}

/** `onPending` hears the cue still being typed (not yet added with Enter),
 *  so an editor can count it as an unsaved change, and as a cue to save.
 *
 *  Leaving the box adds what was typed. A new chip moves everything below it, so
 *  when a press is what leaves the box, the chip waits until the press has landed:
 *  added sooner, it took Save away from under the finger and the press did nothing.
 *  It is added just before the button hears the press, so that press saves it too,
 *  also in a browser that keeps the box focused when a button is pressed.
 *
 *  A typed cue is never dropped without a word. Past `max` it stays in the box,
 *  the limit is said, and the form around the box isn't sent until the cue fits
 *  or is taken out: sent without it, the cue would be gone with the editor.
 *  For the same reason nothing in the box changes while it is `saving`: what is
 *  being saved was read when the button was pressed. */
export function CueEditor({ cues, onChange, onPending, max = 12, saving = false }: { cues: string[]; onChange: (c: string[]) => void; onPending?: (text: string) => void; max?: number; saving?: boolean }) {
  const { t } = useT();
  const [draft, setDraftState] = useState("");
  const setDraft = (v: string) => { setDraftState(v); onPending?.(v); };
  const box = useRef<HTMLInputElement>(null);
  const limitId = useId();
  const [refused, setRefused] = useState(false);
  /** Where the press under way began. */
  const press = useRef<"box" | "elsewhere" | null>(null);
  /** Adds what is in the box. False when there is no room for it, and it stays there. */
  const add = (): boolean => {
    const v = draft.trim();
    if (v && !cues.some(c => c.toLowerCase() === v.toLowerCase())) {
      if (cues.length >= max) { setRefused(true); return false; }
      onChange([...cues, v]);
    }
    setDraft(""); setRefused(false);
    return true;
  };
  const full = refused && !!draft.trim() && cues.length >= max;
  const now = useRef({ add, onPending });
  now.current = { add, onPending };
  const typing = !!draft.trim();
  useEffect(() => {
    if (!typing) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const down = (e: MouseEvent) => { press.current = e.target === box.current ? "box" : "elsewhere"; };
    const click = (e: MouseEvent) => { if (e.target !== box.current && press.current !== "box") flushSync(() => now.current.add()); };
    // A press that ends with no click, such as one that slid off the button.
    const up = () => { timer = setTimeout(() => { press.current = null; if (document.activeElement !== box.current) now.current.add(); }); };
    const send = (e: Event) => {
      if (!(e.target instanceof Element) || !e.target.contains(box.current)) return;
      let fits = true;
      flushSync(() => { fits = now.current.add(); });
      if (!fits) { e.preventDefault(); e.stopPropagation(); box.current?.focus(); }
    };
    window.addEventListener("submit", send, true);
    window.addEventListener("mousedown", down, true);
    window.addEventListener("click", click, true);
    window.addEventListener("mouseup", up, true);
    return () => {
      clearTimeout(timer); press.current = null;
      window.removeEventListener("submit", send, true);
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("click", click, true);
      window.removeEventListener("mouseup", up, true);
    };
  }, [typing]);
  // The box goes away with a cue still in it: nothing is being typed any more.
  useEffect(() => () => now.current.onPending?.(""), []);
  return (
    <div className="cues-editor">
      <div className="chips">
        {cues.map(c => (
          <span className="chip" key={c}>{c}
            <button type="button" disabled={saving} aria-label={t.ui.removeCue(c)} onClick={() => onChange(cues.filter(x => x !== c))}>
              <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><path d="M2 2 L10 10 M10 2 L2 10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
            </button>
          </span>
        ))}
      </div>
      <input
        ref={box}
        placeholder={t.ui.cuePlaceholder}
        value={draft}
        aria-label={t.ui.newCue}
        readOnly={saving}
        aria-invalid={full || undefined} aria-describedby={full ? limitId : undefined}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } }}
        onBlur={() => { if (press.current !== "elsewhere") add(); }}
      />
      {full && <p className="error" role="alert" id={limitId} data-testid="cue-limit">{t.ui.cueLimit(max)}</p>}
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

/** Which app a memory came from, for its coloured dot. The name is always written beside it. */
export function appOf(actor: string | null | undefined): "claude" | "chatgpt" | "gemini" | "grok" | "you" | "other" {
  // Spaces don't make a new app: " WEB " and "web  app" are this web app too.
  const a = (actor ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (a === "web" || a === "web app") return "you";
  if (a.includes("claude")) return "claude";
  if (a.includes("chatgpt") || a.includes("openai") || a.includes("gpt")) return "chatgpt";
  if (a.includes("gemini")) return "gemini";
  if (a.includes("grok")) return "grok";
  return "other";
}

/** An app's name with its dot; what this web app saved reads as "You". */
export function AppName({ actor }: { actor: string | null | undefined }) {
  const { t } = useT();
  const app = appOf(actor);
  return <span className="app" data-app={app}>{app === "you" ? t.memories.you : (actor || "?")}</span>;
}

/** Up to two letters for a round avatar: from the username, else the email. */
export function initials(username: string | null | undefined, email: string | null | undefined): string {
  const from = (username || (email ?? "").split("@")[0] || "?").replace(/[^\p{L}\p{N}_.-]/gu, "");
  const parts = from.split(/[_.-]+/).filter(Boolean);
  const two = parts.length > 1 ? parts[0][0] + parts[1][0] : from.slice(0, 2);
  return (two || "?").toUpperCase();
}

/** Light, dark or the device's own: one button in the top bar that moves to the next. */
export function ThemeButton() {
  const { t } = useT();
  const [theme, setTheme] = useTheme();
  const next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  const label = t.shell.themeButton(t.shell.themes[theme]);
  return (
    <button type="button" className="btn ghost icon-btn theme-btn" aria-label={label} title={label} onClick={() => setTheme(next)}>
      <Icon name={theme === "dark" ? "moon" : theme === "light" ? "sun" : "auto"} className="" />
    </button>
  );
}

/** The same choice as three buttons, for Profile and More. */
export function ThemeChoice() {
  const { t } = useT();
  const [theme, setTheme] = useTheme();
  return (
    <div className="seg" role="group" aria-label={t.shell.theme}>
      {THEMES.map(v => <button key={v} type="button" aria-pressed={theme === v} className={theme === v ? "active" : ""} onClick={() => setTheme(v)}>{t.shell.themes[v]}</button>)}
    </div>
  );
}

/** Filter only the rows the caller has loaded. */
/** One key per source, so the Source app filter lists each once: everything
 *  this web app saved ("web", "web app") is You, and names that differ only
 *  in case or spaces ("Claude", " claude ") are one app. */
export function sourceKey(actor: string | null | undefined): string {
  return appOf(actor) === "you" ? "you" : `app:${(actor ?? "").replace(/\s+/g, " ").trim().toLowerCase()}`;
}

/** Each source once, as [key, label], You first, then by label. */
export function sources(actors: (string | null | undefined)[], you: string): [string, string][] {
  const out = new Map<string, string>();
  for (const a of actors) {
    const key = sourceKey(a);
    if (!out.has(key)) out.set(key, key === "you" ? you : (a ?? "").replace(/\s+/g, " ").trim() || "?");
  }
  return [...out].sort(([ka, a], [kb, b]) => (ka === "you" ? -1 : kb === "you" ? 1 : a.localeCompare(b)));
}

export function AppKindFilters({ apps, kinds, app, kind, disabled, onChange }: {
  /** The actors of the items shown; the filter's value is a sourceKey. */
  apps: string[]; kinds: Record<string, string>; app: string; kind: string; disabled?: boolean;
  onChange: (app: string, kind: string) => void;
}) {
  const { t } = useT();
  const options = sources(apps, t.memories.you);
  return <>
    <label>{t.review.app}
      <select value={app} onChange={e => onChange(e.target.value, kind)} disabled={disabled}>
        <option value="">{t.review.allApps}</option>
        {app && !options.some(([k]) => k === app) && <option value={app}>{app === "you" ? t.memories.you : app.replace(/^app:/, "")}</option>}
        {options.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select>
    </label>
    <label>{t.review.kind}
      <select value={kind} onChange={e => onChange(app, e.target.value)} disabled={disabled}>
        <option value="">{t.review.allKinds}</option>
        {Object.entries(kinds).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select>
    </label>
    {(app || kind) && <button className="btn ghost" disabled={disabled} onClick={() => onChange("", "")}>{t.review.reset}</button>}
  </>;
}
