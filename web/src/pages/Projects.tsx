import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type Me, type Project, type ProjectBoard, type ProjectChangeKind, type ProjectListing } from "../api";
import { CueEditor, Empty, ErrorNote, Link, Loading, navigate, usePath } from "../ui";
import { useT } from "../i18n";

/** Project whiteboards: where each piece of work stands, readable by any
 *  connected app. /projects lists them; /projects/<id> shows one board. */
export function ProjectsPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const path = usePath();
  const id = path.replace(/^\/projects\/?/, "").split("/")[0];
  return id ? <Board id={id} me={me} onChange={onChange} /> : <ProjectList me={me} onChange={onChange} />;
}

function done(p: Project) { return p.steps.filter(s => s.done).length; }

function ProjectList({ me, onChange }: { me: Me; onChange: () => void }) {
  const { t } = useT();
  const [list, setList] = useState<ProjectListing | null>(null);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const paused = me.settings.paused;

  const load = useCallback(async () => {
    try { setList(await api<ProjectListing>("/projects")); setError(null); }
    catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function open(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const p = await api<Project>("/projects", { body: { title, goal } });
      setTitle(""); setGoal(""); setError(null);
      onChange(); navigate(`/projects/${p.id}`);
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  }

  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.projects.title}</h1>
        <p className="muted">{t.projects.lead}</p>
      </div></header>

      {paused && <p className="pill warn">{t.projects.paused}</p>}

      <form className="card stack project-open" onSubmit={open} aria-label={t.projects.openTitle}>
        <h2>{t.projects.openTitle}</h2>
        <label>{t.projects.titleLabel}
          <input value={title} maxLength={120} required onChange={e => setTitle(e.target.value)}
            placeholder={t.projects.titlePlaceholder} disabled={paused} /></label>
        <label>{t.projects.goalLabel}
          <textarea rows={2} value={goal} maxLength={1000} required onChange={e => setGoal(e.target.value)}
            placeholder={t.projects.goalPlaceholder} disabled={paused} /></label>
        <div className="actions">
          <button className="btn primary" type="submit" disabled={paused || busy || !title.trim() || !goal.trim()}>{t.projects.open}</button>
        </div>
      </form>

      <ErrorNote error={error} onRetry={!list ? () => { setError(null); void load(); } : undefined} />
      {!list && !error && <Loading />}

      {list && list.staged > 0 && <p className="muted small" data-testid="project-staged-note">{t.projects.staged(list.staged)}</p>}

      {list && list.active.length === 0 && <Empty title={t.projects.emptyTitle}>{t.projects.empty}</Empty>}
      {list && list.active.length > 0 && (
        <div className="list" data-testid="project-active">
          <p className="muted small">{t.projects.activeCount(list.active_total)}</p>
          {list.active.map(p => (
            <Link key={p.id} to={`/projects/${p.id}`} className="row project-item">
              <span className="row-title">{p.title}</span>
              <span className="row-meta">{p.next_step ? t.projects.next(p.next_step) : t.projects.noNext}</span>
              <span className="row-meta">
                {p.steps.length > 0 && <>{t.projects.progress(done(p), p.steps.length)}</>}
                {p.blockers.length > 0 && <> <span className="pill warn">{t.projects.blockerCount(p.blockers.length)}</span></>}
              </span>
            </Link>
          ))}
          {list.active_more && <p className="muted small">{t.projects.more(list.active_total - list.active.length)}</p>}
        </div>
      )}

      {list && list.closed.length > 0 && (
        <>
          <h2>{t.projects.closedTitle}</h2>
          <div className="list compact" data-testid="project-closed">
            {list.closed.map(p => (
              <article key={p.id} className="row static project-closed">
                <span className="row-title">{p.title}</span>
                <span className="row-meta">
                  {t.projects.closedBy(p.closed_by ?? "", t.ago(p.closed_at))}
                  {p.outcome_memory_id && <> · {t.projects.savedAsMemory}</>}
                </span>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

/** One small inline form: a text box and a button that sends one board change. */
function ChangeForm({ label, button, max, disabled, onSend }: {
  label: string; button: string; max: number; disabled: boolean; onSend: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    if (await onSend(text)) setText("");
  }
  return (
    <form className="todo-form" onSubmit={submit}>
      <input value={text} maxLength={max} onChange={e => setText(e.target.value)} aria-label={label} placeholder={label} disabled={disabled} />
      <button className="btn small" type="submit" disabled={disabled || !text.trim()}>{button}</button>
    </form>
  );
}

function Board({ id, me, onChange }: { id: string; me: Me; onChange: () => void }) {
  const { t } = useT();
  const [board, setBoard] = useState<ProjectBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState("");
  const [cues, setCues] = useState<string[]>([]);
  const paused = me.settings.paused;

  const load = useCallback(async () => {
    try { setBoard(await api<ProjectBoard>(`/projects/${id}`)); setError(null); }
    catch (e: any) { setError(e.message); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  async function change(kind: ProjectChangeKind, text: string | null, n: number | null = null): Promise<boolean> {
    setBusy(true);
    try {
      await api(`/projects/${id}/update`, { body: { kind, text, n } });
      setError(null); await load(); return true;
    } catch (err: any) { setError(err.message); return false; }
    finally { setBusy(false); }
  }
  async function close(e: FormEvent) {
    e.preventDefault();
    if (!outcome.trim() || !cues.length || !confirm(t.projects.closeConfirm)) return;
    setBusy(true);
    try {
      await api(`/projects/${id}/close`, { body: { outcome, cues } });
      setOutcome(""); setCues([]); setError(null);
      await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  }

  const back = <p className="muted small"><Link to="/projects">← {t.projects.back}</Link></p>;
  if (!board) return <section>{back}<ErrorNote error={error} onRetry={() => { setError(null); void load(); }} />{!error && <Loading />}</section>;
  const p = board.project;
  const off = paused || busy;

  return (
    <section data-testid="project-board">
      {back}
      <header className="page-head"><div>
        <h1>{p.title}</h1>
        <p className="muted small">{t.projects.openedBy(p.opened_by, t.ago(p.created_at))}</p>
      </div></header>

      {paused && <p className="pill warn">{t.projects.paused}</p>}
      <ErrorNote error={error} />

      {p.status === "staged" && <p className="pill warn">{t.projects.waitingReview}</p>}

      {p.status === "closed" ? (
        <div className="card stack" data-testid="project-closed-board">
          <p>{t.projects.closedBoard}</p>
          <p className="muted small">{t.projects.closedBy(p.closed_by ?? "", t.ago(p.closed_at))}</p>
          {p.outcome_memory_id && <p className="muted small">{t.projects.savedAsMemory}</p>}
        </div>
      ) : (
        <>
          {board.pending > 0 && <p className="muted small" data-testid="project-pending">{t.projects.pending(board.pending)}</p>}

          <div className="grid2 project-board">
            <div className="card stack">
              <h2>{t.projects.goal}</h2>
              <p>{p.goal ?? "—"}</p>
              <h2>{t.projects.nextStep}</h2>
              <p className="project-next" data-testid="project-next">{p.next_step ?? t.projects.noNext}</p>
              <ChangeForm label={t.projects.nextLabel} button={t.projects.setNext} max={300} disabled={off || p.status !== "active"}
                onSend={text => change("next_step", text)} />
            </div>

            <div className="card stack">
              <h2>{t.projects.steps}</h2>
              {p.steps.length === 0 && <p className="muted">{t.projects.noSteps}</p>}
              <ol className="project-steps" data-testid="project-steps">
                {p.steps.map(s => (
                  <li key={s.n} className={s.done ? "done" : ""}>
                    <label>
                      <input type="checkbox" checked={s.done} disabled={off || s.done || p.status !== "active"}
                        aria-label={t.projects.markDone(s.text)} onChange={() => void change("step_done", null, s.n)} />
                      <span>{s.text}</span>
                    </label>
                    {s.done && s.done_by && <span className="muted small"> {t.projects.doneBy(s.done_by)}</span>}
                  </li>
                ))}
              </ol>
              <ChangeForm label={t.projects.stepLabel} button={t.projects.addStep} max={300} disabled={off || p.status !== "active"}
                onSend={text => change("add_step", text)} />
            </div>

            <div className="card stack">
              <h2>{t.projects.blockers}</h2>
              {p.blockers.length === 0 && <p className="muted">{t.projects.noBlockers}</p>}
              {p.blockers.length > 0 && (
                <ul className="project-list" data-testid="project-blockers">
                  {p.blockers.map(b => (
                    <li key={b.n}>
                      <span>{b.text}</span>
                      <button className="btn small" disabled={off || p.status !== "active"} aria-label={t.projects.clearOne(b.text)}
                        onClick={() => void change("clear_blocker", null, b.n)}>{t.projects.clear}</button>
                    </li>
                  ))}
                </ul>
              )}
              <ChangeForm label={t.projects.blockerLabel} button={t.projects.addBlocker} max={300} disabled={off || p.status !== "active"}
                onSend={text => change("add_blocker", text)} />
            </div>

            <div className="card stack">
              <h2>{t.projects.decisions}</h2>
              {p.decisions.length === 0 && <p className="muted">{t.projects.noDecisions}</p>}
              {p.decisions.length > 0 && (
                <ul className="project-list" data-testid="project-decisions">
                  {p.decisions.map((d, i) => <li key={i}><span>{d.text}</span> <span className="muted small">{d.by}</span></li>)}
                </ul>
              )}
              <ChangeForm label={t.projects.decisionLabel} button={t.projects.addDecision} max={500} disabled={off || p.status !== "active"}
                onSend={text => change("decision", text)} />
            </div>
          </div>

          <div className="card stack">
            <h2>{t.projects.log}</h2>
            <ChangeForm label={t.projects.noteLabel} button={t.projects.addNote} max={1000} disabled={off || p.status !== "active"}
              onSend={text => change("note", text)} />
            {board.log_earlier > 0 && <p className="muted small">{t.projects.logEarlier(board.log_earlier)}</p>}
            <ul className="project-log" data-testid="project-log">
              {board.log.map(e => (
                <li key={e.id}>
                  <span className="muted small">{e.actor} · {t.ago(e.created_at)}</span>{" "}
                  <span>{t.projects.entry(e.kind, e.text, e.n)}</span>
                </li>
              ))}
            </ul>
          </div>

          {(p.status === "active" || p.status === "closing") && (
            <form className="card stack" onSubmit={close} aria-label={t.projects.closeTitle}>
              <h2>{t.projects.closeTitle}</h2>
              <p className="muted small">{t.projects.closeLead}</p>
              <label>{t.projects.outcomeLabel}
                <textarea rows={3} value={outcome} maxLength={2000} required onChange={e => setOutcome(e.target.value)}
                  placeholder={t.projects.outcomePlaceholder} disabled={off} /></label>
              <label>{t.projects.cuesLabel}<CueEditor cues={cues} onChange={setCues} /></label>
              <div className="actions">
                <button className="btn danger" type="submit" disabled={off || !outcome.trim() || !cues.length}>{t.projects.close}</button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
