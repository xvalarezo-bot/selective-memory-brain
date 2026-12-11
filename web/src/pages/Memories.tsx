import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ago, api, TYPE_LABEL, type Hit, type Memory, type MemoryType } from "../api";
import { CueEditor, Empty, ErrorNote } from "../ui";

type Draft = { id?: string; summary: string; body: string; type: MemoryType; salience: number; cues: string[]; status?: "active" | "archived" };
const blank: Draft = { summary: "", body: "", type: "semantic", salience: 0.5, cues: [] };

export function MemoriesPage({ onChange }: { onChange: () => void }) {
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
      const r = await api<{ memories: Memory[]; total: number }>(`/memories?status=${status}&limit=100`);
      if (n !== latest.current) return;
      setMemories(r.memories); setTotal(r.total); setError(null);
    } catch (e: any) { if (n === latest.current) setError(e.message); }
    finally { if (n === latest.current) setLoading(false); }
  }, [status]);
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
    if (!confirm("Delete this memory for good? This cannot be undone.")) return;
    await api(`/memories/${id}`, { method: "DELETE" }); setDraft(null); reload(); onChange();
  }

  const shown = hits ? null : memories;
  return (
    <section>
      <header className="page-head">
        <div>
          <h1>Memories</h1>
          <p className="muted">Each memory sleeps until one of its cues comes up in a conversation.</p>
        </div>
        <button className="btn primary" onClick={() => setDraft({ ...blank })}>New memory</button>
      </header>

      <div className="toolbar">
        <form onSubmit={search} className="search">
          <input type="search" placeholder="Search by words or meaning" value={query} aria-label="Search memories"
            onChange={e => { setQuery(e.target.value); if (!e.target.value) setHits(null); }} />
          <button className="btn" type="submit">Search</button>
        </form>
        <div className="seg" role="group" aria-label="Show">
          <button className={status === "active" ? "active" : ""} onClick={() => { setStatus("active"); setHits(null); }}>Active</button>
          <button className={status === "archived" ? "active" : ""} onClick={() => { setStatus("archived"); setHits(null); }}>Archived</button>
        </div>
      </div>
      <ErrorNote error={error} />

      {hits && (
        <div className="list" data-testid="search-results">
          <p className="muted small">{hits.length} match{hits.length === 1 ? "" : "es"} for “{query}”. <button className="linklike" onClick={() => { setHits(null); setQuery(""); }}>Clear</button></p>
          {hits.map(h => (
            <button key={h.id} className="row" onClick={() => open(h.id)}>
              <span className="row-title">{h.summary}</span>
              <span className="row-meta">{TYPE_LABEL[h.type]} · {h.match === "exact" ? `words “${h.matched_cue}”` : `meaning ${Math.round((h.similarity ?? 0) * 100)}%`}</span>
            </button>
          ))}
        </div>
      )}

      {shown && !loading && shown.length === 0 && (
        status === "active"
          ? <Empty title="No memories yet">Connect an AI app and talk to it, or add one yourself with New memory.</Empty>
          : <Empty title="Nothing archived" />
      )}
      {shown && shown.length > 0 && (
        <div className="list" data-testid="memory-list">
          <p className="muted small">{total} {status} memor{total === 1 ? "y" : "ies"}</p>
          {shown.map(m => (
            <button key={m.id} className="row" onClick={() => open(m.id)}>
              <span className="row-title">{m.summary}</span>
              <span className="row-meta">
                {TYPE_LABEL[m.type]} · by {m.actor} · recalled {m.fire_count}× · {ago(m.last_fired_at ?? m.created_at)}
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
  const [d, setD] = useState(draft);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!d.cues.length) { setError("Add at least one cue: a word or phrase that should bring this memory back."); return; }
    setBusy(true);
    try { await onSave(d); } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }
  return (
    <div className="overlay" onClick={onClose}>
      <form className="drawer stack" onClick={e => e.stopPropagation()} onSubmit={submit} aria-label="Memory editor">
        <h2>{d.id ? "Edit memory" : "New memory"}</h2>
        <label>Summary<input required maxLength={500} value={d.summary} onChange={e => setD({ ...d, summary: e.target.value })}
          placeholder="One line that stands on its own, like: Prefers aisle seats on long flights" /></label>
        <label>Cues
          <span className="hint">Words or phrases a future conversation would use when this matters. Recall also works by meaning, so a few good cues are enough.</span>
          <CueEditor cues={d.cues} onChange={cues => setD({ ...d, cues })} />
        </label>
        <label>Details<textarea rows={5} value={d.body} onChange={e => setD({ ...d, body: e.target.value })} placeholder="Optional" /></label>
        <div className="grid2">
          <label>Kind
            <select value={d.type} onChange={e => setD({ ...d, type: e.target.value as MemoryType })}>
              {Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>Importance: {Math.round(d.salience * 100)}%
            <input type="range" min={0} max={100} step={5} value={Math.round(d.salience * 100)} onChange={e => setD({ ...d, salience: Number(e.target.value) / 100 })} />
          </label>
        </div>
        {d.type === "procedural" && (
          <span className="hint">
            {d.salience >= 0.7
              ? "This rule is shown to your AI apps at the start of every chat."
              : "Raise importance to 70% or more to show this rule at the start of every chat. Below that, it comes back only by its cues."}
          </span>
        )}
        <ErrorNote error={error} />
        <div className="actions">
          <button className="btn primary" disabled={busy} type="submit">Save</button>
          <button className="btn ghost" type="button" onClick={onClose}>Cancel</button>
          <span className="spacer" />
          {d.id && d.status === "active" && <button className="btn" type="button" onClick={() => onArchive(d.id!)}>Archive</button>}
          {d.id && d.status === "archived" && <button className="btn" type="button" onClick={() => onRestore(d.id!)}>Restore</button>}
          {d.id && <button className="btn danger" type="button" onClick={() => onDelete(d.id!)}>Delete</button>}
        </div>
      </form>
    </div>
  );
}
