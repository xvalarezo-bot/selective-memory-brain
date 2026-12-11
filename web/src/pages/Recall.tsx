import { useState, type FormEvent } from "react";
import { api, type Hit } from "../api";
import { useT } from "../i18n";
import { Empty, ErrorNote } from "../ui";

export function RecallPage() {
  const { t } = useT();
  const [message, setMessage] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(e: FormEvent) {
    e.preventDefault();
    try { setHits((await api<{ hits: Hit[] }>("/sweep", { body: { message } })).hits); setError(null); }
    catch (err: any) { setError(err.message); }
  }
  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.recall.title}</h1>
        <p className="muted">{t.recall.lead}</p>
      </div></header>
      <form onSubmit={run} className="stack card">
        <textarea rows={3} value={message} onChange={e => setMessage(e.target.value)} aria-label={t.recall.label}
          placeholder={t.recall.placeholder} />
        <div><button className="btn primary" type="submit" disabled={!message.trim()}>{t.recall.run}</button></div>
      </form>
      <ErrorNote error={error} />
      {hits && hits.length === 0 && <Empty title={t.recall.nothingTitle}>{t.recall.nothingBody}</Empty>}
      {hits && hits.length > 0 && (
        <div className="list" data-testid="recall-results">
          {hits.map(h => (
            <div key={h.id} className="row static">
              <span className="row-title">{h.summary}</span>
              <span className="row-meta">{t.types[h.type]} · {h.match === "exact" ? t.recall.byCue(h.matched_cue) : t.recall.byMeaning(h.matched_cue, Math.round((h.similarity ?? 0) * 100))}</span>
            </div>
          ))}
        </div>
      )}
      <p className="muted small">{t.recall.note}</p>
    </section>
  );
}
