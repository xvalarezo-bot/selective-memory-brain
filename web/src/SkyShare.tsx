import { useEffect, useRef, useState } from "react";
import { skyCard, type CardStar } from "./skyCard";
import type { Heavens } from "./memorySky";
import type { Strings } from "./i18n";

/** "Share my sky": paints the card on this device, shows it, and only then
 * offers to share or save it, so nobody sends a picture they haven't seen.
 * Nothing is uploaded. Share shows where the device can share a picture. */
export function SkyShare({ stars, heaven, count, disabled, t }: {
  stars: () => CardStar[]; heaven: Heavens; count: string; disabled: boolean; t: Strings;
}) {
  const [open, setOpen] = useState(false);
  const [card, setCard] = useState<{ file: File; picture: string; alt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const s = t.graph.share;

  useEffect(() => {
    if (!open) return;
    let live = true;
    box.current?.showModal?.();
    setCard(null); setError(null);
    (async () => {
      // One frame first, so the window is up before the painting starts.
      await new Promise(done => requestAnimationFrame(done));
      // Encoded once, here: toBlob waits for an idle moment, and behind a moving
      // Sky that took seconds to come.
      const picture = (await skyCard(stars(), heaven, count)).toDataURL("image/png");
      const bytes = Uint8Array.from(atob(picture.split(",")[1]), c => c.charCodeAt(0));
      // The description is of this picture: a count that changes while it is open doesn't touch either.
      if (live) setCard({ file: new File([bytes], "my-memory-sky.png", { type: "image/png" }), picture, alt: s.alt(count) });
    })().catch(() => { if (live) setError(s.failed); });
    return () => { live = false; };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  function close() {
    setOpen(false);
    setCard(null);
    button.current?.focus();
  }
  async function share(file: File) {
    setError(null);
    try { await navigator.share({ files: [file] }); }
    catch (e) { if ((e as Error).name !== "AbortError") setError(s.notShared); }    // closing the share sheet is no error
  }
  function save(file: File) {
    const url = URL.createObjectURL(file);
    Object.assign(document.createElement("a"), { href: url, download: file.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  const shares = !!card && !!navigator.canShare?.({ files: [card.file] });

  return <>
    <button type="button" className="btn sky-share" data-testid="sky-share" ref={button} disabled={disabled} onClick={() => setOpen(true)}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 10V2M5 4.5 8 1.8l3 2.7M4 7.5H3v6.7h10V7.5h-1" />
      </svg>
      {s.button}
    </button>
    {open && <dialog ref={box} className="sky-card" aria-labelledby="sky-card-title" data-testid="sky-card"
      onClose={close} onClick={e => { if (e.target === box.current) box.current?.close(); }}
      // The full-screen Sky listens for Esc and Tab too; while this is open they belong to it.
      onKeyDown={e => e.nativeEvent.stopPropagation()}>
      <div className="sky-card-in">
        <div className="sky-card-top">
          <h2 id="sky-card-title">{s.button}</h2>
          <button type="button" className="btn ghost" aria-label={s.close} title={s.close} onClick={() => box.current?.close()}>✕</button>
        </div>
        <div className="sky-card-picture">
          {card ? <img src={card.picture} alt={card.alt} width={1080} height={1350} /> : !error && <p role="status">{s.making}</p>}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <p className="muted small">{s.note}</p>
        <div className="sky-card-actions">
          {shares && <button type="button" className="btn primary" onClick={() => void share(card!.file)}>{s.send}</button>}
          <button type="button" className={`btn${shares ? "" : " primary"}`} disabled={!card} onClick={() => save(card!.file)}>{s.save}</button>
        </div>
      </div>
    </dialog>}
  </>;
}
