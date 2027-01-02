import { useEffect, useRef, useState } from "react";
import { api, useApi, protectedSignIn, sameSignInId, showing, type Dispatch, type Me, type SignInId } from "../api";
import { useReauth } from "../reauth";
import { finishDeletion } from "../goodbye";
import { ErrorNote } from "../ui";
import { OpenAICard, type AnswerAs } from "../openai";
import { useT } from "../i18n";
import { LegalLinks } from "../disclaimer";
import { forgetSignupLegal } from "../legal-accept";
import { forgetTour } from "../tour";
import { RestoreCancelled, RestoreUnconfirmed, restoreFile, type RestoreTransport } from "../restore";

/** A restore in pieces, through the web app's own requests, every one of them
 *  bound to the account and sign-in session the restore was started on: if
 *  another account signs in, or this one signs out, nothing more is sent.
 *
 *  Starting (or picking up) a restore and every piece need a recent sign-in, so
 *  they go through `confirm`, which asks for the password when the server wants
 *  one and then sends that same step again. A long restore can outlast it: the
 *  password is asked for once more, and the restore goes on from that piece. */
const webRestore = (bound: Dispatch, confirm: ReturnType<typeof useReauth>["run"]): RestoreTransport => {
  const live = () => !bound.live || bound.live();
  const confirmed = async <T,>(path: string, init: { method?: string; body: unknown }): Promise<T> => {
    const answer = await confirm(step => api<T>(path, { ...init, headers: step.headers, as: bound.as, live: () => live() && (!step.live || step.live()) }));
    // Nothing was sent, or it was refused: the password wasn't given, or the page or its sign-in went away.
    if (answer === undefined) throw live() ? new RestoreUnconfirmed() : new RestoreCancelled();
    return answer;
  };
  return {
    start: body => confirmed("/import/runs", { body }),
    piece: (id, n, body) => confirmed(`/import/runs/${encodeURIComponent(id)}/pieces/${n}`, { method: "PUT", body }),
    status: id => api(`/import/runs/${encodeURIComponent(id)}`, bound),
  };
};

/** `as` is the account and sign-in session the page shows. */
export function PrivacyPage({ me, as, onChange }: { me: Me; as: AnswerAs | null; onChange: () => void }) {
  const { t } = useT();
  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.privacy.title}</h1>
        <p className="muted">{t.privacy.lead}</p>
      </div></header>
      <PauseCard me={me} onChange={onChange} />
      {as && <OpenAICard key={`${as.as.userId}:${as.as.sessionId}`} as={as} onChange={onChange} />}
      <DataCard onChange={onChange} />
      <DeleteCard email={me.email} plan={!!me.plan?.subscription} />
      <LegalLinks />
    </section>
  );
}

/** Pause and resume: while paused, connected apps can't recall or save anything. */
export function PauseCard({ me, onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  async function togglePause() {
    try { await api("/settings", { method: "PATCH", body: { paused: !me.settings.paused } }); setError(null); onChange(); }
    catch (e: any) { setError(e.message); }
  }
  return (
    <div className="card stack">
      <h2>{t.privacy.pauseTitle}</h2>
      <p>{t.privacy.pauseBody}</p>
      <ErrorNote error={error} />
      <div><button className={`btn ${me.settings.paused ? "primary" : ""}`} onClick={togglePause} data-testid="pause-toggle">
        {me.settings.paused ? t.privacy.resume : t.privacy.pause}</button></div>
    </div>
  );
}

/** Sends the export, asking for the password first when the server wants a recent sign-in, and hands it over as a file. */
async function downloadExport(run: ReturnType<typeof useReauth>["run"]) {
  let whose = "";
  const data = await run(step => { whose = step.as.userId; return api("/export", step); });
  // It came back after someone else signed in here: their browser isn't given another account's file.
  if (data === undefined || !showing(whose)) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `brain-export-${new Date().toISOString().slice(0, 10)}.json` });
  a.click(); URL.revokeObjectURL(url);
}

/** On the accept screen: taking a copy and deleting the account never wait for
 *  an accept (the server lets both through), and pressing them accepts nothing. */
export function WaysOut({ email, plan }: { email: string | null; plan?: boolean }) {
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  const reauth = useReauth();
  return <>
    <section className="card stack" aria-labelledby="ways-out" data-testid="ways-out">
      <h2 id="ways-out">{t.legal.outTitle}</h2>
      <p>{t.legal.outBody}</p>
      <ErrorNote error={error} />
      {reauth.prompt}
      <div className="actions"><button className="btn" type="button" onClick={async () => {
        setError(null);
        try { await downloadExport(reauth.run); } catch (e: any) { setError(e?.message ?? t.failed); }
      }}>{t.privacy.export}</button></div>
    </section>
    <DeleteCard email={email} plan={plan} />
  </>;
}

