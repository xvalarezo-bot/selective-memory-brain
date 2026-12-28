// The parts of signing up, signing in and getting back into an account that
// don't need a screen: what a Supabase answer means, and whether an email looks
// mistyped. Kept apart from the screens so they can be tested on their own.

/** New passwords need at least this many characters. Signing in takes any length,
 *  so an older, shorter password still works. */
export const NEW_PASSWORD_MIN = 8;

/** The same address, however it was typed: spaces around it and capitals don't make another one. */
export const sameEmail = (a: string, b: string | null | undefined) => a.trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/** What an auth error means for the person, from its code (never its English message). */
export type AuthKind =
  | "invalid"      // email and password don't match an account
  | "unconfirmed"  // the password was right but the address isn't confirmed yet
  | "exists"       // sign-up with an address that already has an account
  | "no-account"   // a sign-in link asked for an address with no account (never shown as such)
  | "rate"         // too many emails or attempts: wait and try again
  | "weak"         // the new password doesn't meet the rules
  | "same"         // the new password is the old one
  | "reauth"       // the server wants a fresh sign-in before a password change
  | "other";

export function authKind(err: unknown): AuthKind {
  const e = (err ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  switch (code) {
    case "invalid_credentials": return "invalid";
    case "email_not_confirmed": return "unconfirmed";
    case "user_already_exists": case "email_exists": return "exists";
    case "otp_disabled": case "user_not_found": case "signup_disabled": return "no-account";
    case "over_email_send_rate_limit": case "over_request_rate_limit": case "over_sms_send_rate_limit": return "rate";
    case "weak_password": return "weak";
    case "same_password": return "same";
    case "reauthentication_needed": case "reauthentication_not_valid": return "reauth";
  }
  if (e.status === 429) return "rate";
  // Older auth servers answer without a code; these two messages are fixed in the server.
  const msg = typeof e.message === "string" ? e.message : "";
  if (/^Invalid login credentials$/i.test(msg)) return "invalid";
  if (/^Signups not allowed for otp$/i.test(msg)) return "no-account";
  return "other";
}

/**
 * Whether a sign-in link or reset request should answer as if it went through.
 * Any answer the auth server gave does: an address with no account, a rate limit
 * or resend cooldown (which only an address with an account runs into), and a
 * server error while sending (which can happen only where there was an email to
 * send). They all get the same words as a sent link, so the answer never says
 * which addresses have accounts. Only a request that never reached the server
 * (the network failed, so the server said nothing about the address) is told
 * apart, as a connection problem. Everywhere else errors are shown as they are.
 */
export function hidesAccount(err: unknown): boolean {
  return !noAnswer(err);
}

/** The request never reached the auth server: auth-js reports a failed fetch as status 0. */
export function noAnswer(err: unknown): boolean {
  const e = (err ?? {}) as { status?: unknown; name?: unknown };
  return e.status === 0 && e.name === "AuthRetryableFetchError";
}

/**
 * What a successful sign-up answer means.
 * - "signed-in": confirmations are off and the account is ready.
 * - "confirm": a new account; a confirmation email went out.
 * - "exists": the address already has a confirmed account. With confirmations on,
 *   Supabase answers as if it worked, but with no identities and no email sent.
 */
export function signUpOutcome(data: { user: { identities?: unknown[] | null } | null; session: unknown | null }): "signed-in" | "confirm" | "exists" {
  if (data.session) return "signed-in";
  const ids = data.user?.identities;
  if (Array.isArray(ids) && ids.length === 0) return "exists";
  return "confirm";
}

// Mail providers people sign up with most, to catch "gmial.com" and the like.
const COMMON_DOMAINS = [
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.es", "ymail.com", "hotmail.com", "hotmail.es", "outlook.com", "outlook.es",
  "live.com", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "zoho.com",
];
// Endings that are a slip for ".com". None of these is a real ending, except
// ".co" and ".om", which are only taken as slips after a provider's name.
const TLD_SLIPS: Record<string, string> = { con: "com", cmo: "com", ocm: "com", vom: "com", xom: "com", comm: "com", coom: "com", cpm: "com", cim: "com", om: "com", co: "com" };
const NOT_REAL = new Set(["con", "cmo", "ocm", "vom", "xom", "comm", "coom", "cpm", "cim"]);

/** Edit distance with swaps of two neighbouring letters counted as one edit. */
function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

const split = (domain: string) => { const dot = domain.lastIndexOf("."); return dot > 0 ? { name: domain.slice(0, dot), tld: domain.slice(dot + 1) } : null; };

/**
 * The address the person most likely meant, when the one typed looks like a slip
 * in a well-known provider's name or in ".com"; null when it looks fine.
 * Only the part after the @ is ever changed, and a country ending such as
 * "yahoo.ca" or "hotmail.fr" is never "corrected".
 */
export function suggestEmail(email: string): string | null {
  const typed = email.trim();
  const at = typed.lastIndexOf("@");
  if (at < 1) return null;
  const local = typed.slice(0, at);
  const domain = typed.slice(at + 1).toLowerCase();
  if (!domain || COMMON_DOMAINS.includes(domain)) return null;
  const parts = split(domain);
  if (!parts) return null;
  let best: { domain: string; n: number } | null = null;
  for (const known of COMMON_DOMAINS) {
    const k = split(known)!;
    // The ending has to be the provider's own, or a slip for it.
    const tldSlip = parts.tld === k.tld ? 0 : TLD_SLIPS[parts.tld] === k.tld ? 1 : -1;
    if (tldSlip < 0) continue;
    // Short names ("me", "aol") only match exactly: one letter off is often a real domain.
    const n = parts.name === k.name ? 0 : k.name.length <= 3 ? Infinity : distance(parts.name, k.name);
    if (n > (k.name.length <= 5 ? 1 : 2)) continue;
    const total = n + tldSlip;
    if (total > 0 && (!best || total < best.n)) best = { domain: known, n: total };
  }
  if (best) return `${local}@${best.domain}`;
  // ".con" and the like are no ending at all: any name gets ".com".
  if (NOT_REAL.has(parts.tld)) return `${local}@${parts.name}.com`;
  return null;
}

/** Where an email link sends the person back to: this page, without anything an
 *  earlier link left in the address. */
export function returnUrl(href: string): string {
  const url = new URL(href);
  url.hash = "";
  for (const n of ["code", "sb_flow_id", "error", "error_code", "error_description"]) url.searchParams.delete(n);
  return url.toString();
}
