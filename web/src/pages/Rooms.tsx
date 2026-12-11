import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ago, api, type Room, type Turn } from "../api";
import { CueEditor, Empty, ErrorNote } from "../ui";

interface RoomView {
  room: Room; turns: Turn[];
  presence: { actor: string; last_seen_seq: number; last_seen_at: string }[];
  consensus: { all_ready: boolean; detail: string; participants: Record<string, boolean> };
}

export function RoomsPage() {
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
        <h1>Meeting room</h1>
        <p className="muted">When you ask two or more AI apps to work something out together, they take turns here. You chair: read along, add notes, and decide when it closes. The outcome is saved as a memory.</p>
      </div></header>
      <ErrorNote error={error} />
      {rooms.length === 0 && <Empty title="No meetings yet">Ask a connected AI app to “open a meeting room about …”. It will show up here.</Empty>}
      {rooms.length > 0 && (
        <div className="split">
          <div className="list compact">
            {rooms.map(r => (
              <button key={r.id} className={`row ${selected === r.id ? "selected" : ""}`} onClick={() => setSelected(r.id)}>
                <span className="row-title">{r.topic}</span>
                <span className="row-meta"><span className={`state ${r.state}`}>{r.state}</span> · opened by {r.opened_by} · {ago(r.opened_at)}</span>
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
    if (!confirm("Delete this meeting and its turns? Nothing is saved.")) return;
    try { await api(`/rooms/${id}`, { method: "DELETE" }); onGone(); } catch (e: any) { setError(e.message); }
  }

  if (!view) return <div className="card"><p className="muted">Loading…</p><ErrorNote error={error} /></div>;
  const { room, turns, presence, consensus } = view;
  const live = room.state !== "closed";
  return (
    <div className="card room" data-testid="room-detail">
      <div className="room-head">
        <h2>{room.topic}</h2>
        <span className={`state ${room.state}`}>{room.state === "closing" ? "closing approved" : room.state}</span>
      </div>
      {live && (
        <p className="muted small">
          {consensus.detail}.{" "}
          {presence.length > 0 && <>In the room: {presence.map(p => `${p.actor} (read up to #${p.last_seen_seq})`).join(", ")}.</>}
        </p>
      )}
      {!live && <p className="muted small">Closed {ago(room.closed_at)} by {room.closed_by}. The outcome was saved as a memory and the turns were cleared.</p>}

      <ol className="turns">
        {turns.map(t => (
          <li key={t.seq} className={`turn ${t.post_type.toLowerCase()}`}>
            <div className="turn-head">
              <strong>{t.post_type === "CHAIR" ? "You (chair)" : t.actor}</strong>
              <span className="muted small">#{t.seq} · {t.post_type}{t.ready !== null ? ` · ready: ${t.ready ? "yes" : "no"}` : ""}{t.handoff ? ` · handoff: ${t.handoff}` : ""} · {ago(t.created_at)}</span>
            </div>
            <pre>{t.content}</pre>
          </li>
        ))}
        {live && turns.length === 0 && <li className="muted">No turns yet.</li>}
      </ol>
      <ErrorNote error={error} />

      {live && !closing && (
        <>
          <form onSubmit={sendNote} className="row-form">
            <input value={note} onChange={e => setNote(e.target.value)} placeholder="Add a note as chair" aria-label="Chair note" />
            <button className="btn" type="submit">Post note</button>
          </form>
          <div className="actions">
            {room.state === "open"
              ? <button className="btn" onClick={() => act(() => api(`/rooms/${id}/approve-close`, { body: {} }))}>Let them close</button>
              : <button className="btn" onClick={() => act(() => api(`/rooms/${id}/reopen`, { body: {} }))}>Keep it open</button>}
            <button className="btn primary" onClick={() => { setClosing(true); setSummary(""); setCues([room.topic]); }}>Close and save outcome</button>
            <span className="spacer" />
            <button className="btn danger" onClick={discard}>Discard</button>
          </div>
        </>
      )}
      {live && closing && (
        <form onSubmit={close} className="stack">
          <label>Outcome<textarea required rows={3} value={summary} onChange={e => setSummary(e.target.value)} placeholder="What was decided" /></label>
          <label>Cues<CueEditor cues={cues} onChange={setCues} /></label>
          <div className="actions">
            <button className="btn primary" type="submit">Save and close</button>
            <button className="btn ghost" type="button" onClick={() => setClosing(false)}>Cancel</button>
          </div>
        </form>
      )}
    </div>
  );
}
