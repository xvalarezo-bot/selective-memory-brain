// Who is calling? Two kinds of credentials reach this server:
//  - AI apps on /mcp send a brain token: a personal token made in the web app
//    (smb_pat_...) or an OAuth access token issued to a connector (smb_oat_...).
//  - The web app on /api sends the signed-in user's Supabase session token.
// Brain tokens are random, stored only as SHA-256 hashes, and can be revoked.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export type TokenKind = "personal" | "oauth" | "refresh";
const PREFIX: Record<TokenKind, string> = { personal: "smb_pat_", oauth: "smb_oat_", refresh: "smb_ort_" };

export interface Caller {
  ownerId: string;
  tokenId: string;
  /** The connection: one for a personal token, and one for an app's sign-in, however often it refreshes its tokens. */
  grantId: string;
  label: string;      // token or connector name, used as the default actor
  expiresAt: string | null;
  canWrite: boolean;  // false for read-only connections
  clientId: string | null; // the OAuth client, for app connections
  /** May this token be sent in a URL (?token=)? Only when it lasts 30 days or
   *  less from when it was made, because full URLs end up in request logs. */
  urlAllowed: boolean;
}

/** The longest a token may live and still be accepted in a URL. */
export const URL_TOKEN_MAX_DAYS = 30;
// Slack for the gap between the server's clock and the database's.
const URL_TOKEN_SLACK_MS = 60 * 60 * 1000;

export function urlTokenAllowed(createdAt: string | null | undefined, expiresAt: string | null | undefined): boolean {
  if (!expiresAt || !createdAt) return false;
  const life = new Date(expiresAt).getTime() - new Date(createdAt).getTime();
  return Number.isFinite(life) && life <= URL_TOKEN_MAX_DAYS * 86_400_000 + URL_TOKEN_SLACK_MS;
}

export function newToken(kind: TokenKind): string {
  return PREFIX[kind] + randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : null;
}

/** The two scopes a token can have. Anything else is not a scope. */
export type TokenScope = "read" | "write";

/** A stored scope, read fail-closed: only exactly "read" or "write" counts.
 *  Anything else (null, "", "Write", "admin") is null, and a token with it is
 *  refused; it never falls back to write. */
export function storedScope(v: unknown): TokenScope | null {
  return v === "read" || v === "write" ? v : null;
}

/** A scope someone asked for. Left out means read-only; anything other than
 *  exactly "read" or "write" is refused (null), never read as write. */
export function requestedScope(v: unknown): TokenScope | null {
  return v === undefined ? "read" : storedScope(v);
}

/** Whether this could be a brain token at all. One that couldn't is refused without a lookup. */
export function isBrainToken(token: string | null): token is string {
  return !!token && token.length <= 200 && (token.startsWith(PREFIX.personal) || token.startsWith(PREFIX.oauth));
}

/** Resolve a brain token (personal or OAuth access token) to its owner. */
export async function resolveBrainToken(db: SupabaseClient, token: string | null): Promise<Caller | null> {
  if (!isBrainToken(token)) return null;
  const { data, error } = await db.from("access_tokens")
    .select("id, owner_id, kind, name, scope, client_id, grant_id, created_at, expires_at, revoked_at, last_used_at")
    .eq("token_hash", hashToken(token)).maybeSingle();
  if (error || !data) return null;
  if (data.kind === "refresh" || data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) return null;
  // Fail closed: a token whose scope is not exactly read or write is refused.
  const scope = storedScope(data.scope);
  if (!scope) return null;
  // Record use at most once a minute to keep writes low.
  if (!data.last_used_at || Date.now() - new Date(data.last_used_at).getTime() > 60_000) {
    await db.from("access_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  }
  return {
    ownerId: data.owner_id, tokenId: data.id, grantId: data.grant_id, label: data.name, canWrite: scope === "write", expiresAt: data.expires_at ?? null,
    clientId: data.client_id ?? null, urlAllowed: urlTokenAllowed(data.created_at, data.expires_at),
  };
}

/** Whether this could be a Supabase session token at all. One that couldn't is refused without a lookup. */
export function isSessionToken(jwt: string | null): jwt is string {
  return !!jwt && jwt.length <= 8192 && !jwt.startsWith("smb_");
}

/** Resolve a Supabase session token from the web app to its user. signedInAt
 *  is when that sign-in last proved who it is (the newest time in the token's
 *  amr claim), or null when the token doesn't say. */
export async function resolveSupabaseUser(db: SupabaseClient, jwt: string | null): Promise<{ id: string; email: string | null; signedInAt: number | null } | null> {
  if (!isSessionToken(jwt)) return null;
  const { data, error } = await db.auth.getUser(jwt);
  if (error || !data?.user) return null;
  return { id: data.user.id, email: data.user.email ?? null, signedInAt: authTimeOf(jwt) };
}

/** How recent a sign-in must be for the steps that need it again (deleting
 *  the account, a full export, making a token, approving an app,
 *  turning Review off). */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000;
/** The header that carries a fresh sign-in made just for one such step. */
export const REAUTH_HEADER = "x-reauth";

/** When a Supabase access token's sign-in last proved who it is: the newest
 *  timestamp in its amr claim, in ms. A refreshed token keeps the time of the
 *  sign-in it came from, so this does not move when the token is refreshed.
 *  Only read from a token the auth server has already accepted; null when the
 *  claim is missing or unreadable. */
export function authTimeOf(jwt: string): number | null {
  try {
    const part = jwt.split(".")[1] ?? "";
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    const times = Array.isArray(payload?.amr)
      ? payload.amr.map((a: any) => a?.timestamp).filter((t: unknown): t is number => typeof t === "number" && Number.isFinite(t))
      : [];
    return times.length ? Math.max(...times) * 1000 : null;
  } catch { return null; }
}

/** Whether a sign-in time is recent enough for a step that needs it again.
 *  A time in the future (beyond a minute of clock skew) does not count. */
export function recentSignIn(signedInAt: number | null, now = Date.now(), windowMs = REAUTH_WINDOW_MS): boolean {
  return signedInAt !== null && signedInAt <= now + 60_000 && now - signedInAt <= windowMs;
}

/** Default actor name for a token: "Claude" from "Claude (connector)" etc. */
export function actorFromLabel(label: string): string {
  const v = label.replace(/\(.*?\)/g, "").trim();
  return (v || "assistant").slice(0, 64);
}
