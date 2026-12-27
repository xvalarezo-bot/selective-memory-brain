// What the web app accepts from its own address when it starts, before and
// after the auth client is made.
//
// Sign-in links use the PKCE flow: the browser that asks for a link keeps a
// secret (the code verifier), and the link comes back with ?code=..., which only
// that browser can exchange for a session. A session handed over in the address
// itself (#access_token=...&refresh_token=...) is refused, because anyone can
// put their own tokens in a link to this site and sign the visitor in to their
// account without a word.
//
// auth-js 2.120 decides which kind of callback the address is in
// _initialize(): when detectSessionInUrl is a function it asks the function
// whether the address is an implicit (token) callback, and otherwise treats any
// access_token or error parameter as one. flowType "pkce" alone makes it throw
// on such an address, but we close that path ourselves rather than lean on it:
// the function below always says no, so the token path is never taken, while
// ?code= callbacks are still exchanged because the option is set. And the
// tokens are taken out of the address before the client even starts.

/** What the auth client is told when a sign-in came too late to be kept (late-signin.ts). */
export const SIGNED_IN_ELSEWHERE = "signed_in_elsewhere";
export const isSignedInElsewhere = (e: unknown) => (e as { code?: unknown } | null)?.code === SIGNED_IN_ELSEWHERE;

/** Parameters a session can be carried in. Never accepted from the address. */
const TOKEN_PARAMS = ["access_token", "refresh_token", "provider_token", "provider_refresh_token", "expires_in", "expires_at", "token_type"];
/** Parameters an auth redirect reports a failure in. */
const ERROR_PARAMS = ["error", "error_code", "error_description"];
/** Parameters of a PKCE callback. */
const CODE_PARAMS = ["code", "sb_flow_id"];

export type LinkProblem =
  | "other-device" // a ?code= link opened in a browser that did not ask for it
  | "expired"      // Supabase says the email link expired or was already used
  | "failed"       // any other failed sign-in link
  | "refused";     // a session handed over in the address

export const AUTH_OPTIONS = {
  persistSession: true,
  autoRefreshToken: true,
  flowType: "pkce" as const,
  // Never read a session out of #access_token=...; see above.
  detectSessionInUrl: (_url: URL, _params: Record<string, string>) => false,
};

function hashParams(hash: string) { return new URLSearchParams(hash.replace(/^#/, "")); }

function replaceUrl(url: URL) {
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}

/**
 * Run before the auth client is made. Takes any session tokens and auth errors
 * out of the address, so the client never sees them, and says what was there.
 */
export function scrubAuthUrl(): LinkProblem | null {
  const url = new URL(window.location.href);
  const hash = hashParams(url.hash);
  const has = (names: string[]) => names.some(n => url.searchParams.has(n) || hash.has(n));
  const refused = has(TOKEN_PARAMS);
  const errored = has(ERROR_PARAMS);
  if (!refused && !errored) return null;
  const code = url.searchParams.get("error_code") ?? hash.get("error_code");
  // A token callback also says what kind it was (type=magiclink, signup, ...): that goes with it.
  if (TOKEN_PARAMS.some(n => url.searchParams.has(n))) url.searchParams.delete("type");
  for (const n of [...TOKEN_PARAMS, ...ERROR_PARAMS]) url.searchParams.delete(n);
  // The app has no routes in the hash, so a hash with auth parameters in it goes whole.
  if ([...TOKEN_PARAMS, ...ERROR_PARAMS].some(n => hash.has(n))) url.hash = "";
  replaceUrl(url);
  if (refused) return "refused";
  return code === "otp_expired" ? "expired" : "failed";
}

/**
 * Run right after the auth client is made, with its storage key. A ?code= the
 * client can't exchange (no code verifier here: the link was asked for in
 * another browser or on another device) would otherwise be ignored without a
 * word. Take it out of the address and say why.
 */
export function unusableCode(storageKey: string, storage: Storage = window.localStorage): LinkProblem | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  if (!code) return null;
  if (codeVerifier(storageKey, storage) !== null) return null;
  stripCode();
  return "other-device";
}

/** The PKCE verifier this browser kept for the ?code= in the address, as stored. */
function codeVerifier(storageKey: string, storage: Storage): string | null {
  const url = new URL(window.location.href);
  const flowId = url.searchParams.get("sb_flow_id");
  return storage.getItem(`${storageKey}-code-verifier`)
    ?? (flowId ? storage.getItem(`${storageKey}-flow-${flowId}-code-verifier`) : null);
}

/**
 * Whether the ?code= in the address answers a password reset this browser asked
 * for. auth-js marks the verifier it keeps for resetPasswordForEmail with
 * "/recovery"; the flow's own slot is read first, as auth-js reads it.
 */
export function isRecoveryCode(storageKey: string, storage: Storage = window.localStorage): boolean {
  const url = new URL(window.location.href);
  if (!url.searchParams.get("code")) return false;
  const flowId = url.searchParams.get("sb_flow_id");
  const raw = (flowId ? storage.getItem(`${storageKey}-flow-${flowId}-code-verifier`) : null) ?? codeVerifier(storageKey, storage);
  if (raw === null) return false;
  let value: unknown = raw;
  try { value = JSON.parse(raw); } catch { /* stored as plain text */ }
  return typeof value === "string" && value.endsWith("/recovery");
}

/** Take a PKCE callback's parameters out of the address. */
export function stripCode() {
  const url = new URL(window.location.href);
  if (!CODE_PARAMS.some(n => url.searchParams.has(n))) return;
  for (const n of CODE_PARAMS) url.searchParams.delete(n);
  replaceUrl(url);
}

export function hasCode() { return new URL(window.location.href).searchParams.has("code"); }

/**
 * Make the auth client the way the app does, and find out what was wrong with
 * the sign-in link the page was opened from, if anything. `make` gets the
 * options to pass as `auth`.
 */
export function startAuth<C extends { auth: { initialize(): Promise<{ error: unknown }> } }>(
  make: (auth: typeof AUTH_OPTIONS) => C,
): { client: C; linkProblem: Promise<LinkProblem | null>; recovery: Promise<boolean> } {
  // Session tokens and auth errors leave the address before the client can see them.
  const urlProblem = scrubAuthUrl();
  const client = make(AUTH_OPTIONS);
  // Checked at once, while the client has only just started and its code verifier is still in storage.
  const storageKey = (client.auth as unknown as { storageKey: string }).storageKey;
  const recoveryCode = isRecoveryCode(storageKey);
  const codeProblem = unusableCode(storageKey);
  const hadCode = hasCode();
  const linkProblem = (async () => {
    if (urlProblem ?? codeProblem) return urlProblem ?? codeProblem;
    if (!hadCode) return null;
    // A ?code= this browser asked for: auth-js exchanges it while it starts.
    const { error } = await client.auth.initialize();
    if (!error) return null;
    stripCode();
    // The link worked, but another account signed in here first and stays: the page says that by itself.
    if (isSignedInElsewhere(error)) return null;
    return "failed" as const;
  })();
  // A reset link this browser asked for, exchanged: the person signs in only to choose a new password.
  const recovery = linkProblem.then(p => p === null && hadCode && recoveryCode);
  return { client, linkProblem, recovery };
}
