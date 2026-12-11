import { useState, type FormEvent } from "react";
import { api, TYPE_LABEL, type Hit } from "../api";
import { Empty, ErrorNote } from "../ui";

export function RecallPage() {
  const [message, setMessage] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(e: FormEvent) {
    e.preventDefault();
    try { setHits((await api<{ hits: Hit[] }>("/sweep", { body: { message } })).hits); setError(null); }
    catch (err: any) { setError(err.message); }
  }
  return (
    <section>
      <header className="page-head"><div>
        <h1>Try recall</h1>
        <p className="muted">Type a message the way you would to your AI app. You'll see exactly which memories it would wake, and why. Nothing else loads.</p>
      </div></header>
      <form onSubmit={run} className="stack card">
        <textarea rows={3} value={message} onChange={e => setMessage(e.target.value)} aria-label="Message"
          placeholder="I'm heading to the beach this weekend, any snack ideas?" />
        <div><button className="btn primary" type="submit" disabled={!message.trim()}>See what wakes</button></div>
      </form>
      <ErrorNote error={error} />
      {hits && hits.length === 0 && <Empty title="Nothing woke">That is normal: memories stay asleep unless the message touches one of their cues.</Empty>}
      {hits && hits.length > 0 && (
        <div className="list" data-testid="recall-results">
          {hits.map(h => (
            <div key={h.id} className="row static">
              <span className="row-title">{h.summary}</span>
              <span className="row-meta">{TYPE_LABEL[h.type]} · woken by {h.match === "exact" ? `the cue “${h.matched_cue}”` : `meaning close to “${h.matched_cue}” (${Math.round((h.similarity ?? 0) * 100)}%)`}</span>
            </div>
          ))}
        </div>
      )}
      <p className="muted small">This preview does not count as a recall and does not change any memory.</p>
    </section>
  );
}
