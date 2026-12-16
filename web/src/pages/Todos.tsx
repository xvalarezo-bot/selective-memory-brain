import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useCardDrag } from "./useCardDrag";
import { api, type Me, type Todo, type TodoListing } from "../api";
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

/** The shared to-do list: what any connected app added, open until done. */
export function TodosPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const { t, lang } = useT();
  const [list, setList] = useState<TodoListing | null>(null);
  const [text, setText] = useState("");
  const [due, setDue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [byDate, setByDate] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const paused = me.settings.paused;

  const load = useCallback(async () => {
    try { setList(await api<TodoListing>("/todos")); setError(null); }
    catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (busy || paused || !text.trim()) return;
    setBusy("add");
    try {
      await api("/todos", { body: { text, due: due || null } });
      setText(""); setDue(""); setError(null);
      await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
  }
  async function complete(todo: Todo) {
    if (busy || paused) return;
    setBusy(todo.id);
    try {
      await api(`/todos/${todo.id}/complete`, { method: "POST" });
      setError(null); await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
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
  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.todos.title}</h1>
        <p className="muted">{t.todos.lead}</p>
      </div></header>

      {paused && <p className="pill warn">{t.todos.paused}</p>}

      <form className="card todo-form" onSubmit={add} aria-label={t.todos.add}>
        <input value={text} maxLength={500} required onChange={e => setText(e.target.value)}
          placeholder={t.todos.placeholder} aria-label={t.todos.textLabel} disabled={paused} />
        <input type="date" value={due} onChange={e => setDue(e.target.value)} aria-label={t.todos.dueLabel} disabled={paused} />
        <button className="btn primary" type="submit" disabled={paused || !!busy || !text.trim()}>{t.todos.add}</button>
      </form>

      <ErrorNote error={error} onRetry={!list ? () => { setError(null); void load(); } : undefined} />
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
                  <div className="todo-body">
                    <span className="row-title">{todo.text}</span>
                    <span className="row-meta">
                      {todo.due_on && deadline(todo.due_on)}
                      <span>{t.todos.addedBy(todo.added_by, t.ago(todo.created_at))}</span>
                    </span>
                  </div>
                  <button className="btn small" disabled={paused || !!busy} onClick={() => complete(todo)}
                    aria-label={t.todos.completeOne(todo.text)}>{t.todos.complete}</button>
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
              <article key={todo.id} className="row static todo-done">
                <span className="row-title">{todo.text}</span>
                <span className="row-meta">{t.todos.completedBy(todo.completed_by ?? "", t.ago(todo.completed_at))}</span>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
