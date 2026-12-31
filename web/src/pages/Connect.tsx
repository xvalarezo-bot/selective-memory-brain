import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useApi, type Me } from "../api";
import { useReauth } from "../reauth";
import { useT } from "../i18n";
import { CodeLine, CopyButton, ErrorNote, Loading } from "../ui";

interface Token { id: string; name: string; scope: "read" | "write"; created_at: string; last_used_at: string | null; expires_at?: string | null; client_id?: string; name_unverified?: boolean }

export function ConnectPage({ me }: { me: Me }) {
  const { t } = useT();
  return (
    <section>
      <header className="page-head"><div>
        <h1>{t.connect.title}</h1>
        <p className="muted">{t.connect.lead}</p>
      </div></header>
      <ConnectSteps me={me} />
      <Connections me={me} />
    </section>
  );
}

export function ConnectSteps({ me }: { me: Me }) {
  const { t } = useT();
  return (
    <div className="card stack">
      <h2>{t.connect.step1}</h2>
      <p>{t.connect.address}</p>
      <CodeLine text={me.mcp_url} testId="mcp-url" />
      <ul className="steps">
        <li><strong>{t.connect.claude}</strong> {t.connect.claudeHow}</li>
        <li><strong>{t.connect.others}</strong> {t.connect.othersHow}</li>
      </ul>
      <p data-testid="connect-saves">{me.settings.review_writes ? t.connect.savesOn : t.connect.savesOff}</p>
      <h2>{t.connect.step2}</h2>
      <p>{t.connect.step2How}</p>
      <p className="muted">{t.connect.versionsHow}</p>
      <h3>{t.connect.fullTitle} <span className="muted small" data-testid="instruction-count">{t.connect.characters(t.connect.instruction.length)}</span></h3>
      <pre className="block" role="region" tabIndex={0} aria-label={t.connect.fullTitle}>{t.connect.instruction}</pre>
      <div><CopyButton text={t.connect.instruction} label={t.connect.copyInstructions} /></div>
      <h3>{t.connect.shortTitle} <span className="muted small" data-testid="instruction-short-count">{t.connect.characters(t.connect.instructionShort.length)}</span></h3>
      <pre className="block" role="region" tabIndex={0} aria-label={t.connect.shortTitle}>{t.connect.instructionShort}</pre>
      <div><CopyButton text={t.connect.instructionShort} label={t.connect.copyShort} /></div>
      <h3>{t.connect.geminiTitle} <span className="muted small" data-testid="instruction-gemini-count">{t.connect.characters(t.connect.instructionGemini.length)}</span></h3>
      <p>{t.connect.geminiHow}</p>
      <pre className="block" role="region" tabIndex={0} aria-label={t.connect.geminiTitle}>{t.connect.instructionGemini}</pre>
      <div><CopyButton text={t.connect.instructionGemini} label={t.connect.copyGemini} /></div>
      <p>{t.connect.geminiTag}</p>
    </div>
  );
}

interface NewToken { token: string; name: string; created_at: string; expires_at: string | null }

/** Same rule as the server: only tokens that last 30 days or less may go in
 *  an address, because addresses end up in logs. */
const urlAllowed = (tok: NewToken) =>
  !!tok.expires_at && new Date(tok.expires_at).getTime() - new Date(tok.created_at).getTime() <= 30 * 86_400_000 + 3_600_000;

