import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ago, api, STANDING_INSTRUCTION, type Me } from "../api";
import { CodeLine, CopyButton, ErrorNote } from "../ui";

interface Token { id: string; name: string; scope: "read" | "write"; created_at: string; last_used_at: string | null; expires_at?: string | null; client_id?: string }

export function ConnectPage({ me }: { me: Me }) {
  return (
    <section>
      <header className="page-head"><div>
        <h1>Connect apps</h1>
        <p className="muted">Any AI app that supports MCP custom connectors can use your brain. Each connection can be read-only or read and write, and you can cut it off here at any time.</p>
      </div></header>
      <ConnectSteps me={me} />
      <Connections me={me} />
    </section>
  );
}

export function ConnectSteps({ me }: { me: Me }) {
  return (
    <div className="card stack">
      <h2>1. Add the connector</h2>
      <p>Your connector address:</p>
      <CodeLine text={me.mcp_url} testId="mcp-url" />
      <ul className="steps">
        <li><strong>Claude (web, desktop, mobile):</strong> Settings, Connectors, Add custom connector. Paste the address, then sign in here when asked and choose what it may do.</li>
        <li><strong>ChatGPT, Cursor, Claude Code and other MCP apps:</strong> add it as a remote MCP server with the same address. Apps that can't sign in can use a personal token below.</li>
      </ul>
      <h2>2. Tell the app how to use it</h2>
      <p>Paste this into the app's custom instructions (in Claude: Settings, Profile, or a project's instructions):</p>
      <pre className="block">{STANDING_INSTRUCTION}</pre>
      <div><CopyButton text={STANDING_INSTRUCTION} label="Copy instructions" /></div>
    </div>
  );
}

function Connections({ me }: { me: Me }) {
  const [personal, setPersonal] = useState<Token[]>([]);
  const [apps, setApps] = useState<Token[]>([]);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"write" | "read">("write");
  const [days, setDays] = useState(90);
  const [created, setCreated] = useState<{ token: string; name: string; expires_at: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { const r = await api<{ personal: Token[]; apps: Token[] }>("/tokens"); setPersonal(r.personal); setApps(r.apps); }
    catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ token: string; name: string; expires_at: string | null }>("/tokens", { body: { name, scope, expires_in_days: days } });
      setCreated(r); setName(""); setError(null); await load();
    } catch (err: any) { setError(err.message); }
  }
  async function revoke(id: string, label: string) {
    if (!confirm(`Disconnect ${label}? It will lose access right away.`)) return;
    await api(`/tokens/${id}`, { method: "DELETE" }); await load();
  }

  return (
    <div className="card stack">
      <h2>Connected apps</h2>
      {apps.length === 0 && <p className="muted">No app has signed in yet.</p>}
      {apps.map(a => (
        <div className="token" key={a.id}>
          <div><strong>{a.name}</strong> <span className="pill">{a.scope === "read" ? "read only" : "read and write"}</span>
            <div className="muted small">connected {ago(a.created_at)} · last used {ago(a.last_used_at)}</div></div>
          <button className="btn small danger" onClick={() => revoke(a.id, a.name)}>Disconnect</button>
        </div>
      ))}

      <h2>Personal tokens</h2>
      <p className="muted small">For apps that can't sign in. A token works like a password for your brain: keep it out of shared files.</p>
      {personal.map(t => (
        <div className="token" key={t.id}>
          <div><strong>{t.name}</strong> <span className="pill">{t.scope === "read" ? "read only" : "read and write"}</span>
            <div className="muted small">made {ago(t.created_at)} · last used {ago(t.last_used_at)} · {t.expires_at ? `expires ${new Date(t.expires_at).toLocaleDateString()}` : "never expires"}</div></div>
          <button className="btn small danger" onClick={() => revoke(t.id, t.name)}>Revoke</button>
        </div>
      ))}
      {created && (
        <div className="notice" data-testid="new-token">
          <p><strong>{created.name}</strong> is ready. Copy it now: it won't be shown again.</p>
          <CodeLine text={created.token} />
          <p className="muted small">Send it as a Bearer token in the Authorization header.
            {created.expires_at ? <> If your app can't set headers, add it to the address instead: <code>{me.mcp_url}?token=…</code></> : " Tokens that never expire only work in the header, because addresses end up in logs."}</p>
          <button className="btn small ghost" onClick={() => setCreated(null)}>Done</button>
        </div>
      )}
      <form onSubmit={create} className="row-form">
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Name, such as Cursor on my laptop" aria-label="Token name" required />
        <select value={scope} onChange={e => setScope(e.target.value as "read" | "write")} aria-label="Access">
          <option value="write">Read and write</option>
          <option value="read">Read only</option>
        </select>
        <select value={days} onChange={e => setDays(Number(e.target.value))} aria-label="Expires">
          <option value={30}>Expires in 30 days</option>
          <option value={90}>Expires in 90 days</option>
          <option value={365}>Expires in a year</option>
          <option value={0}>Never expires</option>
        </select>
        <button className="btn" type="submit">Make token</button>
      </form>
      <ErrorNote error={error} />
    </div>
  );
}
