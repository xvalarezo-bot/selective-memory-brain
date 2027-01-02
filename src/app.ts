// HTTP server: MCP endpoint, OAuth, the web app's API, and the web app itself.

import onHeaders from "on-headers";
import { AdminCounters } from "./admin-counters.js";
import { adminOverview, outcomeFor, recallSetting, telemetry } from "./admin.js";
import { existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import type { SupabaseClient } from "@supabase/supabase-js";
import { connect } from "./db.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LEGAL_DOCS, guidePage, legalLang, legalPage, legalTheme, sitemapXml, type LegalDoc } from "./legal.js";
import { AcceptCache, DISCLAIMER_REQUIRED, DISCLAIMER_VERSION, acceptProblem, acceptStatus, recordAccept, type DisclaimerLang, type DisclaimerScreen } from "./disclaimer.js";
import { LEGAL_REQUIRED, LegalCache, legalProblem, legalStatus, recordLegal, type LegalScreen } from "./legal-consent.js";
import { OPENAI_CONSENT_VERSION, answerProblem, checkAnswers, clearOpenAIVectors, consentReadable, consentStatus, lookAtAnswers, recordNo, recordYes } from "./openai-consent.js";
import { DEFAULT_RATE_LIMITS, type AppConfig } from "./config.js";
import { createEmbedder, createRecallEmbedder, type Embedder, type RecallEmbedder } from "./embeddings.js";
import { Brain, BrainError } from "./brain.js";
import { Billing, plainly } from "./billing.js";
import { signatureHeader, verifiedEvent } from "./stripe.js";
import { MAX_REPLACED, MemoryChanged, ReauthRequired, isUuid, type Seen } from "./brain-core.js";
import { reviewBulk } from "./review.js";
import { SignInLookups, addressKey } from "./limiter.js";
import { AccountLimits, type AccountLimit } from "./account-limits.js";
import { DEFAULT_SPEND, spendToday } from "./openai-spend.js";
import { BUSY_RETRY_SECONDS, BodyBudget, jsonBody, type WithBody } from "./bodies.js";
import { Rooms } from "./rooms.js";
import { TodoList } from "./todos.js";
import { Projects } from "./projects.js";
import { LIBRARY_GONE, Library, type Connection } from "./library.js";
import { Links } from "./links.js";
import { Dreams } from "./dreams.js";
import { Social } from "./social.js";
import { Shares, SHARING_OFF, UNDO_DAYS } from "./shares.js";
import { boundActor, createMcpServer, SERVER_VERSION } from "./mcp.js";
import { REAUTH_HEADER, REAUTH_WINDOW_MS, URL_TOKEN_MAX_DAYS, actorFromLabel, bearerFrom, hashToken, isBrainToken, isSessionToken, newToken, recentSignIn, requestedScope, resolveBrainToken, resolveSupabaseUser, type Caller } from "./auth.js";
import { checkClientName } from "./names.js";
import { decide, getClient, checkAuthorize, oauthRouter } from "./oauth.js";

export interface AppDeps {
  cfg: AppConfig; db?: SupabaseClient; embedder?: Embedder;
  /** Tests: the larger-space embedder to use in place of cfg.recall's. */
  recallEmbedder?: RecallEmbedder;
}

type Authed = WithBody & { ownerId?: string; userEmail?: string | null; signedInAt?: number | null };

/** The largest request body: from an AI app, and from the web app (a whole export to import). */
const MCP_BODY_LIMIT = 4 * 1024 * 1024;
const API_BODY_LIMIT = 10 * 1024 * 1024;
/** The most messages in one MCP batch. The MCP SDK has the same limit; this one keeps the count per account from resting on it. */
export const MAX_BATCH = 100;
const sizeText = (bytes: number) => bytes >= 1024 * 1024 ? `${Math.floor(bytes / (1024 * 1024))} MB` : `${Math.floor(bytes / 1024)} KB`;

/** Live personal tokens one account may have at once. */
export const MAX_PERSONAL_TOKENS = 20;

/** Web API routes that work before the current beta notice is accepted: what
 *  the app needs to show the notice and record the accept, the consent screen
 *  for an AI app (which asks for its own accept), and the two ways out that
 *  must never wait on it, exporting everything and deleting the account. */
export const OPEN_BEFORE_ACCEPT: ReadonlySet<string> = new Set([
  "GET /me", "POST /disclaimer/accept", "GET /export", "DELETE /account", "GET /oauth/client", "POST /oauth/decision", "POST /legal/accept",
]);

/** Web API routes that work before a new account accepted the Terms and the
 *  Privacy Policy. Approving an app asks for it in its own route. */
export const OPEN_BEFORE_LEGAL: ReadonlySet<string> = OPEN_BEFORE_ACCEPT;

export function createApp({ cfg, db: givenDb, embedder: givenEmbedder, recallEmbedder: givenRecall }: AppDeps) {
  const db = givenDb ?? connect(cfg.supabaseUrl, cfg.supabaseServiceKey);
  const embedder = givenEmbedder ?? createEmbedder(cfg.embedProvider);
  // Paid embedding calls are counted by the admin counters (ADMIN_OWNER_ID),
  // like every other operation; with no admin they are not counted.
  const counters = cfg.adminOwnerId ? new AdminCounters(db) : undefined;
  const isAdmin = (id: string | undefined) => !!cfg.adminOwnerId && id === cfg.adminOwnerId;
  const readAdmin = async (id: string | undefined) => {
    if (!isAdmin(id) || !counters) return null;
    // Keep saved totals readable when the current process has an unsent batch.
    const flushed = await counters.flush();
    return adminOverview(db, !flushed);
  };
  const recallEmbedder = cfg.recall
    ? givenRecall ?? createRecallEmbedder(cfg.recall.provider, (lane, u) => counters?.recordEmbeddingUsage(lane, u))
    : null;
  const spend = cfg.openaiSpend ?? DEFAULT_SPEND;
  const recall = cfg.recall && recallEmbedder
    ? { embedder: recallEmbedder, floor: cfg.recall.floor, top: cfg.recall.top, startsAt: cfg.recall.startsAt, spend } : null;
  // The advance notice of the change (docs/PRIVACY.md, "Changes to this
  // policy"): shown in the web app from deploy until 30 days after the start.
  const recallNotice = () => cfg.recall?.provider === "openai-large" && Date.now() < cfg.recall.startsAt + 30 * 86_400_000
    ? { provider: "openai", from: new Date(cfg.recall.startsAt).toISOString() } : null;
  const opts = { semanticThreshold: cfg.semanticThreshold, sweepLimit: cfg.sweepLimit, maxMemories: cfg.maxMemories };
  const billing = cfg.billing ? new Billing(db, cfg.billing, cfg.maxMemories, cfg.publicUrl) : null;
  /** The same for every account, but for how many memories its plan lets it hold. */
  const optsFor = (ownerId: string) => billing ? { ...opts, planLimit: () => billing.limitFor(ownerId) } : opts;
  const brainFor = (ownerId: string) => new Brain(db, ownerId, embedder, optsFor(ownerId));
  // Resolve once for this request, before either query embedding or cue
  // backfill. Other operations never receive the paid embedder. Whether this
  // account has agreed to OpenAI is the brain's own check, at each request it
  // would send (openai-consent.ts), so it holds whoever makes the brain.
  const recallBrain = async (ownerId: string) => {
    if (!recall || Date.now() < recall.startsAt || !(await recallSetting(db))?.enabled) return brainFor(ownerId);
    return new Brain(db, ownerId, embedder, { ...optsFor(ownerId), recall });
  };
  const roomsFor = (ownerId: string, brain = brainFor(ownerId)) => new Rooms(db, ownerId, brain);
  const todosFor = (ownerId: string, brain = brainFor(ownerId)) => new TodoList(db, ownerId, brain, { maxOpen: cfg.maxOpenTodos });
  const projectsFor = (ownerId: string, brain = brainFor(ownerId)) => new Projects(db, ownerId, brain, { maxActive: cfg.maxActiveProjects });
  const linksFor = (ownerId: string, brain = brainFor(ownerId)) => new Links(db, ownerId, brain, { maxPerAccount: cfg.maxLinks });
  const libraryFor = (ownerId: string, connection?: Connection) => new Library(db, ownerId, connection);
  const dreamsFor = (ownerId: string, brain = brainFor(ownerId)) => new Dreams(db, ownerId, brain, cfg.dreams, cfg.maxLinks);
  const socialFor = (ownerId: string) => new Social(db, ownerId);
  const sharesFor = (ownerId: string) => new Shares(db, ownerId, embedder, socialFor(ownerId), brainFor(ownerId), optsFor(ownerId));
  /** Sharing is off unless the server turns it on. */
  const sharing = (_req: unknown, res: express.Response, next: express.NextFunction) => {
    if (cfg.sharing) next(); else res.status(404).json({ error: SHARING_OFF });
  };
  const web = { actor: "web app", fromApp: false };

  // Per-account limits, shared by every token and session of one account and
  // by every server instance (account-limits.ts).
  const limits = cfg.rateLimits ?? DEFAULT_RATE_LIMITS;
  const counts = new AccountLimits(db);
  const each = (kind: string, max: number, windowMs = 60_000): AccountLimit => ({ kind, max, windowMs });
  const apiLimit = each("api", limits.apiPerMinute);
  const mcpLimit = each("mcp", limits.mcpPerMinute);
  const sweepLimit = each("sweep", limits.sweepPerMinute);
  const wakeLimit = each("wake", limits.wakePerMinute);
  const importLimit = each("import", limits.importPerHour, 60 * 60_000);
  const signIns = new SignInLookups(limits.badSignInsPerMinute ?? DEFAULT_RATE_LIMITS.badSignInsPerMinute);
  const bodies = new BodyBudget();
  const accepts = new AcceptCache(db);
  const legal = new LegalCache(db);
  const reauthWindow = cfg.reauthWindowMs ?? REAUTH_WINDOW_MS;

  const supabaseOrigin = new URL(cfg.supabaseUrl).origin;
  const https = cfg.publicUrl.startsWith("https://");
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src 'self' ${supabaseOrigin}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");

  const app = express();
  app.disable("x-powered-by");
  // Only trust X-Forwarded-For from the proxies the host puts in front of us;
  // otherwise anyone could pick their own IP and get round the rate limits.
  app.set("trust proxy", cfg.trustProxy > 0 ? cfg.trustProxy : false);

  app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "no-referrer");
    // No page of this app may be framed by another site (stops clickjacking on
    // the OAuth consent page), and pages may only talk to this server and Supabase.
    res.set("X-Frame-Options", "DENY");
    res.set("Content-Security-Policy", csp);
    // The app uses no camera, microphone, location, payment or other powerful
    // browser features, so no page (and nothing framed in one) may ask for them.
    res.set("Permissions-Policy", PERMISSIONS_POLICY);
    // Keeps pages this app opens, or that open it, out of its window, so a
    // tab another site opened can't reach in (for example to the consent page).
    res.set("Cross-Origin-Opener-Policy", "same-origin");
    // Once served over https, browsers keep to https for this address.
    if (https) res.set("Strict-Transport-Security", "max-age=31536000");
    // MCP clients, OAuth discovery and token calls may come from browsers.
    if (req.path === "/mcp" || req.path.startsWith("/.well-known/") || req.path.startsWith("/oauth/") && req.path !== "/oauth/authorize") {
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
      res.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.set("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
      if (req.method === "OPTIONS") return void res.status(204).end();
    }
    next();
  });

  // /health is the path to use. Cloud Run's front end keeps paths ending in "z" for itself and
  // answers /healthz with its own 404, so /healthz stays only for hosts already set up with it.
  // Public liveness stays up during fallback. Only readiness is public, never
  // the owner's switch position. Coalesce public probes, never sweep reads.
  let probe: { until: number; ready: Promise<boolean>; legal: Promise<boolean>; billing?: Promise<boolean> } | undefined;
  app.get(["/health", "/healthz"], async (_req, res) => {
    if (!probe || Date.now() >= probe.until) {
      probe = { until: Date.now() + 5000, ready: Promise.all([recallSetting(db), consentReadable(db), spendToday(db)]).then(([row, consent, today]) => row !== null && consent && today !== null),
        ...(billing ? { billing: billing.readable() } : {}),
        legal: legalStatus(db, "00000000-0000-0000-0000-000000000000").then(() => true, () => false) };
    }
    const ready = await probe.ready;
    res.set("Cache-Control", "no-store").json({
      ok: true, version: SERVER_VERSION, embeddings: embedder.name, recall_ready: ready, legal_ready: await probe.legal,
      recall_embeddings: ready ? recallEmbedder?.name ?? "off" : "off",
      billing: cfg.billing?.on ? "on" : "off", ...(probe.billing ? { billing_ready: await probe.billing } : {}),
    });
  });

  // Runtime settings for the browser: only public values.
  app.get("/config.js", (_req, res) => {
    res.type("application/javascript").set("Cache-Control", "no-store").send(
      `window.__BRAIN_CONFIG__ = ${JSON.stringify({ supabaseUrl: cfg.supabaseUrl, supabaseAnonKey: cfg.supabaseAnonKey, publicUrl: cfg.publicUrl, disclaimerVersion: DISCLAIMER_VERSION, ...(cfg.recall ? { openaiConsentVersion: OPENAI_CONSENT_VERSION } : {}) })};`);
  });

  // The privacy policy, terms and accessibility statement: public, signed in
  // or out, in English or Spanish (?lang=, else the browser's language).
  const docsDir = path.resolve(process.cwd(), "docs");
  app.get("/legal/:doc", (req, res) => {
    const doc = String(req.params.doc);
    if (!Object.hasOwn(LEGAL_DOCS, doc)) return void res.status(404).type("text/plain").send("not found");
    const lang = legalLang(req.query.lang, req.get("accept-language"));
    let html: string;
    try { html = legalPage(docsDir, doc as LegalDoc, lang, legalTheme(req.query.theme), cfg.billing?.on ? { free: cfg.billing.freeMemories, full: cfg.maxMemories, refundDays: cfg.billing.refundDays } : null); } catch { return void res.status(404).type("text/plain").send("not found"); }
    res.type("html").set({ "Content-Language": lang, "Cache-Control": "public, max-age=300", Vary: "Accept-Language" }).send(html);
  });

  // How to connect an app, and every tool this server offers: public, like the pages above.
  app.get("/docs", (req, res) => {
    const lang = legalLang(req.query.lang, req.get("accept-language"));
    res.type("html").set({ "Content-Language": lang, "Cache-Control": "public, max-age=300", Vary: "Accept-Language" })
      .send(guidePage(docsDir, lang, !!cfg.sharing, legalTheme(req.query.theme)));
  });

  // For search engines: the public pages, and where the list of them is.
  app.get("/sitemap.xml", (_req, res) => {
    res.type("application/xml").set("Cache-Control", "public, max-age=86400").send(sitemapXml(cfg.publicUrl));
  });
  app.get("/robots.txt", (_req, res) => {
    res.type("text/plain").set("Cache-Control", "public, max-age=86400")
      .send(`User-agent: *\nDisallow: /api/\nDisallow: /mcp\nDisallow: /oauth/\nSitemap: ${cfg.publicUrl.replace(/\/+$/, "")}/sitemap.xml\n`);
  });

  // Where to report a security problem (RFC 9116). The contact is the
  // project's own address; it names no person.
  app.get("/.well-known/security.txt", (_req, res) => {
    res.type("text/plain").set("Cache-Control", "public, max-age=86400").send(securityTxt(cfg.publicUrl));
  });

  // Shows the official MCP Registry which key speaks for this domain. Public
  // keys only (config.ts). Never cached, so a key taken out is gone at once.
  if (cfg.registryProof) app.get("/.well-known/mcp-registry-auth", (_req, res) => {
    res.type("text/plain").set("Cache-Control", "no-store").send(cfg.registryProof);
  });

  app.use(oauthRouter(db, cfg));

  // Stripe's events. Who sends one is known only by its signature, over the
  // exact bytes, so nothing is believed or even parsed before that. A body is
  // read only behind a header that could be Stripe's. What isn't handled to the
  // end gets a 500, and Stripe sends it again, for up to three days.
  if (billing && cfg.billing?.stripe) {
    const secret = cfg.billing.stripe.webhookSecret;
    app.post("/stripe/webhook", (req, res, next) => {
      if (!signatureHeader(req.get("stripe-signature"))) return void res.status(400).json({ error: "not signed" });
      next();
    }, express.raw({ type: () => true, limit: 512 * 1024 }), (req, res) => {
      const event = Buffer.isBuffer(req.body) ? verifiedEvent(req.body, req.get("stripe-signature"), secret) : null;
      if (!event) return void res.status(400).json({ error: "not signed" });
      billing.event(event).then(read => {
        if (!read) { console.error("an event from Stripe isn't a snapshot: the endpoint must send snapshot events (docs/DEPLOY.md)"); return res.status(400).json({ error: "send snapshot events" }); }
        res.json({ received: true });
      }, (e: unknown) => { console.error("an event from Stripe wasn't handled; it comes again:", e instanceof Error ? e.message : e); res.status(500).json({ error: "try again" }); });
    });
  }

  // ---------------------------------------------------------------- MCP
  const unauthorized = (res: Response, message = "Unauthorized: connect with OAuth or a brain token") => {
    res.status(401)
      .set("WWW-Authenticate", `Bearer resource_metadata="${cfg.publicUrl}/.well-known/oauth-protected-resource"`)
      .json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null });
  };

  const tooMany = (res: Response, wait: number, message: string, id: string | number | null = null) => {
    res.status(429).set("Retry-After", String(wait)).json({ jsonrpc: "2.0", error: { code: -32029, message: `${message}; try again in ${wait} seconds` }, id });
  };
  const TOO_MANY_CALLS = "Too many requests for this account";

  // Who is calling comes first, from the headers alone. The body is read only
  // for a caller who is known and under their limit; a refused one's is not.
  type McpCall = WithBody & { caller?: Caller };
  const mcpCaller = async (req: McpCall, res: Response, next: NextFunction) => {
    const header = bearerFrom(req.get("authorization"));
    const fromUrl = typeof req.query.token === "string" ? req.query.token
      : typeof req.query.key === "string" ? req.query.key : null;
    const token = header ?? fromUrl;
    const { caller, wait: badTokens } = await signIns.find(addressKey(req.ip), isBrainToken(token) ? token : null, () => resolveBrainToken(db, token));
    if (badTokens) return tooMany(res, badTokens, "Too many tokens that aren't valid from this address");
    if (!caller) return unauthorized(res);
    // A token in a URL ends up in logs, so only tokens that last 30 days or
    // less may be used that way. Longer ones must go in the header.
    if (!header && !caller.urlAllowed) return unauthorized(res,
      `Unauthorized: this token lasts more than ${URL_TOKEN_MAX_DAYS} days, so send it in the Authorization header, not in the address`);
    // Per-account limits. This server's own count comes first, before the body is read; the one all
    // servers share is asked in answerMcp, for sweeps and wakes too, beside the reads made there anyway.
    const wait = counts.here(mcpLimit, caller.ownerId);
    if (wait) return tooMany(res, wait, TOO_MANY_CALLS);
    req.caller = caller;
    next();
  };

  const answerMcp = async (req: McpCall, res: Response) => {
    const caller = req.caller!;
    // A batch costs what its messages would cost if each came by itself.
    const messages = messageCount(req.body);
    // Never run, so it costs the one request that mcpCaller counted, like a body that isn't JSON.
    if (messages > MAX_BATCH)
      return void res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: `Invalid Request: Batch must not exceed ${MAX_BATCH} messages` }, id: null });
    const calls = toolCalls(req.body);
    const more = ([[sweepLimit, calls.brain_sweep ?? 0], [wakeLimit, calls.brain_wake ?? 0]] as [AccountLimit, number][]).filter(([, n]) => n);
    // mcpCaller counted the first message here; the rest of a batch is counted now that it has been read.
    const rest: [AccountLimit, number][] = messages > 1 ? [[mcpLimit, messages - 1]] : [];
    for (const [l, n] of [...rest, ...more]) {
      const wait = counts.here(l, caller.ownerId, n);
      if (wait) return tooMany(res, wait, TOO_MANY_CALLS, rpcId(req.body));
    }
    // Asked together, so the shared count adds no wait of its own. The others only read, and what
    // they say is used only once the limits allow the request.
    const [wait, accepted, client, brain] = await Promise.all([
      counts.everywhere(caller.ownerId, [[mcpLimit, messages], ...more]),
      accepts.check(caller.ownerId, caller.clientId).catch(() => false),
      caller.clientId ? getClient(db, caller.clientId).catch(() => null) : null,
      calls.brain_sweep || calls.brain_recall ? recallBrain(caller.ownerId) : brainFor(caller.ownerId),
    ]);
    if (wait) return tooMany(res, wait, TOO_MANY_CALLS, rpcId(req.body));
    // The beta notice is checked here, not only in the web app's screens.
    if (!accepted)
      return void res.status(403).json({ jsonrpc: "2.0", error: { code: -32003, message: DISCLAIMER_REQUIRED }, id: rpcId(req.body) });
    // An app's own name is only trusted when its addresses back it up.
    const unverifiedName = client ? (() => { const c = checkClientName(client.client_name, client.redirect_uris); return !!c.reserved && !c.verified; })() : false;
    const server = createMcpServer({
      recordCall: counters?.record,
      // The authenticated token's owner is the only source of identity. The
      // capability is absent from every other request, including tools/list.
      adminTelemetry: isAdmin(caller.ownerId) ? async () => {
        const [report, today] = await Promise.all([readAdmin(caller.ownerId), recall ? spendToday(db) : null]);
        return report ? telemetry(report, recall ? { limits: spend, today } : undefined) : null;
      } : undefined,
      social: socialFor(caller.ownerId), shares: cfg.sharing ? sharesFor(caller.ownerId) : undefined,
      brain, rooms: roomsFor(caller.ownerId, brain), todos: todosFor(caller.ownerId, brain),
      projects: projectsFor(caller.ownerId, brain), links: linksFor(caller.ownerId, brain),
      // Named for the owner by the connection, never by what the app calls itself in this call.
      library: libraryFor(caller.ownerId, { grantId: caller.grantId, tokenId: caller.tokenId, name: boundActor(undefined, actorFromLabel(caller.label), unverifiedName) }),
      dreams: dreamsFor(caller.ownerId, brain), dreamConfig: cfg.dreams, defaultActor: actorFromLabel(caller.label), unverifiedName, canWrite: caller.canWrite, publicUrl: cfg.publicUrl,
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      // Always the body that was counted above. Given undefined, the SDK reads the request by itself, and it takes a
      // few Content-Types that jsonBody doesn't: a batch sent that way was never counted.
      await transport.handleRequest(req, res, req.body ?? null);
    } catch (err) {
      console.error("mcp request failed", err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null });
    }
  };
  app.post("/mcp", mcpCaller, jsonBody(bodies, MCP_BODY_LIMIT, (req: McpCall) => req.caller!.ownerId), (req: McpCall, res: Response) => {
    const work = answerMcp(req, res);
    req.bodyHold?.until(work);
    return work;
  });
  app.all("/mcp", (_req, res) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless, use POST" }, id: null });
  });

  // ---------------------------------------------------------------- web API
  const api = express.Router();
  api.use(["/me", "/admin"], (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  // Who is calling, their limit and the beta notice all come from the headers.
  // The body is read after them, so nobody without an account can send one.
  api.use(async (req: Authed, res, next) => {
    const session = bearerFrom(req.get("authorization"));
    const { caller: user, wait } = await signIns.find(addressKey(req.ip), isSessionToken(session) ? session : null, () => resolveSupabaseUser(db, session));
    if (wait) return void res.status(429).set("Retry-After", String(wait)).json({ error: "too_many_requests", retry_after: wait });
    if (!user) return void res.status(401).json({ error: "sign in first" });
    if (counters && !/^\/admin(?:\/|$)/i.test(req.path)) {
      const start = performance.now();
      onHeaders(res, () => counters.record("web", outcomeFor(res.statusCode), performance.now() - start));
    }
    req.ownerId = user.id;
    req.userEmail = user.email;
    req.signedInAt = user.signedInAt;
    next();
  });
  const ownerKey = (req: Authed) => req.ownerId!;
  api.use(counts.guard(apiLimit, ownerKey));
  // The beta notice is checked on the server for every route but the few the
  // app needs to show it (and the ways out), not only by the app's screens.
  api.use(async (req: Authed, res, next) => {
    if (OPEN_BEFORE_ACCEPT.has(`${req.method} ${req.path}`)) return next();
    let ok: boolean;
    try { ok = await accepts.check(req.ownerId!); } catch (e) { return next(e); }
    if (!ok) return void res.status(403).json({ error: DISCLAIMER_REQUIRED, code: "disclaimer_required", version: DISCLAIMER_VERSION });
    next();
  });
  // A new account accepts the Terms and the Privacy Policy before anything else.
  // Without that it can't make a token or approve an app either, so no app gets in.
  api.use(async (req: Authed, res, next) => {
    if (OPEN_BEFORE_LEGAL.has(`${req.method} ${req.path}`)) return next();
    let ok: boolean;
    try { ok = await legal.allowed(req.ownerId!); } catch (e) { return next(e); }
    if (!ok) return void res.status(403).json({ error: LEGAL_REQUIRED, code: "legal_required" });
    next();
  });
  api.use(jsonBody(bodies, API_BODY_LIMIT, (req: Authed) => req.ownerId!));
  // Deleting the account, a full export, making a token, approving an app,
  // turning Review off, importing a file and making or changing a standing rule need a sign-in
  // from the last few minutes: the session's own, or a fresh one made just for
  // this step and sent in the X-Reauth header. A session left open on a shared
  // computer, or a stolen session token, is not enough.
  const confirmed = async (req: Authed) => {
    if (recentSignIn(req.signedInAt ?? null, Date.now(), reauthWindow)) return true;
    const fresh = await resolveSupabaseUser(db, req.get(REAUTH_HEADER) ?? null).catch(() => null);
    return !!fresh && fresh.id === req.ownerId && recentSignIn(fresh.signedInAt, Date.now(), reauthWindow);
  };
  const reauth = (req: Authed, _res: Response, next: NextFunction) => {
    confirmed(req).then(ok => next(ok ? undefined : new ReauthRequired()), next);
  };
  /** The versions the page had on screen when the person decided, if it said:
   *  [{id, version, status}], or just the one the request is about. Itself, the
   *  active one with its summary, and all it replaces. */
  const seenList = (body: any): Seen[] | undefined => {
    if (body?.seen === undefined || body.seen === null) return undefined;
    const list: any[] = Array.isArray(body.seen) ? body.seen : [body.seen];
    if (list.length > MAX_REPLACED + 2 || !list.every(s => isUuid(s?.id) && Number.isInteger(s.version) && ["active", "archived", "staged"].includes(s.status)))
      throw new BrainError("seen takes the id, version and status of each memory");
    return list.map(s => ({ id: s.id.toLowerCase(), version: s.version, status: s.status }));
  };
  const seenOne = (req: Authed): Seen | undefined => {
    const list = seenList(req.body);
    if (list && (list.length !== 1 || list[0].id !== String(req.params.id).toLowerCase())) throw new BrainError("seen must name this memory");
    return list?.[0];
  };
  /** The signed-in person's brain, for the steps that can make or change a
   *  standing rule: only then does it ask for a recent sign-in. */
  const ownerBrain = (req: Authed) => new Brain(db, req.ownerId!, embedder, { ...optsFor(req.ownerId!), confirmRule: () => confirmed(req) });
  /** A password change ends the account's tokens and its other sessions, in
   *  the database (20270117000000). A token or an approval on its way at that
   *  moment could be saved just after, so it is handed over only if the
   *  sign-in that asked for it is still alive once it is saved. */
  const stillSignedIn = async (req: Authed) =>
    !!(await resolveSupabaseUser(db, bearerFrom(req.get("authorization"))).catch(() => null));
  const h = (fn: (req: Authed, res: Response) => Promise<unknown>) =>
    (req: Authed, res: Response, next: NextFunction) => {
      const work = fn(req, res);
      req.bodyHold?.until(work);
      work.catch(next);
    };

  api.get("/admin", h(async (req, res) => {
    if (!isAdmin(req.ownerId))
      return void res.status(404).json({ error: "not found" });
    const data = await readAdmin(req.ownerId);
    if (!data) return void res.status(503).json({ error: "metrics unavailable" });
    res.json(data);
  }));

  // Separate from aggregate reports and MCP. Neither the actor nor the
  // environment override can be supplied by the browser.
  api.route("/admin/recall")
    .all((req: Authed, res, next) => {
      if (!isAdmin(req.ownerId)) return void res.status(403).json({ error: "forbidden" });
      next();
    })
    .get(recallControl)
    .post((req, res, next) => {
      // A stale session can still stop sending text immediately.
      if (req.body?.enabled === true) return reauth(req, res, next);
      next();
    }, recallControl);
  async function recallControl(req: Authed, res: Response) {
    const locked = !cfg.recall || Date.now() < cfg.recall.startsAt;
    if (req.method === "POST") {
      const enabled = req.body?.enabled;
      if (typeof enabled !== "boolean" || (enabled && req.body?.confirmed !== true))
        return res.status(400).json({ error: "invalid recall setting" });
      if (locked) return res.status(409).json({ error: "recall disabled by server" });
      const { error } = await db.rpc("admin_set_recall", { p_enabled: enabled, p_actor: req.ownerId });
      if (error) return res.status(503).json({ error: "recall setting unavailable" });
    }
    const setting = await recallSetting(db);
    if (!setting) return res.status(503).json({ error: "recall setting unavailable", code: "recall_degraded" });
    res.json({
      enabled: !locked && setting.enabled, locked, changed_at: setting.changed_at,
      changed_by: setting.changed_by ? (setting.changed_by === req.ownerId ? "you" : "previous_owner") : null,
    });
  }

  api.get("/me", h(async (req, res) => {
    const brain = brainFor(req.ownerId!);
    const todos = todosFor(req.ownerId!, brain);
    const projects = projectsFor(req.ownerId!, brain);
    const links = linksFor(req.ownerId!, brain);
    const { count } = await db.from("memories").select("id", { count: "exact", head: true })
      .eq("owner_id", req.ownerId!).eq("status", "active");
    // Only a server that can use OpenAI asks about it.
    const openai = cfg.recall ? await consentStatus(db, req.ownerId!) : null;
    const library = await libraryFor(req.ownerId!).open();
    // Shown, never decided on: the app opens without it, and each save reads the limit itself.
    const plan = await planOf(req).catch((e: unknown) => { console.error("plan not shown:", e instanceof Error ? e.message : e); return null; });
    res.json({
      ...(isAdmin(req.ownerId) ? { is_admin: true } : {}),
      id: req.ownerId, email: req.userEmail, mcp_url: `${cfg.publicUrl}/mcp`, embeddings: embedder.name,
      ...(openai ? { openai } : {}),
      // Whoever hasn't agreed is asked instead: nothing of theirs is sent.
      ...(openai?.allowed && recallNotice() ? { recall_notice: recallNotice() } : {}),
      settings: await brain.settings(), tour_done: await brain.tourDone(), memory_count: count ?? 0, memory_limit: plan ? plan.limit : cfg.maxMemories || null,
      ...(plan ? { plan } : {}),
      staged_count: await brain.stagedCount(),
      todo_open_count: await todos.openCount(), todo_staged_count: await todos.stagedCount(),
      project_active_count: await projects.activeCount(), project_staged_count: await projects.stagedCount(),
      link_staged_count: await links.stagedCount(),
      dream_pending_count: await brain.dreamsPending(),
      // Apps that asked to read the whole library: how many wait for an answer, and how many show on Review (a yes in use too).
      library_waiting_count: library.filter(r => r.status === "waiting").length, library_open_count: library.length,
      // Omega: what waits on the Friends and Shared screens, and whether sharing is on.
      sharing: !!cfg.sharing,
      friend_request_count: (await socialFor(req.ownerId!).incoming()).length,
      share_waiting_count: cfg.sharing ? (await sharesFor(req.ownerId!).incoming()).length : 0,
      // Outbound hold: what apps asked to send, waiting for the owner's approval.
      friend_held_count: (await socialFor(req.ownerId!).held()).length,
      share_held_count: cfg.sharing ? await sharesFor(req.ownerId!).heldCount() : 0,
      // Whether they have accepted the beta disclaimer the app shows now.
      disclaimer: await acceptStatus(db, req.ownerId!),
      legal: await legalStatus(db, req.ownerId!),
    });
  }));
  /** The account's plan as the app shows it; null when this server has none to show. */
  async function planOf(req: Authed) {
    if (!billing) return null;
    const { count, error } = await db.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", req.ownerId!).in("status", ["active", "staged"]);
    if (error) throw new Error(`count memories: ${error.message}`);
    return billing.view(req.ownerId!, count ?? 0);
  }
  // The paid plan. Only here, by the signed-in person: no app's token reaches
  // this router, so no app can buy, change or end anything. Every answer is the
  // plan as it is now, or the address of a page at Stripe.
  if (billing) {
    const some = counts.guard(each("billing", 20), ownerKey);
    const b = (fn: (req: Authed) => Promise<unknown>) => h(async (req, res) => {
      let out: unknown;
      try { out = await fn(req); } catch (e) { throw plainly(e); }
      res.set("Cache-Control", "no-store").json(out);
    });
    // Back from paying, or to look again: asks Stripe, without waiting for its event.
    api.post("/billing/check", some, b(async req => { await billing.refresh(req.ownerId!); return { plan: await planOf(req) }; }));
    api.post("/billing/checkout", some, b(async req => {
      const { every, amount, account } = req.body ?? {};
      if (every !== "month" && every !== "year") throw new BrainError("every must be month or year");
      // The page names the account it showed: nobody pays for the one that signed in meanwhile.
      if (account !== req.ownerId) throw new BrainError("This page shows another account. Reload it and try again.", 409);
      return { url: await billing.checkout(req.ownerId!, req.userEmail ?? null, every, amount) };
    }));
    api.post("/billing/cancel", some, b(async req => {
      if (req.body?.account !== req.ownerId) throw new BrainError("This page shows another account. Reload it and try again.", 409);
      await billing.cancel(req.ownerId!);
      return { plan: await planOf(req) };
    }));
    // Shows receipts and the card's last digits, so it asks who it is first.
    api.post("/billing/portal", some, reauth, b(async req => ({ url: await billing.portal(req.ownerId!) })));
  }
  // The owner accepts the beta disclaimer: on the sign-in screen (sent right
  // after the session starts) or on the main screen. Each accept is a new row.
  api.post("/disclaimer/accept", h(async (req, res) => {
    const b = req.body ?? {};
    const problem = acceptProblem(b);
    if (problem) return void res.status(400).json({ error: problem });
    res.status(201).json(await recordAccept(db, req.ownerId!, { screen: b.screen as DisclaimerScreen, lang: b.lang as DisclaimerLang }));
  }));
  // The owner accepts the Terms and the Privacy Policy, with both boxes ticked.
  // The time is the database's and the address is this request's, never the page's word.
  api.post("/legal/accept", h(async (req, res) => {
    const b = req.body ?? {};
    const problem = legalProblem(b);
    if (problem) return void res.status(400).json({ error: problem });
    if (b.account !== req.ownerId) return void res.status(409).json({ error: "this was accepted for another account, so it was not saved", code: "account_changed" });
    await recordLegal(db, req.ownerId!, { screen: b.screen as LegalScreen, lang: b.lang, ip: req.ip });
    res.status(201).json(await legalStatus(db, req.ownerId!));
  }));
  // The owner's answer about OpenAI, or a change of it. Only here, by the
  // signed-in person: no app token reaches this router. A no counts from the
  // next request on, and then the vectors OpenAI made are removed; if that
  // stops part way they stay unused, and the same no sent again carries on.
  api.post("/openai-consent", h(async (req, res) => {
    const b = req.body ?? {};
    const problem = answerProblem(b);
    if (problem) return void res.status(400).json({ error: problem });
    // The page names the account that was asked. If the request came signed in
    // as another one, it is nobody's answer: nothing is written.
    if (b.account !== req.ownerId) return void res.status(409).json({ error: "this answer was given for another account, so it was not saved", code: "account_changed" });
    if (b.agree) {
      if (!await recordYes(db, req.ownerId!, { source: b.source, lang: b.lang, ticket: b.ticket }))
        return void res.status(409).json({ error: "this was answered or opened somewhere else after the page showed it, so this yes was not saved", code: "answer_outdated" });
    } else {
      await recordNo(db, req.ownerId!, { source: b.source, lang: b.lang, id: b.id });
      await clearOpenAIVectors(db, req.ownerId!, 8_000);
    }
    res.json(await consentStatus(db, req.ownerId!));
  }));
  // How it is now, for a page that keeps showing it: a yes that is being saved is waited for.
  api.get("/openai-consent", h(async (req, res) => void res.json(await lookAtAnswers(db, req.ownerId!))));
  // The same, with the ticket a yes needs, for a page that offers one or whose answer got lost.
  api.post("/openai-consent/check", h(async (req, res) => {
    const account = req.body?.account;
    if (typeof account !== "string" || !account) return void res.status(400).json({ error: "send account: the id of the account on the page" });
    if (account !== req.ownerId) return void res.status(409).json({ error: "this page shows another account", code: "account_changed" });
    res.json(await checkAnswers(db, req.ownerId!));
  }));
  api.patch("/settings", (req: Authed, res, next) => {
    if (req.body?.review_writes !== false) return next();
    // Turning Review off lets every connected app save without the owner
    // looking first, so it needs a recent sign-in. Turning it on never does.
    brainFor(req.ownerId!).settings().then(now => {
      if (now.review_writes) return reauth(req, res, next);
      // Already off: nothing to change, now or if it is turned on meanwhile.
      delete req.body.review_writes;
      next();
    }).catch(next);
  }, h(async (req, res) => {
    res.json(await brainFor(req.ownerId!).updateSettings({
      paused: req.body?.paused, onboarded: req.body?.onboarded, review_writes: req.body?.review_writes,
    }));
  }));
  // The short tour was finished or skipped: it isn't shown to this account again.
  api.post("/onboarding/tour", h(async (req, res) => {
    if (req.body?.account !== req.ownerId) return void res.status(409).json({ error: "this page shows another account", code: "account_changed" });
    await brainFor(req.ownerId!).finishTour();
    res.json({ tour_done: true });
  }));
  // Omega: the account's public username. Nothing else about the account is
  // ever shown to anyone else.
  api.get("/profile", h(async (req, res) => { res.json(await socialFor(req.ownerId!).profile()); }));
  api.put("/profile/username", h(async (req, res) => {
    res.json(await socialFor(req.ownerId!).setUsername(req.body?.username));
  }));
  api.patch("/profile", h(async (req, res) => {
    if (typeof req.body?.requests_qr_only !== "boolean") return void res.status(400).json({ error: "send requests_qr_only: true or false" });
    res.json(await socialFor(req.ownerId!).setRequestsQrOnly(req.body.requests_qr_only));
  }));

  // Omega: friends. Accepting a friend request happens here, in the web app,
  // and nowhere else: no AI app tool can do it.
  api.get("/friends", h(async (req, res) => {
    const s = socialFor(req.ownerId!);
    res.json({ friends: await s.friends(), incoming: await s.incoming(), outgoing: await s.outgoing(), held: await s.held() });
  }));
  // Outbound hold: a friend request an AI app asked to send goes only when the
  // owner approves it here, once. Only a signed-in web session reaches this
  // router; no AI app token does.
  api.post("/friends/held/:id/approve", h(async (req, res) => {
    res.status(202).json(await socialFor(req.ownerId!).approveHeld(String(req.params.id)));
  }));
  api.post("/friends/held/:id/deny", h(async (req, res) => {
    res.status((await socialFor(req.ownerId!).denyHeld(String(req.params.id))) ? 204 : 404).end();
  }));
  api.post("/friends/requests", h(async (req, res) => {
    res.status(202).json(await socialFor(req.ownerId!).sendRequest({ username: req.body?.username, email: req.body?.email }));
  }));
  api.post("/friends/requests/:id/accept", h(async (req, res) => {
    res.json(await socialFor(req.ownerId!).acceptRequest(String(req.params.id)));
  }));
  api.post("/friends/requests/:id/decline", h(async (req, res) => {
    res.status((await socialFor(req.ownerId!).endRequest(String(req.params.id), "recipient")) ? 204 : 404).end();
  }));
  api.post("/friends/requests/:id/cancel", h(async (req, res) => {
    res.status((await socialFor(req.ownerId!).endRequest(String(req.params.id), "sender")) ? 204 : 404).end();
  }));
  api.post("/friends/requests/:id/block", h(async (req, res) => {
    await socialFor(req.ownerId!).block({ requestId: String(req.params.id) });
    res.status(204).end();
  }));
  // A friend is named by their current username here, never by an account id.
  api.patch("/friends/:username", h(async (req, res) => {
    res.json(await socialFor(req.ownerId!).setNickname(String(req.params.username), req.body?.nickname));
  }));
  api.delete("/friends/:username", h(async (req, res) => {
    res.status((await socialFor(req.ownerId!).removeFriend(String(req.params.username))) ? 204 : 404).end();
  }));
  api.post("/friends/:username/block", h(async (req, res) => {
    await socialFor(req.ownerId!).block({ friend: String(req.params.username) });
    res.status(204).end();
  }));
  // Omega: QR codes and share links. A code is only ever used by POST with
  // the signed-in user's session; no GET acts on one.
  api.get("/invites", h(async (req, res) => { res.json({ invites: await socialFor(req.ownerId!).invites() }); }));
  api.post("/invites", h(async (req, res) => {
    const made = await socialFor(req.ownerId!).createInvite(req.body?.kind, req.body?.days);
    res.status(201).json({ ...made, url: `${cfg.publicUrl}/add#i=${made.token}` });
  }));
  api.post("/invites/revoke", h(async (req, res) => {
    res.status((await socialFor(req.ownerId!).revokeInvites({ kind: req.body?.kind })) ? 204 : 404).end();
  }));
  api.delete("/invites/:id", h(async (req, res) => {
    res.status((await socialFor(req.ownerId!).revokeInvites({ id: String(req.params.id) })) ? 204 : 404).end();
  }));
  api.post("/invites/peek", h(async (req, res) => { res.json(await socialFor(req.ownerId!).peekInvite(req.body?.token)); }));
  api.post("/invites/redeem", h(async (req, res) => { res.json(await socialFor(req.ownerId!).redeemInvite(req.body?.token)); }));
  // Omega: sharing memories with friends. The web app is the owner acting.
  api.get("/shares", sharing, h(async (req, res) => {
    const s = sharesFor(req.ownerId!);
    res.json({ incoming: await s.incoming(), outgoing: await s.outgoing(), accepted: await s.accepted() });
  }));
  api.post("/shares", sharing, h(async (req, res) => {
    res.status(201).json(await sharesFor(req.ownerId!).send(req.body?.friend, req.body?.memory_id, web));
  }));
  api.get("/shares/:id/preview", sharing, h(async (req, res) => { res.json(await sharesFor(req.ownerId!).preview(String(req.params.id))); }));
  api.post("/shares/:id/accept", sharing, h(async (req, res) => { res.json(await sharesFor(req.ownerId!).accept(String(req.params.id), web)); }));
  api.post("/shares/:id/decline", sharing, h(async (req, res) => {
    res.status((await sharesFor(req.ownerId!).decline(String(req.params.id), web)) ? 204 : 404).end();
  }));
  api.post("/shares/:id/cancel", sharing, h(async (req, res) => {
    res.status((await sharesFor(req.ownerId!).cancel(String(req.params.id))) ? 204 : 404).end();
  }));
  api.post("/shares/:id/release", sharing, h(async (req, res) => { await sharesFor(req.ownerId!).release(String(req.params.id)); res.status(204).end(); }));
  api.post("/shares/:id/undo", sharing, h(async (req, res) => {
    if (!(await sharesFor(req.ownerId!).undo(String(req.params.id))))
      throw new BrainError(`This share can't be undone any more: undo works for ${UNDO_DAYS} days after accepting, while the memory is still active, unchanged, not approved and not linked. You can still delete the memory itself.`, 404);
    res.status(204).end();
  }));
  api.get("/memories/:id/meeting", h(async (req, res) => {
    res.json({ meeting: await roomsFor(req.ownerId!).bySummary(String(req.params.id)) });
  }));
  api.get("/memories/:id/provenance", h(async (req, res) => {
    res.json({ provenance: await sharesFor(req.ownerId!).provenance(String(req.params.id)) });
  }));
  api.get("/blocks", h(async (req, res) => { res.json({ blocked: await socialFor(req.ownerId!).blocked() }); }));
  api.delete("/blocks/:username", h(async (req, res) => {
    res.status((await socialFor(req.ownerId!).unblock(String(req.params.username))) ? 204 : 404).end();
  }));
  // Delete the account and, through the foreign keys, every row it owns.
  api.delete("/account", reauth, h(async (req, res) => {
    if (req.body?.confirm !== "delete my brain") return void res.status(400).json({ error: 'send {"confirm":"delete my brain"}' });
    // A plan ends first. If that can't be done, nothing is deleted.
    const ended = billing ? await billing.endForDeletion(req.ownerId!) : false;
    const { error } = await db.auth.admin.deleteUser(req.ownerId!);
    if (error && ended) { console.error("delete account", error.message); throw new BrainError("Your plan has ended and nothing more will be charged, but your account couldn't be deleted. Try again in a moment.", 503); }
    if (error) throw new Error(error.message);
    res.status(204).end();
  }));

  api.get("/memories", h(async (req, res) => {
    const status = req.query.status === "archived" ? "archived" : req.query.status === "staged" ? "staged" : "active";
    res.json(await brainFor(req.ownerId!).list({
      status, query: typeof req.query.q === "string" ? req.query.q : undefined,
      limit: Number(req.query.limit) || 50, offset: Number(req.query.offset) || 0,
    }));
  }));
  api.post("/memories", h(async (req, res) => {
    const b = req.body ?? {};
    const [saved] = await ownerBrain(req).write("web", [{
      summary: String(b.summary ?? ""), body: b.body ?? null, type: b.type, salience: b.salience,
      cues: Array.isArray(b.cues) ? b.cues.map(String) : [], remind_at: b.remind_at ?? null,
    }], { seen: seenList(b) ?? [] });
    res.status(saved.held_beside ? 202 : saved.merged ? 200 : 201).json({ ...saved, memory: await brainFor(req.ownerId!).get(saved.id) });
  }));
  // Active memories an app wrote that match one waiting in Review.
  api.get("/memories/review-duplicates", h(async (req, res) => {
    res.json(await brainFor(req.ownerId!).reviewDuplicates());
  }));
  api.get("/memories/:id", h(async (req, res) => {
    const m = await brainFor(req.ownerId!).get(String(req.params.id));
    if (!m) return void res.status(404).json({ error: "not found" });
    res.json(m);
  }));
  api.patch("/memories/:id", h(async (req, res) => {
    const b = req.body ?? {};
    res.json(await ownerBrain(req).update(String(req.params.id), {
      summary: b.summary, body: b.body, type: b.type, salience: b.salience,
      cues: Array.isArray(b.cues) ? b.cues.map(String) : undefined, status: b.status, seen: seenOne(req),
    }));
  }));
  api.delete("/memories/:id", h(async (req, res) => {
    const ok = await brainFor(req.ownerId!).remove(String(req.params.id), seenOne(req));
    res.status(ok ? 204 : 404).end();
  }));
  api.get("/memories/:id/deep", h(async (req, res) => {
    const m = await brainFor(req.ownerId!).deep(String(req.params.id));
    if (!m) return void res.status(404).json({ error: "not found" });
    res.json(m);
  }));
  // Staged review: what AI apps wrote while review is on waits here.
  api.post("/review/bulk", counts.guard(each("review_bulk", 30), ownerKey), h(async (req, res) => {
    res.json(await reviewBulk(db, req.ownerId!, req.body, cfg.maxLinks, () => confirmed(req)));
  }));
  api.post("/memories/:id/approve", h(async (req, res) => {
    res.json(await ownerBrain(req).approve(String(req.params.id), { replaceDuplicate: req.body?.replace === true, seen: seenList(req.body) }));
  }));
  // Only the owner makes a procedural memory a standing rule, here.
  api.post("/memories/:id/standing-rule", h(async (req, res) => {
    res.json(await ownerBrain(req).setOwnerApproved(String(req.params.id), req.body?.approved !== false, seenOne(req)));
  }));
  api.post("/memories/:id/reject", h(async (req, res) => {
    const ok = await brainFor(req.ownerId!).reject(String(req.params.id), seenOne(req));
    res.status(ok ? 204 : 404).end();
  }));

  // An app asked to read the whole library. Each request is answered here, by
  // the signed-in owner, once: no AI app token reaches this router, and there
  // is no always-allow.
  api.get("/library", h(async (req, res) => {
    const l = libraryFor(req.ownerId!);
    const [requests, size] = await Promise.all([l.open(), l.size()]);
    res.json({ requests, size });
  }));
  api.post("/library/:id/approve", h(async (req, res) => {
    await libraryFor(req.ownerId!).approve(String(req.params.id));
    res.status(204).end();
  }));
  api.post("/library/:id/deny", h(async (req, res) => {
    if (!(await libraryFor(req.ownerId!).deny(String(req.params.id)))) throw new BrainError(LIBRARY_GONE, 404);
    res.status(204).end();
  }));
  api.post("/library/:id/stop", h(async (req, res) => {
    if (!(await libraryFor(req.ownerId!).stop(String(req.params.id)))) throw new BrainError(LIBRARY_GONE, 404);
    res.status(204).end();
  }));

  // Upkeep: brain status, a sleep run by hand (decay only), cue audit and timeline.
  api.get("/status", h(async (req, res) => { res.json(await brainFor(req.ownerId!).status()); }));
  api.post("/sleep", h(async (req, res) => {
    const r = await brainFor(req.ownerId!).sleep("web", new Date(), { consolidate: false });
    res.json({ cycle_id: r.cycle_id, decay: r.decay });
  }));
  api.get("/cue-audit", h(async (req, res) => { res.json(await brainFor(req.ownerId!).cueAudit(100)); }));
  api.post("/memories/:id/cues", h(async (req, res) => {
    const cues = Array.isArray(req.body?.cues) ? req.body.cues.map(String) : [];
    res.json(await brainFor(req.ownerId!).addCues([{ memory_id: String(req.params.id), cues }], { fromApp: false }));
  }));
  api.get("/timeline", h(async (req, res) => {
    const around = new Date(typeof req.query.around === "string" ? req.query.around : Date.now());
    if (Number.isNaN(around.getTime())) return void res.status(400).json({ error: "around must be a date" });
    const days = Math.min(90, Math.max(1, Math.round(Number(req.query.days) || 7)));
    res.json({ around: around.toISOString(), days, ...(await brainFor(req.ownerId!).timeline(around, days, 200)) });
  }));

  // To-dos: the owner sees their list even while memory is paused, but adding
  // and completing wait until they resume it, as they do for apps. What the
  // owner adds or completes here never needs review.
  api.get("/todos", h(async (req, res) => {
    res.json(await todosFor(req.ownerId!).webList(Number(req.query.done) || 20));
  }));
  api.put("/todos/order", counts.guard(each("todo_order", 120), ownerKey), h(async (req, res) => {
    await todosFor(req.ownerId!).setDisplayOrder(req.body);
    res.status(204).end();
  }));
  api.post("/todos", h(async (req, res) => {
    res.status(201).json(await todosFor(req.ownerId!).add("web", { text: req.body?.text, due: req.body?.due ?? null }));
  }));
  api.get("/todos/staged", h(async (req, res) => { res.json({ todos: await todosFor(req.ownerId!).staged() }); }));
  api.post("/todos/:id/complete", h(async (req, res) => {
    res.json(await todosFor(req.ownerId!).complete("web", String(req.params.id)));
  }));
  api.patch("/todos/:id", h(async (req, res) => {
    const body = req.body ?? {};
    res.json(await todosFor(req.ownerId!).edit(String(req.params.id), {
      text: body.text, due: "due" in body ? body.due ?? null : undefined,
      was: body.was && typeof body.was === "object" ? body.was : undefined,
    }));
  }));
  api.delete("/todos/:id", h(async (req, res) => {
    res.status((await todosFor(req.ownerId!).remove(String(req.params.id))) ? 204 : 404).end();
  }));
  api.post("/todos/:id/reopen", h(async (req, res) => {
    res.json(await todosFor(req.ownerId!).reopen(String(req.params.id)));
  }));
  api.post("/todos/:id/approve", h(async (req, res) => {
    res.json(await todosFor(req.ownerId!).approve(String(req.params.id)));
  }));
  api.post("/todos/:id/reject", h(async (req, res) => {
    res.status((await todosFor(req.ownerId!).reject(String(req.params.id))) ? 204 : 404).end();
  }));

  // Projects: the owner sees every board even while memory is paused, but
  // opening, changing and closing wait until they resume it, as they do for
  // apps. What the owner does here never needs review.
  api.get("/projects", h(async (req, res) => {
    res.json(await projectsFor(req.ownerId!).list({ activeLimit: 200, closedLimit: Math.min(50, Number(req.query.closed) || 20) }));
  }));
  api.post("/projects", h(async (req, res) => {
    res.status(201).json(await projectsFor(req.ownerId!).open("web", { title: req.body?.title, goal: req.body?.goal }));
  }));
  api.get("/projects/staged", h(async (req, res) => { res.json(await projectsFor(req.ownerId!).staged()); }));
  api.post("/projects/changes/:id/approve", h(async (req, res) => {
    res.json(await projectsFor(req.ownerId!).approveChange(String(req.params.id)));
  }));
  api.post("/projects/changes/:id/reject", h(async (req, res) => {
    res.status((await projectsFor(req.ownerId!).rejectChange(String(req.params.id))) ? 204 : 404).end();
  }));
  api.get("/projects/:id", h(async (req, res) => {
    res.json(await projectsFor(req.ownerId!).read(String(req.params.id), { logLimit: 200, includeStaged: true }));
  }));
  api.post("/projects/:id/update", h(async (req, res) => {
    const b = req.body ?? {};
    res.json(await projectsFor(req.ownerId!).update("web", String(req.params.id), { kind: b.kind, text: b.text, n: b.n, expect: b.expect }));
  }));
  api.post("/projects/:id/close", h(async (req, res) => {
    res.json(await projectsFor(req.ownerId!).close("web", String(req.params.id), { outcome: req.body?.outcome, cues: req.body?.cues }));
  }));
  api.post("/projects/:id/approve", h(async (req, res) => {
    res.json(await projectsFor(req.ownerId!).approveProject(String(req.params.id)));
  }));
  api.post("/projects/:id/reject", h(async (req, res) => {
    res.status((await projectsFor(req.ownerId!).rejectProject(String(req.params.id))) ? 204 : 404).end();
  }));

  // Links between memories: the owner sees them even while memory is paused,
  // but adding and removing wait until they resume it, as they do for apps.
  // What the owner links here never needs review.
  api.get("/memories/:id/links", h(async (req, res) => {
    res.json(await linksFor(req.ownerId!).list(String(req.params.id), { limit: 200, includeStaged: true }));
  }));
  api.post("/links", h(async (req, res) => {
    const b = req.body ?? {};
    const r = await linksFor(req.ownerId!).add("web", { from: b.from, to: b.to, type: b.type, note: b.note });
    res.status(r.existed ? 200 : 201).json(r);
  }));
  api.post("/links/among", h(async (req, res) => {
    res.json({ links: await linksFor(req.ownerId!).among(Array.isArray(req.body?.ids) ? req.body.ids : []) });
  }));
  api.get("/links/staged", h(async (req, res) => { res.json({ links: await linksFor(req.ownerId!).staged() }); }));
  api.post("/links/:id/approve", h(async (req, res) => {
    res.json(await linksFor(req.ownerId!).approve(String(req.params.id)));
  }));
  api.post("/links/:id/reject", h(async (req, res) => {
    res.status((await linksFor(req.ownerId!).reject(String(req.params.id))) ? 204 : 404).end();
  }));
  api.delete("/links/:id", h(async (req, res) => {
    res.status((await linksFor(req.ownerId!).remove(String(req.params.id))).removed ? 204 : 404).end();
  }));
  // Dreams: guesses about memories that may belong together. The owner runs a
  // pass, sees what waits and approves or rejects each; only an approval
  // makes a link. Approving and running a pass are refused while paused.
  api.post("/dreams/run", h(async (req, res) => {
    res.json({ ...(await dreamsFor(req.ownerId!).pass("web")), min_memories: cfg.dreams.minMemories });
  }));
  api.get("/dreams", h(async (req, res) => { res.json({ dreams: await dreamsFor(req.ownerId!).pending() }); }));
  api.post("/dreams/:id/approve", h(async (req, res) => {
    res.json(await dreamsFor(req.ownerId!).approve(String(req.params.id), "web"));
  }));
  api.post("/dreams/:id/reject", h(async (req, res) => {
    res.status((await dreamsFor(req.ownerId!).reject(String(req.params.id))) ? 204 : 404).end();
  }));

  api.post("/sweep", counts.guard(sweepLimit, ownerKey), h(async (req, res) => {
    const message = String(req.body?.message ?? "");
    const brain = await recallBrain(req.ownerId!);
    res.json(await brain.sweep(message, null, new Date(), { dryRun: true }));
  }));
  api.get("/search", h(async (req, res) => {
    const brain = await recallBrain(req.ownerId!);
    res.json({ hits: await brain.search(String(req.query.q ?? "")) });
  }));
  // Restoring a file writes many memories at once, so each step that saves
  // something asks for a recent sign-in: a whole file, starting or picking up a
  // restore, and every piece. Only then does it count against the limit. A
  // piece refused for this changes nothing: the restore stays where it was, and
  // the same piece goes through once the sign-in is fresh again.
  api.post("/import", reauth, counts.guard(importLimit, ownerKey), h(async (req, res) => {
    res.json(await brainFor(req.ownerId!).importMemories(req.body, { maxLinks: cfg.maxLinks }));
  }));
  // A large file is restored in pieces, with the progress kept on the server,
  // so a dropped connection, a reload or a fresh sign-in picks it up where it
  // stopped. Starting a new run counts as one import; picking one up doesn't.
  api.post("/import/runs", reauth, h(async (req, res) => {
    res.json(await brainFor(req.ownerId!).startImportRun(req.body ?? {}, () => counts.take(importLimit, req.ownerId!)));
  }));
  api.get("/import/runs/:id", h(async (req, res) => {
    res.json(await brainFor(req.ownerId!).importRunStatus(String(req.params.id)));
  }));
  api.put("/import/runs/:id/pieces/:piece", reauth, h(async (req, res) => {
    const piece = /^\d{1,5}$/.test(String(req.params.piece)) ? Number(req.params.piece) : -1;
    const work = brainFor(req.ownerId!).importPiece(String(req.params.id), piece, req.body, { maxLinks: cfg.maxLinks });
    // A piece that takes longer than this is answered "still saving" (202)
    // and finishes here regardless; the app follows it on the run's status.
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<"slow">(r => { timer = setTimeout(() => r("slow"), cfg.importAnswerMs ?? 8_000); });
    const answer = await Promise.race([work, slow]).finally(() => clearTimeout(timer));
    if (answer === "slow") { work.catch(() => {}); req.bodyHold?.until(work); return void res.status(202).json({ state: "working" }); }
    res.status(answer.state === "done" ? 200 : 202).json(answer);
  }));
  api.get("/export", reauth, h(async (req, res) => {
    res.set("Content-Disposition", 'attachment; filename="brain-export.json"').json(await brainFor(req.ownerId!).exportAll());
  }));

  // Meeting rooms, chaired by the signed-in owner.
  api.post("/rooms", counts.guard(each("rooms", 10), ownerKey), h(async (req, res) => {
    if (typeof req.body?.topic !== "string") throw new BrainError("Meeting topic required.");
    if (Object.keys(req.body).some(k => k !== "topic" && k !== "invited")) throw new BrainError("Only a topic and the apps to invite are accepted.", 403);
    const opened = await roomsFor(req.ownerId!).open("chair", req.body.topic, Rooms.cleanInvited(req.body.invited));
    res.status(opened.joined ? 200 : 201).json(opened);
  }));
  api.get("/rooms", h(async (req, res) => { res.json({ rooms: await roomsFor(req.ownerId!).list() }); }));
  api.get("/rooms/:id", h(async (req, res) => {
    const rooms = roomsFor(req.ownerId!);
    const room = await rooms.get(String(req.params.id));
    if (!room) return void res.status(404).json({ error: "not found" });
    const turns = await rooms.turns(room.id);
    const { consensus } = await import("./rooms.js");
    res.json({ room, turns, presence: await rooms.presence(room.id), consensus: consensus(turns, room.invited) });
  }));
  api.post("/rooms/:id/approve-close", h(async (req, res) => { res.json(await roomsFor(req.ownerId!).chairApproveClose(String(req.params.id))); }));
  api.post("/rooms/:id/reopen", h(async (req, res) => { res.json(await roomsFor(req.ownerId!).chairReopen(String(req.params.id))); }));
  api.post("/rooms/:id/note", h(async (req, res) => {
    await roomsFor(req.ownerId!).chairNote(String(req.params.id), String(req.body?.content ?? ""));
    res.status(201).json({ ok: true });
  }));
  api.post("/rooms/:id/close", h(async (req, res) => {
    const b = req.body ?? {};
    res.json(await roomsFor(req.ownerId!).close("web", String(req.params.id), {
      summary: String(b.summary ?? ""), body: b.body ?? null, cues: Array.isArray(b.cues) ? b.cues.map(String) : [],
    }, { chair: true }));
  }));
  api.delete("/rooms/:id", h(async (req, res) => {
    res.status((await roomsFor(req.ownerId!).discard(String(req.params.id))) ? 204 : 404).end();
  }));

  // Connections: personal tokens and OAuth-connected apps.
  api.get("/tokens", h(async (req, res) => {
    const { data, error } = await db.from("access_tokens")
      .select("id, kind, name, scope, client_id, grant_id, created_at, last_used_at, expires_at")
      .eq("owner_id", req.ownerId!).is("revoked_at", null).in("kind", ["personal", "oauth", "refresh"])
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    const personal = (data ?? []).filter(t => t.kind === "personal");
    const grants = new Map<string, any>();
    // What still works right now: an app through its access token or, once that
    // has run out, through the refresh token that gets it the next one.
    const lives = (t: { expires_at: string | null }) => !t.expires_at || new Date(t.expires_at) > new Date();
    const liveApps = new Set((data ?? []).filter(t => t.kind !== "personal" && lives(t)).map(t => t.grant_id));
    for (const t of data ?? []) {
      if (t.kind === "personal") continue;
      if (t.kind === "refresh" && t.expires_at && new Date(t.expires_at) < new Date()) continue;
      const g = grants.get(t.grant_id) ?? { id: t.grant_id, name: t.name, scope: t.scope, client_id: t.client_id, created_at: t.created_at, last_used_at: null };
      if (t.last_used_at && (!g.last_used_at || t.last_used_at > g.last_used_at)) g.last_used_at = t.last_used_at;
      if (t.created_at < g.created_at) g.created_at = t.created_at;
      grants.set(t.grant_id, g);
    }
    // Mark apps that took a well-known AI name their addresses don't back up.
    const ids = [...new Set([...grants.values()].map(g => g.client_id).filter(Boolean))];
    if (ids.length) {
      const { data: clients } = await db.from("oauth_clients").select("client_id, client_name, redirect_uris").in("client_id", ids);
      const unverified = new Set((clients ?? []).filter(c => {
        const n = checkClientName(c.client_name, c.redirect_uris ?? []);
        return !!n.reserved && !n.verified;
      }).map(c => c.client_id));
      for (const g of grants.values()) g.name_unverified = unverified.has(g.client_id);
    }
    // `actor` is the name each connection's posts are recorded under (a
    // meeting's TURN included), so the meeting picker invites that same name.
    const actorOf = (name: string, unverified = false) => boundActor(undefined, actorFromLabel(name ?? ""), unverified);
    res.json({
      personal: personal.map(t => ({ ...t, actor: actorOf(t.name) })),
      apps: [...grants.values()].map(g => ({ ...g, actor: actorOf(g.name, g.name_unverified === true) })),
      live: { personal: personal.filter(lives).length, apps: liveApps.size },
    });
  }));
  api.post("/tokens", reauth, h(async (req, res) => {
    const name = String(req.body?.name ?? "").trim().slice(0, 100);
    if (!name) return void res.status(400).json({ error: "give the token a name, such as Claude" });
    // Fail closed: left out is read-only; anything but exactly read or write is refused.
    const scope = requestedScope(req.body?.scope);
    if (!scope) return void res.status(400).json({ error: 'scope must be "read" or "write"' });
    const days = req.body?.expires_in_days === undefined ? 90 : Number(req.body.expires_in_days);
    if (![0, 30, 90, 365].includes(days))
      return void res.status(400).json({ error: "expires_in_days must be 30, 90, 365 or 0 for no expiry" });
    const expires_at = days ? new Date(Date.now() + days * 86_400_000).toISOString() : null;
    const token = newToken("personal");
    // One database step, under the account's lock: no duplicate name, and no more than the cap.
    const { data: made, error: mErr } = await db.rpc("personal_token_create", {
      p_owner: req.ownerId!, p_name: name, p_scope: scope, p_hash: hashToken(token), p_expires: expires_at, p_max: MAX_PERSONAL_TOKENS,
    });
    if (mErr) throw new Error(mErr.message);
    const row = (made as { outcome: string; token_id: string | null }[] | null)?.[0];
    if (row?.outcome === "duplicate") return void res.status(409).json({ error: `You already have a token named "${name}". Pick another name, or revoke that one first.` });
    if (row?.outcome === "cap") return void res.status(409).json({ error: `You already have ${MAX_PERSONAL_TOKENS} tokens. Revoke one you no longer use first.` });
    if (row?.outcome !== "made" || !row.token_id) throw new Error(`make token: unexpected outcome ${String(row?.outcome)}`);
    if (!(await stillSignedIn(req))) {
      const { error: dErr } = await db.from("access_tokens").delete().eq("owner_id", req.ownerId!).eq("id", row.token_id);
      if (dErr) throw new Error(dErr.message);
      return void res.status(401).json({ error: "sign in first" });
    }
    const { data, error } = await db.from("access_tokens").select("id, name, scope, created_at, expires_at")
      .eq("owner_id", req.ownerId!).eq("id", row.token_id).single();
    if (error) throw new Error(error.message);
    res.status(201).json({ ...data, token, mcp_url: `${cfg.publicUrl}/mcp` });
  }));
  api.delete("/tokens/:id", h(async (req, res) => {
    const id = String(req.params.id);
    const now = new Date().toISOString();
    const byId = await db.from("access_tokens").update({ revoked_at: now })
      .eq("owner_id", req.ownerId!).eq("id", id).eq("kind", "personal").is("revoked_at", null).select("id");
    const byGrant = await db.from("access_tokens").update({ revoked_at: now })
      .eq("owner_id", req.ownerId!).eq("grant_id", id).neq("kind", "personal").is("revoked_at", null).select("id");
    if (byId.error || byGrant.error) throw new Error((byId.error ?? byGrant.error)!.message);
    res.status((byId.data?.length || byGrant.data?.length) ? 204 : 404).end();
  }));

  // OAuth consent screen support.
  api.get("/oauth/client", h(async (req, res) => {
    const checked = await checkAuthorize(db, cfg, req.query as Record<string, unknown>);
    if ("error" in checked) return void res.status(400).json({ error: checked.error });
    const client = await getClient(db, checked.params.client_id);
    const name = checkClientName(client!.client_name, client!.redirect_uris);
    res.json({
      client_name: client!.client_name, redirect_host: new URL(checked.params.redirect_uri).host,
      reserved_name: name.reserved, provider_domains: name.domains, name_verified: name.verified,
      callback_pinned: name.callbackPinned,
    });
  }));
  api.post("/oauth/decision", (req: Authed, res, next) => {
    // Approving gives an app lasting access, so it needs a recent sign-in like
    // making a token does. Saying no gives nothing away and never waits on one.
    if (req.body?.approve === true) return reauth(req, res, next);
    next();
  }, h(async (req, res) => {
    const b = req.body ?? {};
    const approve = b.approve === true;
    // Approving an app needs an explicit accept of the beta disclaimer shown
    // on the consent screen; saying no needs nothing.
    if (approve) {
      const problem = acceptProblem({ screen: "mcp_consent", version: b.accept, lang: b.lang }, ["mcp_consent"]);
      if (problem) return void res.status(400).json({ error: problem });
      if (!await legal.allowed(req.ownerId!)) return void res.status(403).json({ error: LEGAL_REQUIRED, code: "legal_required" });
    }
    const r = await decide(db, cfg, req.ownerId!, b, approve, () => stillSignedIn(req));
    if (approve && r.status === 200)
      await recordAccept(db, req.ownerId!, { screen: "mcp_consent", lang: b.lang as DisclaimerLang, clientId: String(b.client_id) });
    res.status(r.status).json(r.body);
  }));

  api.use((_req, res) => { res.status(404).json({ error: "not found" }); });
  app.use("/api", api);

  // ---------------------------------------------------------------- web app
  const webDir = cfg.webDir ?? path.resolve(process.cwd(), "dist/web");
  if (existsSync(path.join(webDir, "index.html"))) {
    app.use(express.static(webDir, { index: false, maxAge: "1h" }));
    // The no-account demo: a page of its own that talks to no server.
    if (existsSync(path.join(webDir, "demo.html"))) app.get("/demo", (_req, res) => {
      res.set("Cache-Control", "no-store").sendFile(path.join(webDir, "demo.html"));
    });
    app.get(/^\/(?!api\/|mcp|oauth\/|\.well-known\/).*/, (_req, res) => {
      res.set("Cache-Control", "no-store").sendFile(path.join(webDir, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res.type("text/plain").send("selective-memory-brain is running. Build the web app with `npm run build` to serve it here.");
    });
  }

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof MemoryChanged) return void res.status(err.status).json({ error: err.message, code: err.code, memory_id: err.memoryId });
    if (err instanceof ReauthRequired) return void res.status(err.status).json({ error: err.message, code: err.code });
    if (err instanceof BrainError) return void res.status(err.status).json({ error: err.message });
    if ((err as any)?.type === "entity.parse.failed") return void res.status(400).json({ error: "invalid JSON" });
    // Said plainly, so an import too large for one request isn't a bare 500.
    if ((err as any)?.type === "entity.too.large")
      return void res.status(413).json({ error: `this upload is larger than ${sizeText((err as any).limit ?? API_BODY_LIMIT)}, so nothing was saved` });
    // Too much is being worked on at once (bodies.ts): nothing was read or saved, and trying again soon is fine.
    if ((err as any)?.type === "body.busy") {
      const { status, message } = err as { status: number; message: string };
      res.status(status).set("Retry-After", String(BUSY_RETRY_SECONDS));
      return void res.json(req.path === "/mcp"
        ? { jsonrpc: "2.0", error: { code: -32029, message }, id: null } : { error: message, code: "busy", retry_after: BUSY_RETRY_SECONDS });
    }
    console.error("request failed", err);
    res.status(500).json({ error: "internal error" });
  });

  return Object.assign(app, { flushCounters: () => counters?.flush() });
}

