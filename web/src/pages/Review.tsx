import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type Me, type Memory } from "../api";
import { CueEditor, Empty, ErrorNote } from "../ui";
import { useT } from "../i18n";

type Edit = { id: string; summary: string; body: string; cues: string[] };

/** Staged review: what AI apps saved while review is on waits here, and wakes
 *  only once the owner approves it. */
export function ReviewPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const { t } = useT();
  const [items, setItems] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const on = me.settings.review_writes;

  const load = useCallback(async () => {
    try {
      const r = await api<{ memories: Memory[] }>("/memories?status=staged&limit=200");
      setItems(r.memories); setError(null);
    } catch (e: any) { setError(e.message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function toggle() {
    try { await api("/settings", { method: "PATCH", body: { review_writes: !on } }); onChange(); }
    catch (e: any) { setError(e.message); }
  }
  async function act(m: Memory, what: "approve" | "reject") {
    if (what === "reject" && !confirm(t.review.rejectConfirm)) return;
    setBusy(m.id);
    try {
      await api(`/memories/${m.id}/${what}`, { method: "POST" });
      setNotice(what === "approve" ? t.review.approved(m.summary) : t.review.rejected(m.summary));
      setError(null); await load(); onChange();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
  }
  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    if (!edit) return;
    setBusy(edit.id);
    try {
      await api(`/memories/${edit.id}`, { method: "PATCH", body: { summary: edit.summary, body: edit.body, cues: edit.cues } });
      setEdit(null); setError(null); await load();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
  }

  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.review.title}</h1>
        <p className="muted">{t.review.lead}</p>
      </div></header>

      <div className="card stack">
        <div className="card-top">
          <h2>{t.review.settingTitle}</h2>
          <button className={`btn ${on ? "" : "primary"}`} onClick={toggle} data-testid="review-toggle" aria-pressed={on}>
            {on ? t.review.turnOff : t.review.turnOn}
          </button>
        </div>
        <p className="muted">{on ? t.review.on : t.review.off}</p>
      </div>

      <ErrorNote error={error} />
      {notice && <p className="ok" role="status">{notice}</p>}

      {!loading && items.length === 0 && <Empty title={t.review.emptyTitle}>{on ? t.review.emptyOn : t.review.emptyOff}</Empty>}
      {items.length > 0 && (
        <div className="list" data-testid="review-list">
          <p className="muted small">{t.review.count(items.length)}</p>
          {items.map(m => edit?.id === m.id ? (
            <form key={m.id} className="row static stack" onSubmit={saveEdit} aria-label={t.review.edit}>
              <label>{t.editor.summary}<input required maxLength={500} value={edit.summary} onChange={e => setEdit({ ...edit, summary: e.target.value })} /></label>
              <label>{t.editor.cues}<CueEditor cues={edit.cues} onChange={cues => setEdit({ ...edit, cues })} /></label>
              <label>{t.editor.details}<textarea rows={4} value={edit.body} onChange={e => setEdit({ ...edit, body: e.target.value })} placeholder={t.editor.optional} /></label>
              <div className="actions">
                <button className="btn primary" type="submit" disabled={busy === m.id || !edit.cues.length}>{t.editor.save}</button>
                <button className="btn ghost" type="button" onClick={() => setEdit(null)}>{t.editor.cancel}</button>
              </div>
            </form>
          ) : (
            <article key={m.id} className="row static review-item" data-testid="review-item">
              <span className="row-title">{m.summary}</span>
              <span className="row-meta">{t.types[m.type]} · {t.review.by(m.actor, t.ago(m.created_at))}</span>
              {m.body && <p className="review-body">{m.body}</p>}
              <span className="chips">{m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}</span>
              {m.staged_supersedes.length > 0 && (
                <span className="pill warn">{m.staged_reason === "MERGED" ? t.review.merges(m.staged_supersedes.length) : t.review.replaces(m.staged_supersedes.length)}</span>
              )}
              <div className="actions">
                <button className="btn primary small" disabled={busy === m.id} onClick={() => act(m, "approve")}>{t.review.approve}</button>
                <button className="btn small" disabled={busy === m.id} onClick={() => setEdit({
                  id: m.id, summary: m.summary, body: m.body ?? "",
                  cues: m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text),
                })}>{t.review.edit}</button>
                <button className="btn danger small" disabled={busy === m.id} onClick={() => act(m, "reject")}>{t.review.reject}</button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
