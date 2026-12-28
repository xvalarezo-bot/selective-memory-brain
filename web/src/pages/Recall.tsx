import { useEffect, useRef, useState, type FormEvent, type Ref } from "react";
import { useApi, type Hit, type Memory } from "../api";
import { useT } from "../i18n";
import { AppName, Empty, ErrorNote, Loading, navigate } from "../ui";
import { Icon } from "../icons";
import { MemoriesGraph } from "../MemoriesGraph";
import { graphWant, loadPages, type GraphSize, type Page } from "../memoryPages";

export function RecallPage() {
  const api = useApi();
  const { t } = useT();
  const [size, setSize] = useState<GraphSize>("500");
  const [web, setWeb] = useState<Page<Memory> | null>(null);
  const [webError, setWebError] = useState<string | null>(null);
  const [showWeb, setShowWeb] = useState(true);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!showWeb) return;
    let live = true;
    setLoading(true); setWebError(null);
    loadPages((offset, limit) => api<Page<Memory>>(`/memories?status=active&limit=${limit}&offset=${offset}`), graphWant(size))
      .then(r => { if (live) setWeb(r); })
      .catch(e => { if (live) setWebError(e.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [showWeb, size]);

  return (
    <section className="recall-page">
      <header className="page-head">
        <div><h1>{t.recall.title}</h1><p className="muted">{t.recall.lead}</p></div>
        <button type="button" className="btn ghost small" aria-expanded={showWeb} onClick={() => setShowWeb(v => !v)}>
          {showWeb ? t.recall.hideWeb : t.recall.showWeb}
        </button>
      </header>
      <ErrorNote error={webError} />
      {showWeb && !web && loading && <Loading />}
      <RecallWorkspace web={showWeb ? web : null} size={size} onSize={setSize} loading={loading}
        onOpen={id => navigate(`/memories?m=${id}`)} />
    </section>
  );
}

/** Both screens run the same read-only sweep. Changing the background, picking
 * a result and entering Focus are presentation changes, never new sweeps. */
export function RecallWorkspace({ web, size, onSize, loading, onOpen, library, reading, editing, inputRef, spot }: {
  web: Page<Memory> | null; size: GraphSize; onSize: (size: GraphSize) => void;
  loading: boolean; onOpen: (id: string) => void; library?: "active" | "archived"; reading?: string | null; editing?: boolean; inputRef?: Ref<HTMLInputElement>;
  /** A memory to find and show in the Sky (Show it in Memory Sky). */
  spot?: string | null;
}) {
  const api = useApi();
  const { t } = useT();
  const [message, setMessage] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  function change(value: string) {
    turn.current++;
    setBusy(false); setMessage(value); setHits(null); setError(null); setPicked(null);
  }
  async function run(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!message.trim() || busy) return;
    const form = e.currentTarget;
    // After submission, let a phone keyboard close and keep the graph
    // between the sticky header and tab bar.
    if (typeof matchMedia === "function" && matchMedia("(max-width: 760px)").matches) {
      form.querySelector("input")?.blur();
      const anchor = form.closest("section")?.querySelector(".page-head") ?? form;
      anchor.scrollIntoView?.({ block: "start" });
    }
    const current = ++turn.current;
    setBusy(true); setError(null);
    try {
      const result = await api<{ hits: Hit[] }>("/sweep", { body: { message } });
      if (current !== turn.current) return;
      setHits(result.hits); setPicked(result.hits[0]?.id ?? null);
    } catch (err: any) {
      if (current === turn.current) { setError(err.message); setHits(null); }
    } finally { if (current === turn.current) setBusy(false); }
  }

  const panel = !reading && (!library || hits !== null);
  return (
    <div className={`recall-split${!panel || !web ? " single" : ""}`}>
      <div className="recall-web">
        <form onSubmit={run} className="recall-form">
          <Icon name="recall" />
          <input ref={inputRef} value={message} onChange={e => change(e.target.value)}
            aria-label={library ? t.graph.tryLabel : t.recall.label} enterKeyHint="go"
            placeholder={library ? t.graph.tryPlaceholder : t.recall.placeholder} />
          {message && <button type="button" className="btn ghost small" aria-label={t.graph.clear} onClick={() => change("")}>×</button>}
          <button className="btn primary" type="submit" disabled={!message.trim() || busy}>{library ? t.graph.wake : t.recall.run}</button>
        </form>
        {busy && <p className="loading small" role="status" data-testid="waking"><span className="loading-dots" aria-hidden="true"><i /><i /><i /></span>{t.recall.waking}</p>}
        {error && <p className="error" role="alert" data-testid="wake-error">{t.graph.wakeError(error)}</p>}
        {web && <MemoriesGraph held={!!reading || !!editing} scene={library ?? "recall"}
          memories={web.memories} total={web.total} t={t} hits={hits} highlight={reading ?? picked ?? spot ?? null} spot={spot ?? null}
          onPick={setPicked} onOpen={onOpen} size={size} onSize={onSize} loading={loading} />}
      </div>
      {panel && <div className="recall-results-col">
        <div className="results-head">
          <h2>{t.recall.woke}{hits && <span className="count"> {hits.length}</span>}</h2>
          <span className="pill readonly"><Icon name="lock" className="" /> {t.recall.readOnly}</span>
        </div>
        <p className="sr-only" role="status">{hits && (hits.length ? t.graph.woke(hits.length) : t.recall.nothingTitle)}</p>
        {!hits && <p className="muted">{t.recall.before}</p>}
        {hits && !hits.length && <Empty title={t.recall.nothingTitle}>{t.recall.nothingBody}</Empty>}
        {hits && hits.length > 0 && (
          <ol className="list hits" data-testid="recall-results">
            {hits.map((h, k) => {
              const exact = h.match === "exact", selected = picked === h.id;
              return (
                <li key={h.id} className={`hit${selected ? " hot" : ""}`}>
                  <button className="hit-select" type="button" aria-pressed={selected} onClick={() => setPicked(h.id)}>
                    <span className="hit-rank" aria-label={t.recall.rank(k + 1)}>{k + 1}</span>
                    <span className="hit-body">
                      <span className="mem-card-top">
                        <span className="kind">{t.typesShort[h.type]}</span><AppName actor={h.actor} />
                        <span>{exact ? t.recall.exact : t.recall.related}</span>
                      </span>
                      <span className="row-title">{h.summary}</span>
                      {!selected && <span className="why">{h.matched_cue}</span>}
                    </span>
                  </button>
                  {selected && <div className="hit-detail">
                    <span className="why">{exact ? t.recall.whyExact(h.matched_cue) : t.recall.whyRelated(h.matched_cue, Math.round((h.similarity ?? 0) * 100))}</span>
                    <button type="button" className="btn small" onClick={() => onOpen(h.id)} aria-label={t.recall.openLabel(h.summary)}>
                      {t.recall.open} <Icon name="open" className="btn-icon" />
                    </button>
                  </div>}
                </li>
              );
            })}
          </ol>
        )}
        <p className="muted small">{t.recall.limit} {t.recall.note}</p>
      </div>}
    </div>
  );
}
