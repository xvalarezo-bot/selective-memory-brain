import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useApi, ApiError, type Room, type Turn } from "../api";
import { useT, type Strings } from "../i18n";
import { AppName, CueEditor, ErrorNote, Link, Loading } from "../ui";

interface RoomView {
  room: Room; turns: Turn[];
  presence: { actor: string; last_seen_seq: number; last_seen_at: string }[];
  consensus: { all_ready: boolean; detail: string; participants: Record<string, boolean>; missing?: string[] };
}

/** The longest app name: the longest name a post is recorded under; the server holds the same limit. */
const NAME_MAX = 64;
/** The most apps one meeting can invite; the server holds the same limit. */
const MAX_INVITED = 8;
/** Apps offered in the picker before any is connected. */
const COMMON_APPS = ["Claude", "ChatGPT", "Gemini", "Grok"];
/** The name a connection posts under when the server didn't say: its name
 *  without any (bracketed) part, as the server records it. Kept in step with
 *  actorFromLabel and boundActor on the server by a test. */
export function postingName(name: string): string {
  const v = name.replace(/\(.*?\)/g, "").replace(/\s+/g, " ").trim().slice(0, 64).trim() || "assistant";
  const skeleton = v.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z]+/g, "");
  return ["chair", "owner", "user", "you", "system", "admin", "human"].includes(skeleton) ? `${v} app`.slice(0, 64) : v;
}
const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();
/** The past meeting named in the address (?room=<id>), from a summary's link. */
const roomInUrl = () => {
  const id = new URLSearchParams(window.location.search).get("room");
  return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
};

