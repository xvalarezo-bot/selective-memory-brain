import { useEffect, useState, type FormEvent } from "react";
import { api, type Hit, type Memory } from "../api";
import { useT } from "../i18n";
import { AppName, Empty, ErrorNote, Link, navigate } from "../ui";
import { Icon } from "../icons";
import { MemoriesGraph } from "../MemoriesGraph";
import { loadPages } from "../memoryPages";

/** How many of the newest memories the web beside the results draws. */
const WEB_SIZE = 500;
const wide = () => typeof matchMedia !== "function" || matchMedia("(min-width: 1001px)").matches;

/**
 * A read-only test: what would this message wake? The numbered results and
 * the web beside them name the same memories, so either one can be read alone.
 */
export function RecallPage() {
  const { t } = useT();
  const [message, setMessage] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showWeb, setShowWeb] = useState(wide);
  const [web, setWeb] = useState<{ memories: Memory[]; total: number } | null>(null);
  const [webError, setWebError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  // The web loads only when it is shown, so a phone that never opens it never pays for it.
  useEffect(() => {
    if (!showWeb || web) return;
    let live = true;
    loadPages((offset, limit) => api<{ memories: Memory[]; total: number }>(`/memories?status=active&limit=${limit}&offset=${offset}`), WEB_SIZE)
      .then(r => { if (live) setWeb(r); })
      .catch((e: any) => { if (live) setWebError(e.message); });
    return () => { live = false; };
  }, [showWeb, web]);

  async function run(e: FormEvent) {
    e.preventDefault();
    if (!message.trim()) return;
    setBusy(true);
    try { setHits((await api<{ hits: Hit[] }>("/sweep", { body: { message } })).hits); setError(null); setPicked(null); }
    catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  }

  return (
    <section>
      <header className="page-head">
        <div>
          <h1>{t.recall.title}</h1>
          <p className="muted">{t.recall.lead}</p>
        </div>
        <span className="pill readonly"><Icon name="lock" className="" /> {t.recall.readOnly}</span>
      </header>
      <form onSubmit={run} className="recall-form card">
        <input value={message} onChange={e => { setMessage(e.target.value); if (!e.target.value) setHits(null); }}
          aria-label={t.recall.label} placeholder={t.recall.placeholder} enterKeyHint="go" />
        <button className="btn primary" type="submit" disabled={!message.trim() || busy}>{t.recall.run}</button>
      </form>
      <ErrorNote error={error} />

      <div className={`recall-split${showWeb ? "" : " single"}`}>
        {showWeb && (
          <div className="recall-web">
            <ErrorNote error={webError} />
            {web && <MemoriesGraph memories={web.memories} total={web.total} t={t} hits={hits} numbered highlight={picked}
              onOpen={id => navigate(`/memories?m=${id}`)} />}
            <p className="muted small">{t.recall.webHint}</p>
          </div>
        )}
        <div className="recall-results-col">
          <div className="results-head">
            <h2>{t.recall.woke}{hits && <span className="count muted"> {hits.length}</span>}</h2>
            <button type="button" className="btn ghost small" aria-expanded={showWeb} onClick={() => setShowWeb(v => !v)}>
              {showWeb ? t.recall.hideWeb : t.recall.showWeb}
            </button>
          </div>
          {!hits && <p className="muted">{t.recall.before}</p>}
          {hits && hits.length === 0 && <Empty title={t.recall.nothingTitle}>{t.recall.nothingBody}</Empty>}
          {hits && hits.length > 0 && (
            <ol className="list hits" data-testid="recall-results">
              {hits.map((h, k) => {
                const exact = h.match === "exact";
                return (
                  <li key={h.id} className={`hit${k === 0 ? " lead" : ""}${picked === h.id ? " hot" : ""}`}
                    onPointerEnter={() => setPicked(h.id)} onPointerLeave={() => setPicked(p => (p === h.id ? null : p))}
                    onFocus={() => setPicked(h.id)}>
                    <span className="hit-rank" aria-label={t.recall.rank(k + 1)}>{k + 1}</span>
                    <div className="hit-body">
                      <span className="mem-card-top">
                        <span className="kind">{t.typesShort[h.type]}</span>
                        <AppName actor={h.actor} />
                      </span>
                      <span className="row-title">{h.summary}</span>
                      <span className={`match ${exact ? "exact" : "related"}`}>
                        <b>{exact ? t.recall.exact : t.recall.related}</b> {h.matched_cue}
                      </span>
                      <span className="why">
                        {exact ? t.recall.whyExact(h.matched_cue) : t.recall.whyRelated(h.matched_cue, Math.round((h.similarity ?? 0) * 100))}
                      </span>
                      <Link to={`/memories?m=${h.id}`} className="btn small" aria-label={t.recall.openLabel(h.summary)}>
                        {t.recall.open}
                      </Link>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          <p className="muted small">{t.recall.limit} {t.recall.note}</p>
        </div>
      </div>
    </section>
  );
}
