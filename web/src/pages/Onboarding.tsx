import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useApi, press, signOut, type Hit, type Me } from "../api";
import { CueEditor, ErrorNote, LangToggle, Brand, SignedInAs } from "../ui";
import { useT } from "../i18n";
import { ConnectSteps } from "./Connect";
import { saveTour, tourWaits } from "../tour";

/** Four short cards, about 20 seconds to read. Nothing moves by itself: the
 *  person goes at their own pace, back too, or skips it. It shows once per
 *  account: finishing or skipping it is saved before the next screen, so a
 *  reload or another browser goes on from there. */
function Tour({ onDone }: { onDone: () => void | Promise<void> }) {
  const { t } = useT();
  const [at, setAt] = useState(0);
  const head = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const [busy, setBusy] = useState(false);
  const done = async () => { setBusy(true); try { await onDone(); } finally { setBusy(false); } };
  // The keyboard and a screen reader go to the new card's heading, but not on the first draw.
  useEffect(() => { if (moved.current) head.current?.focus(); }, [at]);
  const go = (n: number) => { moved.current = true; if (n >= t.onboarding.tour.length) void done(); else setAt(n); };
  const card = t.onboarding.tour[at];
  return <section className="stack" aria-labelledby="tour-title" data-testid="tour">
    <h1 id="tour-title">{t.onboarding.h1}</h1>
    <h2 ref={head} tabIndex={-1}>{card.title} <span className="muted small">{t.onboarding.tourAt(at + 1, t.onboarding.tour.length)}</span></h2>
    <p className="lead">{card.body}</p>
    <div className="actions">
      <button className="btn primary" type="button" disabled={busy} onClick={() => go(at + 1)}>{t.onboarding.next}</button>
      {at > 0 && <button className="btn" type="button" disabled={busy} onClick={() => go(at - 1)}>{t.onboarding.tourBack}</button>}
      <button className="btn ghost" type="button" disabled={busy} onClick={() => void done()} data-testid="tour-skip">{t.onboarding.tourSkip}</button>
    </div>
  </section>;
}

/** `question` stays under every step until it is answered; no step waits for it. */
export function OnboardingPage({ me, question, onTour, onDone }: { me: Me; question?: ReactNode; onTour: (saved: boolean) => void; onDone: () => void | Promise<void> }) {
  const api = useApi();
  const { t } = useT();
  const [step, setStepState] = useState(me.tour_done || tourWaits(me.id) ? 1 : 0);
  const [summary, setSummary] = useState("");
  const [cues, setCues] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const setStep = (n: number) => { setError(null); setStepState(n); };

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!cues.length) { setError(t.onboarding.needCue); return; }
    setBusy(true);
    try { await api("/memories", { body: { summary, cues, type: "semantic" } }); setSaved(true); setError(null); setProbe(t.onboarding.probe(cues[0])); }
    catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  }
  async function tryIt(e: FormEvent) {
    e.preventDefault();
    try { setHits((await api<{ hits: Hit[] }>("/sweep", { body: { message: probe } })).hits); setError(null); }
    catch (err: any) { setError(err.message); }
  }
  async function endTour() {
    // If it can't be saved now, it waits here for this account and is sent again later (tour.ts).
    onTour(await saveTour(me.id));
    setStep(1);
  }
  const [finishing, setFinishing] = useState(false);
  async function finish() {
    const p = press();
    setFinishing(true); setError(null);
    try { await p.api("/settings", { method: "PATCH", body: { onboarded: true } }); }
    catch (err: any) { setError(err?.message ?? t.failed); setFinishing(false); return; }
    try { if (p.live()) await onDone(); } finally { setFinishing(false); }
  }

  return (
    <main className="center-page">
      <div className="card wide stack">
        <div className="card-top"><Brand /><LangToggle /></div>
        {/* The first memory and the app tokens below go to this account. */}
        <SignedInAs email={me.email} onSignOut={() => { void signOut("local"); }} />
        <ol className="progress">{t.onboarding.steps.map((s, i) =>
          <li key={s} className={i === step ? "now" : i < step ? "done" : ""}>{s}</li>)}</ol>

        {step === 0 && <>
          <Tour onDone={endTour} />
        </>}

        {step === 1 && <>
          <h1>{t.onboarding.h2}</h1>
          {!saved && <form onSubmit={save} className="stack">
            <label>{t.onboarding.memory}<input required value={summary} readOnly={busy} onChange={e => setSummary(e.target.value)} placeholder={t.onboarding.memoryPlaceholder} /></label>
            <label>{t.onboarding.cues} <span className="hint">{t.onboarding.cuesHint}</span>
              <CueEditor cues={cues} onChange={setCues} saving={busy} /></label>
            <ErrorNote error={error} />
            <div className="actions"><button className="btn primary" type="submit" disabled={busy}>{t.onboarding.save}</button>
              <button className="btn ghost" type="button" onClick={() => setStep(2)}>{t.onboarding.skip}</button></div>
          </form>}
          {saved && <form onSubmit={tryIt} className="stack">
            <p className="ok">{t.onboarding.saved}</p>
            <input value={probe} onChange={e => setProbe(e.target.value)} aria-label={t.onboarding.testLabel} />
            <ErrorNote error={error} />
            <div className="actions"><button className="btn" type="submit">{t.onboarding.run}</button>
              <button className="btn primary" type="button" onClick={() => setStep(2)}>{t.onboarding.next}</button></div>
            {hits && (hits.length
              ? <p className="ok" data-testid="onboarding-hit">{t.onboarding.woke(hits[0].summary)}</p>
              : <p className="muted">{t.onboarding.nothing}</p>)}
          </form>}
        </>}

        {step === 2 && <>
          <h1>{t.onboarding.h3}</h1>
          <ConnectSteps me={me} />
          <ErrorNote error={error} />
          <div className="actions"><button className="btn primary" disabled={finishing} onClick={finish} data-testid="onboarding-finish">{t.onboarding.finish}</button></div>
        </>}
        {question}
      </div>
    </main>
  );
}
