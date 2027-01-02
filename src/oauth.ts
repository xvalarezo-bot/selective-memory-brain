// OAuth 2.1 for MCP connectors (Claude custom connectors and other MCP clients).
//
// Flow: the client discovers this server through the well-known documents,
// registers itself (dynamic client registration), and sends the user to
// /oauth/authorize. That page hands off to the web app's /connect screen,
// where the user signs in with Supabase and approves. The web app asks the
// API for a one-time code, the client swaps it (with its PKCE verifier) for an
// access token and a refresh token at /oauth/token. Tokens are stored hashed.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { limiter } from "./limiter.js";
import type { Response, Router } from "express";
import express from "express";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "./config.js";
import { hashToken, newToken, requestedScope, safeEqual, storedScope } from "./auth.js";

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 10;
const MAX_REDIRECT_LENGTH = 2000;

export function protectedResourceMetadata(cfg: AppConfig) {
  return {
    resource: `${cfg.publicUrl}/mcp`,
    authorization_servers: [cfg.publicUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: ["brain"],
    resource_name: "Selective Memory Brain",
    // Where a person can read about it before they sign in (RFC 9728, 2).
    resource_documentation: `${cfg.publicUrl}/docs`,
    resource_policy_uri: `${cfg.publicUrl}/legal/privacy`,
    resource_tos_uri: `${cfg.publicUrl}/legal/terms`,
  };
}

export function authorizationServerMetadata(cfg: AppConfig) {
  return {
    issuer: cfg.publicUrl,
    authorization_endpoint: `${cfg.publicUrl}/oauth/authorize`,
    token_endpoint: `${cfg.publicUrl}/oauth/token`,
    registration_endpoint: `${cfg.publicUrl}/oauth/register`,
    revocation_endpoint: `${cfg.publicUrl}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["brain"],
    // The same three pages, by the names this document has for them (RFC 8414, 2).
    service_documentation: `${cfg.publicUrl}/docs`,
    op_policy_uri: `${cfg.publicUrl}/legal/privacy`,
    op_tos_uri: `${cfg.publicUrl}/legal/terms`,
  };
}

export function validRedirectUri(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  return false;
}

/** A well-formed address of a kind sign-in codes are never sent to: a private
 *  scheme such as cursor://, or javascript:. Any program can claim a private
 *  scheme, so there is no telling who would get the code. */
function unsupportedKind(uri: string): boolean {
  try { return !["https:", "http:"].includes(new URL(uri).protocol); } catch { return false; }
}

const LOOPBACK_OR_HTTPS = "an https URL (or http on localhost)";

/** The return addresses an app gets out of those it asks for. Some apps list a
 *  private scheme beside addresses that work here (Cursor sends cursor://,
 *  https and http on localhost together), so addresses of an unsupported kind
 *  are left out and the rest are kept as written, in order. RFC 7591 lets a
 *  server do that when its answer lists what was registered (3.2.1). Anything
 *  else that is wrong refuses the whole request: a broken list, or a web
 *  address that can't be used, is a mistake the app should hear about. The
 *  limit counts what was sent, not what is left. */
export function keptRedirects(asked: unknown): { kept: string[] } | { error: string } {
  if (!Array.isArray(asked) || !asked.length || asked.length > MAX_REDIRECTS
    || !asked.every(u => typeof u === "string" && u.length <= MAX_REDIRECT_LENGTH && (validRedirectUri(u) || unsupportedKind(u))))
    return { error: `redirect_uris must be a list of 1 to ${MAX_REDIRECTS} addresses, each ${LOOPBACK_OR_HTTPS} with no # part` };
  const kept = (asked as string[]).filter(validRedirectUri);
  if (!kept.length) return { error: `none of these redirect_uris can be used here; at least one must be ${LOOPBACK_OR_HTTPS}` };
  return { kept };
}

/** An http address on this computer, taken apart as written: host, port, the rest. */
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?((?:[/?].*)?)$/is;

/** Whether an app registered this return address. It has to be written exactly
 *  the same way, except for the port of an http address on the person's own
 *  computer: a desktop or terminal app (Claude Code) listens on whichever port
 *  is free, so it can't know it when it registers. RFC 8252 (7.3) asks for that
 *  with 127.0.0.1 and [::1], and Claude Code needs it for localhost too. The
 *  host and the rest must still match. The code is saved with the address
 *  asked for, port included: an address sent to exchange it must be that one,
 *  and the app's PKCE verifier is always needed. */
export function isRegistered(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  const a = LOOPBACK.exec(asked);
  return !!a && validRedirectUri(asked) && registered.some(r => {
    const b = LOOPBACK.exec(r);
    return !!b && b[1].toLowerCase() === a[1].toLowerCase() && b[2] === a[2];
  });
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function validVerifier(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
}

function validChallenge(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9\-_]{43}$/.test(v);
}

export function resourceOk(cfg: AppConfig, resource: unknown): boolean {
  if (resource === undefined || resource === null || resource === "") return true;
  if (typeof resource !== "string") return false;
  // The resource must name this server's MCP endpoint (or the server itself),
  // not just any path on the same host.
  let u: URL;
  try { u = new URL(resource); } catch { return false; }
  if (u.search || u.hash || u.username || u.password) return false;
  const given = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  return given === `${cfg.publicUrl}/mcp` || given === cfg.publicUrl;
}

function tokenError(res: Response, error: string, description: string, status = 400) {
  res.status(status).set("Cache-Control", "no-store").json({ error, error_description: description });
}

export interface ClientRow { client_id: string; client_name: string; redirect_uris: string[] }

export async function getClient(db: SupabaseClient, clientId: unknown): Promise<ClientRow | null> {
  if (typeof clientId !== "string" || clientId.length > 100) return null;
  const { data } = await db.from("oauth_clients").select("client_id, client_name, redirect_uris").eq("client_id", clientId).maybeSingle();
  return (data as ClientRow) ?? null;
}

/** The longest OAuth state accepted, in characters. The state is the app's own
 *  opaque value and is handed back to it unchanged; some apps (Gemini) send
 *  more than 1,000 characters. It still has a limit, because it travels in the
 *  /connect page's address and in the redirect back to the app. */
export const MAX_STATE_LENGTH = 4096;

export interface AuthorizeParams {
  client_id: string; redirect_uri: string; code_challenge: string; state?: string; resource?: string;
}

/** Checks shared by /oauth/authorize and the approval API. Returns an error message or null. */
export async function checkAuthorize(db: SupabaseClient, cfg: AppConfig, p: Record<string, unknown>):
  Promise<{ error: string; redirectable: boolean } | { client: ClientRow; params: AuthorizeParams }> {
  const client = await getClient(db, p.client_id);
  if (!client) return { error: "unknown client_id; the app must register first", redirectable: false };
  // Said on our own page, never sent to the address: it isn't one of the app's.
  if (typeof p.redirect_uri !== "string" || !isRegistered(client.redirect_uris, p.redirect_uri))
    return { redirectable: false, error: typeof p.redirect_uri === "string" && unsupportedKind(p.redirect_uri)
      ? `this app asked to be sent back to a kind of address this server doesn't support; it must be ${LOOPBACK_OR_HTTPS} that the app registered`
      : "redirect_uri does not match what this app registered" };
  if (p.response_type !== undefined && p.response_type !== "code")
    return { error: "unsupported_response_type", redirectable: true };
  if (!validChallenge(p.code_challenge) || (p.code_challenge_method ?? "S256") !== "S256")
    return { error: "invalid_request: PKCE with code_challenge_method=S256 is required", redirectable: true };
  if (!resourceOk(cfg, p.resource)) return { error: "invalid_target", redirectable: true };
  if (p.state !== undefined && (typeof p.state !== "string" || p.state.length > MAX_STATE_LENGTH))
    return { error: "invalid_request: bad state", redirectable: true };
  return {
    client,
    params: {
      client_id: client.client_id, redirect_uri: p.redirect_uri, code_challenge: p.code_challenge as string,
      state: p.state as string | undefined, resource: p.resource as string | undefined,
    },
  };
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/** Connected apps (OAuth connections) one account may have at once. */
export const MAX_APP_CONNECTIONS = 50;

/** Called by the web app once the signed-in user approves or denies.
 *  `stillAllowed` is asked once the code is saved, before it is handed over
 *  (see stillSignedIn in app.ts). */
export async function decide(db: SupabaseClient, cfg: AppConfig, ownerId: string, body: Record<string, unknown>, approve: boolean,
  stillAllowed: () => Promise<boolean> = async () => true) {
  const checked = await checkAuthorize(db, cfg, { ...body, response_type: "code" });
  if ("error" in checked) return { status: 400, body: { error: checked.error } };
  const { params } = checked;
  // Fail closed: access left out is read-only, and anything but exactly
  // "read" or "write" is refused, never read as write.
  const scope = requestedScope(body.access);
  if (approve && !scope) return { status: 400, body: { error: 'access must be "read" or "write"' } };
  if (approve) {
    // A quick early answer for the consent screen. The binding check is made
    // again, atomically, when the code is exchanged and the connection is made.
    // Each live connection holds one live refresh token.
    const { count, error: cErr } = await db.from("access_tokens").select("id", { count: "exact", head: true })
      .eq("owner_id", ownerId).eq("kind", "refresh").is("revoked_at", null).gt("expires_at", new Date().toISOString());
    if (cErr) throw new Error(`count connections: ${cErr.message}`);
    if ((count ?? 0) >= MAX_APP_CONNECTIONS)
      return { status: 409, body: { error: TOO_MANY_CONNECTIONS } };
  }
  if (!approve) return { status: 200, body: { redirect_to: withParams(params.redirect_uri, { error: "access_denied", state: params.state }) } };
  const code = randomBytes(32).toString("base64url");
  const { error } = await db.from("oauth_codes").insert({
    code_hash: hashToken(code), client_id: params.client_id, owner_id: ownerId, redirect_uri: params.redirect_uri,
    code_challenge: params.code_challenge, resource: params.resource ?? null,
    scope,
    expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
  });
  if (error) throw new Error(`save code: ${error.message}`);
  if (!(await stillAllowed())) {
    const { error: uErr } = await db.from("oauth_codes").update({ used_at: new Date().toISOString() }).eq("code_hash", hashToken(code));
    if (uErr) throw new Error(`end code: ${uErr.message}`);
    return { status: 401, body: { error: "sign in first" } };
  }
  return { status: 200, body: { redirect_to: withParams(params.redirect_uri, { code, state: params.state, iss: cfg.publicUrl }) } };
}

async function issueTokens(db: SupabaseClient, cfg: AppConfig, ownerId: string, client: ClientRow, grantId: string, scope: "read" | "write") {
  const access = newToken("oauth");
  const refresh = newToken("refresh");
  const now = Date.now();
  const name = `${client.client_name}`.slice(0, 100);
  const { error } = await db.from("access_tokens").insert([
    { owner_id: ownerId, kind: "oauth", name, scope, token_hash: hashToken(access), client_id: client.client_id,
      grant_id: grantId, expires_at: new Date(now + cfg.accessTokenTtlSeconds * 1000).toISOString() },
    { owner_id: ownerId, kind: "refresh", name, scope, token_hash: hashToken(refresh), client_id: client.client_id,
      grant_id: grantId, expires_at: new Date(now + cfg.refreshTokenTtlSeconds * 1000).toISOString() },
  ]);
  if (error) throw new Error(`issue tokens: ${error.message}`);
  return { access_token: access, token_type: "Bearer", expires_in: cfg.accessTokenTtlSeconds, refresh_token: refresh, scope: "brain" };
}

/** The first tokens of a new connection (grant), made only while the account
 *  has fewer than MAX_APP_CONNECTIONS live connections. The count and the
 *  insert are one database step under the owner's lock, so connections made at
 *  the same moment can't all pass the count. Refreshing an existing connection
 *  uses issueTokens and is never refused by the cap. */
async function issueNewGrant(db: SupabaseClient, cfg: AppConfig, ownerId: string, client: ClientRow, grantId: string, scope: "read" | "write") {
  const access = newToken("oauth");
  const refresh = newToken("refresh");
  const now = Date.now();
  const { data, error } = await db.rpc("oauth_grant_create", {
    p_owner: ownerId, p_client: client.client_id, p_grant: grantId, p_name: `${client.client_name}`.slice(0, 100), p_scope: scope,
    p_access_hash: hashToken(access), p_access_expires: new Date(now + cfg.accessTokenTtlSeconds * 1000).toISOString(),
    p_refresh_hash: hashToken(refresh), p_refresh_expires: new Date(now + cfg.refreshTokenTtlSeconds * 1000).toISOString(),
    p_max: MAX_APP_CONNECTIONS,
  });
  if (error) throw new Error(`issue tokens: ${error.message}`);
  if (data !== "made") return null;
  return { access_token: access, token_type: "Bearer", expires_in: cfg.accessTokenTtlSeconds, refresh_token: refresh, scope: "brain" };
}

const TOO_MANY_CONNECTIONS = `This account already has ${MAX_APP_CONNECTIONS} connected apps. Disconnect one in the web app first.`;

/** Ends every token of one connection (one grant). */
async function revokeGrant(db: SupabaseClient, grantId: string) {
  await db.from("access_tokens").update({ revoked_at: new Date().toISOString() }).eq("grant_id", grantId).is("revoked_at", null);
}

/** The grant id for tokens made from one authorization code. It is derived
 *  from the code's hash, so a reused code can find and end those tokens
 *  without a new column. */
export function grantForCode(codeHash: string): string {
  const h = createHash("sha256").update(`grant:${codeHash}`).digest("hex");
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function oauthRouter(db: SupabaseClient, cfg: AppConfig): Router {
  const r = express.Router();
  const form = [express.urlencoded({ extended: false, limit: "16kb" }), express.json({ limit: "16kb" })];

  r.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => {
    res.json(protectedResourceMetadata(cfg));
  });
  r.get(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp",
    "/.well-known/openid-configuration"], (_req, res) => {
    res.json(authorizationServerMetadata(cfg));
  });

  r.post("/oauth/register", limiter(30, 60 * 60 * 1000), ...form, async (req, res) => {
    const b = req.body ?? {};
    const redirects = keptRedirects(b.redirect_uris);
    if ("error" in redirects) return void res.status(400).json({ error: "invalid_redirect_uri", error_description: redirects.error });
    const name = (typeof b.client_name === "string" && b.client_name.trim() ? b.client_name.trim() : "MCP client").slice(0, 80);
    const clientId = `smb_client_${randomUUID()}`;
    const { error } = await db.from("oauth_clients").insert({ client_id: clientId, client_name: name, redirect_uris: redirects.kept });
    if (error) return void res.status(500).json({ error: "server_error" });
    // What was registered, not what was asked for: the app reads here which addresses it may use.
    res.status(201).json({
      client_id: clientId, client_name: name, redirect_uris: redirects.kept, client_id_issued_at: Math.floor(Date.now() / 1000),
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    });
  });

  r.get("/oauth/authorize", async (req, res) => {
    const q = req.query as Record<string, unknown>;
    const checked = await checkAuthorize(db, cfg, q);
    if ("error" in checked) {
      if (checked.redirectable && typeof q.redirect_uri === "string") {
        const [code, ...rest] = checked.error.split(": ");
        return void res.redirect(withParams(q.redirect_uri, {
          error: code, error_description: rest.join(": ") || undefined, state: typeof q.state === "string" ? q.state : undefined,
        }));
      }
      return void res.status(400).type("text/plain").send(`Cannot connect: ${checked.error}`);
    }
    const p = checked.params;
    const target = new URL(`${cfg.publicUrl}/connect`);
    for (const [k, v] of Object.entries({ ...p, code_challenge_method: "S256" })) if (v !== undefined) target.searchParams.set(k, v);
    res.redirect(target.toString());
  });

  r.post("/oauth/token", limiter(120, 60 * 1000), ...form, async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.grant_type === "authorization_code") {
      if (typeof b.code !== "string" || !validVerifier(b.code_verifier))
        return tokenError(res, "invalid_request", "code and a valid code_verifier are required");
      const { data: row } = await db.from("oauth_codes").select("*").eq("code_hash", hashToken(b.code)).maybeSingle();
      if (!row) return tokenError(res, "invalid_grant", "the code is unknown, used or expired");
      if (typeof b.client_id === "string" && b.client_id !== row.client_id)
        return tokenError(res, "invalid_grant", "client_id does not match");
      if (b.redirect_uri !== undefined && b.redirect_uri !== row.redirect_uri)
        return tokenError(res, "invalid_grant", "redirect_uri does not match");
      if (!safeEqual(pkceChallenge(b.code_verifier as string), row.code_challenge))
        return tokenError(res, "invalid_grant", "PKCE verification failed");
      const grantId = grantForCode(row.code_hash);
      if (row.used_at) {
        // The right code and verifier came back a second time: someone may have
        // copied them. End the connection made with it (RFC 6749, 4.1.2).
        await revokeGrant(db, grantId);
        return tokenError(res, "invalid_grant", "the code was already used; the connection made with it was ended for safety");
      }
      if (new Date(row.expires_at).getTime() < Date.now())
        return tokenError(res, "invalid_grant", "the code is unknown, used or expired");
      const client = await getClient(db, row.client_id);
      if (!client) return tokenError(res, "invalid_client", "client no longer exists", 401);
      // Tokens are written before the code is claimed, so if two exchanges
      // race, the loser's revocation below also catches the winner's tokens.
      const codeScope = storedScope(row.scope);
      if (!codeScope) return tokenError(res, "invalid_grant", "the code is unknown, used or expired");
      const tokens = await issueNewGrant(db, cfg, row.owner_id, client, grantId, codeScope);
      const { data: claimed } = await db.from("oauth_codes").update({ used_at: new Date().toISOString() })
        .eq("code_hash", row.code_hash).is("used_at", null).select("code_hash");
      // At the cap nothing was issued; the code is spent all the same, so it can't be tried again later.
      if (!tokens) return tokenError(res, "invalid_grant", TOO_MANY_CONNECTIONS);
      if (!claimed?.length) {
        await revokeGrant(db, grantId);
        return tokenError(res, "invalid_grant", "the code was already used; the connection made with it was ended for safety");
      }
      return void res.set("Cache-Control", "no-store").json(tokens);
    }
    if (b.grant_type === "refresh_token") {
      if (typeof b.refresh_token !== "string") return tokenError(res, "invalid_request", "refresh_token is required");
      const { data: row } = await db.from("access_tokens").select("id, owner_id, kind, scope, client_id, grant_id, expires_at, revoked_at")
        .eq("token_hash", hashToken(b.refresh_token)).maybeSingle();
      if (row?.kind === "refresh" && row.revoked_at) {
        // A spent refresh token came back: someone may have copied it. End the whole grant.
        await revokeGrant(db, row.grant_id);
        return tokenError(res, "invalid_grant", "refresh token was already used; the connection was ended for safety");
      }
      if (!row || row.kind !== "refresh" || (row.expires_at && new Date(row.expires_at).getTime() < Date.now()))
        return tokenError(res, "invalid_grant", "refresh token is unknown, revoked or expired");
      if (typeof b.client_id === "string" && b.client_id !== row.client_id)
        return tokenError(res, "invalid_grant", "client_id does not match");
      const client = await getClient(db, row.client_id);
      if (!client) return tokenError(res, "invalid_client", "client no longer exists", 401);
      // New tokens are written before the old refresh token is spent. When two
      // refreshes of one token race, exactly one spends it; the other ends the
      // whole grant, and because the winner's tokens already exist by then,
      // they end too. That is reuse detection: one refresh token, used twice.
      const refreshScope = storedScope(row.scope);
      if (!refreshScope) return tokenError(res, "invalid_grant", "refresh token is unknown, revoked or expired");
      const tokens = await issueTokens(db, cfg, row.owner_id, client, row.grant_id, refreshScope);
      const { data: spent } = await db.from("access_tokens").update({ revoked_at: new Date().toISOString() })
        .eq("id", row.id).is("revoked_at", null).select("id");
      if (!spent?.length) {
        await revokeGrant(db, row.grant_id);
        return tokenError(res, "invalid_grant", "refresh token was already used; the connection was ended for safety");
      }
      return void res.set("Cache-Control", "no-store").json(tokens);
    }
    tokenError(res, "unsupported_grant_type", "use authorization_code or refresh_token");
  });

  // RFC 7009: always answers 200, revokes the whole grant the token belongs to.
  r.post("/oauth/revoke", limiter(120, 60 * 1000), ...form, async (req, res) => {
    const t = (req.body ?? {}).token;
    if (typeof t === "string" && t.length <= 200) {
      const { data } = await db.from("access_tokens").select("grant_id, kind").eq("token_hash", hashToken(t)).maybeSingle();
      if (data && data.kind !== "personal") await revokeGrant(db, data.grant_id);
    }
    res.status(200).end();
  });

  return r;
}
