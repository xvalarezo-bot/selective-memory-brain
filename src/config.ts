// Runtime configuration, read once from the environment.

import type { RecallProvider } from "./embeddings.js";
import { DEFAULT_SPEND, type SpendLimits } from "./openai-spend.js";
import { billingConfig, type BillingConfig } from "./billing.js";

export interface AppConfig {
  port: number;
  publicUrl: string;            // where people and AI apps reach this server
  supabaseUrl: string;
  supabaseAnonKey: string;      // sent to the browser for sign-in
  supabaseServiceKey: string;   // server only, never sent anywhere
  embedProvider: "local" | "hash";
  semanticThreshold: number;
  /** The larger recall space (RECALL_EMBEDDER). Left out or null: recall uses
   *  the 384-number vectors only, exactly as before. */
  recall?: RecallConfig | null;
  /** What a UTC day may cost at OpenAI; DEFAULT_SPEND when left out. */
  openaiSpend?: SpendLimits;
  sweepLimit: number;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  maxMemories: number;          // 0 = unlimited
  /** The paid plan (BILLING, STRIPE_*). Left out or null: there is none, and maxMemories is everyone's. */
  billing?: BillingConfig | null;
  maxOpenTodos: number;         // open (and waiting) to-dos per account; 0 = unlimited
  maxActiveProjects: number;    // active (and waiting) projects per account; 0 = unlimited
  maxLinks: number;             // memory links per account (and waiting); 0 = unlimited
  dreams: DreamConfig;
  webDir: string | null;        // built frontend to serve, if present
  trustProxy: number;           // proxy hops in front of the server (0 = reached directly)
  /** Memory sharing between friends (MEMORY_SHARING=on). Off unless turned on. */
  sharing?: boolean;
  /** The text at /.well-known/mcp-registry-auth. Unset: that address is a 404. */
  registryProof?: string;
  /** Server-only Supabase user UUID. Unset disables admin and counters. */
  adminOwnerId?: string;
  /** Per-account request limits; DEFAULT_RATE_LIMITS when left out. */
  rateLimits?: RateLimits;
  /** How recent a sign-in must be for delete, full export and new tokens. Tests shorten it; the server uses REAUTH_WINDOW_MS. */
  reauthWindowMs?: number;
  /** How long a restore piece may take before the server answers "still saving" (202). Tests shorten it. */
  importAnswerMs?: number;
}

/** Recall in the larger space: which embedder, and the wake rule measured for
 *  it. Only meaning is gated here; an exact cue still wakes its memory. */
export interface RecallConfig {
  provider: RecallProvider;
  /** A memory wakes on meaning only if its best cue scores at least this. */
  floor: number;
  /** ...and it is among this many memories with the best meaning scores
   *  (0 = no such cap). */
  top: number;
  /** RECALL_OPENAI_FROM: when text may first go to the provider (ms since
   *  1970). Until then recall stays on the 384-number vectors and the web app
   *  shows the advance notice the privacy policy promises. */
  startsAt: number;
}

/** The wake rule picked from the Dec 2026 benchmark for text-embedding-3-large
 *  (gate cross-validation on the sealed v2 and v3 sets): top 2 + floor 0.40. */
export const LARGE_RECALL_DEFAULTS = Object.freeze({ floor: 0.4, top: 2 });

/** RECALL_EMBEDDER: unset or "off" keeps recall on the 384-number vectors;
 *  "openai-large" needs OPENAI_API_KEY (from a secret) and RECALL_OPENAI_FROM,
 *  the date the in-app notice announces; "hash-large" is for tests and is
 *  refused in production. RECALL_FLOOR and RECALL_TOP override the measured
 *  rule. */
export function recallConfig(env: NodeJS.ProcessEnv = process.env): RecallConfig | null {
  const v = (env.RECALL_EMBEDDER ?? "").trim();
  if (v === "" || v === "off") return null;
  if (v !== "openai-large" && v !== "hash-large") throw new Error("RECALL_EMBEDDER must be off, openai-large or hash-large");
  if (v === "hash-large" && env.NODE_ENV === "production") throw new Error("RECALL_EMBEDDER=hash-large is for tests only");
  if (v === "openai-large" && !(env.OPENAI_API_KEY ?? "").trim()) throw new Error("RECALL_EMBEDDER=openai-large needs OPENAI_API_KEY (mount it from a secret)");
  const floorRaw = env.RECALL_FLOOR;
  let floor: number = LARGE_RECALL_DEFAULTS.floor;
  if (floorRaw !== undefined && floorRaw !== "") {
    floor = Number(floorRaw);
    if (!/^\d*\.?\d+$/.test(floorRaw.trim()) || !Number.isFinite(floor) || floor < 0 || floor > 1) throw new Error("RECALL_FLOOR must be a number between 0 and 1");
  }
  const topRaw = env.RECALL_TOP;
  let top: number = LARGE_RECALL_DEFAULTS.top;
  if (topRaw !== undefined && topRaw !== "") {
    top = /^\d+$/.test(topRaw) ? Number(topRaw) : NaN;
    if (!Number.isSafeInteger(top) || top < 0 || top > 50) throw new Error("RECALL_TOP must be a whole number between 0 and 50, in plain digits");
  }
  const fromRaw = (env.RECALL_OPENAI_FROM ?? "").trim();
  let startsAt = 0;
  if (fromRaw) {
    startsAt = noticeTime(fromRaw);
  } else if (v === "openai-large") {
    throw new Error("RECALL_EMBEDDER=openai-large needs RECALL_OPENAI_FROM, the UTC time the in-app notice announces (no text goes to OpenAI before it)");
  }
  return { provider: v, floor, top, startsAt };
}

