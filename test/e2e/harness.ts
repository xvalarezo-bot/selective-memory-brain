// Starts the real server against a real (local) Supabase stack and gives tests
// helpers for signing up users, calling the web API and connecting MCP clients.
//
// Needs SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in the
// environment; `npm run e2e:local` fills them from `supabase status`.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../../src/app.js";
import type { AppConfig } from "../../src/config.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";
import { recordLegal } from "../../src/legal-consent.js";
import { checkAnswers, recordYes } from "../../src/openai-consent.js";
import { hashToken, newToken } from "../../src/auth.js";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set; run the e2e tests with npm run e2e:local`);
  return v;
};

export interface Harness { base: string; cfg: AppConfig; stop: () => Promise<void> }

export async function startServer(over: Partial<AppConfig> = {}): Promise<Harness> {
  const port = await freePort();
  const cfg: AppConfig = {
    port, publicUrl: `http://127.0.0.1:${port}`,
    supabaseUrl: env("SUPABASE_URL"), supabaseAnonKey: env("SUPABASE_ANON_KEY"), supabaseServiceKey: env("SUPABASE_SERVICE_ROLE_KEY"),
    embedProvider: "hash", semanticThreshold: 0.45, sweepLimit: 5,
    accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 86400, maxMemories: 0, maxOpenTodos: 500, maxActiveProjects: 20, maxLinks: 5000,
    dreams: { threshold: 0.6, duplicateThreshold: 0.9, maxScan: 500, maxNew: 10, maxPending: 50, minMemories: 5 },
    webDir: process.env.WEB_DIR ?? null, trustProxy: 0,
    // Generous, so other tests never meet them; test/e2e/hardening.test.ts sets its own.
    rateLimits: { apiPerMinute: 100_000, mcpPerMinute: 100_000, sweepPerMinute: 100_000, wakePerMinute: 100_000, importPerHour: 10_000 },
    ...over,
  };
  const server: Server = createApp({ cfg }).listen(port, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  return { base: cfg.publicUrl, cfg, stop: () => new Promise(r => server.close(() => r())) };
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise(r => s.close(r));
  return port;
}

export interface User { id: string; email: string; jwt: string; password?: string }

/**
 * A fresh account. Most tests want what apps save to land straight in memory,
 * so this writes that review is off. A test about review asks for "on", and
 * one about new accounts for "default": exactly as sign-up leaves it. The server refuses
 * the API and MCP until the current beta notice is accepted, so this records
 * that accept too, unless the test asks for none.
 */
