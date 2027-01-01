import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { showing, useApi, type Me, type Project, type ProjectBoard, type ProjectChangeKind, type ProjectListing, type Step, type StepState } from "../api";
import { CueEditor, Empty, ErrorNote, Link, Loading, navigate, usePath } from "../ui";
import { Icon } from "../icons";
import { useT } from "../i18n";

/** Project whiteboards: where each piece of work stands, readable by any
 *  connected app. /projects lists them; /projects/<id> shows one board. */
export function ProjectsPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const path = usePath();
  const id = path.replace(/^\/projects\/?/, "").split("/")[0];
  return id ? <Board id={id} me={me} onChange={onChange} /> : <ProjectList me={me} onChange={onChange} />;
}

function stepState(s: Step): StepState { return s.done ? "done" : s.started_at ? "in_progress" : "todo"; }
/** What a tap on a step asks for: the state after the one it shows. */
const TAP: Record<StepState, ProjectChangeKind> = { todo: "step_in_progress", in_progress: "step_done", done: "reopen_step" };
const STATES = Object.keys(TAP) as StepState[];
const StepMark = ({ state }: { state: StepState }) => <Icon name={`step_${state}`} className={`step-mark ${state}`} />;

function done(p: Project) { return p.steps.filter(s => s.done).length; }

