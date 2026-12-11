import { useState, type FormEvent } from "react";
import { api, type Hit, type Me } from "../api";
import { CueEditor, ErrorNote } from "../ui";
import { ConnectSteps } from "./Connect";

export function OnboardingPage({ me, onDone }: { me: Me; onDone: () => void }) {
  const [step, setStep] = useState(0);
  const [summary, setSummary] = useState("");
  const [cues, setCues] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [probe, setProbe] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!cues.length) { setError("Add at least one cue."); return; }
    try { await api("/memories", { body: { summary, cues, type: "semantic" } }); setSaved(true); setError(null); setProbe(`Any thoughts on ${cues[0]}?`); }
    catch (err: any) { setError(err.message); }
  }
  async function tryIt(e: FormEvent) {
    e.preventDefault();
    try { setHits((await api<{ hits: Hit[] }>("/sweep", { body: { message: probe } })).hits); }
    catch (err: any) { setError(err.message); }
  }
  async function finish() {
    await api("/settings", { method: "PATCH", body: { onboarded: true } });
    onDone();
  }

  return (
    <main className="center-page">
      <div className="card wide stack">
        <div className="brand"><span className="logo" aria-hidden>◉</span> Selective Memory</div>
        <ol className="progress">{["How it works", "Your first memory", "Connect an app"].map((s, i) =>
          <li key={s} className={i === step ? "now" : i < step ? "done" : ""}>{s}</li>)}</ol>

        {step === 0 && <>
          <h1>A memory that wakes up when it's relevant</h1>
          <p>Most AI memory loads a pile of notes into every chat. This one works more like yours: each memory sleeps until something in the conversation touches one of its cues, by the same words or by meaning. Then only that memory comes back.</p>
          <p className="muted">Your brain is private to your account. You can pause it, export it or delete it at any time.</p>
          <div className="actions"><button className="btn primary" onClick={() => setStep(1)}>Next</button></div>
        </>}

        {step === 1 && <>
          <h1>Save one thing worth remembering</h1>
          {!saved && <form onSubmit={save} className="stack">
            <label>Memory<input required value={summary} onChange={e => setSummary(e.target.value)} placeholder="My favourite beach snack is salt water taffy" /></label>
            <label>Cues <span className="hint">What would you say when this matters?</span>
              <CueEditor cues={cues} onChange={setCues} /></label>
            <ErrorNote error={error} />
            <div className="actions"><button className="btn primary" type="submit">Save it</button>
              <button className="btn ghost" type="button" onClick={() => setStep(2)}>Skip</button></div>
          </form>}
          {saved && <form onSubmit={tryIt} className="stack">
            <p className="ok">Saved. Now try a message and see what wakes.</p>
            <input value={probe} onChange={e => setProbe(e.target.value)} aria-label="Test message" />
            <div className="actions"><button className="btn" type="submit">See what wakes</button>
              <button className="btn primary" type="button" onClick={() => setStep(2)}>Next</button></div>
            {hits && (hits.length
              ? <p className="ok" data-testid="onboarding-hit">Woke: {hits[0].summary}</p>
              : <p className="muted">Nothing woke for that message. Try one that uses a cue.</p>)}
          </form>}
        </>}

        {step === 2 && <>
          <h1>Connect an AI app</h1>
          <ConnectSteps me={me} />
          <div className="actions"><button className="btn primary" onClick={finish}>Go to my brain</button></div>
        </>}
      </div>
    </main>
  );
}
