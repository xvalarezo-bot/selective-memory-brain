import { useEffect, useMemo, useState } from "react";
import { api, type Session } from "../api";
import { ErrorNote, LangToggle } from "../ui";
import { useT } from "../i18n";
import { AuthPage } from "./Auth";

const PARAMS = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope", "response_type"];

export function ConsentPage({ session }: { session: Session | null }) {
  const { t } = useT();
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

  if (!session) return <AuthPage intro />;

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
        <div className="card-top"><div className="brand"><span className="logo" aria-hidden>◉</span> Selective Memory</div><LangToggle /></div>
        {error && <><h1>{t.consent.bad}</h1><ErrorNote error={error} /></>}
        {!error && !client && <p className="muted">{t.consent.checking}</p>}
        {!error && client && <>
          <h1>{t.consent.title(client.client_name)}</h1>
          <p><strong>{client.client_name}</strong> {t.consent.wants} <code>{client.redirect_host}</code>.</p>
          <ul className="steps">
            <li><strong>{t.consent.rw}</strong> {t.consent.rwHow}</li>
            <li><strong>{t.consent.ro}</strong> {t.consent.roHow}</li>
          </ul>
          <p className="muted small">{t.consent.only}</p>
          <div className="actions">
            <button className="btn primary" disabled={busy} onClick={() => decide(true, "write")}>{t.consent.allowWrite}</button>
            <button className="btn" disabled={busy} onClick={() => decide(true, "read")}>{t.consent.allowRead}</button>
            <button className="btn ghost" disabled={busy} onClick={() => decide(false)}>{t.consent.deny}</button>
          </div>
        </>}
      </div>
    </main>
  );
}
