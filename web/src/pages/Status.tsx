import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useApi, type BrainStatus, type CueAudit, type Me } from "../api";
import { CueEditor, ErrorNote, Link, Loading } from "../ui";
import { useT } from "../i18n";

/** The server takes this many new cues for one memory at a time (addCues in src/brain.ts). */
const AUDIT_CUES = 6;
const BUCKETS = ["0", "1", "2", "3", "4", "5+"] as const;

/** Brain status: health, sleep with a Run sleep button, and the cue audit. */
export function StatusPage({ me, onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
  const { t } = useT();
  const [s, setS] = useState<BrainStatus | null>(null);
  const [audit, setAudit] = useState<CueAudit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sleeping, setSleeping] = useState(false);

  const load = useCallback(async () => {
    try {
      const [status, cues] = await Promise.all([api<BrainStatus>("/status"), api<CueAudit>("/cue-audit")]);
      setS(status); setAudit(cues); setError(null);
    } catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function sleep() {
    setSleeping(true);
    try {
      const r = await api<{ decay: { decayed: number; archived: number } }>("/sleep", { method: "POST" });
      setNotice(t.status.sleepDone(r.decay.decayed)); setError(null);
      await load(); onChange();
    } catch (e: any) { setError(e.message); }
    finally { setSleeping(false); }
  }

  if (me.settings.paused) {
    return <section>
      <header className="page-head"><div><h1>{t.status.title}</h1><p className="muted">{t.status.lead}</p></div></header>
      <p className="pill warn" data-testid="status-paused">{t.status.paused}</p>
    </section>;
  }

  const total = s ? s.memories.active : 0;
  const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);
  const covered = s ? total - s.cues.without_cues - s.cues.weak_cues : 0;
  const cycle = s?.sleep.last_cycle ?? null;

  return (
    <section data-testid="status-page">
      <header className="page-head">
        <div><h1>{t.status.title}</h1><p className="muted">{t.status.lead}</p></div>
        <button className="btn" onClick={() => void load()}>{t.status.refresh}</button>
      </header>
      <ErrorNote error={error} />
      {notice && <p className="ok" role="status">{notice}</p>}
      {!s && !error && <Loading />}

      {s && <div className="status-grid">
        <div className="card stack">
          <h2>{t.status.memories}</h2>
          <p className="big" data-testid="status-active">{t.status.active(s.memories.active)}</p>
          <p className="muted small">{t.status.archived(s.memories.archived)}{s.memories.staged > 0 && <> · {t.status.staged(s.memories.staged)}</>}</p>
          <p className="muted small">{s.reminders_waiting > 0 ? t.status.reminders(s.reminders_waiting) : null}</p>
          {(s.dreams_pending ?? 0) > 0 && <p className="muted small" data-testid="status-dreams"><Link to="/review">{t.dreams.statusLine(s.dreams_pending!)}</Link></p>}
          <p className="muted small">{s.last_session ? t.status.lastSession(t.ago(s.last_session.at), s.last_session.actor) : t.status.noSession}</p>
        </div>

        <div className="card stack">
          <h2>{t.status.strengthTitle}</h2>
          <div className="meter" aria-hidden="true">
            <i className="strong" style={{ width: `${pct(s.strength.strong)}%` }} />
            <i className="steady" style={{ width: `${pct(s.strength.steady)}%` }} />
            <i className="fading" style={{ width: `${pct(s.strength.fading)}%` }} />
          </div>
          <p className="small">{t.status.strong(s.strength.strong)} · {t.status.steady(s.strength.steady)} · {t.status.fading(s.strength.fading)}</p>
          <h2>{t.status.decayTitle} <span className={`level ${s.decay.level.toLowerCase()}`} data-testid="decay-level">{t.status.levels[s.decay.level]}</span></h2>
          <p className="muted small">{s.decay.last_decay_at ? t.status.decayLast(t.ago(s.decay.last_decay_at)) : t.status.decayNever}</p>
        </div>

        <div className="card stack">
          <div className="card-top">
            <h2>{t.status.sleepTitle}</h2>
            <button className="btn primary" onClick={sleep} disabled={sleeping} data-testid="run-sleep">{sleeping ? t.status.running : t.status.runSleep}</button>
          </div>
          {cycle ? <>
            <p data-testid="last-sleep">{t.status.lastSleep(t.ago(cycle.started_at), cycle.actor)}</p>
            <p className="small">{t.status.weakened(cycle.decayed)}
              {cycle.consolidation === "done" && <> · {t.status.merged(cycle.merged)} · {t.status.refuted(cycle.refuted)}</>}</p>
            <p className="muted small">{t.status.consolidation[cycle.consolidation]}</p>
          </> : <p className="muted">{t.status.sleepNone}</p>}
          {s.sleep.pending_consolidation > 0 && <p className="pill warn" data-testid="incomplete-cycles">{t.status.incomplete(s.sleep.pending_consolidation)}</p>}
          <p className="muted small">{t.status.sleepHint}</p>
        </div>

        <div className="card stack">
          <h2>{t.status.cuesTitle}</h2>
          <p>{t.status.coverage(pct(covered))}</p>
          <p className="small">{t.status.zeroCue(s.cues.without_cues)} · {t.status.weakCue(s.cues.weak_cues)}</p>
          <div className="bars" role="img" aria-label={`${t.status.histogram}: ${BUCKETS.map(b => `${b}: ${s.cues.histogram[b] ?? 0}`).join(", ")}`}>
            {BUCKETS.map(b => {
              const n = s.cues.histogram[b] ?? 0;
              return <div key={b} className="bar"><i style={{ height: `${Math.max(2, pct(n))}%` }} /><span>{b}</span></div>;
            })}
          </div>
          <p className="muted small">{t.status.histogram}</p>
        </div>
      </div>}

      {audit && <CueAuditSection audit={audit} onSaved={async n => { setNotice(t.status.added(n)); await load(); }} onError={setError} />}
    </section>
  );
}

function CueAuditSection({ audit, onSaved, onError }: { audit: CueAudit; onSaved: (added: number) => Promise<void>; onError: (e: string) => void }) {
  const { t } = useT();
  const rows = [
    ...audit.without_cues.map(m => ({ ...m, label: t.status.noCue })),
    ...audit.weak_cues.map(m => ({ ...m, label: t.status.oneCue })),
  ];
  return (
    <div className="card stack" data-testid="cue-audit">
      <h2>{t.status.auditTitle}</h2>
      <p className="muted small">{t.status.auditLead}</p>
      {rows.length === 0 ? <p className="ok">{t.status.allCued}</p> : (
        <div className="list compact">
          {rows.map(m => <AuditRow key={m.id} id={m.id} summary={m.summary} label={m.label} onSaved={onSaved} onError={onError} />)}
        </div>
      )}
    </div>
  );
}

function AuditRow({ id, summary, label, onSaved, onError }: {
  id: string; summary: string; label: string; onSaved: (added: number) => Promise<void>; onError: (e: string) => void;
}) {
  const api = useApi();
  const { t } = useT();
  const [cues, setCues] = useState<string[]>([]);
  const [typing, setTyping] = useState("");
  const [busy, setBusy] = useState(false);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ added: number }>(`/memories/${id}/cues`, { body: { cues } });
      setCues([]); await onSaved(r.added);
    } catch (e: any) { onError(e.message); }
    finally { setBusy(false); }
  }
  return (
    <form className="row static" data-testid="audit-row" onSubmit={save}>
      <span className="row-title">{summary}</span>
      <span className="row-meta">{label}</span>
      <CueEditor cues={cues} onChange={setCues} onPending={setTyping} max={AUDIT_CUES} saving={busy} />
      <div><button className="btn small" type="submit" disabled={busy || !(cues.length || typing.trim())}>{t.status.save}</button></div>
    </form>
  );
}
