import { useRef, useState, type FormEvent } from "react";
import { ApiError, REAUTH_HEADER, reauthToken } from "./api";
import { useT } from "./i18n";
import { ErrorNote, PasswordField } from "./ui";

type Step<T> = (headers: Record<string, string>) => Promise<T>;

/** Runs a step that may ask for a recent sign-in (export, delete, new token).
 *  When the server answers reauth_required, it asks for the password, signs in
 *  once more apart from this browser's sign-in, and sends the step again with
 *  that fresh sign-in. Cancelling leaves the step undone (run gives undefined).
 *  Every other failure is passed on as it is. */
export function useReauth() {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ step: Step<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void } | null>(null);

  async function run<T>(step: Step<T>): Promise<T | undefined> {
    try { return await step({}); }
    catch (err) {
      if (!(err instanceof ApiError) || err.code !== "reauth_required") throw err;
    }
    setPassword(""); setError(null); setOpen(true);
    return new Promise<T | undefined>((resolve, reject) => {
      pending.current = { step: step as Step<unknown>, resolve: resolve as (v: unknown) => void, reject };
    });
  }

  function close(value?: unknown, failure?: unknown) {
    const p = pending.current;
    pending.current = null;
    setOpen(false); setPassword(""); setError(null);
    if (!p) return;
    if (failure !== undefined) p.reject(failure); else p.resolve(value);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const p = pending.current;
    if (!p || busy) return;
    setBusy(true); setError(null);
    try {
      const token = await reauthToken(password);
      if (!token) { setError(t.reauth.wrong); return; }
      close(await p.step({ [REAUTH_HEADER]: token }));
    } catch (err) {
      if (err instanceof ApiError && err.code === "reauth_required") setError(t.reauth.wrong);
      else close(undefined, err);
    } finally { setBusy(false); }
  }

  const prompt = open ? (
    <form className="card stack" onSubmit={submit} data-testid="reauth" role="dialog" aria-label={t.reauth.title}>
      <h3>{t.reauth.title}</h3>
      <p className="muted">{t.reauth.body}</p>
      <PasswordField label={t.reauth.password} value={password} onChange={setPassword} autoComplete="current-password" testId="reauth-password" />
      <ErrorNote error={error} />
      <p className="muted small">{t.reauth.noPassword}</p>
      <div className="row">
        <button className="btn primary" type="submit" disabled={busy || !password} data-testid="reauth-confirm">{t.reauth.confirm}</button>
        <button className="btn" type="button" onClick={() => close(undefined)} disabled={busy}>{t.reauth.cancel}</button>
      </div>
    </form>
  ) : null;

  return { run, prompt };
}
