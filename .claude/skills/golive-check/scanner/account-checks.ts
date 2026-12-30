// [SCAN] checks with one synthetic account on a LOCAL stack: OAuth consent,
// pause and disconnect, export and account deletion. It refuses any server or
// database that isn't on this machine, and every value it writes is made up.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Page } from "playwright-core";
import { MIN_AGE } from "../../../../src/legal-versions.js";
import { Repo } from "./files.js";
import type { Result } from "./types.js";

export interface AccountOptions { target: string; supabaseUrl: string; anonKey: string; serviceKey: string; repo: string }

const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/;

/** Throws unless both the app and its database are on this machine. */
export function assertLocal(o: { target: string; supabaseUrl: string }) {
  if (!LOCAL.test(o.target)) throw new Error(`refusing: account checks only run against a local app, not ${o.target}`);
  if (!LOCAL.test(o.supabaseUrl)) throw new Error(`refusing: account checks only run against a local Supabase, not ${o.supabaseUrl}`);
}

/** Tables that hold account plumbing rather than what the owner made. They needn't be in an export. */
export const PLUMBING = new Set(["access_tokens", "oauth_codes", "oauth_clients", "brain_sessions", "session_recalls", "room_presence",
  "brain_maintenance", "sleep_cycles", "username_holds", "social_attempts", "friend_sent", "migration_runs", "migration_map", "migration_todos", "migration_links"]);
/** Export keys that cover a table under another name. */
const COVERED_BY: Record<string, string> = { memory_cues: "memories", memory_provenance: "shared" };

/** Every column, table by table, that points at an account. Read from the migrations. */
export function accountColumns(root: string): Map<string, Set<string>> {
  const repo = new Repo(root);
  const out = new Map<string, Set<string>>();
  for (const f of repo.files.filter(f => /^supabase\/migrations\/.*\.sql$/.test(f)).sort()) {
    let table: string | null = null;
    for (const raw of repo.read(f).split("\n")) {
      const line = raw.replace(/--.*$/, "");
      const c = /create\s+table\s+(if\s+not\s+exists\s+)?public\.([a-z_0-9]+)/i.exec(line);
      if (c) table = c[2];
      const a = /alter\s+table\s+(only\s+)?public\.([a-z_0-9]+)\s+add\s+column\s+(if\s+not\s+exists\s+)?([a-z_0-9]+)[^;]*references\s+auth\.users/i.exec(line);
      if (a) { if (!out.has(a[2])) out.set(a[2], new Set()); out.get(a[2])!.add(a[4]); continue; }
      const col = /^\s*([a-z_0-9]+)\s+uuid\b[^,]*references\s+auth\.users/i.exec(line);
      if (col && table) { if (!out.has(table)) out.set(table, new Set()); out.get(table)!.add(col[1]); }
      if (/^\s*\);/.test(line)) table = null;
    }
  }
  return out;
}

interface Ctx { o: AccountOptions; admin: SupabaseClient; base: string; uid: string; email: string; password: string; jwt: string; token: string; tokenId: string; memoryIds: string[] }