/** How many messages one MCP request carries: those of a batch, whatever they
 *  are, and never less than 1, since the request itself has to be answered. */
export function messageCount(body: unknown): number {
  return Array.isArray(body) ? Math.max(1, body.length) : 1;
}

/** How many times each tool is called in one MCP request (one message, or a
 *  batch of them). Anything that isn't a tools/call counts as nothing. */
export function toolCalls(body: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const items = Array.isArray(body) ? body : [body];
  for (const m of items) {
    if (!m || typeof m !== "object" || (m as any).method !== "tools/call") continue;
    const name = (m as any).params?.name;
    if (typeof name === "string" && name.length <= 100) out[name] = (out[name] ?? 0) + 1;
  }
  return out;
}

/** The JSON-RPC id to answer a refused request with, when it has one. */
function rpcId(body: unknown): string | number | null {
  const id = body && typeof body === "object" && !Array.isArray(body) ? (body as any).id : null;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

const PERMISSIONS_POLICY = [
  "accelerometer=()", "browsing-topics=()", "camera=()", "display-capture=()", "geolocation=()",
  "gyroscope=()", "magnetometer=()", "microphone=()", "payment=()", "usb=()",
].join(", ");

/** The security contact file. Expires is fixed, under a year ahead, so it
 *  has to be looked at again before then (RFC 9116 asks for that). */
export const SECURITY_CONTACT = "xavierv@pantheonai.app";
export const SECURITY_TXT_EXPIRES = "2027-12-01T00:00:00.000Z";
function securityTxt(publicUrl: string) {
  return [
    `Contact: mailto:${SECURITY_CONTACT}`,
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    "Preferred-Languages: en, es",
    `Canonical: ${publicUrl.replace(/\/+$/, "")}/.well-known/security.txt`,
    "",
  ].join("\n");
}
