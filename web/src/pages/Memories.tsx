import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, LINK_TYPES, type Friend, type Provenance, type DeepMemory, type Hit, type LinkListing, type LinkType, type Memory, type MemoryLink, type MemoryType, type TimelineRow } from "../api";
import { CueEditor, Empty, ErrorNote, Loading } from "../ui";
import { useT } from "../i18n";
import { MemoriesGraph } from "../MemoriesGraph";
import { clampPage, GRAPH_SIZES, graphWant, isGraphSize, LIST_PAGE, loadPages, type GraphSize } from "../memoryPages";
import { day, useHandle } from "./Friends";

type View = "list" | "graph" | "timeline";
const VIEWS: View[] = ["list", "graph", "timeline"];
const VIEW_KEY = "memoriesView";
const savedView = (): View => {
  try { const v = localStorage.getItem(VIEW_KEY) as View; return VIEWS.includes(v) ? v : "list"; } catch { return "list"; }
};
const SIZE_KEY = "memoriesGraphSize";
const savedSize = (): GraphSize => {
  try { const v = localStorage.getItem(SIZE_KEY); return isGraphSize(v) ? v : "200"; } catch { return "200"; }
};

type Draft = {
  id?: string; summary: string; body: string; type: MemoryType; salience: number; cues: string[];
  status?: Memory["status"]; deep?: DeepMemory; owner_approved?: boolean;
};
const blank: Draft = { summary: "", body: "", type: "semantic", salience: 0.5, cues: [] };