/** RECALL_OPENAI_FROM, read one way everywhere (the server and the re-embed):
 *  a UTC time written in full, YYYY-MM-DDTHH:MM[:SS[.sss]]Z, that is a real
 *  date. Anything else, "0" or a bare year included, is refused rather than
 *  read as some other time. Returns ms since 1970. */
export function noticeTime(raw: string): number {
  const v = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z$/.exec(v);
  const t = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0), +((m[7] ?? "0").padEnd(3, "0"))) : NaN;
  const d = new Date(t);
  if (!m || !Number.isFinite(t) || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]
      || d.getUTCHours() !== +m[4] || d.getUTCMinutes() !== +m[5] || d.getUTCSeconds() !== +(m[6] ?? 0) || +m[1] < 2020)
    throw new Error("RECALL_OPENAI_FROM must be the notice date as a UTC time such as 2027-01-05T15:00:00Z");
  return t;
}

/** Requests one account may make, whichever of its tokens or sessions makes
 *  them, and whichever server instance answers (account-limits.ts). None of
 *  them can be turned off: each is at least 1. */
export interface RateLimits {
  apiPerMinute: number;     // every /api request from the web app
  mcpPerMinute: number;     // every /mcp request from AI apps
  sweepPerMinute: number;   // brain_sweep calls and /api/sweep, together
  wakePerMinute: number;    // brain_wake calls
  importPerHour: number;    // /api/import uploads
  /** Tokens and sessions from one address that turn out to be wrong. Counted
   *  before anyone is known, so per address (see TRUST_PROXY), not per account,
   *  and on each server instance by itself. */
  badSignInsPerMinute?: number;
}

export const DEFAULT_RATE_LIMITS: Readonly<Required<RateLimits>> = Object.freeze({
  apiPerMinute: 600, mcpPerMinute: 600, sweepPerMinute: 120, wakePerMinute: 30, importPerHour: 10,
  badSignInsPerMinute: 300,
});

/** The default memory cap per account. A server with open sign-up must not be
 *  unlimited by accident; MAX_MEMORIES_PER_ACCOUNT=0 still turns the cap off,
 *  but only when someone sets it on purpose. */
export const DEFAULT_MAX_MEMORIES = 10_000;

/** How a dream pass judges and bounds itself. See src/dreams.ts. */
export interface DreamConfig {
  threshold: number;            // similarity at or above which two memories are proposed as related
  duplicateThreshold: number;   // similarity at or above which the proposal asks whether they are the same
  maxScan: number;              // active memories one pass looks at (most recently recalled or made)
  maxNew: number;               // proposals one pass may stage
  maxPending: number;           // a pass stages nothing once this many wait for review
  minMemories: number;          // below this many memories a pass stages nothing
}

function required(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`missing required environment variable ${name} (see .env.example)`);
  return v.trim();
}

function num(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number between ${min} and ${max}`);
  return n;
}

/** A whole number from the environment, written as plain digits: " 5 ", "1.5"
 *  and "1e3" are refused rather than read as something else. */
function count(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number between ${min} and ${max}, in plain digits`);
  return n;
}

/** The account caps the server enforces on memories and links. The migration
 *  script reads them the same way, so an import obeys the same limits and a
 *  bad value is refused instead of meaning "no limit". */
export function accountCaps(): { maxMemories: number; maxLinks: number } {
  return {
    maxMemories: count("MAX_MEMORIES_PER_ACCOUNT", DEFAULT_MAX_MEMORIES, 0, 10_000_000),
    maxLinks: count("MAX_LINKS_PER_ACCOUNT", 5000, 0, 1_000_000),
  };
}

/** Per-account request limits from the environment (RATE_LIMIT_*), each a
 *  whole number of at least 1, so none can be turned off. */