/** Export every memory as JSON, and import such a file. */
export function DataCard({ onChange }: { onChange: () => void }) {
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** The file last restored, when it had been restored in full before, and
   *  the sign-in it was restored to: Restore again sends it there or nowhere. */
  const [again, setAgain] = useState<{ file: File; as: SignInId } | null>(null);
  /** The restore under way, if any; leaving the page calls it off. */
  const running = useRef<{ live: boolean } | null>(null);
  useEffect(() => () => { if (running.current) running.current.live = false; }, []);
  const reauth = useReauth();
  // Apart from the export's: a password given for a restore is kept for its next pieces, and for nothing else.
  const confirm = useReauth({ keep: true });
  async function exportAll() {
    try {
      setError(null);
      await downloadExport(reauth.run);
    } catch (e: any) { setError(e.message); }
  }
  async function importFile(file: File, restoreAgain?: SignInId) {
    if (running.current) running.current.live = false;
    confirm.cancel();   // a prompt still open belongs to the restore just called off
    const job = { live: true };
    let saved = 0, pieces = 0;
    running.current = job;
    setAgain(null);
    try {
      // Sent in pieces, with the progress kept on the server: a large file
      // can't time out, and a dropped connection or reload picks it up. The
      // account is fixed before the file is read: every piece goes to it, or
      // the restore stops.
      setError(null);
      const as = await protectedSignIn();
      // Restore again is for the account the file was restored to. Signed in
      // as someone else now, the file is dropped and nothing is sent.
      if (restoreAgain && !sameSignInId(as, restoreAgain)) {
        setNotice(null); setError(t.privacy.restoreAgainOtherAccount); return;
      }
      const live = () => job.live;
      const text = await file.text();
      const r = await restoreFile(text, webRestore({ as, live }, confirm.run), {
        live, again: !!restoreAgain,
        onProgress: (k, n) => { saved = k; pieces = n; if (n > 1 && live()) setNotice(t.privacy.restoring(k, n)); },
      });
      if (!live()) return;
      if (r.previously) { setNotice(t.privacy.restoredBefore(r.imported, r.merged, r.skipped)); setAgain({ file, as }); }
      else setNotice(t.privacy.imported(r.imported, r.merged, r.skipped));
      onChange();
    } catch (e: any) {
      // Called off because the page went away: nobody is here to tell.
      if (e instanceof RestoreCancelled && !job.live) return;
      // The password was asked for and not given. Before anything was sent there is nothing to say.
      if (e instanceof RestoreUnconfirmed) { setNotice(pieces ? t.privacy.restorePaused(saved, pieces) : null); if (saved) onChange(); return; }
      setNotice(null); setError(e instanceof SyntaxError ? t.privacy.badJson : e.message); onChange();
    } finally { if (running.current === job) { running.current = null; confirm.done(); } }
  }
  return (
    <div className="card stack">
      <h2>{t.privacy.dataTitle}</h2>
      <p>{t.privacy.dataBody}</p>
      <div data-testid="export-skips"><p className="muted small">{t.privacy.exportSkipsTitle}</p>
        <ul className="muted small">{t.privacy.exportSkips.map(x => <li key={x}>{x}</li>)}</ul></div>
      <div data-testid="import-skips"><p className="muted small">{t.privacy.dataSkipsTitle}</p>
        <ul className="muted small">{t.privacy.dataSkips.map(x => <li key={x}>{x}</li>)}</ul></div>
      <ErrorNote error={error} />
      {notice && <p className="ok">{notice}</p>}
      {again && <div><button className="btn" onClick={() => void importFile(again.file, again.as)}>{t.privacy.restoreAgain}</button></div>}
      {reauth.prompt}
      {confirm.prompt}
      <div className="actions">
        <button className="btn" onClick={exportAll}>{t.privacy.export}</button>
        <button className="btn" onClick={() => fileRef.current?.click()}>{t.privacy.import}</button>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden aria-label={t.privacy.importLabel}
          onChange={e => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
      </div>
    </div>
  );
}

/** Delete the account, after typing the phrase. */
export function DeleteCard({ email, plan = false }: { email: string | null; plan?: boolean }) {
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const reauth = useReauth();
  async function deleteAccount() {
    try {
      // The cleanup is part of the step, so it still runs if this page is left
      // after the deletion was sent: the deleted account never stays signed in.
      await reauth.run(async step => {
        await api("/account", { ...step, method: "DELETE", body: { confirm: "delete my brain" } });
        forgetTour(step.as.userId);
        forgetSignupLegal(email);   // boxes ticked at its sign-up, if they still wait in this browser
        await finishDeletion(step.as.userId);
      });
    } catch (e: any) { setError(e.message); }
  }
  return (
    <div className="card stack danger-zone">
      <h2>{t.privacy.deleteTitle}</h2>
      <p>{t.privacy.deleteBody}</p>
      {plan && <p>{t.plan.deleteNote}</p>}
      <ErrorNote error={error} />
      <label>{t.privacy.typeBefore} <code>{t.privacy.phrase}</code> {t.privacy.typeAfter}
        <input value={confirmText} onChange={e => setConfirmText(e.target.value)} aria-label={t.privacy.confirmLabel} /></label>
      {reauth.prompt}
      <div><button className="btn danger" disabled={confirmText.trim().toLowerCase() !== t.privacy.phrase} onClick={deleteAccount}>{t.privacy.deleteAll}</button></div>
    </div>
  );
}
