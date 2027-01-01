import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { press, useApi, LINK_TYPES, type Friend, type Provenance, type DeepMemory, type Hit, type LinkListing, type LinkType, type Memory, type MemoryLink, type MemoryType, type Seen, type TimelineRow } from "../api";
import { AppName, AppKindFilters, CueEditor, Empty, ErrorNote, Link, Loading, localDay, sourceKey, useLocked } from "../ui";
import { Icon } from "../icons";
import { useReauth } from "../reauth";
import { ChangedNote, changedMemory, seenOf } from "../changed";
import { useT } from "../i18n";
import { RecallWorkspace } from "./Recall";
import { clampPage, graphWant, isGraphSize, LIST_PAGE, loadPages, type GraphSize } from "../memoryPages";
import { day, useHandle } from "./Friends";

type View = "list" | "graph" | "timeline";
const VIEWS: View[] = ["list", "graph", "timeline"];
const VIEW_KEY = "memoriesView";
const savedView = (): View => {
  try { const v = localStorage.getItem(VIEW_KEY) as View; return VIEWS.includes(v) ? v : "graph"; } catch { return "graph"; }
};
const SIZE_KEY = "memoriesGraphSize";
const savedSize = (): GraphSize => {
  try { const v = localStorage.getItem(SIZE_KEY); return isGraphSize(v) ? v : "200"; } catch { return "200"; }
};

type Draft = {
  id?: string; summary: string; body: string; type: MemoryType; salience: number; cues: string[];
  status?: Memory["status"]; deep?: DeepMemory; owner_approved?: boolean;
  /** The version the editor opened, so saving never writes over a newer edit unseen.
   *  For a new memory: the one already here whose details it was shown and may replace. */
  seen?: Seen;
};
const blank: Draft = { summary: "", body: "", type: "semantic", salience: 0.5, cues: [] };

/** The memory open beside the list, with its deep recall when it arrived. */
type Open = { m: Memory; deep?: DeepMemory };
const ID = /^[0-9a-f-]{36}$/i;
/** The memory named in the address (?m=<id>), so Back and a reload keep it open. */
const idInUrl = (): string | null => {
  const q = new URLSearchParams(window.location.search);
  const id = q.get("m") ?? q.get("open");     // ?open= is what Review's links used before
  return id && ID.test(id) ? id : null;
};
/** Narrow screens show the list or the open memory, one at a time. */
const narrow = () => typeof matchMedia === "function" && matchMedia("(max-width: 1000px)").matches;

/** A read of the active count, numbered in the order the reads began. */
export type CountTicket = { turn: number; uid: string | null };

