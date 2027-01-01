// What a person reads when the auth server refuses, fails or can't be reached:
// on the sign-in form, the new-password forms and the password prompt. The auth
// library's own words ("Failed to fetch", "Bad Gateway", "Unexpected token '<'")
// are for its developers, and English only, so they are never shown.
import { NEW_PASSWORD_MIN, authKind, noAnswer } from "./account";
import { STRINGS, currentLang, type Lang } from "./i18n";
import { readable, serverError } from "./server-errors";

/** The sign-in itself is over: only signing in again helps. */
const ENDED = new Set(["session_not_found", "session_expired", "bad_jwt", "refresh_token_not_found", "refresh_token_already_used"]);

/** Whether a failure is about the connection or the server, never about what was typed. */
function authTrouble(err: unknown): "network" | "server" | null {
  if (noAnswer(err)) return "network";
  const e = (err ?? {}) as { name?: unknown; status?: unknown };
  // AuthUnknownError: an answer that couldn't be read, such as a proxy's error page.
  return (typeof e.status === "number" && e.status >= 500) || e.name === "AuthUnknownError" || e.name === "AuthRetryableFetchError" ? "server" : null;
}

/** An auth error in the person's language. A refusal this app has no words for
 *  keeps the server's own reason, as the rest of the app does (server-errors.ts),
 *  as long as it is one a person can read: with no reason in it, the auth
 *  library's message is the answer's whole JSON. */
export function authMessage(err: unknown, lang: Lang = currentLang()): string {
  const t = STRINGS[lang];
  const trouble = authTrouble(err);
  // Before the codes: a server that failed may send one too, and it says nothing about the person's words.
  if (trouble) return trouble === "network" ? t.errors.network : t.errors.server;
  switch (authKind(err)) {
    case "invalid": return t.auth.invalid;
    case "unconfirmed": return t.auth.unconfirmed;
    case "rate": return t.auth.rate;
    case "weak": return t.auth.weak(NEW_PASSWORD_MIN);
    case "same": return t.auth.same;
    case "reauth": return t.auth.reauth;
  }
  const e = (err ?? {}) as { name?: unknown; status?: unknown; code?: unknown; message?: unknown };
  if (e.name === "AuthSessionMissingError" || e.name === "AuthInvalidJwtError" || (typeof e.code === "string" && ENDED.has(e.code))) return t.errors.signedOut;
  // Only the server's answers have a status. Anything else is a fault in this page, and its words say nothing useful.
  if (typeof e.status !== "number") return t.failed;
  return readable(e.message) ? serverError(e.message, e.status, lang) : t.errors.server;
}
