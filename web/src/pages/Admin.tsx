import { useEffect, useState } from "react";
import type { AdminOverview } from "../../../src/admin";
import { useApi, ApiError } from "../api";
import { useReauth } from "../reauth";
import { useT } from "../i18n";
import { ErrorNote, Loading } from "../ui";

type RecallState = {
  enabled: boolean; locked: boolean; changed_at: string | null; changed_by: "you" | "previous_owner" | null;
};

export function AdminPage() {
  const api = useApi();
  const { t } = useT();
  const reauth = useReauth();
  const [recall, setRecall] = useState<RecallState | "error" | "degraded" | null>(null);
  const recallError = (e: unknown) => setRecall(e instanceof ApiError && e.code === "recall_degraded" ? "degraded" : "error");
  const [saving, setSaving] = useState(false);
  const [revision, refresh] = useState(0);
  const [state, setState] = useState<AdminOverview | "error" | null>(null);
  useEffect(() => {
    let current = true;
    setState(null);
    setRecall(null);
    api<RecallState>("/admin/recall").then(
      data => { if (current) setRecall(data); },
      err => { if (current) recallError(err); },
    );
    api<AdminOverview>("/admin").then(
      data => { if (current) setState(data); },
      () => { if (current) setState("error"); },
    );
    return () => { current = false; };
  }, [revision]);
  const a = t.admin;
  async function flip(enabled: boolean) {
    if (enabled && !window.confirm(a.confirmRecall)) return;
    setSaving(true);
    try {
      const body = { enabled, confirmed: enabled };
      const result = enabled
        ? await reauth.run(step => api<RecallState>("/admin/recall", { ...step, body }))
        : await api<RecallState>("/admin/recall", { body });
      if (result) setRecall(result);
    } catch (err) { recallError(err); }
    finally { setSaving(false); }
  }
  const reload = () => refresh(n => n + 1);
  return <section className="admin" data-testid="admin-page">
    <header className="page-head">
      <div><h1>{t.admin.title}</h1><p className="muted">{t.admin.lead}</p></div>
      <button className="btn" disabled={!state || saving} onClick={reload}>{t.status.refresh}</button>
    </header>
    <section className="card stack" data-testid="admin-recall">
      <h2>OpenAI · text-embedding-3-large</h2>
      {!recall ? <Loading /> : typeof recall === "string"
        ? <p className="notice warn" role="alert">{recall === "degraded" ? a.recallDegraded : a.recallFailed}</p> : <>
        <div className="admin-embedding-head">
          <strong role="status">{recall.enabled ? a.recallOn : a.recallOff}</strong>
          <button className="btn" disabled={saving || recall.locked} onClick={() => flip(!recall.enabled)}>
            {recall.enabled ? a.turnOff : a.turnOn}
          </button>
        </div>
        {recall.locked && <p className="notice warn">{a.recallLocked}</p>}
        <p className="muted small">{recall.changed_at
          ? <>{recall.changed_by === "you" ? a.changedByYou : a.changedByOwner} · <time dateTime={recall.changed_at}>{new Date(recall.changed_at).toLocaleString()}</time></>
          : a.recallDefault}</p>
      </>}
      {reauth.prompt}
    </section>
    {!state ? <Loading /> : state === "error" ? <ErrorNote error={t.admin.failed} onRetry={reload} />
      : <Totals data={state} />}
  </section>;
}