export async function signUp(opts: { review?: "default" | "on"; disclaimer?: "none"; legal?: "none" } = {}): Promise<User> {
  const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { auth: { persistSession: false } });
  const email = `e2e-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await sb.auth.signUp({ email, password });
  if (error || !data.session) throw new Error(`sign up failed: ${error?.message ?? "no session (are email confirmations off?)"}`);
  if (opts.review !== "default") {
    const { error: e } = await admin().from("brain_settings").upsert({ owner_id: data.user!.id, review_writes: opts.review === "on" }, { onConflict: "owner_id" });
    if (e) throw new Error(`review setting: ${e.message}`);
  }
  if (opts.legal !== "none") await acceptTerms(data.user!.id);
  if (opts.disclaimer !== "none") await acceptDisclaimer(data.user!.id);
  return { id: data.user!.id, email, jwt: data.session.access_token, password };
}

/** Records the current beta notice as accepted for an account, as the web app would. */
export async function acceptDisclaimer(ownerId: string) {
  const { error } = await admin().from("disclaimer_acceptances").insert({ owner_id: ownerId, version: DISCLAIMER_VERSION, screen: "main", lang: "en" });
  if (error) throw new Error(`accept disclaimer: ${error.message}`);
  await acceptTerms(ownerId);
}

/** Records the Terms and the Privacy Policy as accepted, so a new account isn't asked first. Safe to repeat. */
export async function acceptTerms(ownerId: string) {
  await recordLegal(admin(), ownerId, { screen: "gate", lang: "en", ip: "127.0.0.1" });
}

/** Agrees to OpenAI for an account, as its owner would under Privacy & data. */
export async function agreeToOpenAI(ownerId: string) {
  const { ticket } = await checkAnswers(admin(), ownerId);
  if (ticket && !await recordYes(admin(), ownerId, { ticket, source: "settings", lang: "en" })) throw new Error("agree to OpenAI: refused");
}

/** A fresh sign-in for the user, apart from the one they have: what the web
 *  app sends in X-Reauth after asking for the password. */
export async function freshSignIn(user: User): Promise<string> {
  if (!user.password) throw new Error("this user has no password to sign in with");
  const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { auth: { persistSession: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email: user.email, password: user.password });
  if (error || !data.session) throw new Error(`fresh sign-in failed: ${error?.message}`);
  return data.session.access_token;
}

/** Service-role client for test setup only. */
export function admin() {
  return createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
}

/** Calls the web API as the user. A step that asks for a recent sign-in
 *  (export, delete, new token) is sent once more with a fresh one, as the web
 *  app does after asking for the password, unless the test sets reauth: "none". */
export async function web<T = any>(h: Harness, user: User | null, path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; reauth?: "none" } = {}) {
  const send = async (extra: Record<string, string>) => {
    const res = await fetch(`${h.base}/api${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { ...(init.headers ?? {}), ...extra, ...(user ? { Authorization: `Bearer ${user.jwt}` } : {}), ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
  const first = await send({});
  if (first.status === 403 && (first.body as any)?.code === "reauth_required" && user?.password && init.reauth !== "none")
    return send({ "X-Reauth": await freshSignIn(user) });
  return first;
}

/** A personal token (write by default here, unlike the server's read-only
 *  default, since most tests save memories). Its name is the app label that
 *  tests read back, so an account may need two with one name: the server now
 *  refuses that, so the second is put straight in the table, as a token made
 *  before that rule would be. test/e2e/hardening.test.ts checks the rule itself. */
export async function personalToken(h: Harness, user: User, scope: "read" | "write" = "write", name = "Claude", expiresInDays = 90) {
  const r = await web<{ token: string; id: string; expires_at: string | null; error?: string }>(h, user, "/tokens", { body: { name, scope, expires_in_days: expiresInDays } });
  if (r.status === 409 && /already have a token named/.test(r.body.error ?? "")) {
    const token = newToken("personal");
    const expires_at = expiresInDays > 0 ? new Date(Date.now() + expiresInDays * 86_400_000).toISOString() : null;
    const { data, error } = await admin().from("access_tokens")
      .insert({ owner_id: user.id, kind: "personal", name, scope, token_hash: hashToken(token), expires_at }).select("id, expires_at").single();
    if (error) throw new Error(`token: ${error.message}`);
    return { token, id: data.id as string, expires_at: data.expires_at as string | null };
  }
  if (r.status !== 201) throw new Error(`token: ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function mcp(h: Harness, token: string) {
  const client = new Client({ name: "e2e", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { content: { type: string; text: string }[]; isError?: boolean };
    return { text: r.content.map(c => c.text).join("\n"), isError: !!r.isError };
  };
  return { client, call, close: () => client.close() };
}

export const idsIn = (text: string) => [...text.matchAll(/\[([0-9a-f-]{36})\]/g)].map(m => m[1]);

/** A random username that passes the rules: letters with no vowels after the
 *  first, so it never holds a reserved word, and long enough not to collide. */
export function handle(prefix = "u"): string {
  const abc = "bcdfhjkmnpqrswyz";
  let s = prefix;
  while (s.length < 14) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}

/** Gives the user a username through the web API, and returns it. */
export async function withUsername(h: Harness, user: User, name = handle()): Promise<string> {
  const r = await web(h, user, "/profile/username", { method: "PUT", body: { username: name } });
  if (r.status !== 200) throw new Error(`username: ${JSON.stringify(r.body)}`);
  return name;
}