function Connections({ me }: { me: Me }) {
  const api = useApi();
  const { t, lang } = useT();
  const [personal, setPersonal] = useState<Token[]>([]);
  const [apps, setApps] = useState<Token[]>([]);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"write" | "read">("read");
  const [days, setDays] = useState(90);
  const [created, setCreated] = useState<NewToken | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Whether the list has loaded: until it has, "no apps" would be a guess.
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const reauth = useReauth();

  const load = useCallback(async () => {
    try {
      const r = await api<{ personal: Token[]; apps: Token[] }>("/tokens");
      setPersonal(r.personal); setApps(r.apps); setLoaded(true); setLoadFailed(false);
    } catch (e: any) { setError(e.message); setLoadFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await reauth.run(step => api<NewToken>("/tokens", { ...step, body: { name, scope, expires_in_days: days } }));
      if (!r) return;
      setCreated(r); setName(""); setError(null); await load();
    } catch (err: any) { setError(err.message); }
  }
  async function revoke(id: string, label: string) {
    if (!confirm(t.connect.disconnectConfirm(label))) return;
    setBusy(id); setError(null);
    try { await api(`/tokens/${id}`, { method: "DELETE" }); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(null); }
  }

  return (
    <div className="card stack">
      <h2>{t.connect.appsTitle}</h2>
      {!loaded && !loadFailed && <Loading />}
      {!loaded && loadFailed && <ErrorNote error={error} onRetry={() => { setError(null); setLoadFailed(false); void load(); }} />}
      {loaded && apps.length === 0 && <p className="muted">{t.connect.noApps}</p>}
      {apps.map(a => (
        <div className="token" key={a.id}>
          <div><strong>{a.name}</strong> <span className="pill">{a.scope === "read" ? t.connect.readOnly : t.connect.readWrite}</span>
            {a.name_unverified && <> <span className="pill warn" data-testid="app-unverified" title={t.connect.unverifiedHow}>{t.connect.unverified}</span></>}
            <div className="muted small">{t.connect.appMeta(t.ago(a.created_at), t.ago(a.last_used_at))}</div></div>
          <button className="btn small danger" disabled={busy === a.id} onClick={() => revoke(a.id, a.name)}>{t.connect.disconnect}</button>
        </div>
      ))}

      <h2>{t.connect.tokensTitle}</h2>
      <p className="muted small">{t.connect.tokensNote}</p>
      {personal.map(tok => (
        <div className="token" key={tok.id}>
          <div><strong>{tok.name}</strong> <span className="pill">{tok.scope === "read" ? t.connect.readOnly : t.connect.readWrite}</span>
            <div className="muted small">{t.connect.tokenMeta(t.ago(tok.created_at), t.ago(tok.last_used_at), tok.expires_at ? new Date(tok.expires_at).toLocaleDateString(lang) : null)}</div></div>
          <button className="btn small danger" disabled={busy === tok.id} onClick={() => revoke(tok.id, tok.name)}>{t.connect.revoke}</button>
        </div>
      ))}
      {created && (
        <div className="notice" data-testid="new-token">
          <p><strong>{created.name}</strong> {t.connect.ready}</p>
          <CodeLine text={created.token} />
          <p className="muted small">{t.connect.bearer}
            {urlAllowed(created) ? <> {t.connect.inAddress} <code>{me.mcp_url}?token=…</code></> : ` ${t.connect.headerOnly}`}</p>
          <button className="btn small ghost" onClick={() => setCreated(null)}>{t.connect.done}</button>
        </div>
      )}
      <form onSubmit={create} className="row-form">
        <input value={name} onChange={e => setName(e.target.value)} placeholder={t.connect.namePlaceholder} aria-label={t.connect.nameLabel} required />
        <select value={scope} onChange={e => setScope(e.target.value as "read" | "write")} aria-label={t.connect.access}>
          <option value="read">{t.connect.read}</option>
          <option value="write">{t.connect.write}</option>
        </select>
        <select value={days} onChange={e => setDays(Number(e.target.value))} aria-label={t.connect.expires}>
          <option value={30}>{t.connect.days30}</option>
          <option value={90}>{t.connect.days90}</option>
          <option value={365}>{t.connect.days365}</option>
          <option value={0}>{t.connect.never}</option>
        </select>
        <button className="btn" type="submit">{t.connect.make}</button>
      </form>
      {(loaded || !loadFailed) && <ErrorNote error={error} />}
      {reauth.prompt}
    </div>
  );
}
