import { useEffect, useMemo, useState } from "react";
import { api, disclaimerVersion, signOut, type Session } from "../api";
import { DisclaimerText } from "../disclaimer";
import { ErrorNote, LangToggle, Brand, SignedInAs } from "../ui";
import { useT } from "../i18n";
import { AuthPage } from "./Auth";

interface ClientInfo {
  client_name: string; redirect_host: string;
  reserved_name: string | null; provider_domains: string[]; name_verified: boolean;
  /** The name is checked against an exact callback, not a domain (Muse). */
  callback_pinned?: boolean;
}

const PARAMS = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope", "response_type"];

export function ConsentPage({ session }: { session: Session | null }) {
  const { t, lang } = useT();
  const params = useMemo(() => {
    const q = new URLSearchParams(window.location.search);
    return Object.fromEntries(PARAMS.filter(k => q.has(k)).map(k => [k, q.get(k)!]));
  }, []);
  const [client, setClient] = useState<ClientInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [needAccept, setNeedAccept] = useState(false);

  useEffect(() => {
    if (!session) return;
    api<ClientInfo>(`/oauth/client?${new URLSearchParams(params)}`)
      .then(setClient).catch(e => setError(e.message));
  }, [session, params]);

  if (!session) return <AuthPage intro />;

  async function decide(approve: boolean, access: "write" | "read" = "read") {
    // Approving needs the beta notice accepted; saying no never does.
    if (approve && !accepted) { setNeedAccept(true); return; }
    setBusy(true);
    try {
      const r = await api<{ redirect_to: string }>("/oauth/decision", {
        body: { ...params, approve, access, ...(approve ? { accept: disclaimerVersion, lang } : {}) },
      });
      window.location.assign(r.redirect_to);
    } catch (e: any) { setError(e.message); setBusy(false); }
  }

  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="consent">
        <div className="card-top"><Brand /><LangToggle /></div>
        {/* Approving connects an app to this account: say which one it is. */}
        <SignedInAs email={session.user.email} onSignOut={() => { void signOut("local"); }} />
        {error && <><h1>{t.consent.bad}</h1><ErrorNote error={error} /></>}
        {!error && !client && <p className="muted">{t.consent.checking}</p>}
        {!error && client && <>
          {/* Lead with where the app really is; its name is its own choice. */}
          <h1>{t.consent.title(client.redirect_host)}</h1>
          <p data-testid="consent-name">{client.name_verified ? t.consent.callsItselfVerified(client.client_name) : t.consent.callsItself(client.client_name)}</p>
          {client.reserved_name && !client.name_verified && (
            <p className="notice warn" role="alert" data-testid="consent-name-warning">
              {client.callback_pinned
                ? t.consent.nameWarningCallback(client.reserved_name)
                : t.consent.nameWarning(client.reserved_name, client.redirect_host, client.provider_domains.length > 0)}</p>
          )}
          <p>{t.consent.wants} <code>{client.redirect_host}</code>.</p>
          <ul className="steps">
            <li><strong>{t.consent.rw}</strong> {t.consent.rwHow}</li>
            <li><strong>{t.consent.ro}</strong> {t.consent.roHow}</li>
          </ul>
          <p className="muted small">{t.consent.only}</p>
          <section className="beta-note" aria-label={t.beta.region} data-testid="beta-consent">
            <p><DisclaimerText text={t.beta.consent} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
            <label className="check">
              <input type="checkbox" checked={accepted} aria-describedby={needAccept && !accepted ? "beta-accept-first" : undefined}
                onChange={e => { setAccepted(e.target.checked); setNeedAccept(false); }} data-testid="beta-accept" />
              <span>{t.beta.acceptConsent}</span>
            </label>
            {needAccept && !accepted && <p className="error" role="alert" id="beta-accept-first">{t.beta.acceptFirst}</p>}
          </section>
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
