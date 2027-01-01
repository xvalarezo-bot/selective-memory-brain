import { useEffect, useMemo, useState } from "react";
import { ApiError, api, disclaimerVersion, showing, signInIdOf, signOut, type Session } from "../api";
import { DisclaimerText } from "../disclaimer";
import { ErrorNote, LangToggle, Brand, SignedInAs } from "../ui";
import { useT } from "../i18n";
import { readable } from "../server-errors";
import { useReauth } from "../reauth";
import { AuthPage } from "./Auth";

interface ClientInfo {
  client_name: string; redirect_host: string;
  reserved_name: string | null; provider_domains: string[]; name_verified: boolean;
  /** The name is checked against an exact callback, not a domain (Muse). */
  callback_pinned?: boolean;
}

/** What this app's server says, with a 400, when the request in the link is no good (checkAuthorize in src/oauth.ts).
 *  Only these call the link unusable. Whatever else goes wrong, here, on the way or at the password check, says
 *  nothing about the link, so the buttons stay or there is a Try again. */
const BAD_LINK = new Set([
  "unknown client_id; the app must register first",
  "this app asked to be sent back to a kind of address this server doesn't support; it must be an https URL (or http on localhost) that the app registered",
  "redirect_uri does not match what this app registered",
  "unsupported_response_type",
  "invalid_request: PKCE with code_challenge_method=S256 is required",
  "invalid_target",
  "invalid_request: bad state",
]);
const badLink = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 400 && BAD_LINK.has(e.said ?? "");

const PARAMS = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope", "response_type"];

export function ConsentPage({ session, note }: { session: Session | null; note?: string }) {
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
  // An answer that got lost or was refused for now: the request itself is fine, so the buttons stay.
  const [retry, setRetry] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  /** A reason is shown only if the server's own words hold one a person can read, whatever they are put into after. */
  function failed(e: any) {
    const reason = !(e instanceof ApiError) || e.kind !== "http" || readable(e.said) ? e.message as string : null;
    if (badLink(e)) setError(reason ?? "");
    else setRetry(e.status === 429 ? t.auth.rate : e.status >= 500 ? t.errors.server : reason ?? t.errors.server);
  }
  const reauth = useReauth();

  useEffect(() => {
    if (!session) return;
    api<ClientInfo>(`/oauth/client?${new URLSearchParams(params)}`)
      .then(setClient).catch(failed);
  }, [session, params, asked]);

  if (!session) return <AuthPage intro note={note} />;

  async function decide(approve: boolean, access: "write" | "read" = "read") {
    // Approving needs the beta notice accepted; saying no never does.
    if (approve && !accepted) { setNeedAccept(true); return; }
    setBusy(true); setRetry(null);
    // The box, and the answer, are this sign-in's: the page is drawn anew for another one (App.tsx), and nothing pressed here goes out as anyone else.
    const as = signInIdOf(session)!;
    const body = { ...params, approve, access, ...(approve ? { accept: disclaimerVersion, lang } : {}) };
    try {
      // Approving asks for the password when the sign-in is older than a few
      // minutes; saying no never does. The app's request waits on this page,
      // and the code it goes back with is made only once it is approved.
      const r = approve
        ? await reauth.run(step => api<{ redirect_to: string }>("/oauth/decision", { ...step, as, body }))
        : await api<{ redirect_to: string }>("/oauth/decision", { as, body });
      // Answered after someone else signed in: they aren't sent on with this account's connection.
      if (r && !showing(as.userId)) return;
      if (r) window.location.assign(r.redirect_to); else setBusy(false);
    } catch (e: any) {
      failed(e);
      setBusy(false);
    }
  }

  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="consent">
        <div className="card-top"><Brand /><LangToggle /></div>
        {/* Approving connects an app to this account: say which one it is. */}
        <SignedInAs email={session.user.email} onSignOut={() => { void signOut("local"); }} />
        {error !== null && <><h1>{t.consent.bad}</h1><ErrorNote error={error} /></>}
        {error === null && !client && (retry
          ? <ErrorNote error={retry} onRetry={() => { setRetry(null); setAsked(n => n + 1); }} />
          : <p className="muted">{t.consent.checking}</p>)}
        {error === null && client && <>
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
          <ErrorNote error={retry} />
          {reauth.prompt}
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
