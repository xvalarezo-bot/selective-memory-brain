import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type Me, type Todo, type TodoListing } from "../api";
import { Empty, ErrorNote } from "../ui";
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
  const paused = me.settings.paused;

  const load = useCallback(async () => {
    try { setList(await api<TodoListing>("/todos")); setError(null); }
    catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy("add");
    try {
      await api("/todos", { body: { text, due: due || null } });
      setText(""); setDue(""); setError(null);
      await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
  }
  async function complete(todo: Todo) {
    setBusy(todo.id);
    try {
      await api(`/todos/${todo.id}/complete`, { method: "POST" });
      setError(null); await load(); onChange();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(null); }
  }

  const now = today();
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
        <button className="btn primary" type="submit" disabled={paused || busy === "add" || !text.trim()}>{t.todos.add}</button>
      </form>

      <ErrorNote error={error} />

      {list && list.staged > 0 && <p className="muted small" data-testid="todo-staged-note">{t.todos.staged(list.staged)}</p>}

      {list && list.open.length === 0 && <Empty title={t.todos.emptyTitle}>{t.todos.empty}</Empty>}
      {list && list.open.length > 0 && (
        <div className="list" data-testid="todo-open">
          <p className="muted small">{t.todos.openCount(list.open_total)}</p>
          {list.open.map(todo => {
            const late = !!todo.due_on && todo.due_on < now;
            return (
              <article key={todo.id} className="row static todo-item" data-testid="todo-item">
                <span className="row-title">{todo.text}</span>
                <span className="row-meta">
                  {todo.due_on && <span className={late ? "pill warn" : "pill"}>{late ? t.todos.overdue(dueLabel(todo.due_on, lang)) : t.todos.due(dueLabel(todo.due_on, lang))}</span>}
                  {" "}{t.todos.addedBy(todo.added_by, t.ago(todo.created_at))}
                </span>
                <div className="actions">
                  <button className="btn small" disabled={paused || busy === todo.id} onClick={() => complete(todo)}
                    aria-label={t.todos.completeOne(todo.text)}>{t.todos.complete}</button>
                </div>
              </article>
            );
          })}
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