function ProjectList({ me, onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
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
      if (!showing(me.id)) return;   // made for its own account; whoever is here now stays where they are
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
            placeholder={t.projects.titlePlaceholder} disabled={paused} readOnly={busy} /></label>
        <label>{t.projects.goalLabel}
          <textarea rows={2} value={goal} maxLength={1000} required onChange={e => setGoal(e.target.value)}
            placeholder={t.projects.goalPlaceholder} disabled={paused} readOnly={busy} /></label>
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

/** An inline edit box for one line of text. Esc and Cancel close it, but
 *  ask first when something was typed, so an edit is never lost silently. */
function InlineEdit({ initial, label, max, disabled, testid, onSave, onDone, onDraft }: {
  initial: string; label: string; max: number; disabled: boolean; testid: string;
  /** Hears each change to the draft, so the board can keep it if the step goes away. */
  onDraft?: (text: string) => void;
  /** `original` is the text when Edit opened (or the newest one, once a save
   *  was refused): the server checks the draft against it. */
  onSave: (text: string, original: string) => Promise<boolean | "conflict">; onDone: () => void;
}) {
  const { t } = useT();
  const [text, setText] = useState(initial);
  // The text the draft is measured against stays as it was when Edit opened,
  // even when the board reloads for another change. A refused save adopts the
  // newest text, so a second Save knowingly replaces it.
  const [original, setOriginal] = useState(initial);
  const [opened] = useState(initial);
  const [adopt, setAdopt] = useState(false);
  useEffect(() => { if (adopt) { setOriginal(initial); setAdopt(false); } }, [adopt, initial]);
  const changed = text.trim() !== original.trim();
  function cancel() { if (!changed || confirm(t.projects.discardEdit)) onDone(); }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    if (!changed) { onDone(); return; }
    const done = await onSave(text, original);
    if (done === "conflict") setAdopt(true);
    else if (done) onDone();
  }
  function key(e: KeyboardEvent) {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
  }
  return (
    <form className="todo-form inline-edit" onSubmit={submit} onKeyDown={key} data-testid={testid}>
      <input value={text} maxLength={max} onChange={e => { setText(e.target.value); onDraft?.(e.target.value); }} aria-label={label} autoFocus disabled={disabled} />
      {initial.trim() !== opened.trim() && <p className="muted small" role="status" data-testid={`${testid}-newer`}>{t.projects.newerText(initial)}</p>}
      <button className="btn small primary" type="submit" disabled={disabled || !text.trim()}>{t.projects.save}</button>
      <button className="btn small" type="button" onClick={cancel}>{t.projects.cancel}</button>
    </form>
  );
}

/** A step: tap to take it from to do to in progress to done and back, or edit or delete it. */
function StepRow({ s, off, fixed, busy, editing, locked, onEdit, onChange, onDraft }: {
  s: Step; off: boolean;
  /** The board can't change at all, apart from a save under way (busy): that one
   *  doesn't disable the step, which would take the keyboard's place from it. */
  fixed: boolean; busy: boolean; editing: boolean; locked: boolean; onEdit: (on: boolean) => void; onDraft: (text: string) => void;
  onChange: (kind: ProjectChangeKind, text: string | null, n: number, expect?: string) => Promise<boolean | "conflict">;
}) {
  const { t } = useT();
  const state = stepState(s);
  if (editing) return (
    <li className={state}>
      <InlineEdit initial={s.text} label={t.projects.stepTextLabel} max={300} disabled={off} testid="step-edit"
        onSave={(text, original) => onChange("edit_step", text, s.n, original)} onDone={() => onEdit(false)} onDraft={onDraft} />
    </li>
  );
  return (
    <li className={state}>
      <div className="step-row">
        <button className="step-tap" type="button" disabled={fixed} aria-busy={busy} aria-label={t.projects.stepTap(s.text, state)}
          onClick={() => void onChange(TAP[state], null, s.n, state)}>
          <StepMark state={state} />
          <span>{s.text}</span>
        </button>
        <span className="step-actions">
          <button className="btn small" type="button" disabled={off || locked} aria-label={t.projects.editStep(s.text)}
            onClick={() => onEdit(true)}>{t.projects.edit}</button>
          <button className="btn small danger" type="button" disabled={off} aria-label={t.projects.deleteStep(s.text)}
            onClick={() => { if (confirm(t.projects.deleteStepConfirm(s.text))) void onChange("delete_step", null, s.n, s.text); }}>{t.projects.delete}</button>
        </span>
      </div>
      {s.done && s.done_by && <span className="muted small"> {t.projects.doneBy(s.done_by)}</span>}
      {state === "in_progress" && <span className="muted small"> {t.projects.startedBy(s.started_by ?? "", t.ago(s.started_at!))}</span>}
    </li>
  );
}

const LOG_SHOWN = 8;

/** The board's log, newest first: the latest few, all of it on request, or
 *  only the entries that match a search. */
function Activity({ board }: { board: ProjectBoard }) {
  const { t } = useT();
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const newest = useMemo(() => [...board.log].reverse().map(e => ({ e, line: t.projects.entry(e.kind, e.text, e.n) })), [board.log, t]);
  const q = query.trim().toLowerCase();
  const matches = q ? newest.filter(({ e, line }) => line.toLowerCase().includes(q) || e.actor.toLowerCase().includes(q)) : newest;
  const shown = q || all ? matches : matches.slice(0, LOG_SHOWN);
  return (
    <>
      <p className="muted small">{t.projects.logNewest}</p>
      <input type="search" className="log-search" value={query} onChange={e => setQuery(e.target.value)}
        aria-label={t.projects.logSearch} placeholder={t.projects.logSearch} data-testid="project-log-search" />
      {q && matches.length === 0 && <p className="muted small" data-testid="project-log-nomatch">{t.projects.logNoMatch}</p>}
      <ul className="project-log" data-testid="project-log">
        {shown.map(({ e, line }) => (
          <li key={e.id}>
            <span className="muted small">{e.actor} · {t.ago(e.created_at)}</span>{" "}
            <span>{line}</span>
          </li>
        ))}
      </ul>
      {!q && newest.length > LOG_SHOWN && (
        <button className="btn small" type="button" aria-expanded={all} data-testid="project-log-toggle"
          onClick={() => setAll(!all)}>{all ? t.projects.logShowFewer : t.projects.logShowAll(newest.length)}</button>
      )}
      {board.log_earlier > 0 && (all || q) && <p className="muted small">{t.projects.logEarlier(board.log_earlier)}</p>}
    </>
  );
}

/** One small inline form: a text box and a button that sends one board change. */
/** `long`: a box of a few lines, for text that can run to paragraphs. */
function ChangeForm({ label, button, max, disabled, long, onSend }: {
  label: string; button: string; max: number; disabled: boolean; long?: boolean; onSend: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    if (await onSend(text)) setText("");
  }
  return (
    <form className="todo-form" onSubmit={submit}>
      {long
        ? <textarea rows={2} value={text} maxLength={max} onChange={e => setText(e.target.value)} aria-label={label} placeholder={label} disabled={disabled} />
        : <input value={text} maxLength={max} onChange={e => setText(e.target.value)} aria-label={label} placeholder={label} disabled={disabled} />}
      <button className="btn small" type="submit" disabled={disabled || !text.trim()}>{button}</button>
    </form>
  );
}

function Board({ id, me, onChange }: { id: string; me: Me; onChange: () => void }) {
  const api = useApi();
  const { t } = useT();
  const [board, setBoard] = useState<ProjectBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState("");
  const [cues, setCues] = useState<string[]>([]);
  const [typingCue, setTypingCue] = useState("");
  const [editingStep, setEditingStep] = useState<number | null>(null);
  // What the open step editor holds, kept here so it survives the step being
  // deleted somewhere else while it is open.
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const [renaming, setRenaming] = useState(false);
  // A refused change whose board refresh failed: the error stays, with a
  // Retry that only refreshes the board and never sends the change again.
  const [stale, setStale] = useState(false);
  // The step a screen reader hears about after a tap, as the board on the
  // screen shows it: that can be newer than what the tap asked for.
  const [said, setSaid] = useState<Step | null>(null);
  const tapped = useRef<number | null>(null);
  const paused = me.settings.paused;

  // Each board read is numbered, and only the newest one may change what's
  // shown: a slow Try again can't put back an older board or error over a
  // newer refresh.
  const reads = useRef(0);
  /** Refreshes the board; answers it, null when the refresh failed, or
   *  undefined when a newer read started meanwhile and owns the screen. */
  const load = useCallback(async (): Promise<ProjectBoard | null | undefined> => {
    const mine = ++reads.current;
    try {
      const b = await api<ProjectBoard>(`/projects/${id}`);
      if (mine !== reads.current) return undefined;
      setSaid(b.project.steps.find(s => s.n === tapped.current) ?? null);
      tapped.current = null;
      setBoard(b); setError(null); setStale(false); return b;
    } catch (e: any) {
      if (mine !== reads.current) return undefined;
      setError(e.message); return null;
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  // A step's edit or delete carries the text the owner saw, and a tap the state
  // it showed, so the server can refuse it when another tab or app changed
  // that since.
  async function change(kind: ProjectChangeKind, text: string | null, n: number | null = null, expect?: string): Promise<boolean | "conflict"> {
    if (busy) return false;
    setBusy(true);
    try {
      await api(`/projects/${id}/update`, { body: expect === undefined ? { kind, text, n } : { kind, text, n, expect } });
      const tap = STATES.some(s => TAP[s] === kind);
      if (tap) tapped.current = n;
      setError(null);
      // Saved, but the board on the screen is still the one from before.
      if (await load() === null && tap) { setSaid(null); setError(t.projects.stepSavedUnseen); setStale(true); }
      if (kind === "rename") onChange(); return true;
    } catch (err: any) {
      // A refused step edit, delete or tap: refresh the board first, then say what changed.
      if (expect !== undefined && (err?.status === 409 || err?.status === 404)) {
        const fresh = await load();
        if (fresh === undefined) return false; // a newer read shows the board
        if (!fresh) { setError(t.projects.refreshFailed); setStale(true); return false; }
        const fp = fresh.project;
        const there = fp.status === "active" && fp.steps.some(st => st.n === n);
        // The step was deleted, or the project closed, somewhere else: the
        // board keeps the draft and explains, so no other message is shown.
        if (kind === "edit_step" && !there) { setError(null); return false; }
        if (kind === "edit_step" && err.status === 409) { setError(t.projects.stepChanged); return "conflict"; }
        if (kind === "delete_step" && err.status === 409 && there) { setError(t.projects.deleteChanged); return false; }
        // Only when the board shows it: a busy board is refused with a reason of its own.
        if (STATES.some(s => TAP[s] === kind) && err.status === 409 && there && fp.steps.some(s => s.n === n && stepState(s) !== expect)) { setError(t.projects.stepMoved); return false; }
      }
      setError(err.message);
      return false;
    }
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
  // The step being edited was deleted, or the project closed, somewhere else:
  // its draft stays on screen until it's copied or discarded.
  const lost = editingStep !== null && (p.status !== "active" || !p.steps.some(st => st.n === editingStep));
  const off = paused || busy;
  const recovery = lost && (
    <div className="stack" role="alert" data-testid="step-lost">
      <p className="error">{p.status === "active" ? t.projects.stepGone : t.projects.projectGone}</p>
      <textarea readOnly rows={2} value={draft} aria-label={t.projects.stepGoneDraft} data-testid="step-lost-draft"
        onFocus={e => e.currentTarget.select()} />
      <div className="actions">
        <button className="btn small" type="button" data-testid="step-lost-copy" onClick={() => {
          const box = document.querySelector<HTMLTextAreaElement>('[data-testid="step-lost-draft"]');
          box?.focus(); box?.select();
          void navigator.clipboard?.writeText(draft).then(() => setCopied(true), () => setCopied(false));
        }}>{copied ? t.projects.copied : t.projects.copyDraft}</button>
        <button className="btn small danger" type="button" data-testid="step-lost-discard"
          onClick={() => { setEditingStep(null); setDraft(""); setCopied(false); }}>{t.projects.discardDraft}</button>
      </div>
    </div>
  );

  return (
    <section data-testid="project-board">
      {back}
      <header className="page-head"><div>
        {renaming && p.status === "active" ? (
          <InlineEdit initial={p.title} label={t.projects.renameLabel} max={120} disabled={off} testid="project-rename"
            onSave={text => change("rename", text)} onDone={() => setRenaming(false)} />
        ) : (
          <div className="title-row">
            <h1>{p.title}</h1>
            {p.status === "active" && (
              <button className="btn small" type="button" disabled={off} data-testid="project-rename-open"
                onClick={() => setRenaming(true)}>{t.projects.rename}</button>
            )}
          </div>
        )}
        <p className="muted small">{t.projects.openedBy(p.opened_by, t.ago(p.created_at))}</p>
      </div></header>

      {paused && <p className="pill warn">{t.projects.paused}</p>}
      <ErrorNote error={error} onRetry={stale ? () => { setError(null); void load(); } : undefined} />

      {p.status === "staged" && <p className="pill warn">{t.projects.waitingReview}</p>}

      {p.status === "closed" ? (
        <div className="card stack" data-testid="project-closed-board">
          <p>{t.projects.closedBoard}</p>
          <p className="muted small">{t.projects.closedBy(p.closed_by ?? "", t.ago(p.closed_at))}</p>
          {p.outcome_memory_id && <p className="muted small">{t.projects.savedAsMemory}</p>}
          {recovery}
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
                onSend={async text => (await change("next_step", text)) === true} />
            </div>

            <div className="card stack">
              <h2>{t.projects.steps}</h2>
              {p.steps.length === 0 && <p className="muted">{t.projects.noSteps}</p>}
              {p.steps.length > 0 && (
                <div className="step-legend muted small">
                  <ul aria-label={t.projects.stepLegend} data-testid="step-legend">
                    {STATES.map(state => <li key={state}><StepMark state={state} /> {t.projects.stepStates[state]}</li>)}
                  </ul>
                  <span>{t.projects.stepHint}</span>
                </div>
              )}
              <span className="sr-only" role="status" data-testid="step-said">{said && t.projects.stepNow(said.text, stepState(said))}</span>
              <ol className="project-steps" data-testid="project-steps">
                {p.steps.map(s => (
                  <StepRow key={s.n} s={s} off={off || p.status !== "active"} fixed={paused || p.status !== "active"} busy={busy} editing={editingStep === s.n}
                    locked={editingStep !== null} onDraft={setDraft}
                    onEdit={on => { setEditingStep(on ? s.n : null); setDraft(on ? s.text : ""); setCopied(false); }} onChange={change} />
                ))}
              </ol>
              {recovery}
              <ChangeForm label={t.projects.stepLabel} button={t.projects.addStep} max={300} disabled={off || p.status !== "active"}
                onSend={async text => (await change("add_step", text)) === true} />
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
                onSend={async text => (await change("add_blocker", text)) === true} />
            </div>

            <div className="card stack">
              <h2>{t.projects.decisions}</h2>
              {p.decisions.length === 0 && <p className="muted">{t.projects.noDecisions}</p>}
              {p.decisions.length > 0 && (
                <ul className="project-list" data-testid="project-decisions">
                  {p.decisions.map((d, i) => <li key={i}><span>{d.text}</span> <span className="muted small">{d.by}</span></li>)}
                </ul>
              )}
              <ChangeForm label={t.projects.decisionLabel} button={t.projects.addDecision} max={4000} long disabled={off || p.status !== "active"}
                onSend={async text => (await change("decision", text)) === true} />
            </div>
          </div>

          <div className="card stack">
            <h2>{t.projects.log}</h2>
            <ChangeForm label={t.projects.noteLabel} button={t.projects.addNote} max={4000} long disabled={off || p.status !== "active"}
              onSend={async text => (await change("note", text)) === true} />
            <Activity board={board} />
          </div>

          {(p.status === "active" || p.status === "closing") && (
            <form className="card stack" onSubmit={close} aria-label={t.projects.closeTitle}>
              <h2>{t.projects.closeTitle}</h2>
              <p className="muted small">{t.projects.closeLead}</p>
              <label>{t.projects.outcomeLabel}
                <textarea rows={3} value={outcome} maxLength={2000} required onChange={e => setOutcome(e.target.value)}
                  placeholder={t.projects.outcomePlaceholder} disabled={off} /></label>
              <label>{t.projects.cuesLabel}<CueEditor cues={cues} onChange={setCues} onPending={setTypingCue} saving={busy} /></label>
              <div className="actions">
                <button className="btn danger" type="submit" disabled={off || !outcome.trim() || !(cues.length || typingCue.trim())}>{t.projects.close}</button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