async function api(c: Ctx, path: string, init: { method?: string; body?: unknown; jwt?: string | null } = {}) {
  const jwt = init.jwt === undefined ? c.jwt : init.jwt;
  const send = async (extra: Record<string, string>) => {
    const res = await fetch(`${c.base}/api${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { ...extra, ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}), ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    let body: any; try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
    return { status: res.status, body };
  };
  const first = await send({});
  // Export, delete and new tokens ask for a recent sign-in: sign the synthetic
  // person in once more, as the web app does after asking for the password.
  if (first.status === 403 && first.body?.code === "reauth_required" && jwt === c.jwt) {
    const anon = createClient(c.o.supabaseUrl, c.o.anonKey, { auth: { persistSession: false } });
    const s = await anon.auth.signInWithPassword({ email: c.email, password: c.password });
    if (s.data.session) return send({ "X-Reauth": s.data.session.access_token });
  }
  return first;
}

async function mcpCall(base: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name === "tools/list" ? "tools/list" : "tools/call", params: name === "tools/list" ? {} : { name, arguments: args } }),
  });
  const text = await res.text();
  let body: any; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, text: (body?.result?.content ?? []).map((x: any) => x.text).join("\n") as string };
}

export class SyntheticAccount {
  private c!: Ctx;
  private alive = false;
  readonly log: string[] = [];

  constructor(private o: AccountOptions) { assertLocal(o); }

  get email() { return this.c.email; }
  get password() { return this.c.password; }

  /** Makes the synthetic account and signs it in. */
  async setup() {
    const admin = createClient(this.o.supabaseUrl, this.o.serviceKey, { auth: { persistSession: false } });
    const email = `golive-${randomUUID()}@example.com`;
    const password = `golive-${randomBytes(12).toString("hex")}`;
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !data.user) throw new Error(`create synthetic user: ${error?.message}`);
    this.alive = true;
    const anon = createClient(this.o.supabaseUrl, this.o.anonKey, { auth: { persistSession: false } });
    const s = await anon.auth.signInWithPassword({ email, password });
    if (s.error || !s.data.session) throw new Error(`sign in synthetic user: ${s.error?.message}`);
    this.c = { o: this.o, admin, base: this.o.target.replace(/\/$/, ""), uid: data.user.id, email, password, jwt: s.data.session.access_token, token: "", tokenId: "", memoryIds: [] };
  }

  /** Makes one of each kind of record, all synthetic, once the beta notice
   *  check has run: the server refuses the rest of the API until it's accepted. */
  async fill() {
    const c = this.c;
    const step = async (what: string, p: Promise<{ status: number; body: any }>, ok = (s: number) => s < 300) => {
      const r = await p;
      this.log.push(`${what}: ${r.status}`);
      if (!ok(r.status)) throw new Error(`${what} failed: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      return r.body;
    };
    // If the notice check couldn't accept it, accept it here, so the rest can run.
    const me = await api(c, "/me");
    if (me.body?.disclaimer && !me.body.disclaimer.accepted)
      await step("accept the beta notice", api(c, "/disclaimer/accept", { body: { screen: "main", version: me.body.disclaimer.version, lang: "en" } }));
    // Onboarded, so a browser sign-in lands on the main screen and not the welcome tour.
    await step("review off, onboarded", api(c, "/settings", { method: "PATCH", body: { review_writes: false, onboarded: true } }));
    const made = [
      { summary: "Synthetic go-live memory about zephyr lanterns", cues: ["zephyr lantern golive"] },
      { summary: "Synthetic go-live note on copper kettle repairs", cues: ["copper kettle golive"] },
    ];
    for (const [n, m] of made.entries()) {
      const r = await step(`memory ${n + 1}`, api(c, "/memories", { body: { ...m, body: "Made up by the go-live check." } }));
      c.memoryIds.push(r.id);
    }
    if (c.memoryIds[0] === c.memoryIds[1]) throw new Error("the two synthetic memories were merged; give them more different text");
    await step("link", api(c, "/links", { body: { from: c.memoryIds[0], to: c.memoryIds[1], type: "related" } }));
    await step("to-do", api(c, "/todos", { body: { text: "Synthetic go-live to-do" } }));
    await step("project", api(c, "/projects", { body: { title: "Synthetic go-live project", goal: "Exercise export and delete" } }));
    const handle = "gl" + Array.from(randomBytes(10)).map(b => "bcdfhjkmnpqrswyz"[b % 16]).join("");
    await step("username", api(c, "/profile/username", { method: "PUT", body: { username: handle } }));
    const tok = await step("personal token", api(c, "/tokens", { body: { name: "golive-check", scope: "write", expires_in_days: 30 } }));
    c.token = tok.token; c.tokenId = tok.id;
    const wake = await mcpCall(c.base, c.token, "brain_wake", { actor: "golive-check" });
    this.log.push(`mcp wake: ${wake.status}`);
    const room = await mcpCall(c.base, c.token, "brain_room_open", { topic: "Synthetic go-live room", actor: "golive-check" });
    const roomId = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/.exec(room.text)?.[1];
    this.log.push(`mcp room open: ${room.status}${roomId ? "" : " (no room id in reply)"}`);
    if (roomId) {
      const post = await mcpCall(c.base, c.token, "brain_room_post", { room_id: roomId, actor: "golive-check", content: "My turn\nInput\nSynthetic turn.\nReady: no\nHandoff: none" });
      this.log.push(`mcp room post: ${post.status}`);
    }
  }

  /** Signs a browser page in through the app's own sign-in form. */
  signIn = async (page: Page) => {
    // By field type, not label, so it works in English and in Spanish. The first tab is "Sign in".
    await page.goto(this.c.base + "/", { waitUntil: "domcontentloaded" });
    await page.locator('[role="tab"]').first().click({ timeout: 5_000 }).catch(() => {});
    await page.locator('input[type="email"]').first().fill(this.c.email);
    await page.locator('input[type="password"]').first().fill(this.c.password);
    // A required box on the form (the beta notice) is the person's to tick: the synthetic person ticks it.
    for (const box of await page.locator('form input[type="checkbox"][required]').all()) await box.check();
    await page.locator('button[type="submit"]').first().click();
    // Signed in once the app's navigation shows up. If the app asks once more to
    // accept its notice before opening, accept it.
    const nav = page.locator("nav a[href^='/']").first();
    const accept = page.locator('[data-testid="beta-gate"] button').first();
    await Promise.race([nav.waitFor({ timeout: 15_000 }), accept.waitFor({ timeout: 15_000 }).then(() => accept.click())]);
    await nav.waitFor({ timeout: 15_000 });
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  };

  /** 4.7: the address of the consent screen for a newly registered synthetic app, as /oauth/authorize sends a browser there. */
  consentUrl = async (): Promise<string> => {
    const c = this.c;
    const redirect = "http://127.0.0.1:9/golive-callback";
    const reg = await fetch(`${c.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Golive Synthetic App", redirect_uris: [redirect] }) });
    const client = await reg.json().catch(() => ({})) as { client_id?: string };
    if (!client.client_id) throw new Error(`couldn't register a test OAuth app: ${reg.status}`);
    const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
    const q = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", response_type: "code", state: "golive" });
    const auth = await fetch(`${c.base}/oauth/authorize?${q}`, { redirect: "manual" });
    const loc = auth.headers.get("location");
    if (!loc) throw new Error(`/oauth/authorize didn't send the browser to a consent screen: ${auth.status}`);
    // Keep the path and query, on the address being scanned.
    const u = new URL(loc, c.base);
    return new URL(u.pathname + u.search, c.base).href;
  };

  private async disclaimerVersion(): Promise<string | undefined> {
    return (await api(this.c, "/me")).body?.disclaimer?.version;
  }

  /** 4.8: accepting the beta notice is an explicit act, and the app records who
   *  accepted which version, when, on which screen and in which language. Runs
   *  right after setup, before anything else accepts for this account. */
  async disclaimerAccept(): Promise<Result> {
    const c = this.c;
    const ev: string[] = [], problems: string[] = [];
    const me0 = await api(c, "/me");
    const d0 = me0.body?.disclaimer;
    ev.push(`new account, /api/me disclaimer: ${JSON.stringify(d0 ?? null)}`);
    if (!d0?.version) return { status: "fail", summary: "The app doesn't say which beta notice version applies or whether it was accepted.", evidence: ev, fix: "Record each accept (version, screen, language, time) and report it in /api/me." };
    if (d0.accepted) problems.push("a brand-new account already counts as having accepted, without doing anything");
    const version = String(d0.version);

    // A new account accepts the Terms and the Privacy Policy before anything else.
    const legal = me0.body?.legal;
    if (legal?.blocked) {
      const early = await api(c, "/tokens", { body: { name: "golive", scope: "read" } });
      ev.push(`make a token before accepting the Terms: ${early.status}`);
      if (early.status < 400) problems.push("a new account could make a token before accepting the Terms and the Privacy Policy");
      const took = await api(c, "/legal/accept", { body: { account: c.uid, terms: legal.terms, privacy: legal.privacy, min_age: MIN_AGE, screen: "gate", lang: "en" } });
      ev.push(`accept the Terms ${legal.terms} and the Privacy Policy ${legal.privacy}: ${took.status}`);
      if (took.status !== 201) problems.push("accepting the Terms and the Privacy Policy wasn't recorded");
    }

    // Connecting an app needs the accept on its consent screen.
    const redirect = "http://127.0.0.1:9/golive-callback";
    const reg = await fetch(`${c.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Golive Synthetic App", redirect_uris: [redirect] }) });
    const client = await reg.json().catch(() => ({})) as { client_id?: string };
    if (!client.client_id) return { status: "fail", summary: "Couldn't register a test OAuth app.", evidence: [...ev, `register: ${reg.status}`] };
    const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
    const params = { client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", response_type: "code", state: "golive" };
    const bare = await api(c, "/oauth/decision", { body: { ...params, approve: true, access: "read" } });
    ev.push(`approve an app without accepting: ${bare.status}`);
    if (bare.status < 400 || /[?&]code=/.test(bare.body?.redirect_to ?? "")) problems.push("an app was approved without the beta notice being accepted");
    const stale = await api(c, "/oauth/decision", { body: { ...params, approve: true, access: "read", accept: "0000-00-00", lang: "en" } });
    ev.push(`approve accepting an old version: ${stale.status}`);
    if (stale.status < 400) problems.push("an accept of another version was taken as an accept of this one");
    const ok = await api(c, "/oauth/decision", { body: { ...params, approve: true, access: "read", accept: version, lang: "es" } });
    ev.push(`approve accepting version ${version} in Spanish: ${ok.status}, ${/[?&]code=/.test(ok.body?.redirect_to ?? "") ? "code issued" : "no code"}`);
    if (!/[?&]code=/.test(ok.body?.redirect_to ?? "")) problems.push("accepting on the consent screen didn't let the approval through");

    // The web app's own accept.
    const wrong = await api(c, "/disclaimer/accept", { body: { screen: "main", version: "0000-00-00", lang: "en" } });
    const noScreen = await api(c, "/disclaimer/accept", { body: { screen: "anywhere", version, lang: "en" } });
    ev.push(`accept an old version: ${wrong.status}; accept on an unknown screen: ${noScreen.status}`);
    if (wrong.status < 400) problems.push("an accept of another version was recorded");
    if (noScreen.status < 400) problems.push("an accept with no valid screen was recorded");
    const mid = (await api(c, "/me")).body?.disclaimer;
    if (mid?.accepted) problems.push("accepting for one app counted as accepting for the web app");
    const acc = await api(c, "/disclaimer/accept", { body: { screen: "main", version, lang: "en" } });
    ev.push(`accept on the main screen in English: ${acc.status}`);
    if (acc.status >= 300) problems.push("the main screen's accept wasn't recorded");
    const me1 = (await api(c, "/me")).body?.disclaimer;
    ev.push(`then /api/me disclaimer: ${JSON.stringify(me1 ?? null)}`);
    if (!me1?.accepted || !me1?.accepted_at) problems.push("after accepting, the app doesn't show it as accepted with a time");

    // The record itself, as the owner gets it in an export.
    const rows: any[] = (await this.export())?.disclaimer_acceptances ?? [];
    ev.push(`export holds ${rows.length} accept records: ${rows.map(r => `${r.screen}/${r.lang}/${r.version}${r.client_id ? " for an app" : ""}`).join(", ") || "none"}`);
    const has = (screen: string, lang: string) => rows.some(r => r.screen === screen && r.lang === lang && r.version === version && r.accepted_at && (screen !== "mcp_consent" || r.client_id === client.client_id));
    if (!has("main", "en")) problems.push("the export has no record of the main-screen accept with its version, language and time");
    if (!has("mcp_consent", "es")) problems.push("the export has no record of the consent-screen accept with its app, version, language and time");
    if (rows.length !== 2) problems.push(`expected 2 accept records (one per explicit accept), found ${rows.length}`);
    return problems.length
      ? { status: "fail", summary: "Accepting the beta notice isn't an explicit, recorded act everywhere.", evidence: [...problems, ...ev], fix: "Ask for an explicit accept on each screen, refuse an app approval without it, and record version, screen, language and time for each." }
      : { status: "pass", summary: "Accepting the beta notice is an explicit act on each screen, an app can't be approved without it, and each accept is recorded with its version, screen, language and time.", evidence: ev };
  }

  /** 4.2: consent names the app and its access, Deny works, nothing approves by itself. */
  async oauthConsent(): Promise<Result> {
    const c = this.c;
    const ev: string[] = [];
    const problems: string[] = [];
    const redirect = "http://127.0.0.1:9/golive-callback";
    const reg = await fetch(`${c.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Golive Synthetic App", redirect_uris: [redirect] }) });
    const client = await reg.json().catch(() => ({})) as { client_id?: string };
    ev.push(`register: ${reg.status}`);
    if (!client.client_id) return { status: "fail", summary: "Couldn't register a test OAuth app.", evidence: ev };
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const params = { client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", response_type: "code", state: "golive" };
    const q = new URLSearchParams(params).toString();

    const auth = await fetch(`${c.base}/oauth/authorize?${q}`, { redirect: "manual" });
    const loc = auth.headers.get("location") ?? "";
    ev.push(`GET /oauth/authorize → ${auth.status}${loc ? ` → ${loc.replace(/code_challenge=[^&]+/, "code_challenge=…")}` : ""}`);
    if (/[?&]code=/.test(loc) || loc.startsWith(redirect)) problems.push("authorize went back to the app without the owner deciding");

    const info = await api(c, `/oauth/client?${q}`);
    ev.push(`consent info: ${info.status} ${JSON.stringify(info.body)}`);
    if (info.body?.client_name !== "Golive Synthetic App") problems.push("the consent screen isn't given the app's name");
    if (info.body?.redirect_host !== "127.0.0.1:9") problems.push("the consent screen isn't given where the app sends you back");

    const deny = await api(c, "/oauth/decision", { body: { ...params, approve: false } });
    ev.push(`deny: ${deny.status} → ${String(deny.body?.redirect_to ?? "").replace(/state=[^&]+/, "state=…")}`);
    if (!/error=access_denied/.test(deny.body?.redirect_to ?? "") || /[?&]code=/.test(deny.body?.redirect_to ?? "")) problems.push("Deny didn't send access_denied back");

    // The approval carries the beta notice accept the consent screen asks for (4.8 checks that part).
    const ok = await api(c, "/oauth/decision", { body: { ...params, approve: true, access: "read", accept: await this.disclaimerVersion(), lang: "en" } });
    const code = /[?&]code=([^&]+)/.exec(ok.body?.redirect_to ?? "")?.[1];
    ev.push(`approve read-only: ${ok.status}, ${code ? "code issued" : "no code"}`);
    if (code) {
      const tok = await fetch(`${c.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: decodeURIComponent(code), code_verifier: verifier, client_id: client.client_id, redirect_uri: redirect }).toString() });
      const t = await tok.json().catch(() => ({})) as { access_token?: string };
      ev.push(`token exchange: ${tok.status}`);
      if (t.access_token) {
        const tools = await mcpCall(c.base, t.access_token, "tools/list");
        const names: string[] = (tools.body?.result?.tools ?? []).map((x: any) => x.name);
        ev.push(`read-only connection sees ${names.length} tools`);
        const writes = names.filter(n => /write|forget|archive|room_open|room_post|todo_add|project_open|link_add/.test(n));
        if (writes.length) problems.push(`a read-only approval still offers write tools: ${writes.join(", ")}`);
      } else problems.push("the approved code didn't turn into a token");
    } else problems.push("approving didn't issue a code");
    return problems.length
      ? { status: "fail", summary: "MCP OAuth consent has gaps.", evidence: [...problems, ...ev] }
      : { status: "pass", summary: "Consent names the app and where it returns, Deny sends access_denied, approval is never automatic, and read-only means read-only.", evidence: ev };
  }

  private async export() { return (await api(this.c, "/export")).body as Record<string, any>; }

  /** 11.4: pausing and disconnecting keep data; delete needs the typed phrase. */
  async cancelIsNotDelete(): Promise<Result> {
    const c = this.c;
    const ev: string[] = [], problems: string[] = [];
    const before = await this.export();
    const count = (e: Record<string, any>) => (e?.memories?.length ?? 0) + (e?.todos?.length ?? 0) + (e?.projects?.length ?? 0);
    const n0 = count(before);
    ev.push(`before: ${before?.memories?.length} memories, ${before?.todos?.length} to-dos, ${before?.projects?.length} projects`);

    const control = await mcpCall(c.base, c.token, "brain_sweep", { message: "zephyr lantern golive" });
    const controlWoke = /Synthetic go-live memory/.test(control.text);
    ev.push(`before pausing, an app sweeps: ${control.status}, ${controlWoke ? "the memory woke" : "nothing woke"}`);
    await api(c, "/settings", { method: "PATCH", body: { paused: true } });
    const sweep = await mcpCall(c.base, c.token, "brain_sweep", { message: "zephyr lantern golive" });
    ev.push(`paused, then an app sweeps: ${sweep.status} "${sweep.text.slice(0, 80)}"`);
    if (/Synthetic go-live memory/.test(sweep.text)) problems.push("a paused brain still answered an app with a memory");
    if (count(await this.export()) !== n0) problems.push("pausing changed what is stored");
    await api(c, "/settings", { method: "PATCH", body: { paused: false } });

    const noPhrase = await api(c, "/account", { method: "DELETE", body: {} });
    ev.push(`delete without the phrase: ${noPhrase.status}`);
    if (noPhrase.status < 400) problems.push("the account was deleted without the typed confirmation");
    const still = await c.admin.auth.admin.getUserById(c.uid);
    if (!still.data?.user) { problems.push("the account is gone after a delete without confirmation"); this.alive = false; }

    const second = await api(c, "/tokens", { body: { name: "golive-disconnect", scope: "read", expires_in_days: 30 } });
    const del = await api(c, `/tokens/${second.body?.id}`, { method: "DELETE" });
    const after = await mcpCall(c.base, second.body?.token ?? "", "brain_status");
    ev.push(`disconnect an app: ${del.status}; its token then gets ${after.status}`);
    if (after.status !== 401) problems.push("a disconnected app could still call the brain");
    const n1 = count(await this.export());
    if (n1 !== n0) problems.push(`disconnecting changed what is stored (${n0} → ${n1})`);
    if (!problems.length && !controlWoke) return { status: "warn", summary: "Pausing and disconnecting keep everything, but the sweep before pausing woke nothing, so the paused-sweep check proves little.", evidence: ev };
    return problems.length
      ? { status: "fail", summary: "Cancelling or pausing does more or less than it should.", evidence: [...problems, ...ev] }
      : { status: "pass", summary: "Pausing and disconnecting keep everything; delete refuses without the typed phrase.", evidence: ev };
  }

  /** 11.2: everything the owner made is in the export. */
  async exportComplete(): Promise<Result> {
    const c = this.c;
    const exp = await this.export();
    const cols = accountColumns(this.o.repo);
    const ev: string[] = [`export keys: ${Object.keys(exp ?? {}).join(", ")}`];
    const missing: string[] = [], plumbing: string[] = [];
    for (const [table, columns] of cols) {
      const owner = columns.has("owner_id") ? "owner_id" : [...columns][0];
      const { count, error } = await c.admin.from(table).select("*", { count: "exact", head: true }).eq(owner, c.uid);
      if (error) { ev.push(`${table}: couldn't count (${error.message})`); continue; }
      if (!count) continue;
      if (PLUMBING.has(table)) { plumbing.push(`${table}: ${count} rows (account plumbing, not expected in export)`); continue; }
      const key = COVERED_BY[table] ?? table;
      const inExport = Array.isArray(exp?.[key]) ? exp[key].length : exp?.[key] ? 1 : 0;
      const nested = table === "memory_cues" && (exp?.memories ?? []).some((m: any) => Array.isArray(m.memory_cues) && m.memory_cues.length);
      if (!inExport && !nested) missing.push(`${table}: ${count} rows by ${owner}, not in the export`);
      else ev.push(`${table}: ${count} rows, in export as "${key}"`);
    }
    return missing.length
      ? { status: "fail", summary: `${missing.length} kinds of the owner's data are missing from the export.`, evidence: [...missing, ...ev, ...plumbing], fix: "Add them to the export (a separate PR), or say in the privacy notice why they're left out." }
      : { status: "pass", summary: "Every kind of record the synthetic account made is in its export.", evidence: [...ev, ...plumbing] };
  }

  /** 11.3: delete the account, then look for anything left. Always runs last. */
  async deleteLeavesNothing(): Promise<Result> {
    const c = this.c;
    const ev: string[] = [];
    const del = await api(c, "/account", { method: "DELETE", body: { confirm: "delete my brain" } });
    ev.push(`DELETE /api/account with the phrase: ${del.status}`);
    if (del.status >= 300) return { status: "fail", summary: "Deleting the account failed.", evidence: ev };
    this.alive = false;
    const left: string[] = [];
    for (const [table, columns] of accountColumns(this.o.repo)) {
      for (const col of columns) {
        const { count, error } = await c.admin.from(table).select("*", { count: "exact", head: true }).eq(col, c.uid);
        if (error) ev.push(`${table}.${col}: couldn't count (${error.message})`);
        else if (count) left.push(`${table}.${col}: ${count} rows still point at the deleted account`);
      }
    }
    const user = await c.admin.auth.admin.getUserById(c.uid);
    if (user.data?.user) left.push("the sign-in account still exists");
    const mcp = await mcpCall(c.base, c.token, "brain_status");
    ev.push(`its MCP token afterwards: ${mcp.status}`);
    if (mcp.status !== 401) left.push("its MCP token still works");
    const me = await api(c, "/me");
    ev.push(`its web session afterwards: ${me.status}`);
    if (me.status !== 401) left.push("its web session still works");
    return left.length
      ? { status: "fail", summary: "Something survives account deletion.", evidence: [...left, ...ev] }
      : { status: "pass", summary: `Nothing of the synthetic account is left in ${accountColumns(this.o.repo).size} account tables, and its tokens and session stop working.`, evidence: ev };
  }

  /** Removes the synthetic account if a check stopped before deleting it. */
  async cleanup() {
    if (this.alive && this.c) await this.c.admin.auth.admin.deleteUser(this.c.uid).catch(() => {});
    this.alive = false;
  }
}