export function MemoriesPage({ onChange, sharing = false }: { onChange: () => void; sharing?: boolean }) {
  const { t } = useT();
  const [view, setViewState] = useState<View>(savedView);
  const setView = (v: View) => { setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* this visit only */ } };
  const [status, setStatusState] = useState<"active" | "archived">("active");
  const [page, setPage] = useState(0);                       // the list's page, from 0
  const setStatus = (s: "active" | "archived") => { setStatusState(s); setPage(0); };
  const [graphSize, setGraphSizeState] = useState<GraphSize>(savedSize);
  const setGraphSize = (v: GraphSize) => { setGraphSizeState(v); try { localStorage.setItem(SIZE_KEY, v); } catch { /* this visit only */ } };
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [query, setQuery] = useState("");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [total, setTotal] = useState(0);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [draft, setDraftState] = useState<Draft | null>(null);
  // Opening a memory takes two requests. Anything that sets the editor since
  // (New memory, Close, Save, Restore…) wins over an open still on its way, so a
  // slow answer can't swap another memory into the editor.
  const editorTurn = useRef(0);
  const setDraft = (d: Draft | null) => { editorTurn.current++; setDraftState(d); };
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Only the newest request may update the list, so switching tabs quickly
  // never shows an older answer.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const n = ++latest.current;
    setLoading(true);
    const get = (offset: number, limit: number) =>
      api<{ memories: Memory[]; total: number }>(`/memories?status=${status}&limit=${limit}&offset=${offset}`);
    try {
      // The graph reads as many pages as its size needs; the list one page at a time.
      const r = view === "graph"
        ? await loadPages(get, graphWant(graphSize), (got, of) => { if (n === latest.current && of > 200) setProgress([got, of]); })
        : await get(page * LIST_PAGE, LIST_PAGE);
      if (n !== latest.current) return;
      // A page past the end (memories deleted meanwhile) moves back to the last one.
      if (view !== "graph" && r.memories.length === 0 && page > 0 && r.total > 0) { setPage(clampPage(page, r.total)); return; }
      setMemories(r.memories); setTotal(r.total); setError(null);
    } catch (e: any) { if (n === latest.current) setError(e.message); }
    finally { if (n === latest.current) { setLoading(false); setProgress(null); } }
  }, [status, view, graphSize, page]);
  const [reloads, setReloads] = useState(0);
  const reload = () => setReloads(n => n + 1);
  useEffect(() => { void load(); }, [load, reloads]);
  // Review links here with ?open=<id> (a dream's memories): open that memory.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("open");
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    window.history.replaceState({}, "", window.location.pathname);
    open(id).catch((e: any) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function search(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) { setHits(null); return; }
    try { setHits((await api<{ hits: Hit[] }>(`/search?q=${encodeURIComponent(query)}`)).hits); setError(null); }
    catch (err: any) { setError(err.message); }
  }

  async function open(id: string) {
    const turn = ++editorTurn.current;
    const [m, deep] = await Promise.all([api<Memory>(`/memories/${id}`), api<DeepMemory>(`/memories/${id}/deep`).catch(() => undefined)]);
    if (turn !== editorTurn.current) return;
    setDraftState({
      id: m.id, summary: m.summary, body: m.body ?? "", type: m.type, salience: m.salience, status: m.status, deep,
      owner_approved: m.owner_approved,
      cues: m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text),
    });
  }

  async function save(d: Draft) {
    if (d.id) await api(`/memories/${d.id}`, { method: "PATCH", body: { summary: d.summary, body: d.body, type: d.type, salience: d.salience, cues: d.cues } });
    else {
      const saved = await api<{ held_beside?: string }>("/memories", { body: { summary: d.summary, body: d.body, type: d.type, salience: d.salience, cues: d.cues } });
      setNotice(saved?.held_beside ? t.memories.heldForReview : null);
    }
    setDraft(null); reload(); onChange();
  }
  async function setMemoryStatus(id: string, s: "active" | "archived") {
    await api(`/memories/${id}`, { method: "PATCH", body: { status: s } }); setDraft(null); reload(); onChange();
  }
  async function remove(id: string) {
    if (!confirm(t.memories.deleteConfirm)) return;
    await api(`/memories/${id}`, { method: "DELETE" }); setDraft(null); reload(); onChange();
  }

  const shown = hits || view === "timeline" ? null : memories;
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
        {view !== "timeline" && <div className="seg" role="group" aria-label={t.memories.show}>
          <button aria-pressed={status === "active"} className={status === "active" ? "active" : ""} onClick={() => { setStatus("active"); setHits(null); }}>{t.memories.active}</button>
          <button aria-pressed={status === "archived"} className={status === "archived" ? "active" : ""} onClick={() => { setStatus("archived"); setHits(null); }}>{t.memories.archived}</button>
        </div>}
        <div className="seg" role="group" aria-label={t.memories.view}>
          <button aria-pressed={view === "list"} className={view === "list" ? "active" : ""} onClick={() => setView("list")}>{t.memories.list}</button>
          <button aria-pressed={view === "graph"} className={view === "graph" ? "active" : ""} onClick={() => setView("graph")}>{t.memories.graph}</button>
          <button aria-pressed={view === "timeline"} className={view === "timeline" ? "active" : ""} onClick={() => { setView("timeline"); setHits(null); }}>{t.memories.timeline}</button>
        </div>
      </div>
      <ErrorNote error={error} />
      {notice && <p className="ok" role="status" data-testid="memory-notice">{notice}</p>}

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

      {loading && memories.length === 0 && !hits && <Loading />}
      {progress && <p className="muted small" role="status" data-testid="graph-progress">{t.memories.loadingSome(progress[0], progress[1])}</p>}
      {shown && !loading && shown.length === 0 && (
        status === "active"
          ? <Empty title={t.memories.noneTitle}>{t.memories.noneBody}</Empty>
          : <Empty title={t.memories.nothingArchived} />
      )}
      {shown && shown.length > 0 && view === "graph" && (
        <>
          <div className="graph-head">
            <p className="muted small">{t.memories.count(total, status)}</p>
            <div className="seg small" role="group" aria-label={t.graph.sizeLabel} data-testid="graph-size">
              {GRAPH_SIZES.map(v => (
                <button key={v} aria-pressed={graphSize === v} className={graphSize === v ? "active" : ""} disabled={loading}
                  onClick={() => setGraphSize(v)}>{v === "all" ? t.graph.sizeAll : v}</button>
              ))}
            </div>
          </div>
          <MemoriesGraph memories={shown} total={total} t={t} onOpen={id => void open(id)}
            onShowAll={graphSize === "all" ? undefined : () => setGraphSize("all")} />
        </>
      )}
      {shown && shown.length > 0 && view === "list" && (
        <div className="list" data-testid="memory-list">
          <p className="muted small">{t.memories.count(total, status)}</p>
          <Pager page={page} total={total} onPage={setPage} disabled={loading} />
          {shown.map(m => {
            const row = (
              <button key={m.id} className="row" onClick={() => open(m.id)}>
                <span className="row-title">{m.summary}</span>
                <span className="row-meta">
                  {t.types[m.type]} · {t.memories.meta(m.actor, m.fire_count, t.ago(m.last_fired_at ?? m.created_at))}
                </span>
                <span className="chips">
                  {m.type === "procedural" && m.status === "active" && !m.owner_approved && <span className="pill warn" data-testid="rule-unapproved">{t.memories.ruleUnapproved}</span>}
                  {m.status === "archived" && <span className="pill warn" data-testid="archive-reason">{t.memories.reasons[m.archive_reason ?? "FORGOTTEN"]}</span>}
                  {m.cues.filter(c => c.kind === "semantic" && !c.auto).slice(0, 6).map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}
                </span>
              </button>
            );
            return m.status !== "archived" ? row : (
              <div key={m.id} className="row-with-action">
                {row}
                <button className="btn small" aria-label={t.memories.restoreLabel(m.summary)} onClick={() => void setMemoryStatus(m.id, "active")}>{t.memories.restore}</button>
              </div>
            );
          })}
          {total > LIST_PAGE && <Pager page={page} total={total} onPage={p => { setPage(p); window.scrollTo?.({ top: 0 }); }} disabled={loading} bottom />}
        </div>
      )}
      {view === "timeline" && !hits && <Timeline onOpen={id => void open(id)} reloads={reloads} />}

      {draft && <Editor key={draft.id ?? "new"} sharing={sharing} draft={draft} onClose={() => setDraft(null)} onSave={save}
        onArchive={id => setMemoryStatus(id, "archived")} onRestore={id => setMemoryStatus(id, "active")} onDelete={remove}
        onOpen={id => void open(id)} onRuleChange={() => { reload(); onChange(); }} />}
    </section>
  );
}

