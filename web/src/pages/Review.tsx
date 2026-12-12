import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type LogEntry, type Me, type Memory, type Project, type ReviewDuplicate, type StagedLink, type Todo } from "../api";
import { CueEditor, Empty, ErrorNote, Loading } from "../ui";
import { useT } from "../i18n";
import { DreamsSection } from "./Dreams";

type Edit = { id: string; summary: string; body: string; cues: string[] };

/** Staged review: what AI apps saved while review is on waits here, and wakes
 *  only once the owner approves it. */
export function ReviewPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const { t } = useT();
  const [items, setItems] = useState<Memory[]>([]);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [changes, setChanges] = useState<(LogEntry & { project_title: string })[]>([]);
  const [links, setLinks] = useState<StagedLink[]>([]);
  const [dups, setDups] = useState<Map<string, ReviewDuplicate["memory"]>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const on = me.settings.review_writes;

  const load = useCallback(async () => {
    try {
      const [r, td, pj, ln, dp] = await Promise.all([
        api<{ memories: Memory[] }>("/memories?status=staged&limit=200"),
        api<{ todos: Todo[] }>("/todos/staged"),
        api<{ projects: Project[]; changes: (LogEntry & { project_title: string })[] }>("/projects/staged"),
        api<{ links: StagedLink[] }>("/links/staged"),
        api<{ duplicates: ReviewDuplicate[] }>("/memories/review-duplicates"),
      ]);
      setDups(new Map(dp.duplicates.map(d => [d.staged_id, d.memory])));
      setItems(r.memories); setTodos(td.todos); setProjects(pj.projects); setChanges(pj.changes); setLinks(ln.links); setError(null);
    } catch (e: any) { setError(e.message); }
    finally { setLoading(false); }
  }, []);
  // Opening Review also refreshes the waiting count in the menu, so the badge
  // matches what is listed here.
  useEffect(() => { void load(); onChange(); }, [load, onChange]);

  async function toggle() {
    try { await api("/settings", { method: "PATCH", body: { review_writes: !on } }); onChange(); }
    catch (e: any) { setError(e.message); }
  }
  async function act(m: Memory, what: "approve" | "reject" | "replace") {
    if (what === "reject" && !confirm(t.review.rejectConfirm)) return;
    setBusy(m.id);
    try {
      if (what === "replace") await api(`/memories/${m.id}/approve`, { body: { replace: true } });
      else await api(`/memories/${m.id}/${what}`, { method: "POST" });
      setNotice(what === "approve" ? t.review.approved(m.summary) : what === "replace" ? t.review.replaced(m.summary) : t.review.rejected(m.summary));
      setError(null); await load(); onChange();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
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
      await api(`/projects/changes/${c.id}/${what}`, { method: "POST" });
      setNotice(what === "approve" ? t.review.changeApproved(what2) : t.review.changeRejected(what2));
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

      <DreamsSection paused={me.settings.paused} onChange={onChange} />

      {loading && <Loading />}
      {!loading && items.length === 0 && todos.length === 0 && projects.length === 0 && changes.length === 0 && links.length === 0 && <Empty title={t.review.emptyTitle}>{on ? t.review.emptyOn : t.review.emptyOff}</Empty>}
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
              {m.type === "procedural" && <span className="hint" data-testid="review-rule-note">{t.review.ruleNote}</span>}
              <span className="chips">{m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}</span>
              {m.staged_supersedes.length > 0 && (
                <span className="pill warn">{m.staged_reason === "MERGED" ? t.review.merges(m.staged_supersedes.length) : t.review.replaces(m.staged_supersedes.length)}</span>
              )}
              {dups.get(m.id) && (() => { const d = dups.get(m.id)!; return (
                <div className="review-dup" data-testid="review-duplicate">
                  <p className="hint">{t.review.duplicateNote}</p>
                  <span className="row-title">{d.summary}</span>
                  <span className="row-meta">{t.types[d.type]} · {t.review.duplicateBy(d.actor, t.ago(d.created_at), Math.round(d.salience * 100))}</span>
                  {d.body && <p className="review-body">{d.body}</p>}
                </div>
              ); })()}
              <div className="actions">
                {dups.get(m.id)
                  ? <button className="btn primary small" disabled={busy === m.id} onClick={() => act(m, "replace")} data-testid="review-replace">{t.review.replace}</button>
                  : <button className="btn primary small" disabled={busy === m.id} onClick={() => act(m, "approve")}>{t.review.approve}</button>}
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

      {todos.length > 0 && (
        <div className="list" data-testid="review-todos">
          <h2>{t.review.todosTitle}</h2>
          <p className="muted small">{t.review.todoCount(todos.length)}</p>
          {todos.map(todo => (
            <article key={todo.id} className="row static review-item" data-testid="review-todo">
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
    </section>
  );
}
