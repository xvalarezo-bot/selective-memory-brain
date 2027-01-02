import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { openaiConsentVersion, useApi, type LibraryListing, type LibraryRequest, type Me } from "../api";
import { AppName, ErrorNote } from "../ui";
import { useT } from "../i18n";

/** setTimeout can't wait longer than this. */
const LONGEST_WAIT = 2 ** 31 - 1;

/** What the owner was told last: what their answer did ("ended": it failed, and the request turned out to be over), or that the
 *  list they were in is empty now. Kept as facts, so that it can be checked against every newer list. `known` is what was listed then. */
type Said = { kind: "approved" | "denied" | "stopped" | "ended"; id: string; app: string; known: string[] } | { kind: "over" };
/** An answer the server refused or never got to, and how its request stood then (undefined: not listed any more). */
type Failed = { text: string; id: string; was: LibraryRequest["status"] | undefined; known: string[]; paused: Me | null };

const anyNew = (rows: LibraryRequest[], known: string[], app?: string) => rows.some(r => !known.includes(r.id) && (!app || r.app === app));
/** Whether what was said is still so, going by the list and by whether memory is paused. */
function stands(s: Said, rows: LibraryRequest[], paused: boolean): boolean {
  switch (s.kind) {
    // "Can now read, tell it to go on": not once it has read, is stopped or has run out, and not while memory is paused.
    case "approved": { const r = rows.find(x => x.id === s.id); return !!r && r.status === "approved" && !r.reached && !paused; }
    // These stay true of that request; beside a newer one of the same app they would be read as about it.
    case "denied": case "stopped": case "ended": return !anyNew(rows, s.known, s.app);
    case "over": return !rows.length;
  }
}
/** Whether a failed answer still matters: until its request stands another way, or memory it was refused for is resumed. */
function matters(f: Failed, rows: LibraryRequest[], me: Me): boolean {
  if (rows.find(r => r.id === f.id)?.status !== f.was) return false;
  if (!f.was && anyNew(rows, f.known)) return false;
  return !f.paused || f.paused === me || me.settings.paused;
}

/** Apps that asked to read the whole library, on Review: the owner answers
 *  each request once, and can take a yes back for as long as anything can
 *  still be read with it. It is never part of a bulk decision, and there is no
 *  always-allow.
 *
 *  The list is read when /me counts any, and again with every newer /me, when
 *  the tab is looked at again and when a request on it runs out: an app reads
 *  on, or another tab answers, without any count changing. A reading that fails
 *  proves nothing, so it takes back nothing that was said. */
