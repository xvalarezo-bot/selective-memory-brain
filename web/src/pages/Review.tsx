import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useApi, ApiError, type Dream, type LogEntry, type Me, type Memory, type Project, type ReviewDuplicate, type Seen, type StagedLink, type Todo } from "../api";
import { AppName, CueEditor, AppKindFilters, Empty, ErrorNote, Loading, sourceKey, useLocked } from "../ui";
import { Icon } from "../icons";
import { useT } from "../i18n";
import { useReauth } from "../reauth";
import { ChangedNote, changedMemory, seenOf } from "../changed";
import { DreamsSection } from "./Dreams";
import { LibraryAsks } from "./LibraryAsks";

type Edit = { id: string; summary: string; body: string; cues: string[]; seen: Seen };

/** Staged review: what AI apps saved while review is on waits here, and wakes
 *  only once the owner approves it. */
export function ReviewPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
  const { t } = useT();
  const [allItems, setItems] = useState<Memory[]>([]);
  const [allTodos, setTodos] = useState<Todo[]>([]);
  const [allProjects, setProjects] = useState<Project[]>([]);
  const [allChanges, setChanges] = useState<(LogEntry & { project_title: string })[]>([]);
  const [allLinks, setLinks] = useState<StagedLink[]>([]);
  const [dups, setDups] = useState<Map<string, ReviewDuplicate["memory"]>>(new Map());
  /** The approved memory each one updates, when it has details that approving would replace. */
  const [updates, setUpdates] = useState<Map<string, ReviewDuplicate["memory"]>>(new Map());
  /** The memories approving each one also touches (the one it matches, the ones it replaces), as they were when the page loaded. */
  const [touches, setTouches] = useState<Record<string, Seen[]>>({});
  /** How many memories approving each one takes out of use. */
  const [replaces, setReplaces] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The waiting items didn't load: never shown as "nothing to review".
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  /** A memory edited elsewhere while this page was deciding, as it is now. */
  const [changed, setChanged] = useState<{ says: string; m: Memory } | null>(null);
  /** The one decision or save whose answer is awaited. Until it is here, nothing else on the page can be started. */
  const [busy, setBusy] = useState<string | null>(null);
  const locked = useLocked(!!busy);
  const [pick, setPick] = useState<string | null>(null);
  const on = me.settings.review_writes;
  const reauth = useReauth({ keep: true });
  const [dreams, setDreams] = useState<Dream[]>([]);
  const [app, setApp] = useState("");
  const [kind, setKind] = useState("");
  const [bulk, setBulk] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const [individual, setIndividual] = useState(new Set<string>());
  const [dreamReload, setDreamReload] = useState(0);
  /** How many apps' requests to read the library show above the rest. */
  const [asks, setAsks] = useState(0);
  const kinds = { ...t.typesShort, ...t.review.kinds };
  const apps = [
    ...allItems.map(m => m.actor), ...allTodos.map(d => d.added_by), ...allProjects.map(p => p.opened_by),
    ...allChanges.map(c => c.actor), ...allLinks.map(l => l.created_by), ...dreams.map(d => d.created_by),
  ];
  const takes = (m: Memory) => replaces[m.id] ?? m.staged_supersedes.length;
  const memoryKind = (m: Memory) => m.staged_reason === "MERGED" ? "merge"
    : m.staged_reason || m.staged_supersedes.length || dups.has(m.id) ? "replace" : m.type;
  const matches = (actor: string, category: keyof typeof kinds) => (!app || app === sourceKey(actor)) && (!kind || kind === category);
  const items = allItems.filter(m => matches(m.actor, memoryKind(m)));
  const todos = allTodos.filter(d => matches(d.added_by, "todo"));
  const projects = allProjects.filter(p => matches(p.opened_by, "project"));
  const changes = allChanges.filter(c => matches(c.actor, "change"));
  const links = allLinks.filter(l => matches(l.created_by, "link"));
  const proposals = dreams.filter(d => matches(d.created_by, "dream"));
  const visible = items.length + todos.length + projects.length + changes.length + links.length + proposals.length;

  // Keys include the kind so an id can never be submitted against the wrong table.
  const eligible = new Set([
    ...items.filter(m => memoryKind(m) === m.type && !individual.has(m.id)).map(m => "memory:" + m.id),
    ...todos.map(d => "todo:" + d.id), ...projects.map(p => "project:" + p.id),
    ...changes.map(c => "change:" + c.id), ...links.map(l => "link:" + l.id),
    ...proposals.filter(d => d.bulk_eligible).map(d => "dream:" + d.id),
  ]);
  const selected = new Set(selection.filter(id => eligible.has(id)));
  const blocked = me.settings.paused && [...selected].some(key => !/^(memory|todo):/.test(key));
  function clearSelection() { setSelection([]); }
  function checkbox(id: string, title: string) {
    if (!bulk) return null;
    if (!eligible.has(id)) return <span className="pill individual">{t.review.individual}</span>;
    return <label className="batch-check">
      <input type="checkbox" aria-label={t.review.select(title)} checked={selected.has(id)} disabled={!selected.has(id) && selected.size >= 50}
        onChange={e => {
          setSelection(e.target.checked ? [...selected, id] : [...selected].filter(key => key !== id));
        }} />
    </label>;
  }
  // The memory looked over: the one being edited, the one picked, or the first still waiting.
  const current = items.find(m => m.id === edit?.id) ?? items.find(m => m.id === pick) ?? items[0] ?? null;

  const load = useCallback(async () => {
    try {
      const [r, td, pj, ln, dp] = await Promise.all([
        api<{ memories: Memory[] }>("/memories?status=staged&limit=200"),
        api<{ todos: Todo[] }>("/todos/staged"),
        api<{ projects: Project[]; changes: (LogEntry & { project_title: string })[] }>("/projects/staged"),
        api<{ links: StagedLink[] }>("/links/staged"),
        api<{ duplicates: ReviewDuplicate[]; updates?: ReviewDuplicate[]; individual: string[]; touches?: Record<string, Seen[]>; replaces?: Record<string, number> }>("/memories/review-duplicates"),
      ]);
      clearSelection();
      setIndividual(new Set(dp.individual)); setTouches(dp.touches ?? {}); setReplaces(dp.replaces ?? {});
      setDups(new Map(dp.duplicates.map(d => [d.staged_id, d.memory])));
      setUpdates(new Map((dp.updates ?? []).map(d => [d.staged_id, d.memory])));
      setItems(r.memories); setTodos(td.todos); setProjects(pj.projects); setChanges(pj.changes); setLinks(ln.links); setError(null); setLoadFailed(false);
    } catch (e: any) { setError(e.message); setLoadFailed(true); }
    finally { setLoading(false); }
  }, []);
  // Opening Review also refreshes the waiting count in the menu, so the badge
  // matches what is listed here.
  useEffect(() => { void load(); onChange(); }, [load, onChange]);

  async function decide(action: "approve" | "reject") {
    if (busy || !selected.size || (action === "approve" && blocked)) return;
    const batch = [...selected].map(key => {
      const [kind, id] = key.split(":");
      const m = kind === "memory" ? items.find(x => x.id === id) : undefined;
      return { kind, id, ...(m ? { seen: m.version } : {}) };
    });
    const rules = items.some(m => m.type === "procedural" && selected.has("memory:" + m.id));
    const question = action === "reject" ? t.review.rejectQuestion(batch.length)
      : t.review.approveQuestion(batch.length) + (rules ? "\n" + t.review.ruleNote : "");
    if (!confirm(question)) return;
    setBusy("bulk"); setNotice(null); setError(null); setChanged(null);
    try {
      // Approving a standing rule may ask for the password first; cancelling decides nothing.
      const done = await reauth.run(step => api<{ count: number }>("/review/bulk", { ...step, body: { action, items: batch } }));
      if (!done) return;
      const { count } = done;
      setNotice(action === "approve" ? t.review.approvedMany(count) : t.review.rejectedMany(count));
      setBulk(false);
      setPick(null);
      clearSelection();
      await load();
    } catch (e) {
      const now = await changedMemory(e, api);
      clearSelection();
      await load();
      if (now) { setChanged({ says: t.review.changedMany, m: now.m }); setPick(now.m.id); }
      else setError(e instanceof ApiError && [404, 409].includes(e.status) ? t.review.bulkConflict
        : e instanceof ApiError && e.status === 429 ? t.rooms.rateError : t.review.bulkFailed);
    } finally {
      setDreamReload(n => n + 1);
      onChange();
      setBusy(null);
    }
  }

  async function toggle() {
    // Turning it off may ask for the password first; cancelling leaves it on.
    setBusy("setting");
    try { await reauth.run(step => api("/settings", { ...step, method: "PATCH", body: { review_writes: !on } })); setError(null); onChange(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
  }
  async function act(m: Memory, what: "approve" | "reject" | "replace") {
    if (what === "reject" && !confirm(t.review.rejectConfirm)) return;
    setBusy(m.id); setChanged(null);
    try {
      if (what === "reject") await api(`/memories/${m.id}/reject`, { body: { seen: seenOf(m) } });
      else if (!(await reauth.run(step => api(`/memories/${m.id}/approve`, { ...step, body: { replace: what === "replace", seen: [seenOf(m), ...(touches[m.id] ?? [])] } })))) return;
      setNotice(what === "approve" ? t.review.approved(m.summary) : what === "replace" ? t.review.replaced(m.summary) : t.review.rejected(m.summary));
      setError(null); setPick(null); setEdit(null); await load(); onChange();
    } catch (e: any) { await failed(e, m.id); }
    finally { setBusy(null); }
  }
  /** A failed decision about a memory. One that was edited meanwhile is shown as it is now, and stays picked to decide again. */
  async function failed(e: any, id: string) {
    const now = (await changedMemory(e, api))?.m;
    if (!now) {
      // Deleted meanwhile: there is nothing to show, but the page reads the rest again so it can be decided.
      if (e instanceof ApiError && e.memoryId) await load();
      setError(e.message);
      return;
    }
    setNotice(null);
    await load();
    setPick(id);
    // What was typed stays; saving it again is about the text shown now.
    if (now.id === id) setEdit(v => v?.id === id ? { ...v, seen: seenOf(now) } : v);
    // The next decision is about the other one as shown here, not as it may be by now.
    else setTouches(v => ({ ...v, [id]: (v[id] ?? []).map(s => s.id === now.id ? seenOf(now) : s) }));
    setChanged({ says: now.id === id ? t.review.changedThis : t.review.changedOther, m: now });
  }
  async function actTodo(todo: Todo, what: "approve" | "reject") {
    if (what === "reject" && !confirm(t.review.todoRejectConfirm)) return;
    setBusy(todo.id);
    try {
      await api(`/todos/${todo.id}/${what}`, { method: "POST" });
      setNotice(what === "approve" ? t.review.todoApproved(todo.text) : t.review.todoRejected(todo.text));
      setError(null); await load(); onChange();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
  }
  async function actProject(p: Project, what: "approve" | "reject") {
    if (what === "reject" && !confirm(t.review.projectRejectConfirm)) return;
    setBusy(p.id);
    try {
      await api(`/projects/${p.id}/${what}`, { method: "POST" });
      setNotice(what === "approve" ? t.review.projectApproved(p.title) : t.review.projectRejected(p.title));
      setError(null); await load(); onChange();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
  }
  async function actChange(c: LogEntry, what: "approve" | "reject") {
    if (what === "reject" && !confirm(t.review.changeRejectConfirm)) return;
    setBusy(c.id);
    const what2 = t.projects.entry(c.kind, c.text, c.n);
    try {
      const r = await api<{ entry: LogEntry } | undefined>(`/projects/changes/${c.id}/${what}`, { method: "POST" });
      // Logged as another kind: the step was in that state already.
      const same = r?.entry && r.entry.kind !== c.kind ? t.projects.entry(r.entry.kind, r.entry.text, r.entry.n) : null;
      setNotice(what === "reject" ? t.review.changeRejected(what2) : same ? t.review.changeSame(same) : t.review.changeApproved(what2));
      setError(null); await load(); onChange();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
  }
  async function actLink(l: StagedLink, what: "approve" | "reject") {
    if (what === "reject" && !confirm(t.review.linkRejectConfirm)) return;
    setBusy(l.id);
    try {
      await api(`/links/${l.id}/${what}`, { method: "POST" });
      setNotice(what === "approve" ? t.review.linkApproved : t.review.linkRejected);
      setError(null); await load(); onChange();
    } catch (e: any) { setError(e.message); await load(); onChange(); }
    finally { setDreamReload(n => n + 1); setBusy(null); }
  }
  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    if (!edit) return;
    setBusy(edit.id); setChanged(null);
    try {
      await api(`/memories/${edit.id}`, { method: "PATCH", body: { summary: edit.summary, body: edit.body, cues: edit.cues, seen: edit.seen } });
      setEdit(null); setError(null); setNotice(t.review.saved); await load();
    } catch (err: any) { await failed(err, edit.id); }
    finally { setBusy(null); }
  }

  return (<>
    <section className={bulk ? "batch-mode" : ""} {...locked}>
      <header className="page-head"><div>
        <h1>{t.review.title}</h1>
        <p className="muted" data-testid="review-lead">{on ? t.review.lead : t.review.leadOff}</p>
      </div></header>

      <ErrorNote error={error} onRetry={loadFailed ? () => { setError(null); setLoading(true); void load(); } : undefined} />
      {notice && <p className="ok" role="status">{notice}</p>}
      {changed && <ChangedNote says={changed.says} m={changed.m} />}

      <LibraryAsks open={me.library_open_count ?? 0} paused={me.settings.paused} onChange={onChange} onShown={setAsks} />
      {loading && <Loading />}
      {!loading && (apps.length > 0 || app || kind) && (
        <div className="card review-tools">
          <div className="review-filters">
            <AppKindFilters apps={apps} kinds={kinds} app={app} kind={kind} disabled={!!edit}
              onChange={(a, k) => { setApp(a); setKind(k); clearSelection(); }} />
            <button className="btn" aria-pressed={bulk} disabled={!!edit || !!busy} onClick={() => { setBulk(!bulk); clearSelection(); }}>
              {bulk ? t.review.exitBulk : t.review.bulk}
            </button>
          </div>
          {bulk && <div className="batch-tools">
            <p className="muted small">{t.review.bulkHint}</p>
            <div className="actions">
              <button className="btn" disabled={!eligible.size || (!selected.size && eligible.size > 50)}
                onClick={() => setSelection(selected.size ? [] : [...eligible])}>
                {selected.size ? t.review.clear : t.review.selectAll}
              </button>
              <button className="btn primary" disabled={!selected.size || blocked} onClick={() => decide("approve")}>{t.review.approveMany(selected.size)}</button>
              <button className="btn danger" disabled={!selected.size} onClick={() => decide("reject")}>{t.review.rejectMany(selected.size)}</button>
              {blocked && <p className="muted small">{t.review.pausedSelection}</p>}
            </div>
          </div>}
        </div>
      )}
      {!loading && !loadFailed && !visible && (app || kind || !asks) && (app || kind ? <p role="status">{t.review.noMatch}</p>
        : <Empty title={t.review.emptyTitle}>{on ? t.review.emptyOn : t.review.emptyOff}</Empty>)}
      {items.length > 0 && (
        <div className="review-split">
          <div className="list" data-testid="review-list">
            <h2>{t.review.needs}</h2>
            <p className="muted small">{t.review.count(items.length)} · {t.review.pickHint}</p>
            {items.map(m => (
              <div className="batch-row" key={m.id}>
                {checkbox("memory:" + m.id, m.summary)}
                <button type="button" className={`row mem-card review-pick${m.id === current?.id ? " selected" : ""}`}
                  aria-current={m.id === current?.id ? "true" : undefined} data-testid="review-pick" onClick={() => { setPick(m.id); setEdit(null); setChanged(null); }}>
                  <span className="mem-card-top">
                    <span className="kind">{t.typesShort[m.type]}</span>
                    <AppName actor={m.actor} />
                    <span className="when">{t.ago(m.created_at)}</span>
                  </span>
                  <span className="row-title">{m.summary}</span>
                  {(takes(m) > 0 || dups.get(m.id)) && <span className="pill warn">
                    {dups.get(m.id) ? t.review.replace : m.staged_reason === "MERGED" ? t.review.merges(takes(m)) : t.review.replaces(takes(m))}
                  </span>}
                </button>
              </div>
            ))}
          </div>
          {current && <Proposed key={current.id} m={current} takes={takes(current)} dup={dups.get(current.id)} updates={updates.get(current.id)} edit={edit?.id === current.id ? edit : null} busy={busy === current.id}
            onEdit={setEdit} onSaveEdit={saveEdit} onAct={what => act(current, what)} />}
        </div>
      )}

      {todos.length > 0 && (
        <div className="list" data-testid="review-todos">
          <h2>{t.review.todosTitle}</h2>
          <p className="muted small">{t.review.todoCount(todos.length)}</p>
          {todos.map(todo => (
            <article key={todo.id} className="row static review-item" data-testid="review-todo">
              {checkbox("todo:" + todo.id, todo.text)}
              <span className="row-title">{todo.text}</span>
              <span className="row-meta">{todo.due_on ? `${t.review.todoDue(todo.due_on)} · ` : ""}{t.review.by(todo.added_by, t.ago(todo.created_at))}</span>
              <div className="actions">
                <button className="btn primary small" disabled={busy === todo.id} onClick={() => actTodo(todo, "approve")}>{t.review.approve}</button>
                <button className="btn danger small" disabled={busy === todo.id} onClick={() => actTodo(todo, "reject")}>{t.review.reject}</button>
              </div>
            </article>
          ))}
        </div>
      )}

      {projects.length > 0 && (
        <div className="list" data-testid="review-projects">
          <h2>{t.review.projectsTitle}</h2>
          <p className="muted small">{t.review.projectCount(projects.length)}</p>
          {projects.map(p => (
            <article key={p.id} className="row static review-item" data-testid="review-project">
              {checkbox("project:" + p.id, p.title)}
              <span className="row-title">{p.title}</span>
              <span className="row-meta">{t.review.by(p.opened_by, t.ago(p.created_at))}</span>
              {p.goal && <p className="review-body">{p.goal}</p>}
              <div className="actions">
                <button className="btn primary small" disabled={busy === p.id} onClick={() => actProject(p, "approve")}>{t.review.approve}</button>
                <button className="btn danger small" disabled={busy === p.id} onClick={() => actProject(p, "reject")}>{t.review.reject}</button>
              </div>
            </article>
          ))}
        </div>
      )}

      {changes.length > 0 && (
        <div className="list" data-testid="review-changes">
          <h2>{t.review.changesTitle}</h2>
          <p className="muted small">{t.review.changeCount(changes.length)}</p>
          {changes.map(c => (
            <article key={c.id} className="row static review-item" data-testid="review-change">
              {checkbox("change:" + c.id, t.projects.entry(c.kind, c.text, c.n))}
              <span className="row-title">{t.projects.entry(c.kind, c.text, c.n)}</span>
              <span className="row-meta">{t.review.changeOn(c.project_title)} · {t.review.by(c.actor, t.ago(c.created_at))}</span>
              <div className="actions">
                <button className="btn primary small" disabled={busy === c.id} onClick={() => actChange(c, "approve")}>{t.review.approve}</button>
                <button className="btn danger small" disabled={busy === c.id} onClick={() => actChange(c, "reject")}>{t.review.reject}</button>
              </div>
            </article>
          ))}
        </div>
      )}

      {links.length > 0 && (
        <div className="list" data-testid="review-links">
          <h2>{t.review.linksTitle}</h2>
          <p className="muted small">{t.review.linkCount(links.length)}</p>
          {links.map(l => (
            <article key={l.id} className={`row static review-item${l.type === "contradicts" ? " contra" : ""}`} data-testid="review-link">
              {checkbox("link:" + l.id, l.from_summary)}
              <span className="row-title">{l.from_summary}</span>
              <span className="link-kind">{t.links.out[l.type]}</span>
              <span className="row-title">{l.to_summary}</span>
              <span className="row-meta">{l.note ? `${l.note} · ` : ""}{t.review.by(l.created_by, t.ago(l.created_at))}</span>
              <div className="actions">
                <button className="btn primary small" disabled={busy === l.id} onClick={() => actLink(l, "approve")}>{t.review.approve}</button>
                <button className="btn danger small" disabled={busy === l.id} onClick={() => actLink(l, "reject")}>{t.review.reject}</button>
              </div>
            </article>
          ))}
        </div>
      )}
      <DreamsSection key={dreamReload} paused={me.settings.paused} onChange={onChange} dreams={proposals} onLoaded={setDreams}
        hidden={!!(app || kind) && !proposals.length} checkbox={checkbox} />

      <div className="card review-settings" data-testid="review-settings">
        <div className="card-top">
          <div>
            <h2>{t.review.settingTitle}</h2>
            <p className="muted">{on ? t.review.on : t.review.off}</p>
          </div>
          <button className={`btn ${on ? "" : "primary"}`} onClick={toggle} data-testid="review-toggle" aria-pressed={on}>
            {on ? t.review.turnOff : t.review.turnOn}
          </button>
        </div>
      </div>
    </section>
    {/* Outside the page, which can't be used while a decision waits for its answer. */}
    {reauth.prompt && <div className="review-confirm">{reauth.prompt}</div>}
  </>);
}

/** The memory picked: what it says, which app suggested it, and that it stays
 *  out of recall until approved. Its wording can change before approval. */
function Proposed({ m, takes, dup, updates, edit, busy, onEdit, onSaveEdit, onAct }: {
  m: Memory; takes: number; dup?: ReviewDuplicate["memory"]; updates?: ReviewDuplicate["memory"]; edit: Edit | null; busy: boolean;
  onEdit: (e: Edit | null) => void; onSaveEdit: (e: FormEvent) => void; onAct: (what: "approve" | "reject" | "replace") => void;
}) {
  const { t } = useT();
  const [typingCue, setTypingCue] = useState("");
  const cues = m.cues.filter(c => c.kind === "semantic" && !c.auto);
  return (
    <aside className="proposed" aria-labelledby="proposed-title">
      <div className="card review-item" data-testid="review-item">
        <div className="card-top">
          <span className="eyebrow">{t.review.proposed}</span>
          <span className="kind">{t.types[m.type]}</span>
        </div>
        {edit ? (
          <form className="stack" onSubmit={onSaveEdit} aria-label={t.review.edit}>
            <h3 className="proposed-title" id="proposed-title">{t.review.edit}</h3>
            <p className="hint">{t.review.editing}</p>
            <label>{t.editor.summary}<input required maxLength={500} value={edit.summary} readOnly={busy} onChange={e => onEdit({ ...edit, summary: e.target.value })} /></label>
            <label>{t.editor.cues}<CueEditor cues={edit.cues} onChange={c => onEdit({ ...edit, cues: c })} onPending={setTypingCue} saving={busy} /></label>
            <label>{t.editor.details}<textarea rows={4} value={edit.body} readOnly={busy} onChange={e => onEdit({ ...edit, body: e.target.value })} placeholder={t.editor.optional} /></label>
            <div className="actions">
              <button className="btn primary" type="submit" disabled={busy || !(edit.cues.length || typingCue.trim())}>{t.editor.save}</button>
              <button className="btn ghost" type="button" onClick={() => onEdit(null)}>{t.editor.cancel}</button>
            </div>
          </form>
        ) : (
          <>
            <h3 className="proposed-title" id="proposed-title">{m.summary}</h3>
            {m.body && <p className="review-body">{m.body}</p>}
            <span className="chips">{cues.map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}</span>
            <p className="suggested">
              <span className="muted">{t.review.suggestedBy}</span> <AppName actor={m.actor} />
              <span className="muted">{t.ago(m.created_at)}</span>
            </p>
            <p className="lock-note"><Icon name="lock" className="" /> {t.review.outOfRecall}</p>
            {/* What it will be once approved: folded into one they already approved, it takes that one's kind. */}
            {updates && updates.type === "procedural" ? <span className="hint" data-testid="review-rule-note">{t.review.ruleUpdateNote}</span>
              : updates && updates.type !== m.type ? <span className="hint" data-testid="review-kind-note">{t.review.keepsKind(t.types[updates.type])}</span>
              : m.type === "procedural" && <span className="hint" data-testid="review-rule-note">{t.review.ruleNote}</span>}
            {takes > 0 && (
              <span className="pill warn">{m.staged_reason === "MERGED" ? t.review.merges(takes) : t.review.replaces(takes)}</span>
            )}
            {dup && (
              <div className="review-dup" data-testid="review-duplicate">
                <p className="hint">{t.review.duplicateNote}</p>
                <span className="row-title">{dup.summary}</span>
                <span className="row-meta">{t.types[dup.type]} · {t.review.duplicateBy(dup.actor, t.ago(dup.created_at), Math.round(dup.salience * 100))}</span>
                {dup.body && <p className="review-body">{dup.body}</p>}
              </div>
            )}
            {updates?.body && m.body?.trim() && m.body !== updates.body && (
              <div className="review-dup" data-testid="review-update">
                <p className="hint">{t.review.updateNote}</p>
                <p className="review-body">{updates.body}</p>
              </div>
            )}
            <div className="actions">
              <button className="btn danger" disabled={busy} onClick={() => onAct("reject")}>{t.review.reject}</button>
              <span className="spacer" />
              <button className="btn" disabled={busy} onClick={() => onEdit({ id: m.id, summary: m.summary, body: m.body ?? "", cues: cues.map(c => c.cue_text), seen: seenOf(m) })}>{t.review.edit}</button>
              {dup
                ? <button className="btn primary" disabled={busy} onClick={() => onAct("replace")} data-testid="review-replace">{t.review.replace}</button>
                : <button className="btn primary" disabled={busy} onClick={() => onAct("approve")}>{t.review.approve}</button>}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
