// The tap-to-confirm page that the confirmation and password reset emails open.
//
// A ?code= link (PKCE) works only in the browser that asked for it, because
// that browser keeps the code verifier. People open these emails in a mail app,
// on a phone, or in another browser, and the link then fails. The two emails
// link here instead, with the token's hash:
//
//   {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email
//   {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery
//
// verifyOtp({ token_hash, type }) needs no code verifier, so the link works in
// any browser. It is single use, so the page never calls it by itself: a mail
// scanner or link preview that opens the address (or even runs the page) must
// not use the link up. It is called only when the person taps the button.
// Sign-in links and in-browser sign-in keep the PKCE flow as they are.

/** The path the emails link to. */
export const CONFIRM_PATH = "/auth/confirm";

/** The link types this page accepts. "signup" is the older name for "email". */
export type ConfirmType = "email" | "signup" | "recovery";
const TYPES: readonly ConfirmType[] = ["email", "signup", "recovery"];

export interface ConfirmLink { tokenHash: string; type: ConfirmType }

/** Whether `path` is the confirm page. A Site URL saved with a slash at its end
 *  makes the email's address start with two slashes; that is the page too. */
export function isConfirmPath(path: string): boolean {
  return /^\/+auth\/confirm\/?$/.test(path);
}

/** What the address carries: a token hash and a type this page knows, or null
 *  when either is missing or unknown (a link cut short or mistyped). */
export function readConfirmLink(href: string): ConfirmLink | null {
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  const tokenHash = url.searchParams.get("token_hash")?.trim() ?? "";
  const type = url.searchParams.get("type") ?? "";
  // A token hash is hex, with "pkce_" in front when the email was asked for in the PKCE flow.
  // Only its alphabet and length are checked, so a change in its format upstream doesn't break links.
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(tokenHash)) return null;
  if (!(TYPES as readonly string[]).includes(type)) return null;
  return { tokenHash, type: type as ConfirmType };
}

/** True for a link that, once confirmed, is for choosing a new password. */
export const isRecoveryLink = (link: ConfirmLink) => link.type === "recovery";

/** What a failed confirm means for the person. */
export type ConfirmProblem =
  | "expired"  // the auth server says the link expired, was already used, or never existed
  | "rate"     // too many tries: wait a minute
  | "network"  // no answer came back: the link may or may not have been used
  | "timeout"  // no answer in time, so the request was cancelled: the same doubt
  | "failed";  // anything else

export function confirmProblem(err: unknown): ConfirmProblem {
  const e = (err ?? {}) as { code?: unknown; status?: unknown; name?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  if (code === "otp_expired" || code === "flow_state_expired" || code === "flow_state_not_found") return "expired";
  if (code === "over_request_rate_limit" || code === "over_email_send_rate_limit" || e.status === 429) return "rate";
  if (e.name === "AuthRetryableFetchError" || e.status === 0) return "network";
  // Older auth servers answer an expired or used link with a 403 and no code.
  if (e.status === 403) return "expired";
  return "failed";
}

/** Take the token out of the address once it was tried, so it doesn't stay in
 *  the history or get tapped again from there. */
export function clearConfirmLink() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("token_hash") && !url.searchParams.has("type")) return;
  url.searchParams.delete("token_hash");
  url.searchParams.delete("type");
  // The whole address, not just its path: a Site URL saved with a slash at its
  // end gives the path "//auth/confirm", which as a relative address names the
  // host "auth", so the browser refuses it. A failure here must not stop the
  // page, so it is caught; the token then stays in this tab's address only.
  try { window.history.replaceState(window.history.state, "", url.href); } catch { /* keep going */ }
}
