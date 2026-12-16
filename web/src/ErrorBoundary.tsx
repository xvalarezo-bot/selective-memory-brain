import { Component, type ErrorInfo, type ReactNode } from "react";
import { useT } from "./i18n";
import { signOut } from "./api";
import { Brand, LangToggle } from "./ui";

/**
 * Catches a screen that crashed while drawing, so the person sees what
 * happened and a way on instead of a blank page. `resetKey` clears the crash
 * when it changes (another screen was opened).
 */
export class ErrorBoundary extends Component<{ fallback: (reset: () => void) => ReactNode; resetKey?: unknown; children?: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    // For whoever looks at the console; the screen itself shows no details.
    console.error("A screen crashed", error, info.componentStack);
  }
  componentDidUpdate(prev: { resetKey?: unknown }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? this.props.fallback(() => this.setState({ failed: false })) : this.props.children;
  }
}

/** Shown in place of a screen that crashed; the menus around it keep working. */
export function CrashNote({ onRetry }: { onRetry: () => void }) {
  const { t } = useT();
  return (
    <div className="card stack narrow-col" role="alert" data-testid="screen-crashed">
      <h2>{t.errors.crashTitle}</h2>
      <p>{t.errors.crashLead}</p>
      <div className="actions">
        <button type="button" className="btn primary" onClick={onRetry}>{t.errors.retry}</button>
        <button type="button" className="btn ghost" onClick={() => window.location.reload()}>{t.errors.reload}</button>
      </div>
    </div>
  );
}

/** Shown when the whole app crashed: try again, reload, or sign out. */
export function CrashPage({ onRetry }: { onRetry: () => void }) {
  const { t } = useT();
  return (
    <main className="center-page">
      <div className="card narrow stack" role="alert" data-testid="app-crashed">
        <div className="card-top"><Brand /><LangToggle /></div>
        <h1>{t.errors.crashTitle}</h1>
        <p>{t.errors.crashLead}</p>
        <div className="actions">
          <button type="button" className="btn primary" onClick={onRetry}>{t.errors.retry}</button>
          <button type="button" className="btn" onClick={() => window.location.reload()}>{t.errors.reload}</button>
          <button type="button" className="btn ghost" onClick={() => { void signOut().then(onRetry); }}>{t.shell.signOut}</button>
        </div>
      </div>
    </main>
  );
}
