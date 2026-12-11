import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, type Hit, type Memory, type MemoryType } from "../api";
import { CueEditor, Empty, ErrorNote } from "../ui";
import { useT } from "../i18n";
import { MemoriesGraph } from "../MemoriesGraph";

type View = "list" | "graph";
const VIEW_KEY = "memoriesView";
const savedView = (): View => { try { return localStorage.getItem(VIEW_KEY) === "graph" ? "graph" : "list"; } catch { return "list"; } };

type Draft = { id?: string; summary: string; body: string; type: MemoryType; salience: number; cues: string[]; status?: "active" | "archived" };
const blank: Draft = { summary: "", body: "", type: "semantic", salience: 0.5, cues: [] };

export function MemoriesPage({ onChange }: { onChange: () => void }) {
  const { t } = useT();
  const [view, setViewState] = useState<View>(savedView);
  const setView = (v: View) => { setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* this visit only */ } };
  const [status, setStatus] = useState<"active" | "archived">("active");
  const [query, setQuery] = useState("");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [total, setTotal] = useState(0);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Only the newest request may update the list, so switching tabs quickly
  // never shows an older answer.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const n = ++latest.current;
    setLoading(true);
    try {
      const r = await api<{ memories: Memory[]; total: number }>(`/memories?status=${status}&limit=${view === "graph" ? 200 : 100}`);
      if (n !== latest.current) return;
      setMemories(r.memories); setTotal(r.total); setError(null);
    } catch (e: any) { if (n === latest.current) setError(e.message); }
    finally { if (n === latest.current) setLoading(false); }
  }, [status, view]);
  const [reloads, setReloads] = useState(0);
  const reload = () => setReloads(n => n + 1);
  useEffect(() => { void load(); }, [load, reloads]);

  async function search(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) { setHits(null); return; }
    try { setHits((await api<{ hits: Hit[] }>(`/search?q=${encodeURIComponent(query)}`)).hits); setError(null); }
    catch (err: any) { setError(err.message); }
  }

  async function open(id: string) {
    const m = await api<Memory>(`/memories/${id}`);
    setDraft({
      id: m.id, summary: m.summary, body: m.body ?? "", type: m.type, salience: m.salience, status: m.status,
      cues: m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text),
    });
  }

  async function save(d: Draft) {
    if (d.id) await api(`/memories/${d.id}`, { method: "PATCH", body: { summary: d.summary, body: d.body, type: d.type, salience: d.salience, cues: d.cues } });
    else await api("/memories", { body: { summary: d.summary, body: d.body, type: d.type, salience: d.salience, cues: d.cues } });
    setDraft(null); reload(); onChange();
  }
  async function setMemoryStatus(id: string, s: "active" | "archived") {
    await api(`/memories/${id}`, { method: "PATCH", body: { status: s } }); setDraft(null); reload(); onChange();
  }
  async function remove(id: string) {
    if (!confirm(t.memories.deleteConfirm)) return;
    await api(`/memories/${id}`, { method: "DELETE" }); setDraft(null); reload(); onChange();
  }

  const shown = hits ? null : memories;
  return (
    <section>
      <header className="page-head">
        <div>
          <h1>{t.memories.title}</h1>
          <p className="muted">{t.memories.lead}</p>
        </div>
        <button className="btn primary" onClick={() => setDraft({ ...blank })}>{t.memories.add}</button>
      </header>

      <div className="toolbar">
        <form onSubmit={search} className="search">
          <input type="search" placeholder={t.memories.searchPlaceholder} value={query} aria-label={t.memories.searchLabel}
            onChange={e => { setQuery(e.target.value); if (!e.target.value) setHits(null); }} />
          <button className="btn" type="submit">{t.memories.search}</button>
        </form>
        <div className="seg" role="group" aria-label={t.memories.show}>
          <button aria-pressed={status === "active"} className={status === "active" ? "active" : ""} onClick={() => { setStatus("active"); setHits(null); }}>{t.memories.active}</button>
          <button aria-pressed={status === "archived"} className={status === "archived" ? "active" : ""} onClick={() => { setStatus("archived"); setHits(null); }}>{t.memories.archived}</button>
        </div>
        <div className="seg" role="group" aria-label={t.memories.view}>
          <button aria-pressed={view === "list"} className={view === "list" ? "active" : ""} onClick={() => setView("list")}>{t.memories.list}</button>
          <button aria-pressed={view === "graph"} className={view === "graph" ? "active" : ""} onClick={() => setView("graph")}>{t.memories.graph}</button>
        </div>
      </div>
      <ErrorNote error={error} />

      {hits && (
        <div className="list" data-testid="search-results">
          <p className="muted small">{t.memories.matches(hits.length, query)} <button className="linklike" onClick={() => { setHits(null); setQuery(""); }}>{t.memories.clear}</button></p>
          {hits.map(h => (
            <button key={h.id} className="row" onClick={() => open(h.id)}>
              <span className="row-title">{h.summary}</span>
              <span className="row-meta">{t.types[h.type]} · {h.match === "exact" ? t.memories.byWords(h.matched_cue) : t.memories.byMeaning(Math.round((h.similarity ?? 0) * 100))}</span>
            </button>
          ))}
        </div>
      )}

      {shown && !loading && shown.length === 0 && (
        status === "active"
          ? <Empty title={t.memories.noneTitle}>{t.memories.noneBody}</Empty>
          : <Empty title={t.memories.nothingArchived} />
      )}
      {shown && shown.length > 0 && view === "graph" && (
        <>
          <p className="muted small">{t.memories.count(total, status)}</p>
          <MemoriesGraph memories={shown} total={total} t={t} onOpen={id => void open(id)} />
        </>
      )}
      {shown && shown.length > 0 && view === "list" && (
        <div className="list" data-testid="memory-list">
          <p className="muted small">{t.memories.count(total, status)}</p>
          {shown.map(m => (
            <button key={m.id} className="row" onClick={() => open(m.id)}>
              <span className="row-title">{m.summary}</span>
              <span className="row-meta">
                {t.types[m.type]} · {t.memories.meta(m.actor, m.fire_count, t.ago(m.last_fired_at ?? m.created_at))}
              </span>
              <span className="chips">{m.cues.filter(c => c.kind === "semantic" && !c.auto).slice(0, 6).map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}</span>
            </button>
          ))}
        </div>
      )}

      {draft && <Editor draft={draft} onClose={() => setDraft(null)} onSave={save}
        onArchive={id => setMemoryStatus(id, "archived")} onRestore={id => setMemoryStatus(id, "active")} onDelete={remove} />}
    </section>
  );
}