export function MemoriesPage({ onChange, review, sharing = false, count = null, onCountRead, onCountReadDone }: {
  onChange: () => void; sharing?: boolean;
  /** Whether Review is on, and how many of the apps' memories wait there: an empty screen says where they are. */
  review: { on: boolean; waiting: number };
  /** The newest active count the app has read (from /me or from this screen), and when that read began. */
  count?: { n: number; turn: number } | null;
  /** Numbers a read of the active count as it begins; the answer goes back with onCountReadDone. */
  onCountRead?: () => CountTicket;
  onCountReadDone?: (n: number, ticket: CountTicket) => void;
}) {
  const api = useApi();
  const reauth = useReauth({ keep: true });
  const { t } = useT();
  const [view, setViewState] = useState<View>(savedView);
  const setView = (v: View) => { setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* this visit only */ } };
  const [status, setStatusState] = useState<"active" | "archived">("active");
  const [page, setPage] = useState(0);                       // the list's page asked for, from 0
  // The page whose rows are on screen. A page that fails to load leaves the
  // rows of the page before it, so the pager names that one, not the one asked for.
  const [shownPage, setShownPage] = useState(0);
  const setStatus = (s: "active" | "archived") => { setStatusState(s); setPage(0); };
  const [graphSize, setGraphSizeState] = useState<GraphSize>(savedSize);
  const setGraphSize = (v: GraphSize) => { setGraphSizeState(v); try { localStorage.setItem(SIZE_KEY, v); } catch { /* this visit only */ } };
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [query, setQuery] = useState("");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [total, setTotal] = useState(0);
  // Which view and tab the memories above were loaded for. The list and the
  // Sky never draw what was loaded for the other one (a list page is not "the newest 200").
  const [loadedFor, setLoadedFor] = useState("");
  // A memory to find in the Sky, from "Show it in Memory Sky".
  const [spot, setSpot] = useState<string | null>(null);
  const [searched, setSearched] = useState<"empty" | null>(null);
  // Each tab's count. activeTurn is the count ticket of the read that gave the
  // active one, so a newer count from the menu (see count above) can stand in for it.
  const [counts, setCounts] = useState<{ active: number; archived: number; activeTurn: number } | null>(null);
  const [hits, setHitsState] = useState<Hit[] | null>(null);
  // The words the results on screen were found for, not what the box says now.
  const [hitsFor, setHitsFor] = useState("");
  // Only the newest search may show its answer. Anything that clears the
  // results (the Sky, the timeline, a tab, Clear) also drops a search still on
  // its way, so an older answer never replaces a newer one or covers the Sky.
  const searchTurn = useRef(0);
  const setHits = (h: Hit[] | null) => { searchTurn.current++; setHitsState(h); };
  const [draft, setDraftState] = useState<Draft | null>(null);
  const [opened, setOpenedState] = useState<Open | null>(null);
  const [opening, setOpening] = useState(false);
  const reading = !!opened || opening;
  // Opening a memory takes two requests. Anything that opens or closes one
  // since (another memory, Close, Save, Restore…) wins over an open still on its
  // way, so a slow answer can't swap another memory into view.
  const turn = useRef(0);
  const setDraft = (d: Draft | null) => { turn.current++; setOpening(false); setDraftState(d); };
  /** A save, archive, restore or delete whose answer is awaited. Until it is here, nothing else on the page can be started. */
  const [acting, setActing] = useState(false);
  const locked = useLocked(acting);
  const alone = async (step: () => Promise<void>) => { setActing(true); try { await step(); } finally { setActing(false); } };
  const setOpened = (o: Open | null) => { turn.current++; setOpening(false); setOpenedState(o); };
  // What went wrong with a step on this screen (a search, a restore…). Reading
  // the memories again, in the background or not, never clears it; moving to
  // another tab, page or view does.
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** A memory edited elsewhere just before it was archived, restored or deleted here, as it is now. */
  const [changed, setChanged] = useState<Memory | null>(null);
  const [loading, setLoading] = useState(true);
  // Why the list itself didn't load: never shown as "no memories".
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadFailed = !!loadError;
  const searchBox = useRef<HTMLInputElement>(null);
  const readerTitle = useRef<HTMLHeadingElement>(null);
  // Where the list was when a memory opened on a narrow screen, to come back to it.
  const listPlace = useRef<{ y: number; id: string } | null>(null);

  // Only the newest request may update the list, so switching tabs quickly
  // never shows an older answer.
  const latest = useRef(0);
  // When this screen's newest read of the active count began (see count above).
  const askedTurn = useRef(0);
  const load = useCallback(async () => {
    const n = ++latest.current;
    const ticket = onCountRead?.();
    if (ticket) askedTurn.current = ticket.turn;
    setLoading(true);
    const get = (s: string, offset: number, limit: number) =>
      api<{ memories: Memory[]; total: number }>(`/memories?status=${s}&limit=${limit}&offset=${offset}`);
    const other = status === "active" ? "archived" : "active";
    try {
      // The graph reads as many pages as its size needs; the list one page at a time.
      const [r, o] = await Promise.all([
        view === "graph"
          ? loadPages((offset, limit) => get(status, offset, limit), graphWant(graphSize), (got, of) => { if (n === latest.current && of > 200) setProgress([got, of]); })
          : get(status, page * LIST_PAGE, LIST_PAGE),
        get(other, 0, 1).catch(() => null),           // only its count, for the other tab
      ]);
      if (n !== latest.current) return;
      // A page past the end (memories deleted meanwhile) moves back to the last one.
      if (view !== "graph" && r.memories.length === 0 && page > 0 && r.total > 0) { setPage(clampPage(page, r.total)); return; }
      setMemories(r.memories); setTotal(r.total); setLoadError(null);
      if (view !== "graph") setShownPage(page);
      setLoadedFor(`${view}:${status}`);
      // The menu's count is this one now, unless a newer read of it has come back.
      const active = status === "active" ? r.total : o?.total;
      setCounts(c => ({ ...(c ?? { active: 0, archived: 0, activeTurn: 0 }), [status]: r.total, ...(o ? { [other]: o.total } : {}),
        ...(active !== undefined ? { activeTurn: ticket?.turn ?? 0 } : {}) }));
      if (ticket && active !== undefined) onCountReadDone?.(active, ticket);
    } catch (e: any) { if (n === latest.current) setLoadError(e.message); }
    finally { if (n === latest.current) { setLoading(false); setProgress(null); } }
  }, [status, view, graphSize, page]); // eslint-disable-line react-hooks/exhaustive-deps
  const [reloads, setReloads] = useState(0);
  const reload = () => setReloads(n => n + 1);
  useEffect(() => { void load(); }, [load, reloads]);
  // A newer read of the active count (the menu's /me) that differs from what this
  // screen shows reads the memories again, so the menu and the screen show one number.
  useEffect(() => {
    if (!count || loading || !counts || count.turn <= askedTurn.current || count.n === counts.active) return;
    reload();
  }, [count, loading, counts]);
  // The Active tab's number. When the count beside it couldn't be read (on the
  // Archived tab it takes a request of its own), a newer count from the menu stands
  // in, so the tab and the menu never disagree.
  const activeCount = counts && count && count.turn > counts.activeTurn ? count.n : counts?.active ?? null;
  // A step's error belongs to the tab, page and view it happened on.
  useEffect(() => { setError(null); setChanged(null); }, [status, page, view]);

  /** Reads a memory into the panel beside the list. Nothing changes until Edit. */
  const read = useCallback(async (id: string) => {
    const mine = ++turn.current;
    setOpening(true);
    setError(null);
    // The body can be read without waiting for optional history. Keep the
    // same turn guard for both replies, including Back during a slow load.
    const deepRequest = api<DeepMemory>(`/memories/${id}/deep`).catch(() => undefined);
    try {
      const m = await api<Memory>(`/memories/${id}`);
      if (mine !== turn.current) return;
      setOpenedState({ m });
      void deepRequest.then(deep => {
        if (deep && mine === turn.current) setOpenedState({ m, deep });
      });
    } catch (e) {
      if (mine === turn.current) throw e;
    } finally {
      if (mine === turn.current) setOpening(false);
    }
  }, []);
  // The address says which memory is open: on arrival, and on Back and Forward.
  useEffect(() => {
    const sync = () => {
      const id = idInUrl();
      if (new URLSearchParams(window.location.search).has("open") && id) window.history.replaceState({}, "", `${window.location.pathname}?m=${id}`);
      if (id) read(id).catch((e: any) => setError(e.message));
      else setOpened(null);
    };
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read]);
  useLayoutEffect(() => {
    if (!narrow() || !reading) return;
    window.scrollTo?.({ top: 0 });
    readerTitle.current?.focus({ preventScroll: true });
  }, [reading, opened?.m.id]);
  // Back to the list on a narrow screen: the same place, and focus on the memory that was open.
  useLayoutEffect(() => {
    if (reading || !listPlace.current) return;
    const { y, id } = listPlace.current;
    listPlace.current = null;
    window.scrollTo?.({ top: y });
    document.querySelector<HTMLElement>(`[data-memory="${id}"]`)?.focus({ preventScroll: true });
  }, [reading]);
  // "/" jumps to search, as the hint in the box says, unless you are typing somewhere.
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || el?.closest("input, textarea, select, [contenteditable=true]")) return;
      e.preventDefault(); searchBox.current?.focus();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);

  /** Opens a memory beside the list, and puts it in the address so Back closes it. */
  function open(id: string) {
    setSpot(null);
    // On a narrow screen the list hides while you read: remember where it was,
    // once, from the list itself (not when following a link from one memory to another).
    if (narrow() && !reading) listPlace.current = { y: window.scrollY, id };
    // Each memory opened from another counts one step further from the list, so Close goes all the way back.
    const depth = idInUrl() && typeof window.history.state?.depth === "number" ? window.history.state.depth + 1 : 1;
    if (idInUrl() !== id) window.history.pushState({ m: id, depth }, "", `${window.location.pathname}?m=${id}`);
    read(id).catch((e: any) => setError(e.message));
  }
  /** Closes the open memory: back past every memory opened since the list, when those were steps in the history. */
  function close() {
    const st = window.history.state, id = idInUrl();
    if (id && st?.m === id && typeof st?.depth === "number" && st.depth > 0) { window.history.go(-st.depth); return; }
    window.history.replaceState({}, "", window.location.pathname);
    setOpened(null);
  }
  function edit(o: Open) {
    setDraft({
      id: o.m.id, summary: o.m.summary, body: o.m.body ?? "", type: o.m.type, salience: o.m.salience, status: o.m.status, deep: o.deep,
      owner_approved: o.m.owner_approved, seen: seenOf(o.m),
      cues: o.m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text),
    });
  }

  async function search(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) { setHits(null); setSearched("empty"); searchBox.current?.focus(); return; }
    setSearched(null);
    const mine = ++searchTurn.current;
    const words = query;
    try {
      const found = (await api<{ hits: Hit[] }>(`/search?q=${encodeURIComponent(words)}`)).hits;
      if (mine !== searchTurn.current) return;
      setHitsState(found); setHitsFor(words); setError(null);
    } catch (err: any) { if (mine === searchTurn.current) setError(err.message); }
  }

  /** Making a standing rule, or changing one, may ask for the password first. Cancelled, nothing is saved and the editor stays. */
  async function save(d: Draft) {
    const body = { summary: d.summary, body: d.body, type: d.type, salience: d.salience, cues: d.cues };
    setActing(true);
    try {
      if (d.id) { if (!(await reauth.run(step => api(`/memories/${d.id}`, { ...step, method: "PATCH", body: { ...body, seen: d.seen } })))) return; }
      else {
        const saved = await reauth.run(step => api<{ held_beside?: string }>("/memories", { ...step, body: { ...body, seen: d.seen ? [d.seen] : [] } }));
        if (!saved) return;
        setNotice(saved?.held_beside ? t.memories.heldForReview : null);
      }
    } finally { setActing(false); }
    // Unlocked as the editor closes, so the button that opened it can take the focus back.
    // Nothing is awaited from here on: another change may be waiting before the memory is read again.
    setDraftState(v => v === draft ? null : v); reload(); onChange();
    if (d.id && isOpen(d.id)) void read(d.id).catch(() => {});
  }
  /** Still the memory being read when its answer comes in: Back and Forward work all the time. */
  const isOpen = (id: string) => idInUrl() === id;
  /** An archive, restore or delete that failed. One about a memory edited meanwhile did nothing, and shows what it says now. */
  async function notDone(e: any, id: string) {
    const now = await changedMemory(e, api);
    if (!now) { setError(e?.message ?? t.failed); return; }
    reload();
    if (isOpen(id)) await read(id).catch(() => {});
    setChanged(now.m);
  }
  /** Archive or restore. A failure says so on the page; nothing looks done that wasn't. */
  async function setMemoryStatus(m: Memory, s: "active" | "archived") {
    const { id } = m, body = { status: s, seen: seenOf(m) };
    setError(null); setChanged(null);
    try {
      // Bringing a standing rule back may ask for the password first; archiving never does.
      if (s === "archived") await api(`/memories/${id}`, { method: "PATCH", body });
      else if (!(await reauth.run(step => api(`/memories/${id}`, { ...step, method: "PATCH", body })))) return;
    }
    catch (e: any) { await notDone(e, id); return; }
    reload(); onChange();
    if (isOpen(id)) await read(id).catch(() => {});
  }
  async function remove(m: Memory) {
    if (!confirm(t.memories.deleteConfirm)) return;
    const { id } = m, p = press();
    setError(null); setChanged(null);
    try { await api(`/memories/${id}`, { method: "DELETE", body: { seen: seenOf(m) } }); }
    catch (e: any) { await notDone(e, id); return; }
    reload(); onChange();
    if (isOpen(id) && p.live()) close();   // it moves through this window's history
  }

  /** Moves the list to a page. Asking again for a page that failed to load tries it again. */
  const toPage = (p: number) => { if (p === page) { setLoadError(null); reload(); } else setPage(p); };
  // The page filters pick from the rows on screen, so they start over when other
  // rows come in: a page that failed to load keeps both its rows and its filters.
  const [[app, kind], setFilters] = useState(["", ""]);
  useEffect(() => { setFilters(["", ""]); }, [status, shownPage, view]);
  const filtered = memories.filter(m => (!app || sourceKey(m.actor) === app) && (!kind || m.type === kind));
  // Usable only for the view and tab they were loaded for. While another Sky
  // size loads, the Sky keeps what it draws and says so; a list page never
  // stands in for the Sky, nor the Sky for a list page.
  const usable = loadedFor.startsWith(`${view}:${status}`);
  const shown = hits || view === "timeline" || !usable ? null : memories;
  const openId = opened?.m.id ?? null;
  const card = (m: Memory) => (
    <button key={m.id} className={`row mem-card${m.id === openId ? " selected" : ""}`} aria-current={m.id === openId ? "true" : undefined}
      data-memory={m.id} onClick={() => open(m.id)}>
      <span className="mem-card-top">
        <span className="kind">{t.typesShort[m.type]}</span>
        <AppName actor={m.actor} />
        <span className="when" title={t.memories.madeAt(m.created_at)}>{t.ago(m.created_at)}</span>
      </span>
      <span className="row-title">{m.summary}</span>
      <span className="chips">
        {m.type === "procedural" && m.status === "active" && !m.owner_approved && <span className="pill warn" data-testid="rule-unapproved">{t.memories.ruleUnapproved}</span>}
        {m.status === "archived" && <span className="pill warn" data-testid="archive-reason">{t.memories.reasons[m.archive_reason ?? "FORGOTTEN"]}</span>}
        {m.cues.filter(c => c.kind === "semantic" && !c.auto).slice(0, 6).map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}
      </span>
    </button>
  );
  const reader = opened
    ? <Reader key={opened.m.id} open={opened} sharing={sharing} titleRef={readerTitle} onClose={close} onEdit={() => edit(opened)} onOpen={open}
        onArchive={() => void alone(() => setMemoryStatus(opened.m, "archived"))} onRestore={() => void alone(() => setMemoryStatus(opened.m, "active"))} onDelete={() => void alone(() => remove(opened.m))}
        onWeb={opened.m.status === "active" || opened.m.status === "archived" ? () => {
          // The Sky draws one tab at a time: show it on the memory's own tab.
          const { id, status: tab } = opened.m;
          if (tab !== "active" && tab !== "archived") return;
          setHits(null); setQuery(""); setStatus(tab); setView("graph"); close(); setSpot(id);
        } : undefined} />
    : opening ? <section className="reader" data-testid="memory-opening">
        <button type="button" className="btn ghost" onClick={close}>{t.reader.back}</button>
        <Loading />
      </section>
    : <aside className="reader reader-empty" aria-label={t.reader.label} data-testid="memory-reader-empty">
        <h2>{t.reader.pickTitle}</h2><p>{t.reader.pick}</p>
      </aside>;
  return (<>
    <section {...locked} className={`mem-page${view === "graph" ? " web-page" : ""}${reading ? " reading" : ""}`}>
      <header className="page-head">
        <div>
          <h1>{t.memories.title}</h1>
          {view !== "graph" && <p className="muted">{t.memories.lead}</p>}
        </div>
        <div className="seg" role="group" aria-label={t.memories.view}>
          <button aria-pressed={view === "list"} className={view === "list" ? "active" : ""} onClick={() => { setSpot(null); setView("list"); }}>{t.memories.list}</button>
          <button aria-pressed={view === "graph"} className={view === "graph" ? "active" : ""} onClick={() => { setHits(null); setQuery(""); setSpot(null); setView("graph"); }}>{t.memories.graph}</button>
          <button aria-pressed={view === "timeline"} className={view === "timeline" ? "active" : ""} onClick={() => { setView("timeline"); setHits(null); }}>{t.memories.timeline}</button>
        </div>
        <button className="btn primary" onClick={() => setDraft({ ...blank })}><Icon name="plus" className="btn-icon" />{t.memories.add}</button>
      </header>

      {view !== "graph" && <div className="mem-toolbar">
        <form onSubmit={search} className="search" role="search">
          <span className="search-field">
            <Icon name="search" className="" />
            <input ref={searchBox} type="search" placeholder={`${t.memories.searchPlaceholder}  /`} value={query} aria-label={t.memories.searchLabel}
              aria-keyshortcuts="/" onChange={e => { searchTurn.current++; setQuery(e.target.value); setSearched(null); if (!e.target.value) setHits(null); }}
              aria-describedby={searched ? "search-note" : undefined} />
          </span>
          <button className="btn" type="submit">{t.memories.search}</button>
        </form>
        {searched === "empty" && <p className="muted small" id="search-note" role="status" data-testid="search-empty">{t.memories.searchEmpty}</p>}
      </div>}
      {view !== "timeline" && !hits && <div className="status-tabs">
        <div className="tabs" role="group" aria-label={t.memories.tabsLabel}>
          {(["active", "archived"] as const).map(s => (
            <button key={s} aria-pressed={status === s} className={status === s ? "active" : ""} onClick={() => { setStatus(s); setHits(null); setSpot(null); }}>
              {s === "active" ? t.memories.active : t.memories.archived}
              {counts && <span className="count">{s === "active" ? activeCount : counts.archived}</span>}
            </button>
          ))}
        </div>
        {view !== "graph" && <span className="muted small">{t.memories.newest}</span>}
      </div>}
      <ErrorNote error={loadError} onRetry={() => { setLoadError(null); reload(); }} />
      <ErrorNote error={error} />
      {changed && <ChangedNote says={t.memories.changed} m={changed} />}
      {notice && <p className="ok" role="status" data-testid="memory-notice">{notice}</p>}

      <div className={`mem-split${reading ? " reading" : ""}${view === "graph" && !reading ? " single" : ""}`}>
        <div className="mem-list-col">
          {hits && (
            <div className="list" data-testid="search-results">
              <p className="muted small" role="status">{t.memories.matches(hits.length, hitsFor)} <button className="linklike" onClick={() => { setHits(null); setQuery(""); }}>{t.memories.clear}</button></p>
              {hits.map(h => (
                <button key={h.id} className={`row mem-card${h.id === openId ? " selected" : ""}`} aria-current={h.id === openId ? "true" : undefined} data-memory={h.id} onClick={() => open(h.id)}>
                  <span className="mem-card-top"><span className="kind">{t.typesShort[h.type]}</span><AppName actor={h.actor} /></span>
                  <span className="row-title">{h.summary}</span>
                  <span className="row-meta">{t.types[h.type]} · {h.match === "exact" ? t.memories.byWords(h.matched_cue) : t.memories.byMeaning(Math.round((h.similarity ?? 0) * 100))}</span>
                </button>
              ))}
            </div>
          )}

          {hits && hits.length === 0 && <Empty title={t.memories.noMatchTitle}>{t.memories.noMatchBody}</Empty>}
          {view !== "timeline" && !hits && !loadFailed && !usable && !progress && <Loading />}
          {progress && <p className="muted small" role="status" data-testid="graph-progress">{t.memories.loadingSome(progress[0], progress[1])}</p>}
          {shown && !loading && !loadFailed && shown.length === 0 && (
            status === "active"
              ? <Empty title={t.memories.noneTitle}>
                  <p>{t.memories.noneBody}</p>
                  <p data-testid="memories-review">{review.waiting ? t.memories.noneWaiting(review.waiting) : review.on ? t.memories.noneOn : t.memories.noneOff} <Link to="/review">{t.memories.toReview}</Link></p>
                </Empty>
              : <Empty title={t.memories.nothingArchived} />
          )}
          {shown && shown.length > 0 && view === "graph" && (
            <RecallWorkspace key={status} library={status} web={{ memories: shown, total }} size={graphSize} onSize={setGraphSize}
              loading={loading} onOpen={open} reading={openId} editing={!!draft} inputRef={searchBox} spot={spot} />
          )}
          {shown && shown.length > 0 && view === "list" && (
            <div className="list" data-testid="memory-list">
              <p className="muted small">{t.memories.count(total, status)}</p>
              <Pager page={shownPage} total={total} onPage={toPage} disabled={loading} />
              <details className="page-filters">
                <summary>{t.memories.pageFilters}{(app || kind) && ` · ${filtered.length}/${shown.length}`}</summary>
                <div className="review-filters">
                  <AppKindFilters apps={shown.map(m => m.actor)} kinds={t.typesShort}
                    app={app} kind={kind} onChange={(a, k) => setFilters([a, k])} disabled={loading} />
                </div>
              </details>
              {!filtered.length && <p role="status">{t.review.noMatch}</p>}
              {filtered.map(m => m.status !== "archived" ? card(m) : (
                <div key={m.id} className="row-with-action">
                  {card(m)}
                  <button className="btn small" aria-label={t.memories.restoreLabel(m.summary)} onClick={() => void alone(() => setMemoryStatus(m, "active"))}>{t.memories.restore}</button>
                </div>
              ))}
              {total > LIST_PAGE && <Pager page={shownPage} total={total} onPage={p => { toPage(p); window.scrollTo?.({ top: 0 }); }} disabled={loading} bottom />}
            </div>
          )}
          {view === "timeline" && !hits && <Timeline onOpen={open} reloads={reloads} openId={openId} allActive={activeCount} />}
        </div>
        {(view !== "graph" || reading) && reader}
      </div>

    </section>
    {/* Outside the page, which can't be used while a change waits for its answer. */}
    {!draft && reauth.prompt && <div className="review-confirm">{reauth.prompt}</div>}
    {draft && <Editor key={draft.id ?? "new"} sharing={sharing} draft={draft} onClose={() => { reauth.cancel(); setDraft(null); }} onSave={save} reauth={reauth}
      onRuleChange={() => { reload(); onChange(); if (draft.id && isOpen(draft.id)) void read(draft.id).catch(() => {}); }} />}
  </>);
}

