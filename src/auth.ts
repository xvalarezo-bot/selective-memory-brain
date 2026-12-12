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

/** Resolve a brain token (personal or OAuth access token) to its owner. */
export async function resolveBrainToken(db: SupabaseClient, token: string | null): Promise<Caller | null> {
  if (!token || token.length > 200) return null;
  if (!token.startsWith(PREFIX.personal) && !token.startsWith(PREFIX.oauth)) return null;
  const { data, error } = await db.from("access_tokens")
    .select("id, owner_id, kind, name, scope, client_id, created_at, expires_at, revoked_at, last_used_at")
    .eq("token_hash", hashToken(token)).maybeSingle();
  if (error || !data) return null;
  if (data.kind === "refresh" || data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) return null;
  // Record use at most once a minute to keep writes low.
  if (!data.last_used_at || Date.now() - new Date(data.last_used_at).getTime() > 60_000) {
    await db.from("access_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  }
  return {
    ownerId: data.owner_id, tokenId: data.id, label: data.name, canWrite: data.scope !== "read", expiresAt: data.expires_at ?? null,
    clientId: data.client_id ?? null, urlAllowed: urlTokenAllowed(data.created_at, data.expires_at),
  };
}

/** Resolve a Supabase session token from the web app to its user. */
export async function resolveSupabaseUser(db: SupabaseClient, jwt: string | null): Promise<{ id: string; email: string | null } | null> {
  if (!jwt || jwt.length > 8192 || jwt.startsWith("smb_")) return null;
  const { data, error } = await db.auth.getUser(jwt);
  if (error || !data?.user) return null;
  return { id: data.user.id, email: data.user.email ?? null };
}

/** Default actor name for a token: "Claude" from "Claude (connector)" etc. */
export function actorFromLabel(label: string): string {
  const v = label.replace(/\(.*?\)/g, "").trim();
  return (v || "assistant").slice(0, 64);
}