export function RoomsPage({ appBlocked }: { appBlocked: boolean }) {
  const api = useApi();
  const { t } = useT();
  const [rooms, setRooms] = useState<Room[] | null>(null);
  const [closed, setClosed] = useState<Room | null>(null);
  const [topic, setTopic] = useState("");
  const [opening, setOpening] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Who the chair asks to take part, and the names offered: common apps and connected ones.
  const [invited, setInvited] = useState<string[]>([]);
  const [offered, setOffered] = useState<string[]>(COMMON_APPS);
  const [other, setOther] = useState("");
  const [wanted] = useState(roomInUrl);
  const [extra, setExtra] = useState<Room | null>(null);
  useEffect(() => {
    // An app posts under its connection's name, so the connected names come first;
    // the common ones are offered only when nothing is connected yet.
    // Each is offered under the name its posts are recorded under, so the
    // meeting counts its TURN; read-only connections can't post and aren't offered.
    type Conn = { name: string; actor?: string; scope?: string };
    api<{ personal?: Conn[]; apps?: Conn[] }>("/tokens").then(r => {
      const names: string[] = [];
      for (const c of [...(r.apps ?? []), ...(r.personal ?? [])]) {
        if (!c.name?.trim() || c.scope === "read") continue;
        const as = (c.actor?.trim() || postingName(c.name)).replace(/\s+/g, " ").trim();
        if (!names.some(o => same(o, as))) names.push(as);
      }
      if (names.length) setOffered(prev => [...names, ...prev.filter(p => !COMMON_APPS.includes(p) && !names.some(n => same(n, p)))]);
    }).catch(() => { /* the common names are enough */ });
  }, []);
  const toggle = (name: string) => setInvited(list => list.some(n => same(n, name))
    ? list.filter(n => !same(n, name)) : list.length >= MAX_INVITED ? list : [...list, name]);
  function addOther() {
    const name = other.replace(/\s+/g, " ").trim();
    if (!name || invited.length >= MAX_INVITED) return;
    if (!offered.some(o => same(o, name))) setOffered(list => [...list, name.slice(0, NAME_MAX)]);
    if (!invited.some(n => same(n, name))) setInvited(list => [...list, name.slice(0, NAME_MAX)]);
    setOther("");
  }

  const load = useCallback(async () => {
    try {
      setRooms((await api<{ rooms: Room[] }>("/rooms")).rooms);
      setError(null);
    } catch (e: any) { setError(e.message); }
  }, []);
  const onClosed = useCallback((room: Room) => {
    setClosed(room);
    void load();
  }, [load]);
  useEffect(() => { void load(); }, [load]);

  async function openMeeting(e: FormEvent) {
    e.preventDefault();
    if (opening || !topic.trim()) return;
    setOpening(true); setError(null);
    try {
      const { room } = await api<{ room: Room }>("/rooms", { body: invited.length ? { topic: topic.trim(), invited } : { topic: topic.trim() } });
      setRooms(previous => [room, ...(previous ?? []).filter(r => r.state === "closed")]);
      setClosed(null); setTopic(""); setInvited([]);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 429 ? t.rooms.rateError : t.rooms.openError);
    } finally { setOpening(false); }
  }

  async function removeCard(room: Room) {
    if (room.state !== "closed" || !confirm(room.summary_memory_id ? t.rooms.removeConfirm(room.topic) : t.rooms.removeConfirmNoSummary(room.topic))) return;
    setDeleting(true);
    try {
      await api(`/rooms/${room.id}`, { method: "DELETE" });
      await load();
    } catch (e: any) { setError(e.message); }
    finally { setDeleting(false); }
  }

  // A summary's link names its meeting: keep that one in the list even when it is older than the last five.
  useEffect(() => {
    if (!wanted || !rooms || rooms.some(r => r.id === wanted)) return;
    api<{ room: Room }>(`/rooms/${wanted}`).then(r => setExtra(r.room)).catch(() => setExtra(null));
  }, [wanted, rooms]);
  const live = rooms?.find(r => r.state !== "closed");
  const recent = (rooms ?? []).filter(r => r.state === "closed")
    .sort((a, b) => Date.parse(b.closed_at!) - Date.parse(a.closed_at!)).slice(0, 5);
  const target = wanted ? (rooms ?? []).find(r => r.id === wanted && r.state === "closed") ?? (extra?.state === "closed" ? extra : null) : null;
  const past = target && !recent.some(r => r.id === target.id) ? [...recent, target] : recent;
  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.rooms.title}</h1>
        <p className="muted">{t.rooms.lead}</p>
      </div></header>
      <ErrorNote error={error} onRetry={!rooms ? () => { setError(null); void load(); } : undefined} />
      {!rooms && !error && <Loading />}
      {live && <RoomDetail key={live.id} id={live.id} appBlocked={appBlocked} onClosed={onClosed} onGone={load} />}
      {rooms && !live && <>
        {closed && <p className="ok" role="status">{t.rooms.closedNote(t.ago(closed.closed_at), closed.closed_by)}</p>}
        <form className="card stack" onSubmit={openMeeting}>
          <label htmlFor="meeting-topic">{t.rooms.topic}</label>
          <div className="row-form">
            <input id="meeting-topic" aria-label={t.rooms.topic} required maxLength={200} disabled={opening} value={topic}
              onChange={e => setTopic(e.target.value)} aria-describedby="meeting-hint" />
            <button className="btn primary" type="submit" disabled={opening || !topic.trim()}>{t.rooms.open}</button>
          </div>
          <p id="meeting-hint" className="muted small">{t.rooms.startHint}</p>
          <fieldset className="invite" data-testid="room-invite" disabled={opening}>
            <legend>{t.rooms.invite}</legend>
            <p className="muted small" id="invite-hint">{t.rooms.inviteHint}</p>
            <div className="invite-apps">
              {[...offered, ...invited.filter(n => !offered.some(o => same(o, n)))].map(name => {
                const on = invited.some(n => same(n, name));
                return <label key={name} className={on ? "invite-app on" : "invite-app"}>
                  <input type="checkbox" checked={on} disabled={!on && invited.length >= MAX_INVITED} onChange={() => toggle(name)} />
                  <span>{name}</span>
                </label>;
              })}
            </div>
            <div className="row-form">
              <input aria-label={t.rooms.otherApp} placeholder={t.rooms.otherApp} maxLength={NAME_MAX} value={other}
                onChange={e => setOther(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addOther(); } }} />
              <button className="btn" type="button" onClick={addOther} disabled={!other.trim() || invited.length >= MAX_INVITED}>{t.rooms.addApp}</button>
            </div>
            {invited.length >= MAX_INVITED && <p className="muted small" role="status">{t.rooms.inviteMax(MAX_INVITED)}</p>}
          </fieldset>
        </form>
      </>}
      {past.length > 0 && <details className="past card" open={target ? true : undefined}>
        <summary>{t.rooms.past} <span className="pill">{past.length}</span></summary>
        {past.map(r => <div className={r.id === target?.id ? "past-row wanted" : "past-row"} key={r.id} id={`room-${r.id}`}
          data-testid={r.id === target?.id ? "room-wanted" : undefined} aria-current={r.id === target?.id ? "true" : undefined}>
          <div><strong>{r.topic}</strong><div className="muted small">{t.rooms.state.closed} · {t.ago(r.closed_at)}</div></div>
          <div className="actions">
            {r.summary_memory_id && <Link className="btn small" to={`/memories?m=${r.summary_memory_id}`}>{t.rooms.summary}</Link>}
            <button className="btn small danger" disabled={deleting} onClick={() => removeCard(r)}>{t.rooms.remove}</button>
          </div>
        </div>)}
      </details>}
    </section>
  );
}

