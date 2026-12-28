import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useCardDrag } from "./useCardDrag";
import { useApi, type Me, type Todo, type TodoListing } from "../api";
import { Empty, ErrorNote, Loading } from "../ui";
import { useT, type Lang } from "../i18n";

/** Today in this browser's time zone, as YYYY-MM-DD, to compare with due days. */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A due day as words, without shifting it across time zones. */
export function dueLabel(due: string, lang: Lang): string {
  const [y, m, d] = due.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(lang, { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
}

/** True when the edit form holds something not yet saved. */
function changed(e: { text: string; due: string; was: { text: string; due: string } }) {
  return e.text.trim() !== e.was.text || e.due !== e.was.due;
}

/** The shared to-do list: what any connected app added, open until done. */
export function TodosPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
  const { t, lang } = useT();
  const [list, setList] = useState<TodoListing | null>(null);
  const [text, setText] = useState("");
  const [due, setDue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [byDate, setByDate] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // The one to-do being edited, with what was typed so far.
  const [editing, setEditing] = useState<{ id: string; text: string; due: string; was: { text: string; due: string } } | null>(null);
  const draft = useRef(editing);
  draft.current = editing;
  // What the last Done, Undo or Delete did, with Undo after a Done.
  const [note, setNote] = useState<{ text: string; undo?: Todo } | null>(null);
  const paused = me.settings.paused;

  const load = useCallback(async () => {
    try { setList(await api<TodoListing>("/todos")); setError(null); }
    catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // Set before anything waits, so a second submit in the same moment (a
  // double tap, Enter pressed twice) is turned away even before React has
  // shown the form as busy. Cleared once the save and its reload are done.
  const submitting = useRef(false);
  async function add(e: FormEvent) {
    e.preventDefault();
    if (submitting.current || busy || paused || !text.trim()) return;
    submitting.current = true;
    setBusy("add");
    try {
      await api("/todos", { body: { text, due: due || null } });
      setText(""); setDue(""); setError(null);
      await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); submitting.current = false; }
  }
  async function complete(todo: Todo) {
    if (busy || paused) return;
    setBusy(todo.id);
    try {
      await api(`/todos/${todo.id}/complete`, { method: "POST" });
      setError(null);
      if (editing?.id === todo.id) setEditing(null);
      setNote({ text: t.todos.completedNote(todo.text), undo: todo });
      await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
  }
  /** Back on the open list: Undo right after Done, or Reopen on a completed one. */
  async function reopen(todo: Todo) {
    if (busy || paused) return;
    setBusy(todo.id);
    try {
      await api(`/todos/${todo.id}/reopen`, { method: "POST" });
      setError(null); setNote({ text: t.todos.undone(todo.text) });
      await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
  }
  async function remove(todo: Todo) {
    if (busy || paused || !confirm(t.todos.deleteConfirm(todo.text))) return;
    setBusy(todo.id);
    try {
      await api(`/todos/${todo.id}`, { method: "DELETE" });
      setError(null); setNote({ text: t.todos.deleted(todo.text) });
      if (editing?.id === todo.id) setEditing(null);
      await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
  }
  function startEdit(todo: Todo) {
    if (editing && editing.id !== todo.id && changed(editing) && !confirm(t.todos.discardEdit)) return;
    const was = { text: todo.text, due: todo.due_on ?? "" };
    setEditing({ id: todo.id, ...was, was }); setExpanded(null);
    requestAnimationFrame(() => document.getElementById(`edit-text-${todo.id}`)?.focus());
  }
  function stopEdit(ask: boolean) {
    if (ask && editing && changed(editing) && !confirm(t.todos.discardEdit)) return;
    const id = editing?.id;
    setEditing(null);
    if (id) requestAnimationFrame(() => document.getElementById(`edit-${id}`)?.focus());
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!editing || submitting.current || busy || paused || !editing.text.trim()) return;
    const sent = editing, { id } = sent;
    // Only what changed goes, with what the editor saw in that field, so a
    // save never puts back a field another tab changed, and a clash in the
    // same field is refused instead of overwritten.
    const body: { text?: string; due?: string | null; was: { text?: string; due?: string | null } } = { was: {} };
    if (sent.text.trim() !== sent.was.text) { body.text = sent.text; body.was.text = sent.was.text; }
    if (sent.due !== sent.was.due) { body.due = sent.due || null; body.was.due = sent.was.due || null; }
    if (body.text === undefined && body.due === undefined) { stopEdit(false); return; }
    submitting.current = true;
    setBusy(id);
    try {
      await api(`/todos/${id}`, { method: "PATCH", body });
      setError(null); setNote({ text: t.todos.saved(sent.text.trim()) });
      // The fields are read-only while saving; if anything still changed
      // meanwhile, keep the editor open with it rather than drop it.
      const latest = draft.current;
      const saved = { text: sent.text.trim(), due: sent.due };
      if (latest && latest.id === id && (latest.text !== sent.text || latest.due !== sent.due)) setEditing({ ...latest, was: saved });
      else {
        setEditing(null);
        requestAnimationFrame(() => document.getElementById(`edit-${id}`)?.focus());
      }
      await load(); onChange();
    } catch (err: any) {
      if (err?.status !== 409) { setError(err.message); return; }
      // Changed somewhere else: show the newest list, keep what was typed, and
      // let a second Save knowingly replace the other change.
      const fresh = await api<TodoListing>("/todos").catch(() => null);
      const now = fresh && [...fresh.open, ...fresh.done].find(x => x.id === id);
      if (fresh) setList(fresh);
      // Fields this edit didn't touch take the newer value too, so a second
      // Save sends only what was typed and never puts back an old value.
      const newest = now && { text: now.text, due: now.due_on ?? "" };
      if (newest) setEditing(e => e && e.id === id ? {
        ...e, was: newest,
        text: sent.text.trim() !== sent.was.text ? e.text : newest.text,
        due: sent.due !== sent.was.due ? e.due : newest.due,
      } : e);
      else if (fresh) setEditing(null);
      setError(now || !fresh ? t.todos.changedElsewhere : t.todos.goneElsewhere);
    }
    finally { setBusy(null); submitting.current = false; }
  }

  const now = today();
  const canMove = !paused && !byDate && !!list && list.open.length > 1;
  const cards = new Map(list?.open.map(todo => [todo.id, todo]));
  const order = list?.display_order ?? [];
  const visible = byDate || !order.length ? list?.open ?? [] : order.map(id => cards.get(id)!);
  const earliest = list?.open[0];

  function deadline(day: string) {
    const late = day < now;
    const label = dueLabel(day, lang);
    return <time dateTime={day} className={late ? "pill warn" : "pill"}>
      {late ? t.todos.overdue(label) : t.todos.due(label)}
    </time>;
  }

  async function move(from: number, to: number) {
    if (!list || !canMove || busy || from === to || to < 0 || to >= order.length) return;
    const ids = [...order];
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    setBusy("order"); setError(null); setExpanded(null);
    setList({ ...list, display_order: ids });
    setAnnouncement(t.todos.saving);
    requestAnimationFrame(() => {
      const button = document.getElementById(`move-${id}`);
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
    });
    try {
      await api("/todos/order", { method: "PUT", body: { ids } });
      setAnnouncement(t.todos.moved(cards.get(id)!.text, to + 1));
    } catch {
      setList(list);
      setAnnouncement("");
      await load();
      setError(t.todos.saveFailed);
    } finally { setBusy(null); }
  }
  const drag = useCardDrag(order, canMove && !busy, move);
  function editor(todo: Todo) {
    const d = editing!;
    const saving = busy === todo.id;
    return <form className="todo-edit" onSubmit={save} aria-label={t.todos.editOne(todo.text)} data-testid="todo-edit" aria-busy={saving}
      onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (!saving) stopEdit(true); } }}>
      <label className="todo-field">{t.todos.editText}
        <input id={`edit-text-${todo.id}`} value={d.text} maxLength={500} required readOnly={saving}
          onChange={e => setEditing({ ...d, text: e.target.value })} /></label>
      <label className="todo-field">{t.todos.dueLabel}
        <span className="todo-due-row">
          <input type="date" value={d.due} readOnly={saving} onChange={e => setEditing({ ...d, due: e.target.value })} />
          {d.due && <button type="button" className="btn ghost small" disabled={saving} onClick={() => setEditing({ ...d, due: "" })}>{t.todos.clearDue}</button>}
        </span></label>
      <div className="actions">
        <button className="btn primary small" type="submit" disabled={paused || !!busy || !d.text.trim()}>{saving ? t.todos.savingEdit : t.todos.save}</button>
        <button className="btn ghost small" type="button" disabled={saving} onClick={() => stopEdit(true)}>{t.todos.cancel}</button>
      </div>
    </form>;
  }
  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.todos.title}</h1>
        <p className="muted">{t.todos.lead}</p>
      </div></header>

      {paused && <p className="pill warn">{t.todos.paused}</p>}

      <form className="card todo-form" onSubmit={add} aria-label={t.todos.add}>
        <label className="todo-field todo-text">{t.todos.textLabel}
          <input value={text} maxLength={500} required onChange={e => setText(e.target.value)}
            placeholder={t.todos.placeholder} disabled={paused} data-testid="todo-new-text" /></label>
        <label className="todo-field todo-due">{t.todos.dueLabel}
          <input type="date" value={due} onChange={e => setDue(e.target.value)} disabled={paused} data-testid="todo-new-due" /></label>
        <button className="btn primary" type="submit" disabled={paused || !!busy || !text.trim()}>{t.todos.add}</button>
      </form>

      <ErrorNote error={error} onRetry={!list ? () => { setError(null); void load(); } : undefined} />
      {note && <div className="notice todo-note" role="status" data-testid="todo-note">
        <span>{note.text}</span>
        {note.undo && <button type="button" className="btn small" disabled={paused || !!busy}
          onClick={() => { const u = note.undo!; void reopen(u); }} data-testid="todo-undo">{t.todos.undo}</button>}
        <button type="button" className="btn ghost small" onClick={() => setNote(null)} aria-label={t.todos.dismiss}>×</button>
      </div>}
      {!list && !error && <Loading />}

      {list && list.staged > 0 && <p className="muted small" data-testid="todo-staged-note">{t.todos.staged(list.staged)}</p>}

      {list && list.open.length === 0 && <Empty title={t.todos.emptyTitle}>{t.todos.empty}</Empty>}
      {list && list.open.length > 0 && (
        <div className="list" data-testid="todo-open">
          <div className="todo-heading">
            <h2>{t.todos.openCount(list.open_total)}</h2>
            <div className="seg small">
              {[false, true].map(date => <button key={String(date)} aria-pressed={byDate === date}
                className={byDate === date ? "active" : ""} onClick={() => { setByDate(date); setExpanded(null); }}>
                {date ? t.todos.byDate : t.todos.priority}
              </button>)}
            </div>
          </div>
          <span className="sr-only" role="status">{announcement}</span>
          {earliest?.due_on && earliest !== visible[0] && (
            <div className="todo-deadline small">
              {deadline(earliest.due_on)}
              <span>{earliest.text}</span>
            </div>
          )}
          {canMove && <p className="muted small" id="todo-hint">{t.todos.hint}</p>}
          <div className="todo-stack">
            {visible.map((todo, index) => {
              const open = expanded === todo.id && canMove;
              return (
                <article key={todo.id} className="todo-item" data-testid="todo-item">
                  {canMove && <button type="button" className="btn ghost todo-grip" id={`move-${todo.id}`}
                    aria-label={t.todos.reorder(todo.text, index + 1)} aria-describedby="todo-hint"
                    aria-expanded={open} aria-disabled={!!busy}
                    onPointerDown={e => drag.start(e, index)}
                    onClick={e => {
                      if (busy || (e.detail && drag.dragged.current)) return;
                      setExpanded(open ? null : todo.id);
                    }}
                    onKeyDown={e => {
                      if (e.key === "Escape") setExpanded(null);
                      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                      e.preventDefault();
                      void move(index, index + (e.key === "ArrowUp" ? -1 : 1));
                    }}>
                    <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor" aria-hidden="true">
                      <path stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeDasharray="0 6" d="M4 3v13M10 3v13" />
                    </svg>
                    {index + 1}
                  </button>}
                  {editing?.id === todo.id ? editor(todo) : <>
                    <div className="todo-body">
                      <span className="row-title">{todo.text}</span>
                      <span className="row-meta">
                        {todo.due_on ? deadline(todo.due_on) : <span className="muted">{t.todos.noDue}</span>}
                        <span>{t.todos.addedBy(todo.added_by, t.ago(todo.created_at))}</span>
                      </span>
                    </div>
                    <button className="btn small" disabled={paused || !!busy} onClick={() => complete(todo)}
                      aria-label={t.todos.completeOne(todo.text)}>{t.todos.complete}</button>
                    <div className="actions todo-tools">
                      <button type="button" className="btn ghost small" id={`edit-${todo.id}`} disabled={paused || !!busy}
                        onClick={() => startEdit(todo)} aria-label={t.todos.editOne(todo.text)}>{t.todos.edit}</button>
                      <button type="button" className="btn ghost small danger" disabled={paused || !!busy}
                        onClick={() => void remove(todo)} aria-label={t.todos.deleteOne(todo.text)}>{t.todos.delete}</button>
                    </div>
                  </>}
                  {open && <div className="actions">
                    <button className="btn small" disabled={index === 0 || !!busy}
                      onClick={() => move(index, index - 1)}>{t.todos.up}</button>
                    <button className="btn small" disabled={index === order.length - 1 || !!busy}
                      onClick={() => move(index, index + 1)}>{t.todos.down}</button>
                  </div>}
                </article>
              );
            })}
          </div>
          {list.open_more && <p className="muted small">{t.todos.more(list.open_total - list.open.length)}</p>}
        </div>
      )}

      {list && list.done.length > 0 && (
        <>
          <h2>{t.todos.doneTitle}</h2>
          <div className="list compact" data-testid="todo-done">
            {list.done.map(todo => (
              <article key={todo.id} className="row static todo-done" data-testid="todo-done-item">
                <div className="todo-body">
                  <span className="row-title">{todo.text}</span>
                  <span className="row-meta">
                    {todo.due_on && <time dateTime={todo.due_on} className="pill">{t.todos.wasDue(dueLabel(todo.due_on, lang))}</time>}
                    <span>{t.todos.completedBy(todo.completed_by ?? "", t.ago(todo.completed_at))}</span>
                  </span>
                </div>
                <div className="actions todo-tools">
                  <button type="button" className="btn small" disabled={paused || !!busy}
                    onClick={() => void reopen(todo)} aria-label={t.todos.reopenOne(todo.text)}>{t.todos.reopen}</button>
                  <button type="button" className="btn ghost small danger" disabled={paused || !!busy}
                    onClick={() => void remove(todo)} aria-label={t.todos.deleteOne(todo.text)}>{t.todos.delete}</button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