/** The memory you opened, to read before you change anything: where it came
 *  from, its cues and its links stay in view while you follow one to another. */
function Reader({ open, sharing, titleRef, onClose, onEdit, onOpen, onArchive, onRestore, onDelete, onWeb }: {
  open: Open; sharing: boolean; titleRef: React.RefObject<HTMLHeadingElement | null>;
  onClose: () => void; onEdit: () => void; onOpen: (id: string) => void;
  /** Absent where the Sky can't show the memory (one waiting in Review). */
  onWeb?: () => void;
  onArchive: () => void; onRestore: () => void; onDelete: () => void;
}) {
  const { t } = useT();
  const { m, deep } = open;
  const [links, setLinks] = useState<LinkListing | null>(null);
  const cues = m.cues.filter(c => c.kind === "semantic" && !c.auto);
  return (
    <section className="reader" aria-labelledby="reader-title" data-testid="memory-reader">
      <div className="reader-head">
        <button type="button" className="btn ghost small reader-back" onClick={onClose} aria-label={t.reader.backLabel}>
          <Icon name="back" className="" /> {t.reader.back}
        </button>
        <span className="kind">{t.typesShort[m.type]}</span>
        <AppName actor={m.actor} />
        <span className="spacer" />
        <button type="button" className="btn small" onClick={onEdit}>{t.reader.edit}</button>
        <MoreMenu label={t.reader.more}>{shut => <>
          {m.status === "active" && <button type="button" role="menuitem" className="btn ghost small" onClick={() => { shut(); onArchive(); }}>{t.editor.archive}</button>}
          {m.status === "archived" && <button type="button" role="menuitem" className="btn ghost small" onClick={() => { shut(); onRestore(); }}>{t.editor.restore}</button>}
          <button type="button" role="menuitem" className="btn ghost small danger" onClick={() => { shut(); onDelete(); }}>{t.editor.delete}</button>
        </>}</MoreMenu>
        <button type="button" className="btn ghost small icon-btn reader-close" onClick={onClose} aria-label={t.reader.close} title={t.reader.close}>✕</button>
      </div>

      <MiniWeb m={m} links={links} onWeb={onWeb} />

      <div className="stack" style={{ gap: ".6rem" }}>
        <h2 className="reader-title" id="reader-title" ref={titleRef} tabIndex={-1}>{m.summary}</h2>
        {m.body ? <p className="reader-body">{m.body}</p> : null}
        <p className="reader-meta">{t.reader.meta(m.actor === "web" || m.actor === "web app" ? t.memories.you : m.actor, t.ago(m.created_at), m.fire_count)}</p>
        {m.status === "archived" && <p className="pill warn">{t.reader.archivedNote}</p>}
        {m.type === "procedural" && m.status === "active" && !m.owner_approved && <p className="pill warn">{t.memories.ruleUnapproved}</p>}
        <SharedBy id={m.id} />
        <FromMeeting id={m.id} />
      </div>

      <section aria-labelledby="reader-cues">
        <h3 id="reader-cues">{t.reader.cues}</h3>
        <span className="hint">{t.reader.cuesHint}</span>
        <div className="chips" style={{ marginTop: ".4rem" }}>{cues.map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}</div>
      </section>

      <LinksSection key={m.id} id={m.id} staged={m.status === "staged"} onOpen={onOpen} title={t.reader.linked} onLoaded={setLinks} />
      {deep && <About m={deep} />}
      {sharing && m.status === "active" && <ShareSection id={m.id} />}
    </section>
  );
}