function RoomDetail({ id, appBlocked, onClosed, onGone }: {
  id: string; appBlocked: boolean; onClosed: (room: Room) => void; onGone: () => void;
}) {
  const api = useApi();
  const { t } = useT();
  const [view, setView] = useState<RoomView | null>(null);
  const [note, setNote] = useState("");
  const [closing, setClosing] = useState(false);
  const [summary, setSummary] = useState("");
  const [cues, setCues] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api<RoomView>(`/rooms/${id}`);
      if (next.room.state === "closed") onClosed(next.room);
      setView(next);
    }
    catch (e: any) { setError(e.message); }
  }, [id, onClosed]);
  useEffect(() => {
    void load();
    const t = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 5000);
    return () => clearInterval(t);
  }, [load]);

  const [busy, setBusy] = useState(false);
  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await fn(); await load(); return true; }
    catch (e: any) { setError(e.message); return false; }
    finally { setBusy(false); }
  }
  async function sendNote(e: FormEvent) {
    e.preventDefault();
    if (!note.trim()) return;
    if (await act(() => api(`/rooms/${id}/note`, { body: { content: note } }))) setNote(v => v === note ? "" : v);
  }
  async function close(e: FormEvent) {
    e.preventDefault();
    await act(() => api(`/rooms/${id}/close`, { body: { summary, cues } }));
  }
  async function discard() {
    if (!confirm(t.rooms.discardConfirm)) return;
    try { await api(`/rooms/${id}`, { method: "DELETE" }); onGone(); } catch (e: any) { setError(e.message); }
  }

  if (!view) return <div className="card">{!error && <p className="muted">{t.rooms.loading}</p>}<ErrorNote error={error} onRetry={() => { setError(null); void load(); }} /></div>;
  const { room, turns, presence, consensus } = view;
  const live = room.state !== "closed";
  return (
    <div className="card room" data-testid="room-detail">
      <div className="room-head">
        <h2>{room.topic}</h2>
        <span className={`state ${room.state}`}>{room.state === "closing" ? t.rooms.closingApproved : t.rooms.state[room.state]}</span>
      </div>
      {live && (
        <div className="readiness">
          {room.invited?.length ? <p className="muted small" data-testid="room-invited">{t.rooms.invited(room.invited)}</p> : null}
          <strong role="status">{readiness(consensus.participants, consensus.missing ?? [], t)}</strong>
          <div className="participants">
            {Object.entries(consensus.participants).map(([actor, ready]) => (
              <span className="participant" key={actor}>
                <AppName actor={actor} />
                <span className={ready ? "pill ready" : "pill warn"}>{t.rooms.ready(ready)}</span>
              </span>
            ))}
            {(consensus.missing ?? []).map(actor => (
              <span className="participant" key={`missing-${actor}`}>
                <AppName actor={actor} />
                <span className="pill warn">{t.rooms.notHereYet}</span>
              </span>
            ))}
          </div>
          {presence.length > 0 && <p className="muted small">{t.rooms.inRoom(presence.map(p => t.rooms.readUpTo(p.actor, p.last_seen_seq)))}</p>}
        </div>
      )}
      {!live && <p className="muted small">{t.rooms.closedNote(t.ago(room.closed_at), room.closed_by)}</p>}

      <ol className="turns">
        {turns.map(turn => (
          <li key={turn.seq} className={`turn ${turn.post_type.toLowerCase()}`}>
            <div className="turn-head">
              <strong>{turn.post_type === "CHAIR" ? t.rooms.you : turn.actor}</strong>
              <span className="muted small">#{turn.seq} · {turn.post_type}{turn.ready !== null ? ` · ${t.rooms.ready(turn.ready)}` : ""}{turn.handoff ? ` · ${t.rooms.handoff(turn.handoff)}` : ""} · {t.ago(turn.created_at)}</span>
            </div>
            <pre>{turn.content}</pre>
          </li>
        ))}
        {live && turns.length === 0 && <li className="muted">{t.rooms.noTurns}</li>}
      </ol>
      <ErrorNote error={error} />

      {live && !closing && (
        <>
          <form onSubmit={sendNote} className="row-form">
            <input value={note} onChange={e => setNote(e.target.value)} placeholder={t.rooms.notePlaceholder} aria-label={t.rooms.noteLabel} />
            <button className="btn" type="submit" disabled={busy}>{t.rooms.postNote}</button>
          </form>
          <p className="muted small">{appBlocked ? t.rooms.blocked : t.rooms.closeRule}</p>
          <div className="actions">
            {room.state === "open"
              ? <button className="btn" disabled={busy || appBlocked || !consensus.all_ready} onClick={() => act(() => api(`/rooms/${id}/approve-close`, { body: {} }))}>{t.rooms.letClose}</button>
              : <button className="btn" disabled={busy} onClick={() => act(() => api(`/rooms/${id}/reopen`, { body: {} }))}>{t.rooms.keepOpen}</button>}
            <button className="btn primary" disabled={busy} onClick={() => { setClosing(true); setSummary(""); setCues([room.topic]); }}>{t.rooms.closeAndSave}</button>
            <span className="spacer" />
            <button className="btn danger" disabled={busy} onClick={discard}>{t.rooms.discard}</button>
          </div>
        </>
      )}
      {live && closing && (
        <form onSubmit={close} className="stack">
          <label>{t.rooms.outcome}<textarea required rows={3} value={summary} readOnly={busy} onChange={e => setSummary(e.target.value)} placeholder={t.rooms.outcomePlaceholder} /></label>
          <label>{t.rooms.cues}<CueEditor cues={cues} onChange={setCues} saving={busy} /></label>
          <div className="actions">
            <button className="btn primary" type="submit" disabled={busy}>{t.rooms.saveAndClose}</button>
            <button className="btn ghost" type="button" onClick={() => setClosing(false)}>{t.rooms.cancel}</button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Who the room is waiting on, worked out here so it reads in the page's language. */
function readiness(participants: Record<string, boolean>, missing: string[], t: Strings): string {
  const all = Object.keys(participants);
  if (!all.length) return missing.length ? t.rooms.waitingOn(missing) : t.rooms.noTurnYet;
  const waiting = [...all.filter(a => !participants[a]), ...missing];
  return waiting.length ? t.rooms.waitingOn(waiting) : t.rooms.allReady;
}
