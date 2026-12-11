import { useRef, useState } from "react";
import { api, supabase, type Me } from "../api";
import { ErrorNote } from "../ui";
import { useT } from "../i18n";

export function PrivacyPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  async function togglePause() {
    try { await api("/settings", { method: "PATCH", body: { paused: !me.settings.paused } }); onChange(); }
    catch (e: any) { setError(e.message); }
  }
  async function exportAll() {
    try {
      const data = await api("/export");
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: `brain-export-${new Date().toISOString().slice(0, 10)}.json` });
      a.click(); URL.revokeObjectURL(url);
    } catch (e: any) { setError(e.message); }
  }
  async function importFile(file: File) {
    try {
      const json = JSON.parse(await file.text());
      const r = await api<{ imported: number; merged: number; skipped: number }>("/import", { body: json });
      setNotice(t.privacy.imported(r.imported, r.merged, r.skipped)); setError(null); onChange();
    } catch (e: any) { setError(e instanceof SyntaxError ? t.privacy.badJson : e.message); }
  }
  async function deleteAccount() {
    try {
      await api("/account", { method: "DELETE", body: { confirm: "delete my brain" } });
      await supabase.auth.signOut();
    } catch (e: any) { setError(e.message); }
  }

  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.privacy.title}</h1>
        <p className="muted">{t.privacy.lead}</p>
      </div></header>
      <ErrorNote error={error} />
      {notice && <p className="ok">{notice}</p>}

      <div className="card stack">
        <h2>{t.privacy.pauseTitle}</h2>
        <p>{t.privacy.pauseBody}</p>
        <div><button className={`btn ${me.settings.paused ? "primary" : ""}`} onClick={togglePause} data-testid="pause-toggle">
          {me.settings.paused ? t.privacy.resume : t.privacy.pause}</button></div>
      </div>

      <div className="card stack">
        <h2>{t.privacy.dataTitle}</h2>
        <p>{t.privacy.dataBody}</p>
        <div className="actions">
          <button className="btn" onClick={exportAll}>{t.privacy.export}</button>
          <button className="btn" onClick={() => fileRef.current?.click()}>{t.privacy.import}</button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden aria-label={t.privacy.importLabel}
            onChange={e => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
        </div>
      </div>

      <div className="card stack danger-zone">
        <h2>{t.privacy.deleteTitle}</h2>
        <p>{t.privacy.deleteBody}</p>
        <label>{t.privacy.typeBefore} <code>{t.privacy.phrase}</code> {t.privacy.typeAfter}
          <input value={confirmText} onChange={e => setConfirmText(e.target.value)} aria-label={t.privacy.confirmLabel} /></label>
        <div><button className="btn danger" disabled={confirmText.trim().toLowerCase() !== t.privacy.phrase} onClick={deleteAccount}>{t.privacy.deleteAll}</button></div>
      </div>
    </section>
  );
}