/** A small menu of actions. It opens over the page, not inside the panel that
 *  holds its button, so a scrolling or narrow panel can't cut it off, and it
 *  always fits on the screen: below the button, or above it when there's no room. */
function MoreMenu({ label, children }: { label: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const close = useCallback((focusButton = false) => { setOpen(false); if (focusButton) button.current?.focus(); }, []);
  useLayoutEffect(() => {
    const b = button.current, p = pop.current;
    if (!open || !b || !p) return;
    const r = b.getBoundingClientRect(), w = p.offsetWidth, h = p.offsetHeight;
    const vw = document.documentElement.clientWidth || window.innerWidth, vh = window.innerHeight;
    const below = r.bottom + 6, above = r.top - 6 - h;
    p.style.top = `${below + h <= vh - 8 || above < 8 ? Math.max(8, Math.min(below, vh - 8 - h)) : above}px`;
    p.style.left = `${Math.max(8, Math.min(r.right - w, vw - 8 - w))}px`;
    p.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      const el = e.target as Node;
      if (!pop.current?.contains(el) && !button.current?.contains(el)) close();
    };
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(true); } };
    // Scrolling the page moves the button away from the menu, so it closes; scrolling
    // inside the menu doesn't. A resize always closes it: its place no longer fits.
    const scrolled = (e: Event) => { if (!(e.target instanceof Node) || !pop.current?.contains(e.target)) close(); };
    const resized = () => close();
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", resized);
    };
  }, [open, close]);
  return (
    <div className="menu">
      <button ref={button} type="button" className="btn small icon-btn" aria-label={label} title={label}
        aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)}><Icon name="dots" className="" /></button>
      {open && <div ref={pop} className="menu-pop" role="menu" aria-label={label} data-testid="menu-pop">{children(() => close(true))}</div>}
    </div>
  );
}