/** Where the list is in all the memories, and the way to the pages before and after. */
function Pager({ page, total, onPage, disabled, bottom = false }: { page: number; total: number; onPage: (p: number) => void; disabled: boolean; bottom?: boolean }) {
  const { t } = useT();
  if (total <= LIST_PAGE) return null;
  const first = page * LIST_PAGE + 1, last = Math.min(total, (page + 1) * LIST_PAGE);
  const lastPage = clampPage(Number.MAX_SAFE_INTEGER, total);
  return (
    <nav className="pager" aria-label={t.memories.pagerLabel} data-testid={bottom ? "memory-pager-bottom" : "memory-pager"}>
      <button className="btn small" disabled={disabled || page === 0} onClick={() => onPage(page - 1)}>{t.memories.previous}</button>
      <span className="muted small" role="status">{t.memories.range(first, last, total)}</span>
      <button className="btn small" disabled={disabled || page >= lastPage} onClick={() => onPage(page + 1)}>{t.memories.next}</button>
    </nav>
  );
}

function Editor({ draft, sharing, onClose, onSave, onArchive, onRestore, onDelete, onOpen, onRuleChange }: {
  draft: Draft; sharing: boolean; onClose: () => void; onSave: (d: Draft) => Promise<void>; onRuleChange: () => void;
  onArchive: (id: string) => void; onRestore: (id: string) => void; onDelete: (id: string) => void; onOpen: (id: string) => void;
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
  async function toggleRule(approved: boolean) {
    setBusy(true);
    try {
      const m = await api<Memory>(`/memories/${d.id}/standing-rule`, { body: { approved } });
      setD({ ...d, owner_approved: m.owner_approved }); setError(null); onRuleChange();
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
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
        {d.id && draft.type === "procedural" && d.status === "active" && (
          <div className="rule-approval" data-testid="rule-approval">
            <span className={d.owner_approved ? "pill" : "pill warn"} data-testid="rule-state">
              {d.owner_approved ? t.editor.ruleApproved : t.editor.ruleUnapproved}
            </span>
            <button className="btn" type="button" disabled={busy} data-testid="rule-toggle" onClick={() => toggleRule(!d.owner_approved)}>
              {d.owner_approved ? t.editor.unapproveRule : t.editor.approveRule}
            </button>
          </div>
        )}
        {d.id && <SharedBy id={d.id} />}
        {d.deep && <About m={d.deep} />}
        {d.id && <LinksSection key={d.id} id={d.id} staged={d.status === "staged"} onOpen={onOpen} />}
        {sharing && d.id && draft.status === "active" && <ShareSection id={d.id} />}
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

/** Where a memory came from, when a friend shared it. */
function SharedBy({ id }: { id: string }) {
  const { t, lang } = useT();
  const [p, setP] = useState<Provenance | null>(null);
  useEffect(() => { api<{ provenance: Provenance | null }>(`/memories/${id}/provenance`).then(r => setP(r.provenance)).catch(() => setP(null)); }, [id]);
  if (!p) return null;
  const who = p.shared_by?.username ? `@${p.shared_by.username}` : t.share.deleted;
  // Once changed here, the text is no longer only the friend's words.
  return <p className="pill" data-testid="shared-by" data-changed={p.changed ? "yes" : "no"}>
    {(p.changed ? t.share.startedFrom : t.share.sharedBy)(who, day(p.shared_at, lang))}
  </p>;
}

/** Sends this memory to one friend, with the warning in view before the button. */
function ShareSection({ id }: { id: string }) {
  const { t } = useT();
  const show = useHandle();
  const [open, setOpen] = useState(false);
  const [friends, setFriends] = useState<Friend[] | null>(null);
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || friends) return;
    api<{ friends: Friend[] }>("/friends").then(r => setFriends(r.friends)).catch(e => setError(e.message));
  }, [open, friends]);
  async function send() {
    setBusy(true); setError(null);
    try {
      const r = await api<{ to: Friend }>("/shares", { body: { friend: to, memory_id: id } });
      setNote(t.share.sent(show(r.to, r.to.nickname))); setTo("");
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  return (
    <details className="stack share-section" open={open} onToggle={e => setOpen((e.target as HTMLDetailsElement).open)} data-testid="share-section">
      <summary>{t.share.title}</summary>
      {friends && friends.length === 0 && <p className="muted">{t.share.noFriends}</p>}
      {friends && friends.length > 0 && <>
        <label>{t.share.friend}
          <select value={to} onChange={e => setTo(e.target.value)} data-testid="share-to">
            <option value="">{t.share.choose}</option>
            {friends.filter(f => f.username).map(f => <option key={f.id} value={f.username!}>{show(f, f.nickname)}</option>)}
          </select>
        </label>
        <p className="notice warn" role="note" data-testid="share-warning">{t.share.warning}</p>
        <div className="actions"><button className="btn primary" type="button" disabled={busy || !to} onClick={send} data-testid="share-send">{t.share.send}</button></div>
      </>}
      {note && <p className="ok" role="status">{note}</p>}
      <ErrorNote error={error} />
    </details>
  );
}

/** Strength, how it was used, and its history: the deep recall, read-only. */
function About({ m }: { m: DeepMemory }) {
  const { t } = useT();
  const pct = Math.round(m.strength * 100);
  const feeling = m.valence <= -0.5 ? "painful" : m.valence < -0.1 ? "negative" : m.valence > 0.1 ? "positive" : "neutral";
  return (
    <div className="about stack" data-testid="memory-about">
      <h3>{t.detail.title}</h3>
      {m.status === "staged" && <p className="pill warn">{t.detail.staged}</p>}
      <div>
        <span data-testid="memory-strength">{t.detail.strength(pct)}</span>
        <div className="meter one" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={t.detail.strength(pct)}>
          <i className="strong" style={{ width: `${pct}%` }} />
        </div>
        <span className="hint">{t.detail.strengthHint}</span>
      </div>
      <p className="small">
        {t.detail.recalled(m.fire_count)}{m.last_fired_at && <> · {t.detail.lastRecalled(t.ago(m.last_fired_at))}</>}
        {m.evidence_count > 1 && <> · {t.detail.evidence(m.evidence_count)}</>}
        {m.claim_kind && <> · {t.detail.kinds[m.claim_kind]}</>}
        {feeling !== "neutral" && <> · {t.detail.feeling}: {t.detail.feelings[feeling]}</>}
      </p>
      {m.superseded_by && <p className="small">{t.detail.replacedBy}: {m.superseded_by.summary}</p>}
      {m.replaces.length > 0 && <div className="small">{t.detail.replaces}:
        <ul>{m.replaces.map(r => <li key={r.id}>{r.summary}{r.reason && <span className="muted"> ({t.memories.reasons[r.reason]})</span>}</li>)}</ul>
      </div>}
      {m.origin_body !== null && m.origin_body !== m.body && <details className="small">
        <summary>{t.detail.firstVersion}</summary><pre className="block">{m.origin_body}</pre>
      </details>}
    </div>
  );
}

/** A memory's links: each one opens the other memory; the owner adds and
 *  removes them here, and what the owner adds never waits for review. */
function LinksSection({ id, staged, onOpen }: { id: string; staged: boolean; onOpen: (id: string) => void }) {
  const { t } = useT();
  const [listing, setListing] = useState<LinkListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Hit[] | null>(null);
  const [other, setOther] = useState<{ id: string; summary: string } | null>(null);
  const [type, setType] = useState<LinkType>("related");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setListing(await api<LinkListing>(`/memories/${id}/links`)); setError(null); }
    catch (e: any) { setError(e.message); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  function reset() { setAdding(false); setQuery(""); setFound(null); setOther(null); setType("related"); setNote(""); }
  async function find() {
    if (!query.trim()) { setFound(null); return; }
    try {
      const r = await api<{ hits: Hit[] }>(`/search?q=${encodeURIComponent(query)}`);
      setFound(r.hits.filter(h => h.id !== id).slice(0, 6)); setError(null);
    } catch (e: any) { setError(e.message); }
  }
  async function add() {
    if (!other) return;
    setBusy(true);
    try {
      const r = await api<{ link: MemoryLink; existed: boolean }>("/links", { body: { from: id, to: other.id, type, note: note.trim() || undefined } });
      setNotice(r.existed ? t.links.existed : t.links.added); reset(); await load();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function remove(linkId: string) {
    if (!confirm(t.links.removeConfirm)) return;
    try { await api(`/links/${linkId}`, { method: "DELETE" }); setNotice(null); await load(); }
    catch (e: any) { setError(e.message); }
  }

  return (
    <div className="links-section stack" data-testid="memory-links">
      <h3>{t.links.title}</h3>
      <span className="hint">{t.links.lead}</span>
      {listing && listing.links.length === 0 && <p className="muted small">{t.links.none}</p>}
      {listing && listing.links.length > 0 && (
        <ul className="link-list">
          {listing.links.map(l => (
            <li key={l.id} className={`link-item${l.type === "contradicts" ? " contra" : ""}`} data-testid="memory-link">
              <div>
                <span className="link-kind">{(l.direction === "in" ? t.links.in : t.links.out)[l.type]}</span>
                <button type="button" className="linklike" aria-label={t.links.openLabel(l.other.summary)} onClick={() => onOpen(l.other.id)}>{l.other.summary}</button>
                <span className="row-meta">
                  {l.other.status === "archived" && <span className="pill warn">{t.links.archived}</span>}
                  {l.status === "staged" && <span className="pill warn">{t.links.waiting}</span>}
                  {l.note && <> {l.note} ·</>} {t.links.addedBy(l.created_by)}
                </span>
              </div>
              <button type="button" className="btn small" aria-label={t.links.removeLabel(l.other.summary)} onClick={() => void remove(l.id)}>{t.links.remove}</button>
            </li>
          ))}
        </ul>
      )}
      {listing?.more && <p className="muted small">{t.links.more}</p>}
      {notice && <p className="ok small" role="status">{notice}</p>}
      <ErrorNote error={error} />
      {staged ? <p className="muted small">{t.links.stagedOnly}</p>
        : !adding ? <div><button type="button" className="btn small" onClick={() => { setAdding(true); setNotice(null); }}>{t.links.add}</button></div>
        : (
          <div className="stack" data-testid="link-add">
            {!other ? (
              <div className="link-pick">
                <label>{t.links.find}
                  <div className="row-form">
                    <input type="search" value={query} placeholder={t.links.findPlaceholder} onChange={e => setQuery(e.target.value)}
                      onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void find(); } }} />
                    <button type="button" className="btn" onClick={() => void find()}>{t.links.findButton}</button>
                  </div>
                </label>
                {found && found.length === 0 && <p className="muted small">{t.links.noMatches}</p>}
                {found?.map(h => (
                  <button key={h.id} type="button" className="row" onClick={() => setOther({ id: h.id, summary: h.summary })}>
                    <span className="row-title">{h.summary}</span>
                    <span className="row-meta">{t.types[h.type]} · {t.links.pick}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="small">{t.links.chosen(other.summary)} <button type="button" className="linklike" onClick={() => setOther(null)}>{t.links.change}</button></p>
            )}
            <div className="grid2">
              <label>{t.links.type}
                <select value={type} onChange={e => setType(e.target.value as LinkType)}>
                  {LINK_TYPES.map(k => <option key={k} value={k}>{t.links.types[k]}</option>)}
                </select>
              </label>
              <label>{t.links.note}
                <input maxLength={300} value={note} placeholder={t.links.notePlaceholder} onChange={e => setNote(e.target.value)} />
              </label>
            </div>
            <div className="actions">
              <button type="button" className="btn primary small" disabled={!other || busy} onClick={() => void add()}>{t.links.save}</button>
              <button type="button" className="btn ghost small" onClick={reset}>{t.links.cancel}</button>
            </div>
          </div>
        )}
    </div>
  );
}

/** Active memories laid out by the day they were made, around a chosen date. */
function Timeline({ onOpen, reloads }: { onOpen: (id: string) => void; reloads: number }) {
  const { t, lang } = useT();
  const [around, setAround] = useState(() => new Date().toISOString().slice(0, 10));
  const [days, setDays] = useState(7);
  const [rows, setRows] = useState<TimelineRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const at = new Date(`${around}T12:00:00`);
    if (Number.isNaN(at.getTime())) return;
    api<{ rows: TimelineRow[]; more: boolean }>(`/timeline?around=${encodeURIComponent(at.toISOString())}&days=${days}`)
      .then(r => { if (live) { setRows(r.rows); setMore(r.more); setError(null); } })
      .catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [around, days, reloads]);

  const groups = new Map<string, TimelineRow[]>();
  for (const r of rows ?? []) {
    const key = new Date(r.created_at).toLocaleDateString(lang, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return (
    <div className="timeline" data-testid="memory-timeline">
      <div className="row-form">
        <label className="inline">{t.timeline.around}<input type="date" value={around} onChange={e => setAround(e.target.value)} /></label>
        <label className="inline">{t.timeline.window}
          <select value={days} onChange={e => setDays(Number(e.target.value))}>
            {[1, 3, 7, 14, 30, 90].map(n => <option key={n} value={n}>{t.timeline.days(n)}</option>)}
          </select>
        </label>
      </div>
      <ErrorNote error={error} />
      <p className="muted small">{t.timeline.lead}{rows ? ` ${t.timeline.count(rows.length)}.` : ""}</p>
      {rows && rows.length === 0 && <Empty title={t.timeline.empty} />}
      <ol className="days">
        {[...groups].map(([day, items]) => (
          <li key={day}>
            <h3 className="day">{day}</h3>
            <ul>{items.map(r => (
              <li key={r.id}><button className="row" onClick={() => onOpen(r.id)}>
                <span className="row-title">{r.summary}</span>
                <span className="row-meta">{new Date(r.created_at).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" })} · {t.types[r.type]}</span>
              </button></li>
            ))}</ul>
          </li>
        ))}
      </ol>
      {more && <p className="muted small">{t.timeline.more}</p>}
    </div>
  );
}
