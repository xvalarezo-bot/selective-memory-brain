import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type Room, type Turn } from "../api";
import { useT, type Strings } from "../i18n";
import { CueEditor, Empty, ErrorNote } from "../ui";

interface RoomView {
  room: Room; turns: Turn[];
  presence: { actor: string; last_seen_seq: number; last_seen_at: string }[];
  consensus: { all_ready: boolean; detail: string; participants: Record<string, boolean> };
}

export function RoomsPage() {
  const { t } = useT();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = (await api<{ rooms: Room[] }>("/rooms")).rooms;
      setRooms(r); setError(null);
      setSelected(s => s ?? r.find(x => x.state !== "closed")?.id ?? null);
    } catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.rooms.title}</h1>
        <p className="muted">{t.rooms.lead}</p>
      </div></header>
      <ErrorNote error={error} />
      {rooms.length === 0 && <Empty title={t.rooms.emptyTitle}>{t.rooms.emptyBody}</Empty>}
      {rooms.length > 0 && (
        <div className="split">
          <div className="list compact">
            {rooms.map(r => (
              <button key={r.id} className={`row ${selected === r.id ? "selected" : ""}`} onClick={() => setSelected(r.id)}>
                <span className="row-title">{r.topic}</span>
                <span className="row-meta"><span className={`state ${r.state}`}>{t.rooms.state[r.state]}</span> · {t.rooms.openedBy(r.opened_by, t.ago(r.opened_at))}</span>
              </button>
            ))}
          </div>
          {selected && <RoomDetail key={selected} id={selected} onChanged={load} onGone={() => { setSelected(null); void load(); }} />}
        </div>
      )}
    </section>
  );
}

function RoomDetail({ id, onChanged, onGone }: { id: string; onChanged: () => void; onGone: () => void }) {
  const { t } = useT();
  const [view, setView] = useState<RoomView | null>(null);
  const [note, setNote] = useState("");
  const [closing, setClosing] = useState(false);
  const [summary, setSummary] = useState("");
  const [cues, setCues] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setView(await api<RoomView>(`/rooms/${id}`)); setError(null); }
    catch (e: any) { setError(e.message); }
  }, [id]);
  useEffect(() => {
    void load();
    const t = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 5000);
    return () => clearInterval(t);
  }, [load]);

  async function act(fn: () => Promise<unknown>) {
    try { await fn(); await load(); onChanged(); } catch (e: any) { setError(e.message); }
  }
  async function sendNote(e: FormEvent) {
    e.preventDefault();
    if (!note.trim()) return;
    await act(() => api(`/rooms/${id}/note`, { body: { content: note } }));
    setNote("");
  }
  async function close(e: FormEvent) {
    e.preventDefault();
    await act(() => api(`/rooms/${id}/close`, { body: { summary, cues } }));
    setClosing(false);
  }
  async function discard() {
    if (!confirm(t.rooms.discardConfirm)) return;
    try { await api(`/rooms/${id}`, { method: "DELETE" }); onGone(); } catch (e: any) { setError(e.message); }
  }

  if (!view) return <div className="card"><p className="muted">{t.rooms.loading}</p><ErrorNote error={error} /></div>;
  const { room, turns, presence, consensus } = view;
  const live = room.state !== "closed";
  return (
    <div className="card room" data-testid="room-detail">
      <div className="room-head">
        <h2>{room.topic}</h2>
        <span className={`state ${room.state}`}>{room.state === "closing" ? t.rooms.closingApproved : t.rooms.state[room.state]}</span>
      </div>
      {live && (
        <p className="muted small">
          {readiness(consensus.participants, t)}.{" "}
          {presence.length > 0 && t.rooms.inRoom(presence.map(p => t.rooms.readUpTo(p.actor, p.last_seen_seq)))}
        </p>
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
            <button className="btn" type="submit">{t.rooms.postNote}</button>
          </form>
          <div className="actions">
            {room.state === "open"
              ? <button className="btn" onClick={() => act(() => api(`/rooms/${id}/approve-close`, { body: {} }))}>{t.rooms.letClose}</button>
              : <button className="btn" onClick={() => act(() => api(`/rooms/${id}/reopen`, { body: {} }))}>{t.rooms.keepOpen}</button>}
            <button className="btn primary" onClick={() => { setClosing(true); setSummary(""); setCues([room.topic]); }}>{t.rooms.closeAndSave}</button>
            <span className="spacer" />
            <button className="btn danger" onClick={discard}>{t.rooms.discard}</button>
          </div>
        </>
      )}
      {live && closing && (
        <form onSubmit={close} className="stack">
          <label>{t.rooms.outcome}<textarea required rows={3} value={summary} onChange={e => setSummary(e.target.value)} placeholder={t.rooms.outcomePlaceholder} /></label>
          <label>{t.rooms.cues}<CueEditor cues={cues} onChange={setCues} /></label>
          <div className="actions">
            <button className="btn primary" type="submit">{t.rooms.saveAndClose}</button>
            <button className="btn ghost" type="button" onClick={() => setClosing(false)}>{t.rooms.cancel}</button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Who the room is waiting on, worked out here so it reads in the page's language. */
function readiness(participants: Record<string, boolean>, t: Strings): string {
  const all = Object.keys(participants);
  if (!all.length) return t.rooms.noTurnYet;
  const waiting = all.filter(a => !participants[a]);
  return waiting.length ? t.rooms.waitingOn(waiting) : t.rooms.allReady;
}
