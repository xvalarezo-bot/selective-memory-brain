import { useCallback, useEffect, useRef, useState } from "react";
import { useApi, type LibraryListing, type LibraryRequest } from "../api";
import { AppName, ErrorNote } from "../ui";
import { useT } from "../i18n";

/** Apps that asked to read the whole library, on Review: the owner answers
 *  each request once, and can take a yes back while it lasts. It is never part
 *  of a bulk decision, and there is no always-allow. `open` is how many /me
 *  counted, so the page asks for them only when there are any. */
export function LibraryAsks({ open, paused, onChange, onShown }: { open: number; paused: boolean; onChange: () => void; onShown: (n: number) => void }) {
  const api = useApi();
  const { t, lang } = useT();
  const [list, setList] = useState<LibraryListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try { setList(await api<LibraryListing>("/library")); setError(null); setLoadFailed(false); }
    catch (e: any) { setError(e.message); setLoadFailed(true); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (open) void load(); else setList(null); }, [open, load]);
  const shown = list?.requests.length ?? 0;
  useEffect(() => { onShown(shown); }, [shown, onShown]);

  async function answer(r: LibraryRequest, what: "approve" | "deny" | "stop") {
    if (busy) return;
    setBusy(true); setNotice(null); setError(null);
    let failed: string | null = null, said: string | null = null;
    try {
      await api(`/library/${r.id}/${what}`, { body: {} });
      said = what === "approve" ? t.library.approved(r.app) : what === "deny" ? t.library.denied(r.app) : t.library.stopped(r.app);
    } catch (e: any) { failed = e.message; }
    await load();
    // Said once the list shows it too. Reading the list clears what went wrong before.
    setNotice(said);
    if (failed) setError(failed);
    onChange();
    setBusy(false);
    // The button just pressed may be gone: a keyboard goes on from here, not from the top of the page.
    title.current?.focus();
  }

  const at = (iso: string) => new Date(iso).toLocaleString(lang, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const size = list?.size;
  if (!shown && !notice && !error) return null;
  return (
    <section className="list library-asks" aria-labelledby="library-asks" aria-busy={busy} data-testid="library-asks">
      <h2 id="library-asks" ref={title} tabIndex={-1}>{t.library.title}</h2>
      <ErrorNote error={error} onRetry={loadFailed ? () => { void load(); } : undefined} />
      <div aria-live="polite">{notice && <p className="ok" data-testid="library-notice">{notice}</p>}</div>
      {list?.requests.map(r => (
        <article key={r.id} className="row static review-item" aria-labelledby={`library-${r.id}`} data-testid={`library-${r.status}`}>
          <h3 className="row-title" id={`library-${r.id}`}>{r.status === "waiting" ? t.library.asks(r.app) : r.status === "done" ? t.library.hasRead(r.app) : t.library.mayRead(r.app)}</h3>
          <span className="row-meta"><AppName actor={r.app} /> · {r.status === "waiting" ? t.library.asked(t.ago(r.created_at), at(r.expires_at)) : t.library.until(at(r.expires_at))}</span>
          {r.status === "waiting" ? <>
            {size && <p>{t.library.what(size.active + size.archived, size.active, size.archived)}</p>}
            <p className="muted small">{t.library.terms}</p>
            {paused && <p className="muted small">{t.library.paused}</p>}
            <div className="actions">
              <button className="btn primary small" disabled={busy || paused} data-testid="library-approve" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "approve")}>{t.library.yes}</button>
              <button className="btn danger small" disabled={busy} data-testid="library-deny" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "deny")}>{t.library.no}</button>
            </div>
          </> : <>
            <p>{t.library.given(r.given, r.total ?? 0)}</p>
            {r.status === "approved" && <div className="actions">
              <button className="btn danger small" disabled={busy} data-testid="library-stop" aria-describedby={`library-${r.id}`} onClick={() => void answer(r, "stop")}>{t.library.stop}</button>
            </div>}
          </>}
        </article>
      ))}
    </section>
  );
}
