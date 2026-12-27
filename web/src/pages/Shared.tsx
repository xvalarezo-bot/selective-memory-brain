import { useCallback, useEffect, useState } from "react";
import { useApi, type IncomingShare, type Me, type ShareListing, type SharePreview } from "../api";
import { Empty, ErrorNote, Loading } from "../ui";
import { useT } from "../i18n";
import { day, useHandle } from "./Friends";

/** Memories friends sent: read one first if you like, then accept it (a new
 *  memory of yours) or decline it, one at a time. Also what you sent, and
 *  what you accepted lately, which you can still remove. */
export function SharedPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
  const { t, lang } = useT();
  const show = useHandle();
  const [list, setList] = useState<ShareListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setList(await api<ShareListing>("/shares")); setError(null); } catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { if (me.sharing) void load(); }, [load, me.sharing]);
  const act = async (f: () => Promise<unknown>, done?: string) => {
    setNote(null);
    try { await f(); setError(null); if (done) setNote(done); await load(); onChange(); } catch (e: any) { setError(e.message); }
  };

  if (!me.sharing) return <section><h1>{t.shared.title}</h1><p className="muted" data-testid="sharing-off">{t.shared.off}</p></section>;
  const sent = list?.outgoing.filter(o => o.status !== "accepted" && o.status !== "not accepted") ?? [];
  const done = list?.outgoing.filter(o => o.status === "accepted" || o.status === "not accepted").slice(0, 10) ?? [];
  return (
    <section data-testid="shared-page">
      <header className="page-head"><div>
        <h1>{t.shared.title}</h1>
        <p className="muted">{t.shared.lead}</p>
      </div></header>
      <ErrorNote error={error} onRetry={!list ? () => { setError(null); void load(); } : undefined} />
      {note && <p className="ok" role="status" data-testid="shared-note">{note}</p>}
      {!list && !error && <Loading />}
      {list && <>
        <h2>{t.shared.waitingTitle}</h2>
        {list.incoming.length === 0
          ? <Empty title={t.shared.none} />
          : <div className="list" data-testid="shares-waiting">{list.incoming.map(s => <Waiting key={s.id} s={s} act={act} />)}</div>}

        {(sent.length > 0 || done.length > 0) && <>
          <h2>{t.shared.sentTitle}</h2>
          <div className="list compact" data-testid="shares-sent">
            {[...sent, ...done].map(o => <article key={o.id} className="row static" data-testid="share-sent">
              <span className="row-title">{o.summary}</span>
              <span className="row-meta">{t.shared.to(show(o.to, o.to.nickname))} · <span className={o.status === "held" ? "pill warn" : "pill"}>{t.shared.status[o.status]}</span></span>
              {o.held && <>
                <span className="row-meta" data-testid="held-sent-by">{t.shared.heldBy(o.held.sent_by)}</span>
                {o.held.body && <pre className="block shared-body" data-testid="held-body">{o.held.body}</pre>}
                {o.held.cues.length > 0 && <div className="chips" aria-label={t.shared.cues}>{o.held.cues.map(c => <span className="chip" key={c}>{c}</span>)}</div>}
                <p className="notice warn">{t.shared.heldNote}</p>
              </>}
              {(o.status === "held" || o.status === "waiting") && <div className="actions">
                {o.status === "held" && <button className="btn small primary" data-testid="share-release"
                  onClick={() => act(() => api(`/shares/${o.id}/release`, { body: {} }))}>{t.shared.release}</button>}
                <button className="btn small ghost" data-testid={o.status === "held" ? "share-deny" : "share-take-back"} onClick={() => act(() => api(`/shares/${o.id}/cancel`, { body: {} }))}>{o.status === "held" ? t.shared.deny : t.shared.takeBack}</button>
              </div>}
            </article>)}
          </div>
        </>}

        {list.accepted.length > 0 && <>
          <h2>{t.shared.acceptedTitle}</h2>
          <div className="list compact" data-testid="shares-accepted">
            {list.accepted.map(a => <article key={a.id} className="row static row-with-action">
              <div className="row">
                <span className="row-title">{a.summary}</span>
                <span className="row-meta">{t.shared.from(show(a.from, a.from.nickname))}{a.decided_at && <> · {day(a.decided_at, lang)}</>}{a.accepted_by && <> · {t.shared.via(a.accepted_by)}</>}</span>
              </div>
              {a.can_undo && <button className="btn small ghost" data-testid="share-undo"
                onClick={() => confirm(t.shared.undoConfirm) && act(() => api(`/shares/${a.id}/undo`, { body: {} }))}>{t.shared.undo}</button>}
            </article>)}
          </div>
        </>}
      </>}
    </section>
  );
}

/** One share waiting for this account: who and what kind, until the owner
 *  asks to read it. Its text shows as the friend's, never as a memory of theirs. */
function Waiting({ s, act }: { s: IncomingShare; act: (f: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const api = useApi();
  const { t, lang } = useT();
  const show = useHandle();
  const [preview, setPreview] = useState<SharePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function read() {
    if (preview) { setPreview(null); return; }
    try { setPreview(await api<SharePreview>(`/shares/${s.id}/preview`)); setError(null); } catch (e: any) { setError(e.message); }
  }
  return (
    <article className="row static" data-testid="share-waiting">
      <span className="row-title">{t.shared.from(show(s.from, s.from.nickname))}</span>
      <span className="row-meta">{t.types[s.type]} · {t.shared.until(day(s.expires_at, lang))}</span>
      {s.status === "staged" && <p className="pill warn">{t.shared.staged(s.accepted_by ?? "")}</p>}
      {preview && <div className="notice stack" data-testid="share-preview">
        <p className="small muted">{t.shared.previewNote}</p>
        <p className="row-title">{preview.summary}</p>
        {preview.body && <pre className="block shared-body">{preview.body}</pre>}
        {preview.cues.length > 0 && <div className="chips" aria-label={t.shared.cues}>{preview.cues.map(c => <span className="chip" key={c}>{c}</span>)}</div>}
      </div>}
      <ErrorNote error={error} />
      <div className="actions">
        <button className="btn small" aria-expanded={!!preview} data-testid="share-read" onClick={read}>{preview ? t.shared.hide : t.shared.read}</button>
        <button className="btn small primary" data-testid="share-accept"
          onClick={() => act(() => api(`/shares/${s.id}/accept`, { body: {} }), t.shared.accepted)}>{s.status === "staged" ? t.shared.approve : t.shared.accept}</button>
        <button className="btn small ghost" onClick={() => act(() => api(`/shares/${s.id}/decline`, { body: {} }))}>{t.shared.decline}</button>
      </div>
    </article>
  );
}