/** One memory in the middle and the memories linked to it, on the night sky. */
function MiniWeb({ m, links, onWeb }: { m: Memory; links: LinkListing | null; onWeb?: () => void }) {
  const { t } = useT();
  const shownLinks = (links?.links ?? []).slice(0, 8);
  const W = 320, H = 170, cx = W / 2, cy = H / 2 - 4;
  const short = (s: string, n = 22) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const spots = shownLinks.map((l, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(shownLinks.length, 1) + (shownLinks.length % 2 ? 0 : Math.PI / shownLinks.length);
    return { l, x: cx + Math.cos(a) * 118, y: cy + Math.sin(a) * 52 };
  });
  return (
    <figure className="mini-web" data-testid="mini-web">
      <div className="mini-web-head">
        <h3>{t.reader.web}</h3>
      </div>
      <div className="mini-web-stage">
        <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
          {spots.map(({ l, x, y }) => <line key={l.id} x1={cx} y1={cy} x2={x} y2={y}
            stroke={l.type === "contradicts" ? "#f87171" : "rgba(226,232,240,.6)"} strokeWidth="1.4" strokeDasharray={l.type === "contradicts" ? "5 4" : undefined} />)}
          {spots.map(({ l, x, y }) => <g key={`n${l.id}`}>
            <circle cx={x} cy={y} r="5" fill="rgb(147,197,253)" />
            <text x={x} y={y + 17} textAnchor="middle" fontSize="10" fill="#e8eef7">{short(l.other.summary)}</text>
          </g>)}
          <circle cx={cx} cy={cy} r="14" fill="rgba(168,152,255,.22)" />
          <circle cx={cx} cy={cy} r="7.5" fill="#a898ff" stroke="#fff" strokeWidth="1.5" />
          {!spots.length && <text x={cx} y={cy + 30} textAnchor="middle" fontSize="10.5" fill="#a9b8ce">{short(m.summary, 40)}</text>}
        </svg>
        {onWeb && <button type="button" className="btn small icon-btn" onClick={onWeb} aria-label={t.reader.openWeb} title={t.reader.openWeb}><Icon name="expand" className="" /></button>}
      </div>
      <figcaption>{links && (links.links.length ? t.reader.webSome(links.links.length) : t.reader.webAlone)}</figcaption>
    </figure>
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

function Editor({ draft, sharing: _sharing, onClose, onSave, onRuleChange, reauth }: {
  /** The page's own, so the password is asked for once however many rules are opened. */
  reauth: ReturnType<typeof useReauth>;
  draft: Draft; sharing: boolean; onClose: () => void; onSave: (d: Draft) => Promise<void>; onRuleChange: () => void;
}) {
  const api = useApi();
  const { t } = useT();
  const [d, setD] = useState(draft);
  const [pendingCue, setPendingCue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!d.cues.length) { setError(t.editor.needCue); return; }
    setBusy(true);
    try { await onSave(d); } catch (err: any) { await failed(err); } finally { setBusy(false); }
  }
  /** Edited elsewhere since this editor opened: shows that text beside what was typed, and the next Save or approval is about it.
   *  When another memory took this one's place, only choosing to edit that one goes on. */
  const [theirs, setTheirs] = useState<Awaited<ReturnType<typeof changedMemory>>>(null);
  async function failed(err: any) {
    const now = await changedMemory(err, api);
    if (!now) { setError(err.message); return; }
    setError(null); setTheirs(now);
    if (now.code === "memory_changed") setD(v => ({ ...v, seen: seenOf(now.m), owner_approved: now.m.owner_approved, status: now.m.status }));
    if (now.code === "memory_exists") setD(v => ({ ...v, seen: seenOf(now.m) }));
  }
  function takeTheirs(m: Memory) {
    setD(v => ({ ...v, id: m.id, seen: seenOf(m), owner_approved: m.owner_approved, status: m.status, summary: m.summary, body: m.body ?? "", type: m.type, salience: m.salience,
      cues: m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text) }));
    setTheirs(null);
  }
  // Esc, Cancel or a tap beside the drawer ask before throwing away what was typed;
  // with nothing changed they just close.
  const changed = d.summary !== draft.summary || d.body !== draft.body || d.type !== draft.type || d.salience !== draft.salience
    || d.cues.join("\n") !== draft.cues.join("\n") || !!pendingCue.trim();
  const leave = useRef<() => void>(() => {});
  leave.current = () => { if (!changed || confirm(t.editor.discard)) onClose(); };
  const drawer = useRef<HTMLFormElement>(null);
  const confirming = useRef<HTMLDivElement>(null);
  const cancelConfirm = useRef(reauth.cancel);
  cancelConfirm.current = reauth.cancel;
  useEffect(() => {
    // Focus moves into the drawer, stays there while it is open, and goes back where it was.
    const opener = document.activeElement as HTMLElement | null;
    if (!drawer.current?.contains(document.activeElement)) drawer.current?.querySelector<HTMLElement>("input, textarea, select, button")?.focus();
    const key = (e: globalThis.KeyboardEvent) => {
      // While the password is asked for, the keys belong to that box: Esc closes it, not the editor.
      const box = confirming.current ?? drawer.current;
      if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); if (confirming.current) cancelConfirm.current(); else leave.current(); return; }
      if (e.key !== "Tab" || !box) return;
      const all = [...box.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter(el => !(el as HTMLButtonElement).disabled && el.tabIndex >= 0 && !el.closest("[hidden], [inert]"));
      if (!all.length) return;
      const first = all[0], last = all[all.length - 1], at = document.activeElement;
      const inside = at instanceof Node && box.contains(at);
      if (e.shiftKey && (at === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === last || !inside)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("keydown", key); if (opener?.isConnected) opener.focus(); };
  }, []);
  async function toggleRule(approved: boolean) {
    setBusy(true);
    try {
      const m = await reauth.run(step => api<Memory>(`/memories/${d.id}/standing-rule`, { ...step, body: { approved, seen: d.seen } }));
      if (!m) return;
      // Approving moves the version by one. Further than that, something else changed too, and the next Save says so.
      const same = d.seen && m.version <= d.seen.version + 1;
      setD({ ...d, owner_approved: m.owner_approved, ...(same ? { seen: seenOf(m) } : {}) }); setError(null); setTheirs(null); onRuleChange();
    } catch (err: any) { await failed(err); } finally { setBusy(false); }
  }
  return (
    <div className="overlay" onClick={() => leave.current()}>
      <form ref={drawer} className="drawer stack" onClick={e => e.stopPropagation()} onSubmit={submit} aria-label={t.editor.label}
        role="dialog" aria-modal="true">
        <h2>{d.id ? t.editor.edit : t.editor.create}</h2>
        <label>{t.editor.summary}<input required maxLength={500} value={d.summary} readOnly={busy} onChange={e => setD({ ...d, summary: e.target.value })}
          placeholder={t.editor.summaryPlaceholder} /></label>
        <label>{t.editor.cues}
          <span className="hint">{t.editor.cuesHint}</span>
          <CueEditor cues={d.cues} onChange={cues => setD({ ...d, cues })} onPending={setPendingCue} saving={busy} />
        </label>
        <label>{t.editor.details}<textarea rows={5} value={d.body} readOnly={busy} onChange={e => setD({ ...d, body: e.target.value })} placeholder={t.editor.optional} /></label>
        <div className="grid2">
          <label>{t.editor.kind}
            <select value={d.type} disabled={busy} onChange={e => setD({ ...d, type: e.target.value as MemoryType })}>
              {(Object.keys(t.types) as MemoryType[]).map(k => <option key={k} value={k}>{t.types[k]}</option>)}
            </select>
          </label>
          <label>{t.editor.importance(Math.round(d.salience * 100))}
            <input type="range" min={0} max={100} step={5} value={Math.round(d.salience * 100)} disabled={busy} onChange={e => setD({ ...d, salience: Number(e.target.value) / 100 })} />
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
        <ErrorNote error={error} />
        {theirs && <ChangedNote says={theirs.code === "memory_replaced" ? t.editor.replaced : theirs.code === "memory_exists" ? t.editor.exists : t.editor.changed} m={theirs.m}>
          <div className="actions"><button className="btn" type="button" disabled={busy} onClick={() => takeTheirs(theirs.m)}>
            {theirs.code === "memory_changed" ? t.editor.useSaved : t.editor.editThat}</button></div>
        </ChangedNote>}
        <div className="actions">
          <button className="btn primary" disabled={busy} type="submit">{t.editor.save}</button>
          <button className="btn ghost" type="button" onClick={() => leave.current()}>{t.editor.cancel}</button>
        </div>
      </form>
      {reauth.prompt && <div ref={confirming} className="drawer-confirm" onClick={e => e.stopPropagation()}>{reauth.prompt}</div>}
    </div>
  );
}

