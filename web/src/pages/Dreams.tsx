import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useApi, type Dream, type DreamPass } from "../api";
import { ErrorNote, navigate } from "../ui";
import { useT } from "../i18n";

/** Dreams in the Review inbox: guesses that two memories belong together.
 *  The owner runs a pass here and approves or rejects each guess; only an
 *  approval makes a link, and nothing is ever merged or deleted. */
export function DreamsSection({ paused, onChange, dreams, onLoaded, hidden, checkbox }: {
  paused: boolean; onChange: () => void; dreams: Dream[]; onLoaded: (items: Dream[]) => void;
  hidden: boolean; checkbox: (id: string, title: string) => ReactNode;
}) {
  const api = useApi();
  const { t } = useT();
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { onLoaded((await api<{ dreams: Dream[] }>("/dreams")).dreams); setError(null); }
    catch (e: any) { setError(e.message); }
    finally { setLoaded(true); }
  }, [onLoaded]);
  useEffect(() => { void load(); }, [load]);

  async function dream() {
    setBusy("run");
    try {
      const r = await api<DreamPass>("/dreams/run", { method: "POST" });
      setNotice(r.outcome === "staged" ? t.dreams.staged(r.created)
        : r.outcome === "too_few" ? t.dreams.tooFew(r.min_memories, r.scanned)
        : r.outcome === "inbox_full" ? t.dreams.inboxFull(r.already_pending)
        : t.dreams.nothingNew(r.scanned));
      setError(null); await load(); onChange();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
  }
  async function act(d: Dream, what: "approve" | "reject") {
    if (what === "reject" && !confirm(t.dreams.rejectConfirm)) return;
    setBusy(d.id);
    try {
      await api(`/dreams/${d.id}/${what}`, { method: "POST" });
      setNotice(what === "approve" ? t.dreams.approved : t.dreams.rejected);
      setError(null);
    } catch (e: any) { setError(e.message); }
    finally { setBusy(null); await load(); onChange(); }
  }
  const side = (m: Dream["a"]) => (
    <span className="dream-side">
      <button type="button" className="linklike row-title" aria-label={t.dreams.openLabel(m.summary)}
        onClick={() => navigate(`/memories?open=${m.id}`)}>{m.summary}</button>
      {m.status === "archived" && <span className="pill">{t.dreams.archived}</span>}
    </span>
  );

  if (hidden && !error) return null;
  return (
    <div className="list" data-testid="review-dreams">
      <div className="card-top">
        <h2>{t.dreams.title}</h2>
        <button className="btn" onClick={() => void dream()} disabled={busy === "run" || paused} data-testid="dream-run">
          {busy === "run" ? t.dreams.running : t.dreams.run}
        </button>
      </div>
      <p className="muted small">{t.dreams.lead}</p>
      <ErrorNote error={error} />
      {notice && <p className="ok" role="status" data-testid="dream-notice">{notice}</p>}
      {loaded && dreams.length === 0 && <p className="muted small">{t.dreams.empty}</p>}
      {dreams.length > 0 && <p className="muted small">{t.dreams.count(dreams.length)}</p>}
      {dreams.map(d => (
        <article key={d.id} className="row static review-item dream" data-testid="review-dream">
          {checkbox("dream:" + d.id, d.a.summary)}
          <span className="dream-head">
            <span className="pill guess">{t.dreams.guess}</span>
            <span className="link-kind">{d.kind === "duplicate" ? t.dreams.duplicate : t.dreams.related}</span>
            <span className="row-meta">{t.dreams.score(Math.round(d.score * 100))}</span>
          </span>
          {side(d.a)}
          {side(d.b)}
          <span className="row-meta">{d.kind === "duplicate" ? t.dreams.reasonDuplicate : t.dreams.reasonRelated}</span>
          <span className="row-meta">{t.dreams.willLink} · {t.dreams.by(d.created_by, t.ago(d.created_at))}</span>
          <div className="actions">
            <button className="btn primary small" disabled={busy === d.id || paused} onClick={() => void act(d, "approve")}>{t.review.approve}</button>
            <button className="btn danger small" disabled={busy === d.id} onClick={() => void act(d, "reject")}>{t.review.reject}</button>
          </div>
        </article>
      ))}
    </div>
  );
}
