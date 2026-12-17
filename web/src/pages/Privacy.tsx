import { useRef, useState } from "react";
import { api, signOut, type Me } from "../api";
import { useReauth } from "../reauth";
import { ErrorNote } from "../ui";
import { useT } from "../i18n";
import { restoreFile, type RestoreTransport } from "../restore";

/** A restore in pieces, through the web app's own requests. */
const webRestore: RestoreTransport = {
  start: body => api("/import/runs", { body }),
  piece: (id, n, body) => api(`/import/runs/${encodeURIComponent(id)}/pieces/${n}`, { method: "PUT", body }),
  status: id => api(`/import/runs/${encodeURIComponent(id)}`),
};

export function PrivacyPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const { t } = useT();
  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.privacy.title}</h1>
        <p className="muted">{t.privacy.lead}</p>
      </div></header>
      <PauseCard me={me} onChange={onChange} />
      <DataCard onChange={onChange} />
      <DeleteCard />
    </section>
  );
}

/** Pause and resume: while paused, connected apps can't recall or save anything. */
export function PauseCard({ me, onChange }: { me: Me; onChange: () => void }) {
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

/** Export every memory as JSON, and import such a file. */
export function DataCard({ onChange }: { onChange: () => void }) {
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const reauth = useReauth();
  async function exportAll() {
    try {
      const data = await reauth.run(step => api("/export", step));
      if (data === undefined) return;
      setError(null);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: `brain-export-${new Date().toISOString().slice(0, 10)}.json` });
      a.click(); URL.revokeObjectURL(url);
    } catch (e: any) { setError(e.message); }
  }
  async function importFile(file: File) {
    try {
      // Sent in pieces, with the progress kept on the server: a large file
      // can't time out, and a dropped connection or reload picks it up.
      setError(null);
      const r = await restoreFile(await file.text(), webRestore, {
        onProgress: (k, n) => { if (n > 1) setNotice(t.privacy.restoring(k, n)); },
      });
      setNotice(t.privacy.imported(r.imported, r.merged, r.skipped)); onChange();
    } catch (e: any) { setNotice(null); setError(e instanceof SyntaxError ? t.privacy.badJson : e.message); onChange(); }
  }
  return (
    <div className="card stack">
      <h2>{t.privacy.dataTitle}</h2>
      <p>{t.privacy.dataBody}</p>
      <ErrorNote error={error} />
      {notice && <p className="ok">{notice}</p>}
      {reauth.prompt}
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
export function DeleteCard() {
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const reauth = useReauth();
  async function deleteAccount() {
    try {
      const done = await reauth.run(async step => { await api("/account", { ...step, method: "DELETE", body: { confirm: "delete my brain" } }); return true; });
      if (!done) return;
      await signOut();
    } catch (e: any) { setError(e.message); }
  }
  return (
    <div className="card stack danger-zone">
      <h2>{t.privacy.deleteTitle}</h2>
      <p>{t.privacy.deleteBody}</p>
      <ErrorNote error={error} />
      <label>{t.privacy.typeBefore} <code>{t.privacy.phrase}</code> {t.privacy.typeAfter}
        <input value={confirmText} onChange={e => setConfirmText(e.target.value)} aria-label={t.privacy.confirmLabel} /></label>
      {reauth.prompt}
      <div><button className="btn danger" disabled={confirmText.trim().toLowerCase() !== t.privacy.phrase} onClick={deleteAccount}>{t.privacy.deleteAll}</button></div>
    </div>
  );
}