function Editor({ draft, onClose, onSave, onArchive, onRestore, onDelete }: {
  draft: Draft; onClose: () => void; onSave: (d: Draft) => Promise<void>;
  onArchive: (id: string) => void; onRestore: (id: string) => void; onDelete: (id: string) => void;
}) {
  const { t } = useT();
  const [d, setD] = useState(draft);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!d.cues.length) { setError(t.editor.needCue); return; }
    setBusy(true);
    try { await onSave(d); } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }
  return (
    <div className="overlay" onClick={onClose}>
      <form className="drawer stack" onClick={e => e.stopPropagation()} onSubmit={submit} aria-label={t.editor.label}>
        <h2>{d.id ? t.editor.edit : t.editor.create}</h2>
        <label>{t.editor.summary}<input required maxLength={500} value={d.summary} onChange={e => setD({ ...d, summary: e.target.value })}
          placeholder={t.editor.summaryPlaceholder} /></label>
        <label>{t.editor.cues}
          <span className="hint">{t.editor.cuesHint}</span>
          <CueEditor cues={d.cues} onChange={cues => setD({ ...d, cues })} />
        </label>
        <label>{t.editor.details}<textarea rows={5} value={d.body} onChange={e => setD({ ...d, body: e.target.value })} placeholder={t.editor.optional} /></label>
        <div className="grid2">
          <label>{t.editor.kind}
            <select value={d.type} onChange={e => setD({ ...d, type: e.target.value as MemoryType })}>
              {(Object.keys(t.types) as MemoryType[]).map(k => <option key={k} value={k}>{t.types[k]}</option>)}
            </select>
          </label>
          <label>{t.editor.importance(Math.round(d.salience * 100))}
            <input type="range" min={0} max={100} step={5} value={Math.round(d.salience * 100)} onChange={e => setD({ ...d, salience: Number(e.target.value) / 100 })} />
          </label>
        </div>
        {d.type === "procedural" && (
          <span className="hint">
            {d.salience >= 0.7
              ? t.editor.ruleShown
              : t.editor.ruleHidden}
          </span>
        )}
        <ErrorNote error={error} />
        <div className="actions">
          <button className="btn primary" disabled={busy} type="submit">{t.editor.save}</button>
          <button className="btn ghost" type="button" onClick={onClose}>{t.editor.cancel}</button>
          <span className="spacer" />
          {d.id && d.status === "active" && <button className="btn" type="button" onClick={() => onArchive(d.id!)}>{t.editor.archive}</button>}
          {d.id && d.status === "archived" && <button className="btn" type="button" onClick={() => onRestore(d.id!)}>{t.editor.restore}</button>}
          {d.id && <button className="btn danger" type="button" onClick={() => onDelete(d.id!)}>{t.editor.delete}</button>}
        </div>
      </form>
    </div>
  );
}
