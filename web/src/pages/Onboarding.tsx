import { useState, type FormEvent, type ReactNode } from "react";
import { api, signOut, type Hit, type Me } from "../api";
import { CueEditor, ErrorNote, LangToggle, Brand, SignedInAs } from "../ui";
import { useT } from "../i18n";
import { ConnectSteps } from "./Connect";

/** `question` stays under every step until it is answered; no step waits for it. */
export function OnboardingPage({ me, question, onDone }: { me: Me; question?: ReactNode; onDone: () => void | Promise<void> }) {
  const { t } = useT();
  const [step, setStepState] = useState(0);
  const [summary, setSummary] = useState("");
  const [cues, setCues] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [probe, setProbe] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const setStep = (n: number) => { setError(null); setStepState(n); };

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!cues.length) { setError(t.onboarding.needCue); return; }
    try { await api("/memories", { body: { summary, cues, type: "semantic" } }); setSaved(true); setError(null); setProbe(t.onboarding.probe(cues[0])); }
    catch (err: any) { setError(err.message); }
  }
  async function tryIt(e: FormEvent) {
    e.preventDefault();
    try { setHits((await api<{ hits: Hit[] }>("/sweep", { body: { message: probe } })).hits); setError(null); }
    catch (err: any) { setError(err.message); }
  }
  const [finishing, setFinishing] = useState(false);
  async function finish() {
    setFinishing(true); setError(null);
    try { await api("/settings", { method: "PATCH", body: { onboarded: true } }); }
    catch (err: any) { setError(err?.message ?? t.failed); setFinishing(false); return; }
    try { await onDone(); } finally { setFinishing(false); }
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
          <h1>{t.onboarding.h1}</h1>
          <p>{t.onboarding.p1}</p>
          <p className="muted">{t.onboarding.p2}</p>
          <div className="actions"><button className="btn primary" onClick={() => setStep(1)}>{t.onboarding.next}</button></div>
        </>}

        {step === 1 && <>
          <h1>{t.onboarding.h2}</h1>
          {!saved && <form onSubmit={save} className="stack">
            <label>{t.onboarding.memory}<input required value={summary} onChange={e => setSummary(e.target.value)} placeholder={t.onboarding.memoryPlaceholder} /></label>
            <label>{t.onboarding.cues} <span className="hint">{t.onboarding.cuesHint}</span>
              <CueEditor cues={cues} onChange={setCues} /></label>
            <ErrorNote error={error} />
            <div className="actions"><button className="btn primary" type="submit">{t.onboarding.save}</button>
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
