import { useEffect, useMemo, useState } from "react";
import { api, type Session } from "../api";
import { ErrorNote } from "../ui";
import { AuthPage } from "./Auth";

const PARAMS = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope", "response_type"];

export function ConsentPage({ session }: { session: Session | null }) {
  const params = useMemo(() => {
    const q = new URLSearchParams(window.location.search);
    return Object.fromEntries(PARAMS.filter(k => q.has(k)).map(k => [k, q.get(k)!]));
  }, []);
  const [client, setClient] = useState<{ client_name: string; redirect_host: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!session) return;
    api<{ client_name: string; redirect_host: string }>(`/oauth/client?${new URLSearchParams(params)}`)
      .then(setClient).catch(e => setError(e.message));
  }, [session, params]);

  if (!session) return <AuthPage intro="Sign in to connect an app to your brain." />;

  async function decide(approve: boolean, access: "write" | "read" = "write") {
    setBusy(true);
    try {
      const r = await api<{ redirect_to: string }>("/oauth/decision", { body: { ...params, approve, access } });
      window.location.assign(r.redirect_to);
    } catch (e: any) { setError(e.message); setBusy(false); }
  }

  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="consent">
        <div className="brand"><span className="logo" aria-hidden>◉</span> Selective Memory</div>
        {error && <><h1>This link can't be used</h1><ErrorNote error={error} /></>}
        {!error && !client && <p className="muted">Checking the request…</p>}
        {!error && client && <>
          <h1>Connect {client.client_name}?</h1>
          <p><strong>{client.client_name}</strong> wants to use your brain. After you approve, you'll go back to <code>{client.redirect_host}</code>.</p>
          <ul className="steps">
            <li><strong>Read and write:</strong> it can recall memories, save new ones, forget ones it is told to, and join meetings.</li>
            <li><strong>Read only:</strong> it can recall and read meetings, but can't change anything.</li>
          </ul>
          <p className="muted small">Only approve apps you added yourself. You can disconnect it any time under Connect apps.</p>
          <div className="actions">
            <button className="btn primary" disabled={busy} onClick={() => decide(true, "write")}>Allow read and write</button>
            <button className="btn" disabled={busy} onClick={() => decide(true, "read")}>Allow read only</button>
            <button className="btn ghost" disabled={busy} onClick={() => decide(false)}>Deny</button>
          </div>
        </>}
      </div>
    </main>
  );
}