export function rateLimits(): RateLimits {
  const d = DEFAULT_RATE_LIMITS;
  return {
    apiPerMinute: count("RATE_LIMIT_API_PER_MINUTE", d.apiPerMinute, 1, 100_000),
    mcpPerMinute: count("RATE_LIMIT_MCP_PER_MINUTE", d.mcpPerMinute, 1, 100_000),
    sweepPerMinute: count("RATE_LIMIT_SWEEP_PER_MINUTE", d.sweepPerMinute, 1, 100_000),
    wakePerMinute: count("RATE_LIMIT_WAKE_PER_MINUTE", d.wakePerMinute, 1, 100_000),
    importPerHour: count("RATE_LIMIT_IMPORT_PER_HOUR", d.importPerHour, 1, 10_000),
    badSignInsPerMinute: count("RATE_LIMIT_BAD_SIGN_INS_PER_MINUTE", d.badSignInsPerMinute, 1, 100_000),
  };
}

/** What a day may cost at OpenAI: OPENAI_DAILY_USD for the whole service and
 *  OPENAI_DAILY_USD_PER_ACCOUNT for one account, in dollars. 0 sends nothing.
 *  There is no way to ask for no ceiling: a typo or a missing value is refused
 *  or is the default. A share above the total means nothing, so it is cut to it. */
export function spendLimits(env: NodeJS.ProcessEnv = process.env): SpendLimits {
  const usd = (name: string, fallback: number) => {
    const raw = (env[name] ?? "").trim();
    if (raw === "") return fallback;
    const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isFinite(n) || n > 1000) throw new Error(`${name} must be a number of dollars from 0 to 1000, such as 5 or 0.50`);
    return n;
  };
  const serviceUsd = usd("OPENAI_DAILY_USD", DEFAULT_SPEND.serviceUsd);
  return { serviceUsd, accountUsd: Math.min(serviceUsd, usd("OPENAI_DAILY_USD_PER_ACCOUNT", DEFAULT_SPEND.accountUsd)) };
}

/** Why EMBED_PROVIDER=openai is refused. Those vectors are made for every cue
 *  and message of every account, and an account whose owner hasn't agreed to
 *  OpenAI would have no other kind to fall back to. The larger recall space
 *  asks each account first and leaves the built-in vectors in place. */
const NO_OPENAI_CUES = "EMBED_PROVIDER=openai is no longer supported: it would send every account's text to OpenAI, whether or not its owner agreed. " +
  "Use EMBED_PROVIDER=local, and RECALL_EMBEDDER=openai-large for the accounts that agree";

/** The embedder the migration script uses: it must be the server's, named
 *  outright. A typo or the test-only hash embedder is refused rather than
 *  falling back, so imported cues are never made in another vector space. */
export function migrationEmbedProvider(env: NodeJS.ProcessEnv = process.env): "local" {
  const v = (env.EMBED_PROVIDER ?? "").trim();
  if (v === "hash") throw new Error("EMBED_PROVIDER=hash is for tests; set local, the one the server uses");
  if (v === "openai") throw new Error(NO_OPENAI_CUES);
  if (v !== "local") throw new Error("EMBED_PROVIDER must be set to local, the one the server uses");
  return v;
}

/** Default meaning threshold per embedder. local (all-MiniLM-L6-v2) was set from
 *  `npm run calibrate:recall` on the labelled cases: at 0.4 it fired the right
 *  memory for 2 of 3 paraphrases with 83% precision, where 0.5 missed 3 of 5.
 *  openai has not been calibrated; run the script with it before relying on 0.5. */
export function defaultThreshold(provider: "local" | "openai" | "hash"): number {
  return provider === "hash" ? 0.45 : provider === "local" ? 0.4 : 0.5;
}

/** Default dream thresholds per embedder. local (all-MiniLM-L6-v2) was set from
 *  the dream pairs in `npm run calibrate:recall` (scripts/dream-cases.ts); see
 *  the numbers there and in docs/ARCHITECTURE.md. Precision comes before recall:
 *  a dream the owner keeps rejecting is noise. hash only matches shared words
 *  and is for tests. openai has not been calibrated. */
export function defaultDreamThresholds(provider: "local" | "openai" | "hash"): { related: number; duplicate: number } {
  if (provider === "hash") return { related: 0.6, duplicate: 0.9 };
  if (provider === "local") return { related: 0.6, duplicate: 0.75 };   // calibrated on scripts/dream-cases.ts in CI
  return { related: 0.65, duplicate: 0.9 };
}

export function adminOwnerId(raw: string | undefined): string | undefined {
  const id = raw?.trim().toLowerCase();
  if (!id) return undefined;
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))
    throw new Error("ADMIN_OWNER_ID must be one Supabase user UUID");
  return id;
}

