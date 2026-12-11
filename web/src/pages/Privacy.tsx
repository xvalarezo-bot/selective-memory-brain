import { useRef, useState } from "react";
import { api, supabase, type Me } from "../api";
import { ErrorNote } from "../ui";

export function PrivacyPage({ me, onChange }: { me: Me; onChange: () => void }) {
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
      setNotice(`Imported ${r.imported}, merged ${r.merged} with ones you had, skipped ${r.skipped}.`); setError(null); onChange();
    } catch (e: any) { setError(e instanceof SyntaxError ? "That file isn't valid JSON." : e.message); }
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
        <h1>Privacy & data</h1>
        <p className="muted">Your brain is private to your account. No other account can read it, and apps only reach it through connections you approve.</p>
      </div></header>
      <ErrorNote error={error} />
      {notice && <p className="ok">{notice}</p>}

      <div className="card stack">
        <h2>Pause memory</h2>
        <p>While paused, connected apps can't recall or save anything. Your memories stay as they are.</p>
        <div><button className={`btn ${me.settings.paused ? "primary" : ""}`} onClick={togglePause} data-testid="pause-toggle">
          {me.settings.paused ? "Resume memory" : "Pause memory"}</button></div>
      </div>

      <div className="card stack">
        <h2>Take your data with you</h2>
        <p>Export every memory and its cues as JSON. You can import that file here or into another copy of this app.</p>
        <div className="actions">
          <button className="btn" onClick={exportAll}>Export JSON</button>
          <button className="btn" onClick={() => fileRef.current?.click()}>Import JSON</button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden aria-label="Import file"
            onChange={e => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
        </div>
      </div>

      <div className="card stack danger-zone">
        <h2>Delete my account</h2>
        <p>This deletes your account, every memory, meeting and connection. It can't be undone, so export first if you want a copy.</p>
        <label>Type <code>delete my brain</code> to confirm
          <input value={confirmText} onChange={e => setConfirmText(e.target.value)} aria-label="Confirm delete" /></label>
        <div><button className="btn danger" disabled={confirmText !== "delete my brain"} onClick={deleteAccount}>Delete everything</button></div>
      </div>
    </section>
  );
}