/** The meeting a summary came from, with a link back to it on Meeting room. */
function FromMeeting({ id }: { id: string }) {
  const api = useApi();
  const { t } = useT();
  const [m, setM] = useState<{ id: string; topic: string } | null>(null);
  useEffect(() => {
    setM(null);
    api<{ meeting: { id: string; topic: string } | null }>(`/memories/${id}/meeting`).then(r => setM(r.meeting)).catch(() => setM(null));
  }, [id]);
  if (!m) return null;
  return <p className="muted small" data-testid="from-meeting">
    {t.rooms.fromMeeting(m.topic)} <Link to={`/rooms?room=${m.id}`}>{t.rooms.seeMeeting}</Link>
  </p>;
}

/** Where a memory came from, when a friend shared it. */
function SharedBy({ id }: { id: string }) {
  const api = useApi();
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
  const api = useApi();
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
            {friends.filter(f => f.username).map(f => <option key={f.username!} value={f.username!}>{show(f, f.nickname)}</option>)}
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
function LinksSection({ id, staged, onOpen, title, onLoaded }: {
  id: string; staged: boolean; onOpen: (id: string) => void; title?: string; onLoaded?: (l: LinkListing) => void;
}) {
  const api = useApi();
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
  const locked = useLocked(busy);   // the form is emptied when its link is saved

  const load = useCallback(async () => {
    try { const l = await api<LinkListing>(`/memories/${id}/links`); setListing(l); onLoaded?.(l); setError(null); }
    catch (e: any) { setError(e.message); }
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [load]);

  // Each search, and each reset, takes a new turn: only the newest search's answer is shown,
  // so a slow answer for an older query never replaces the one for what is typed now.
  const findTurn = useRef(0);
  function reset() { findTurn.current++; setAdding(false); setQuery(""); setFound(null); setOther(null); setType("related"); setNote(""); }
  async function find() {
    const turn = ++findTurn.current;
    if (!query.trim()) { setFound(null); return; }
    try {
      const r = await api<{ hits: Hit[] }>(`/search?q=${encodeURIComponent(query)}`);
      if (turn !== findTurn.current) return;
      setFound(r.hits.filter(h => h.id !== id).slice(0, 6)); setError(null);
    } catch (e: any) { if (turn === findTurn.current) setError(e.message); }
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
      <h3>{title ?? t.links.title}{listing && listing.links.length > 0 && <span className="count muted"> {listing.links.length}</span>}</h3>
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
          <div className="stack" data-testid="link-add" {...locked}>
            {!other ? (
              <div className="link-pick">
                <label>{t.links.find}
                  <div className="row-form">
                    <input type="search" value={query} placeholder={t.links.findPlaceholder} onChange={e => { findTurn.current++; setQuery(e.target.value); setFound(null); }}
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
                <input maxLength={300} value={note} readOnly={busy} placeholder={t.links.notePlaceholder} onChange={e => setNote(e.target.value)} />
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
function Timeline({ onOpen, reloads, openId, allActive }: { onOpen: (id: string) => void; reloads: number; openId?: string | null; allActive: number | null }) {
  const api = useApi();
  const { t, lang } = useT();
  const [around, setAround] = useState(() => localDay());
  const [days, setDays] = useState(7);
  const [rows, setRows] = useState<TimelineRow[] | null>(null);
  // The window (date and days) the rows on screen belong to. Rows from another
  // window are never drawn: while a new date loads there is nothing old to click.
  const [rowsFor, setRowsFor] = useState("");
  const windowKey = `${around}|${days}`;
  const [inWindow, setInWindow] = useState(0);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // Nothing from an earlier window stays on screen, or is counted, once it no longer applies.
    const clear = () => { setRows(null); setMore(false); setInWindow(0); setRowsFor(""); };
    const at = new Date(`${around}T12:00:00`);
    if (Number.isNaN(at.getTime())) { clear(); setLoading(false); setError(null); return; }
    setLoading(true);
    api<{ rows: TimelineRow[]; more: boolean; total?: number }>(`/timeline?around=${encodeURIComponent(at.toISOString())}&days=${days}`)
      .then(r => { if (live) { setRows(r.rows); setRowsFor(`${around}|${days}`); setMore(r.more); setInWindow(r.total ?? r.rows.length); setError(null); } })
      .catch(e => { if (live) { clear(); setError(e.message); } })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [around, days, reloads]);

  const current = rowsFor === windowKey;
  const groups = new Map<string, TimelineRow[]>();
  for (const r of current ? rows ?? [] : []) {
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
      <p className="muted small">{t.timeline.lead}</p>
      {loading && <Loading />}
      {rows && !loading && <p className="muted small" role="status" data-testid="timeline-count">
        {more ? t.timeline.countSome(rows.length, inWindow) : t.timeline.count(inWindow)}{allActive !== null && ` ${t.timeline.ofAll(allActive)}`}
      </p>}
      {rows && current && !loading && rows.length === 0 && <Empty title={t.timeline.empty} />}
      <ol className="days">
        {[...groups].map(([day, items]) => (
          <li key={day}>
            <h3 className="day">{day}</h3>
            <ul>{items.map(r => (
              <li key={r.id}><button className={`row${r.id === openId ? " selected" : ""}`} aria-current={r.id === openId ? "true" : undefined} data-memory={r.id}
                disabled={loading} onClick={() => onOpen(r.id)}>
                <span className="row-title">{r.summary}</span>
                <span className="row-meta">{new Date(r.created_at).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" })} · {t.types[r.type]}</span>
              </button></li>
            ))}</ul>
          </li>
        ))}
      </ol>
      {more && current && <p className="muted small">{t.timeline.more}</p>}
    </div>
  );
}
