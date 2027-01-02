import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useApi, type LibraryListing, type LibraryRequest, type Me } from "../api";
import { AppName, ErrorNote } from "../ui";
import { useT } from "../i18n";

/** setTimeout can't wait longer than this. */
const LONGEST_WAIT = 2 ** 31 - 1;

/** Apps that asked to read the whole library, on Review: the owner answers
 *  each request once, and can take a yes back for as long as anything can
 *  still be read with it. It is never part of a bulk decision, and there is no
 *  always-allow.
 *
 *  The list is read when /me counts any, and again with every newer /me, when
 *  the tab is looked at again and when a request on it runs out: an app reads
 *  on, or another tab answers, without any count changing. */
export function LibraryAsks({ me, onChange, onShown }: { me: Me; onChange: () => void; onShown: (n: number) => void }) {
  const api = useApi();
  const { t, lang } = useT();
  const [list, setList] = useState<LibraryListing | null>(null);
  /** An answer that failed, and a list that couldn't be read: reading the list again settles only the second. */
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const title = useRef<HTMLHeadingElement>(null), section = useRef<HTMLElement>(null);
  const turn = useRef(0), answering = useRef(false), had = useRef(false);
  const now = useRef({ me, onChange, over: t.library.over, rows: 0 });
  now.current = { me, onChange, over: t.library.over, rows: list?.requests.length ?? 0 };
  const paused = me.settings.paused;

  /** Reads the list. Only the newest reading counts, whichever answer comes last. */
  const load = useCallback(async (): Promise<LibraryListing | null> => {
    const mine = ++turn.current;
    let fresh: LibraryListing;
    try { fresh = await api<LibraryListing>("/library"); }
    catch (e: any) { if (mine === turn.current) setLoadError(e.message); return null; }
    if (mine !== turn.current) return null;
    had.current = !!section.current?.contains(document.activeElement);
    // The last row goes by itself from under the keyboard: say so, where it stood.
    if (had.current && !fresh.requests.length && !answering.current) setNotice(n => n ?? now.current.over);
    setList(fresh); setLoadError(null);
    return fresh;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /** Reads it on its own account, and has the menu count again when that is behind. An answer under way reads the list itself. */
  const look = useCallback(async () => {
    if (answering.current) return;
    const fresh = await load(), { me, onChange } = now.current;
    if (fresh && (fresh.requests.length !== (me.library_open_count ?? 0) || fresh.requests.filter(r => r.status === "waiting").length !== (me.library_waiting_count ?? 0))) onChange();
  }, [load]);

  useEffect(() => { if ((me.library_open_count || now.current.rows) && !answering.current) void load(); }, [me, load]);
  useEffect(() => {
    const seen = () => { if (document.visibilityState === "visible") void look(); };
    document.addEventListener("visibilitychange", seen);
    return () => { turn.current++; document.removeEventListener("visibilitychange", seen); };
  }, [look]);
  useEffect(() => {
    if (!list?.requests.length) return;
    const left = Math.min(...list.requests.map(r => new Date(r.expires_at).getTime())) - Date.now();
    // Still listed after its time: the clocks differ, so look again in a while.
    const timer = setTimeout(() => void look(), left > 0 ? Math.min(left + 500, LONGEST_WAIT) : 30_000);
    return () => clearTimeout(timer);
  }, [list, look]);
  // What had the keyboard may be gone with its row: go on from here, not from the top of the page.
  useLayoutEffect(() => { if (had.current && !section.current?.contains(document.activeElement)) title.current?.focus(); had.current = false; }, [list]);
  const shown = list?.requests.length ?? 0;
  useEffect(() => { onShown(shown); }, [shown, onShown]);

  async function answer(r: LibraryRequest, what: "approve" | "deny" | "stop") {
    if (answering.current) return;
    answering.current = true;
    setBusy(true); setNotice(null); setError(null);
    let failed: string | null = null, said: string | null = null;
    try {
      await api(`/library/${r.id}/${what}`, { body: {} });
      said = what === "approve" ? t.library.approved(r.app) : what === "deny" ? t.library.denied(r.app) : t.library.stopped(r.app);
      // True from here on, even if the list can't be read again: a yes can be stopped, and a stopped one is gone.
      turn.current++;
      setList(l => l && { ...l, requests: what === "approve" ? l.requests.map(x => x.id === r.id ? { ...x, status: "approved" as const, total: null } : x) : l.requests.filter(x => x.id !== r.id) });
    } catch (e: any) { failed = e.message; }
    await load();
    // Said once the list shows it too.
    setNotice(said); setError(failed);
    answering.current = false;
    setBusy(false);
    title.current?.focus();
    onChange();
  }

  const at = (iso: string) => new Date(iso).toLocaleString(lang, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const size = list?.size;
  if (!shown && !notice && !error && !loadError) return null;
  return (
    <section ref={section} className="list library-asks" aria-labelledby="library-asks" aria-busy={busy} data-testid="library-asks">
      <h2 id="library-asks" ref={title} tabIndex={-1}>{t.library.title}</h2>
      <ErrorNote error={error} />
      <ErrorNote error={loadError && (shown ? `${loadError} ${t.library.stale}` : loadError)} onRetry={() => void look()} />
      <div aria-live="polite">{notice && <p className="ok" data-testid="library-notice">{notice}</p>}</div>
      {list?.requests.map(r => (
        <article key={r.id} className="row static review-item" aria-labelledby={`library-${r.id}`} data-testid={`library-${r.status}`}>
          <h3 className="row-title" id={`library-${r.id}`}>{r.status === "waiting" ? t.library.asks(r.app) : r.status === "done" ? t.library.hasRead(r.app) : t.library.mayRead(r.app)}</h3>
          <span className="row-meta"><AppName actor={r.app} />{r.status === "waiting" ? ` · ${t.library.asked(t.ago(r.created_at), at(r.expires_at))}` : r.total !== null && ` · ${t.library.until(at(r.expires_at))}`}</span>
          {r.status === "waiting" ? <>
            {size && <p>{t.library.what(size.active + size.archived, size.active, size.archived)}</p>}
            <p className="muted small">{t.library.terms}</p>
            {paused && <p className="muted small">{t.library.paused}</p>}
            <div className="actions">
              <button className="btn primary small" disabled={busy || paused} data-testid="library-approve" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "approve")}>{t.library.yes}</button>
              <button className="btn danger small" disabled={busy} data-testid="library-deny" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "deny")}>{t.library.no}</button>
            </div>
          </> : <>
            {r.total !== null && <p>{t.library.reached(r.reached, r.total)}</p>}
            {r.status === "done" && <p className="muted small">{t.library.again}</p>}
            {paused && <p className="muted small">{t.library.held}</p>}
            <div className="actions">
              <button className="btn danger small" disabled={busy} data-testid="library-stop" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "stop")}>{t.library.stop}</button>
            </div>
          </>}
        </article>
      ))}
    </section>
  );
}
