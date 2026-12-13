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

export interface User { id: string; email: string; jwt: string }

/**
 * A fresh account. New accounts start with review on; most tests want what
 * apps save to land straight in memory, so this turns review off unless the
 * test asks for the account exactly as sign-up leaves it.
 */
export async function signUp(opts: { review?: "default" } = {}): Promise<User> {
  const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { auth: { persistSession: false } });
  const email = `e2e-${randomUUID()}@example.com`;
  const { data, error } = await sb.auth.signUp({ email, password: `pw-${randomUUID()}` });
  if (error || !data.session) throw new Error(`sign up failed: ${error?.message ?? "no session (are email confirmations off?)"}`);
  if (opts.review !== "default") {
    const { error: e } = await admin().from("brain_settings").upsert({ owner_id: data.user!.id, review_writes: false }, { onConflict: "owner_id" });
    if (e) throw new Error(`review off: ${e.message}`);
  }
  return { id: data.user!.id, email, jwt: data.session.access_token };
}

/** Service-role client for test setup only. */
export function admin() {
  return createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
}

export async function web<T = any>(h: Harness, user: User | null, path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${h.base}/api${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { ...(user ? { Authorization: `Bearer ${user.jwt}` } : {}), ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

export async function personalToken(h: Harness, user: User, scope: "read" | "write" = "write", name = "Claude", expiresInDays = 90) {
  const r = await web<{ token: string; id: string; expires_at: string | null }>(h, user, "/tokens", { body: { name, scope, expires_in_days: expiresInDays } });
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
