import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, REAUTH_HEADER, type Dispatch, currentSignIn, protectedSignIn, reauthSignIn, sameSignInId, signInIdOf, supabase, type SignInId } from "./api";
import { useT } from "./i18n";
import { ErrorNote, PasswordField } from "./ui";

/** What a step passes on to api(): the headers to send, and the sign-in it is bound to. */
export type StepInit = Dispatch & { headers: Record<string, string> };
type Step<T> = (init: StepInit) => Promise<T>;

interface Pending {
  step: Step<unknown>;
  /** The account and sign-in session the step was started on. */
  as: SignInId;
  /** Set once the step has gone to the server: from then on its answer is reported as it is. */
  sent?: boolean;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

/** Runs a step that may ask for a recent sign-in (export, delete, new token).
 *  When the server answers reauth_required, it asks for the password, signs in
 *  once more apart from this browser's sign-in, and sends the step again with
 *  that fresh sign-in. The fresh sign-in is kept alive until the step has
 *  finished and ended afterwards, whatever happened.
 *
 *  The waiting step belongs to the account and sign-in session it was started
 *  on. If either changes while the password is asked for (another account
 *  signs in, this one signs out), or the screen that asked goes away, the step
 *  is dropped and never sent. Once it has been sent, its answer is reported
 *  as it is, since the server may already have acted on it. Cancelling, or a dropped step, leaves it undone
 *  (run gives undefined). Every other failure is passed on as it is. */
export function useReauth() {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<Pending | null>(null);
  const mounted = useRef(true);

  function close(value?: unknown, failure?: unknown) {
    const p = pending.current;
    pending.current = null;
    if (mounted.current) { setOpen(false); setPassword(""); setError(null); }
    if (!p) return;
    if (failure !== undefined) p.reject(failure); else p.resolve(value);
  }

  useEffect(() => {
    mounted.current = true;
    // A different account or sign-in session (or none) drops the waiting step.
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      const p = pending.current;
      if (p && !p.sent && !sameSignInId(signInIdOf(session), p.as)) close(undefined);
    });
    return () => {
      mounted.current = false;
      data.subscription.unsubscribe();
      // The screen went away: the step is never sent.
      close(undefined);
    };
  }, []);

  async function run<T>(step: Step<T>): Promise<T | undefined> {
    // The account and sign-in session must both be known before the first try:
    // otherwise this throws and nothing is sent at all.
    const as = await protectedSignIn();
    if (!mounted.current) return undefined;
    // Even the first try goes out only on that sign-in, and only while this screen is up.
    try { return await step({ headers: {}, as, live: () => mounted.current }); }
    catch (err) {
      if (!(err instanceof ApiError) || err.code !== "reauth_required") throw err;
    }
    // Only a step whose sign-in is still in place may wait for the password.
    const now = await currentSignIn();
    if (!mounted.current || !sameSignInId(now, as)) return undefined;
    close(undefined);
    setPassword(""); setError(null); setOpen(true);
    return new Promise<T | undefined>((resolve, reject) => {
      pending.current = { step: step as Step<unknown>, as, resolve: resolve as (v: unknown) => void, reject };
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const p = pending.current;
    if (!p || busy) return;
    setBusy(true); setError(null);
    let fresh: Awaited<ReturnType<typeof reauthSignIn>> = null;
    try {
      fresh = await reauthSignIn(password, p.as);
      if (pending.current !== p || !mounted.current) return;   // dropped while signing in
      if (!fresh) { setError(t.reauth.wrong); return; }
      // Sent only while this page is still on the account and sign-in session the step was started on.
      const now = await currentSignIn();
      if (pending.current !== p || !mounted.current) return;   // dropped (or the screen went away) while checking
      if (!sameSignInId(now, p.as)) { close(undefined); return; }
      p.sent = true;
      // api() checks both again against the sign-in it reads at the moment of sending.
      const value = await p.step({ headers: { [REAUTH_HEADER]: fresh.token }, as: p.as, live: () => pending.current === p && mounted.current });
      if (pending.current === p) close(value);
    } catch (err) {
      if (pending.current !== p) return;
      if (err instanceof ApiError && err.kind === "changed") close(undefined);
      else if (err instanceof ApiError && err.code === "reauth_required") setError(t.reauth.wrong);
      else close(undefined, err);
    } finally {
      // The fresh sign-in ends only now, after the step has had its answer.
      await fresh?.end();
      if (mounted.current) setBusy(false);
    }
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