/** An Ed25519 public key as `openssl pkey -pubout` prints it between its BEGIN
 *  and END lines: a fixed start that says what it is, then the key. A private
 *  key never has that start, whole or as its bare 32 bytes, which look just
 *  like a public key's. */
const ED25519_PUBLIC = /^MCowBQYDK2VwAyEA([A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=)$/;

/** MCP_REGISTRY_PUBLIC_KEY: the owner's public key, or two with a space between
 *  them while one replaces the other, as the lines the official MCP Registry
 *  reads to check who owns this domain. Any other value shows nothing rather
 *  than stopping the server: the memories matter more than a listing. It is
 *  never repeated in the log, since it may be a private key. */
export function registryProof(raw: string | undefined): string | undefined {
  const keys = (raw ?? "").split(/\s+/).filter(Boolean);
  if (!keys.length) return undefined;
  const lines = keys.map((k) => ED25519_PUBLIC.exec(k)?.[1]).map((p) => p && `v=MCPv1; k=ed25519; p=${p}\n`);
  if (lines.length <= 2 && lines.every(Boolean)) return lines.join("");
  console.error("MCP_REGISTRY_PUBLIC_KEY is not one or two Ed25519 public keys, so /.well-known/mcp-registry-auth stays a 404. " +
    "If a private key was put there, make a new pair (docs/DEPLOY.md)");
  return undefined;
}

export function loadConfig(): AppConfig {
  const port = num("PORT", 3000, 1, 65535);
  const provider = (process.env.EMBED_PROVIDER ?? "local").trim();
  if (provider === "openai") throw new Error(NO_OPENAI_CUES);
  if (provider !== "local" && provider !== "hash")
    throw new Error("EMBED_PROVIDER must be local or hash");
  const publicUrl = (process.env.PUBLIC_URL ?? `http://localhost:${port}`).trim().replace(/\/+$/, "");
  let parsed: URL;
  try { parsed = new URL(publicUrl); } catch { throw new Error("PUBLIC_URL must be a full URL such as https://brain.example.com"); }
  // AI apps refuse to sign in to a plain-http server, and tokens would travel
  // in the clear, so a production server must have an https address.
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (process.env.NODE_ENV === "production" && parsed.protocol !== "https:" && !local)
    throw new Error("PUBLIC_URL must start with https:// in production (it is the address AI apps and browsers use)");
  return {
    port,
    publicUrl,
    supabaseUrl: required("SUPABASE_URL").replace(/\/+$/, ""),
    supabaseAnonKey: required("SUPABASE_ANON_KEY"),
    supabaseServiceKey: required("SUPABASE_SERVICE_ROLE_KEY"),
    embedProvider: provider,
    semanticThreshold: num("SEMANTIC_THRESHOLD", defaultThreshold(provider), 0, 1),
    recall: recallConfig(),
    openaiSpend: spendLimits(),
    sweepLimit: num("SWEEP_LIMIT", 5, 1, 20),
    accessTokenTtlSeconds: num("OAUTH_ACCESS_TOKEN_TTL", 3600, 60, 60 * 60 * 24 * 30),
    refreshTokenTtlSeconds: num("OAUTH_REFRESH_TOKEN_TTL", 60 * 60 * 24 * 90, 3600, 60 * 60 * 24 * 365),
    maxMemories: accountCaps().maxMemories,
    billing: billingConfig(accountCaps().maxMemories),
    maxOpenTodos: num("MAX_OPEN_TODOS_PER_ACCOUNT", 500, 0, 1_000_000),
    maxActiveProjects: num("MAX_ACTIVE_PROJECTS_PER_ACCOUNT", 20, 0, 10_000),
    maxLinks: accountCaps().maxLinks,
    dreams: {
      threshold: num("DREAM_THRESHOLD", defaultDreamThresholds(provider).related, 0, 1),
      duplicateThreshold: num("DREAM_DUPLICATE_THRESHOLD", defaultDreamThresholds(provider).duplicate, 0, 1),
      maxScan: num("DREAM_MAX_SCAN", 500, 2, 2000),
      maxNew: num("DREAM_MAX_NEW", 10, 1, 50),
      maxPending: num("DREAM_MAX_PENDING", 50, 1, 500),
      minMemories: num("DREAM_MIN_MEMORIES", 5, 2, 1000),
    },
    webDir: process.env.WEB_DIR ?? null,
    trustProxy: num("TRUST_PROXY", 0, 0, 10),
    adminOwnerId: adminOwnerId(process.env.ADMIN_OWNER_ID),
    registryProof: registryProof(process.env.MCP_REGISTRY_PUBLIC_KEY),
    sharing: process.env.MEMORY_SHARING === "on",
    rateLimits: rateLimits(),
  };
}