function Totals({ data: d }: { data: AdminOverview }) {
  const { t: { admin: a }, lang } = useT();
  const fmt = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 }).format;
  const date = (day: string) => new Date(day + "T00:00:00Z").toLocaleDateString(lang, {
    day: "numeric", month: "short", timeZone: "UTC",
  });
  const gib = d.db_bytes >= 1024 ** 3;
  const metrics = [
    [a.accounts, fmt(d.accounts)],
    [a.apps, d.accounts ? fmt(d.connected_apps / d.accounts) : "—"],
    [a.db, fmt(d.db_bytes / 1024 ** (gib ? 3 : 2)) + (gib ? " GiB" : " MiB")],
  ];
  return <div className="stack">
    <dl className="admin-grid admin-summary">
      {metrics.map(([key, value]) => <div className="card" key={key}>
        <dt className="muted">{key}</dt><dd>{value}</dd>
      </div>)}
    </dl>
    <div className="admin-grid">
      <section className="card stack">
        <h2>{a.active}</h2>
        <dl className="admin-split">{[d.active_1d, d.active_7d, d.active_30d].map((value, i) =>
          <div key={i}><dt>{[a.day, a.week, a.month][i]}</dt><dd>{fmt(value)}</dd></div>)}</dl>
        <p className="muted small">{a.activity}</p>
      </section>
      <section className="card stack">
        <h2>{a.distribution}</h2>
        <dl className="admin-split">{d.distribution.map((count, i) =>
          <div key={i}><dt>{i === 3 ? "3+" : i}</dt><dd>{fmt(count)}</dd></div>)}</dl>
        <p className="muted small">{a.estimate}</p>
      </section>
    </div>
    <section className="card stack">
      <div><h2>{a.performance}</h2><p className="muted small">{a.period}</p></div>
      {d.counters_pending && <p className="notice warn" role="status" data-testid="admin-pending">{a.pending}</p>}
      <table className="admin-usage">
        <thead><tr>{[a.operation, a.calls, a.latency, a.refused, a.failures].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{(["sweep","recall","write","other","web"] as const).map(key => {
          const row = d.operations.find(r => r.operation === key);
          return <tr key={key}><th scope="row">{a[key]}</th><td data-label={a.calls}>{fmt(row?.calls ?? 0)}</td>
            <td data-label={a.latency}>{row?.calls ? fmt(row.elapsed_ms / row.calls) + " ms" : "—"}</td>
            <td data-label={a.refused}>{fmt(row?.refused ?? 0)}</td>
            <td data-label={a.failures} className={row?.failures ? "admin-errors" : ""}>{fmt(row?.failures ?? 0)}</td></tr>;
        })}</tbody>
      </table>
      {!d.counters_pending && !d.operations.length && <p>{a.noCalls}</p>}
      <p className="muted small">{a.scope}</p>
    </section>
    <EmbeddingUsage lanes={d.embeddings} />
    <section className="card stack">
      <h2>{a.trends}</h2>
      <div className="admin-grid">
        {(["memories", "signups"] as const).map(key => {
          const peak = Math.max(1, ...d.days.map(row => row[key]));
          const total = d.days.reduce((sum, row) => sum + row[key], 0);
          return <figure key={key}>
            <figcaption>{a[key]} <strong>{fmt(total)}</strong></figcaption>
            <div className="admin-bars" aria-hidden="true">{d.days.map(row =>
              <span key={row.day} title={date(row.day) + " · " + fmt(row[key])}
                style={{ height: row[key] ? `max(3px, ${row[key] / peak * 100}%)` : 0 }} />)}</div>
            <div className="admin-axis muted small"><span>{date(d.days[0].day)}</span><span>{date(d.days[d.days.length - 1].day)}</span></div>
          </figure>;
        })}
      </div>
      <p className="muted small">{a.retained}</p>
      <details><summary>{a.daily}</summary>
        <table><thead><tr><th scope="col">{a.date}</th><th scope="col">{a.memories}</th><th scope="col">{a.signups}</th></tr></thead>
          <tbody>{[...d.days].reverse().map(row => <tr key={row.day}>
            <th scope="row"><time dateTime={row.day}>{date(row.day)}</time></th>
            <td>{fmt(row.memories)}</td><td>{fmt(row.signups)}</td>
          </tr>)}</tbody>
        </table>
      </details>
    </section>
  </div>;
}

function EmbeddingUsage({ lanes }: { lanes: AdminOverview["embeddings"] }) {
  const { t: { admin: a }, lang } = useT();
  if (!lanes) return <section className="card stack" data-testid="admin-embeddings">
    <h2>{a.embeddings}</h2>
    <p className="notice warn" role="status">{a.embeddingUnavailable}</p>
  </section>;
  const fmt = new Intl.NumberFormat(lang).format;
  // At this rate a single confirmed token costs $0.00000013.
  const usd = new Intl.NumberFormat(lang, {
    style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", maximumFractionDigits: 8,
  }).format;
  const keys = ["sweep", "recall", "write", "backfill"] as const;
  const total = keys.reduce((sum, key) => sum + lanes[key].estimated_cost_usd, 0);
  return <section className="card stack" data-testid="admin-embeddings">
    <div className="admin-embedding-head">
      <div><h2 id="embedding-title">{a.embeddings}</h2><p className="muted small">{a.period}</p></div>
      <dl><dt className="muted small">{a.totalCost}</dt><dd>{usd(total)}</dd></dl>
    </div>
    <table className="admin-usage" aria-labelledby="embedding-title">
      <thead><tr>{[a.operation, a.calls, a.tokens, a.embeddingFailures, a.cost].map(label =>
        <th scope="col" key={label}>{label}</th>)}</tr></thead>
      <tbody>{keys.map(key => {
        const row = lanes[key];
        return <tr key={key}>
          <th scope="row">{a[key]}</th>
          <td data-label={a.calls}>{fmt(row.calls)}</td>
          <td data-label={a.tokens}>{fmt(row.input_tokens)}</td>
          <td data-label={a.embeddingFailures} className={row.failures ? "admin-errors" : ""}>{fmt(row.failures)}</td>
          <td data-label={a.cost}>{usd(row.estimated_cost_usd)}</td>
        </tr>;
      })}</tbody>
    </table>
    <p className="muted small">{a.pricing}</p>
  </section>;
}