export function LibraryAsks({ me, onChange, onShown }: { me: Me; onChange: () => void; onShown: (n: number) => void }) {
  const api = useApi();
  const { t, lang } = useT();
  const [list, setList] = useState<LibraryListing | null>(null);
  /** The newest list, also before it is drawn. */
  const newest = useRef<LibraryListing | null>(null);
  const put = (l: LibraryListing | null) => { newest.current = l; setList(l); };
  const [said, setSaid] = useState<Said | null>(null);
  const [failed, setFailed] = useState<Failed | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const title = useRef<HTMLHeadingElement>(null), section = useRef<HTMLElement>(null);
  const turn = useRef(0), answering = useRef(false);
  /** The keyboard may lose its place with the next drawing: where the page was scrolled to, and the button that was pressed. */
  const place = useRef<{ y: number; pressed: Element | null } | null>(null);
  const paused = me.settings.paused, rows = list?.requests ?? [], shown = rows.length;
  const now = useRef({ me, onChange, loadError });
  now.current = { me, onChange, loadError };

  /** Reads the list. Only the newest reading counts, whichever answer comes last. */
  const load = useCallback(async (): Promise<LibraryListing | null> => {
    const mine = ++turn.current;
    let fresh: LibraryListing;
    try { fresh = await api<LibraryListing>("/library"); }
    catch (e: any) { if (mine === turn.current) setLoadError(e.message); return null; }
    if (mine !== turn.current) return null;
    if (!answering.current && section.current?.contains(document.activeElement)) {
      place.current ??= { y: window.scrollY, pressed: null };
      // The last one goes by itself from under the keyboard: say so, where it stood.
      const had = newest.current?.requests.length;
      if (!fresh.requests.length) setSaid(s => s && !had ? s : { kind: "over" });
    }
    put(fresh); setLoadError(null);
    return fresh;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /** Reads it on its own account, and has the menu count again when that is behind. An answer under way reads the list itself. */
  const look = useCallback(async () => {
    if (answering.current) return;
    const fresh = await load(), { me, onChange } = now.current;
    if (fresh && (fresh.requests.length !== (me.library_open_count ?? 0) || fresh.requests.filter(r => r.status === "waiting").length !== (me.library_waiting_count ?? 0))) onChange();
  }, [load]);

  useEffect(() => { if ((me.library_open_count || newest.current?.requests.length || now.current.loadError) && !answering.current) void load(); }, [me, load]);
  useEffect(() => {
    const seen = () => {
      if (document.visibilityState !== "visible") return;
      void look();
      // Memory may be paused or resumed meanwhile, which only /me says. The app shell reads it here too, but only on a server that can use OpenAI (App.tsx).
      if (!openaiConsentVersion) now.current.onChange();
    };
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
  // What had the keyboard may be gone with its row, or was switched off while its answer was awaited: go on from the title, not
  // from the top of the page. Someone who is anywhere else by now is left there, and one who scrolled on isn't taken back.
  useLayoutEffect(() => {
    const was = place.current, on = document.activeElement;
    place.current = null;
    if (was && (!on || on === document.body || on === was.pressed)) title.current?.focus({ preventScroll: window.scrollY !== was.y });
  });
  useEffect(() => { onShown(shown); }, [shown, onShown]);

  // What isn't so any more isn't shown, and doesn't come back later.
  const told = said && stands(said, rows, paused) ? said : null, error = failed && matters(failed, rows, me) ? failed.text : null;
  useEffect(() => { if (said && !told) setSaid(null); if (failed && !error) setFailed(null); }, [said, told, failed, error]);

  async function answer(r: LibraryRequest, what: "approve" | "deny" | "stop") {
    if (answering.current) return;
    const asked = { y: window.scrollY, pressed: document.activeElement };
    answering.current = true;
    setBusy(true); setSaid(null); setFailed(null);
    let done: "approved" | "denied" | "stopped" | "ended" | null = null, refused: Failed | null = null;
    try {
      await api(`/library/${r.id}/${what}`, { body: {} });
      done = what === "approve" ? "approved" : what === "deny" ? "denied" : "stopped";
      // True from here on, however long the list takes to be read again, or if it can't be: a yes can be stopped, and a stopped one is gone.
      turn.current++;
      const l = newest.current;
      if (l) put({ ...l, requests: what === "approve" ? l.requests.map(x => x.id === r.id ? { ...x, status: "approved" as const, total: null } : x) : l.requests.filter(x => x.id !== r.id) });
    } catch (e: any) {
      const fresh = await load(), was = newest.current?.requests.find(x => x.id === r.id)?.status;
      // No answer, or a broken one: it may have counted all the same, and then the list tells.
      const unclear = !(e.status >= 400 && e.status < 500);
      if (fresh && unclear && what === "approve" && was && was !== "waiting") done = "approved";
      else if (fresh && unclear && !was) done = "ended";
      else refused = { text: e.message, id: r.id, was, known: [], paused: e.status === 423 ? now.current.me : null };
    }
    const known = [r.id, ...(newest.current?.requests ?? []).map(x => x.id)];
    setSaid(done && { kind: done, id: r.id, app: r.app, known });
    setFailed(refused && { ...refused, known });
    place.current = asked;
    answering.current = false;
    setBusy(false);
    if (done && !refused) void load();
    onChange();
  }

  const at = (iso: string) => new Date(iso).toLocaleString(lang, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const size = list?.size;
  if (!shown && !told && !error && !loadError && !busy) return null;
  return (
    <section ref={section} className="list library-asks" aria-labelledby="library-asks" aria-busy={busy} data-testid="library-asks">
      <h2 id="library-asks" ref={title} tabIndex={-1}>{t.library.title}</h2>
      <ErrorNote error={error} />
      <ErrorNote error={loadError && (shown ? `${loadError} ${t.library.stale}` : loadError)} onRetry={() => void look()} />
      <div aria-live="polite">{told && <p className="ok" data-testid="library-notice">{told.kind === "over" ? t.library.over : t.library[told.kind](told.app)}</p>}</div>
      {rows.map(r => (
        <article key={r.id} className="row static review-item" aria-labelledby={`library-${r.id}`} data-testid={`library-${r.status}`}>
          <h3 className="row-title" id={`library-${r.id}`}>{r.status === "waiting" ? t.library.asks(r.app) : r.status === "done" ? t.library.hasRead(r.app) : t.library.mayRead(r.app)}</h3>
          <span className="row-meta"><AppName actor={r.app} />{r.status === "waiting" ? ` · ${t.library.asked(t.ago(r.created_at), at(r.expires_at))}` : r.total !== null && ` · ${t.library.until(at(r.expires_at))}`}</span>
          {/* Keyed, so that Yes never turns into Stop under a finger or the Enter key. */}
          {r.status === "waiting" ? <>
            {size && <p>{t.library.what(size.active + size.archived, size.active, size.archived)}</p>}
            <p className="muted small">{t.library.terms}</p>
            {paused && <p className="muted small">{t.library.paused}</p>}
            <div className="actions">
              <button key="approve" className="btn primary small" disabled={busy || paused} data-testid="library-approve" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "approve")}>{t.library.yes}</button>
              <button key="deny" className="btn danger small" disabled={busy} data-testid="library-deny" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "deny")}>{t.library.no}</button>
            </div>
          </> : <>
            {r.total !== null && <p>{t.library.reached(r.reached, r.total)}</p>}
            {r.status === "done" && <p className="muted small">{t.library.again}</p>}
            {paused && <p className="muted small">{t.library.held}</p>}
            <div className="actions">
              <button key="stop" className="btn danger small" disabled={busy} data-testid="library-stop" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "stop")}>{t.library.stop}</button>
            </div>
          </>}
        </article>
      ))}
    </section>
  );
}
