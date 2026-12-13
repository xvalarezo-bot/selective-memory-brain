// [SCAN] checks over plain HTTP: the headers and bodies of every kind of response.
// Only the target is contacted.
import type { Result } from "./types.js";

export interface Probe { name: string; path: string; method?: string; body?: string; headers?: Record<string, string> }
export interface Seen { probe: Probe; status: number; headers: Record<string, string>; body: string; error?: string }

/** One of each kind of response the app gives. Paths that don't exist still show the headers of their error page. */
export const PROBES: Probe[] = [
  { name: "home page", path: "/" },
  { name: "app page (client-side route)", path: "/privacy" },
  { name: "unknown page", path: "/golive-check-no-such-page" },
  { name: "health check", path: "/health" },
  { name: "browser config", path: "/config.js" },
  { name: "API, signed out (401)", path: "/api/me" },
  { name: "API, unknown route", path: "/api/golive-check-no-such-route" },
  { name: "API, bad JSON (error handler)", path: "/api/me", method: "POST", body: "{not json", headers: { "Content-Type": "application/json" } },
  { name: "MCP, wrong method (405)", path: "/mcp" },
  { name: "MCP, no token (401)", path: "/mcp", method: "POST", body: "{}", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } },
  { name: "OAuth metadata", path: "/.well-known/oauth-authorization-server" },
  { name: "OAuth authorize, bad request", path: "/oauth/authorize" },
  { name: "OAuth token, bad request", path: "/oauth/token", method: "POST", body: "grant_type=nope", headers: { "Content-Type": "application/x-www-form-urlencoded" } },
  { name: "security.txt", path: "/.well-known/security.txt" },
];

export async function fetchAll(target: string, extra: Probe[] = []): Promise<Seen[]> {
  const base = target.replace(/\/$/, "");
  const out: Seen[] = [];
  const home = await one(base, PROBES[0]);
  // A static file the home page loads, so asset responses are checked too.
  const asset = /(?:src|href)="(\/[^"?#]+\.(?:js|css))"/.exec(home.body)?.[1];
  const probes = [...PROBES.slice(1), ...(asset ? [{ name: "static file", path: asset }] : []), ...extra];
  out.push(home);
  for (const p of probes) out.push(await one(base, p));
  return out;
}

async function one(base: string, probe: Probe): Promise<Seen> {
  try {
    const res = await fetch(base + probe.path, {
      method: probe.method ?? "GET", body: probe.body, headers: { "User-Agent": "golive-check", ...probe.headers },
      redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const body = (await res.text()).slice(0, 200_000);
    return { probe, status: res.status, headers, body };
  } catch (e) {
    return { probe, status: 0, headers: {}, body: "", error: (e as Error).message };
  }
}

const REQUIRED = ["content-security-policy", "x-content-type-options", "referrer-policy"];
const RECOMMENDED = ["permissions-policy"];

export function headerCheck(seen: Seen[], https: boolean): Result {
  const missing: string[] = [], soft: string[] = [], ok: string[] = [];
  for (const s of seen) {
    if (s.error) { missing.push(`${s.probe.name} ${s.probe.path}: no response (${s.error})`); continue; }
    const h = s.headers;
    const lack = REQUIRED.filter(k => !h[k]);
    if (h["x-content-type-options"] && h["x-content-type-options"].toLowerCase() !== "nosniff") lack.push("x-content-type-options=nosniff");
    const framed = /frame-ancestors\s+('none'|'self')/.test(h["content-security-policy"] ?? "") || /^(deny|sameorigin)$/i.test(h["x-frame-options"] ?? "");
    if (!framed) lack.push("frame-ancestors or x-frame-options");
    if (https && !/max-age=\d{7,}/.test(h["strict-transport-security"] ?? "")) lack.push("strict-transport-security (max-age of at least ~4 months)");
    const label = `${s.probe.name} ${s.probe.method ?? "GET"} ${s.probe.path} → ${s.status}`;
    if (lack.length) missing.push(`${label}: missing ${lack.join(", ")}`);
    else ok.push(label);
    const rec = RECOMMENDED.filter(k => !h[k]);
    if (rec.length) soft.push(`${label}: no ${rec.join(", ")}`);
  }
  if (missing.length) return { status: "fail", summary: `${missing.length} of ${seen.length} response kinds lack a required security header.`, evidence: [...missing, ...ok.map(o => `ok: ${o}`)], fix: "Set the headers in one middleware that runs before every route, error handlers and 404s included." };
  if (soft.length) return { status: "warn", summary: `All ${seen.length} response kinds have the required headers; none sends Permissions-Policy.`, evidence: [...ok.map(o => `ok: ${o}`), `recommended: Permissions-Policy (e.g. camera=(), microphone=(), geolocation=(), interest-cohort=())`], fix: "Add `Permissions-Policy: camera=(), microphone=(), geolocation=()` in the same middleware (a separate fix PR)." };
  return { status: "pass", summary: `All ${seen.length} response kinds carry the security headers.`, evidence: ok };
}

export function securityTxtCheck(seen: Seen[], now = new Date()): Result {
  const s = seen.find(x => x.probe.path === "/.well-known/security.txt");
  if (!s || s.error) return { status: "fail", summary: "Couldn't fetch /.well-known/security.txt.", evidence: [s?.error ?? "not fetched"] };
  const isText = /text\/plain/i.test(s.headers["content-type"] ?? "");
  if (s.status !== 200 || !isText) return { status: "fail", summary: "There is no /.well-known/security.txt.", evidence: [`GET /.well-known/security.txt → ${s.status} ${s.headers["content-type"] ?? ""}`.trim()], fix: "Serve a plain-text security.txt with Contact and Expires (RFC 9116). A draft is in drafts/security.txt; the contact address is the owner's choice." };
  const contact = /^contact:\s*(\S+)/im.exec(s.body)?.[1];
  const expires = /^expires:\s*(\S+)/im.exec(s.body)?.[1];
  const problems: string[] = [];
  if (!contact) problems.push("no Contact line");
  if (!expires) problems.push("no Expires line");
  else {
    const t = Date.parse(expires);
    if (Number.isNaN(t)) problems.push(`Expires isn't a date: ${expires}`);
    else if (t < now.getTime()) problems.push(`Expires has passed: ${expires}`);
    else if (t - now.getTime() > 366 * 86400_000) problems.push(`Expires is more than a year away (RFC 9116 advises less): ${expires}`);
  }
  return problems.length
    ? { status: "fail", summary: "security.txt is there but incomplete.", evidence: problems }
    : { status: "pass", summary: "security.txt has a contact and a current expiry.", evidence: [`Contact: ${contact}`, `Expires: ${expires}`] };
}

/** Pulls JWTs and Supabase keys out of a text and names what each is. */
export function keysIn(text: string): { kind: string; secret: boolean }[] {
  const out: { kind: string; secret: boolean }[] = [];
  for (const m of text.matchAll(/\beyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}\b/g)) {
    let role = "unknown";
    try { role = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")).role ?? "unknown"; } catch { /* not a JWT */ }
    out.push({ kind: `JWT with role ${role}`, secret: role === "service_role" || role === "supabase_admin" });
  }
  for (const m of text.matchAll(/\bsb_(publishable|secret)_[A-Za-z0-9_-]{10,}/g)) out.push({ kind: `sb_${m[1]} key`, secret: m[1] === "secret" });
  return out;
}

export function configCheck(seen: Seen[]): Result {
  const s = seen.find(x => x.probe.path === "/config.js");
  const home = seen.find(x => x.probe.path === "/");
  const bodies = [s, home].filter((x): x is Seen => !!x && !x.error && x.status === 200);
  if (!bodies.length) return { status: "not_run", summary: "No browser config or home page to read.", evidence: [] };
  const found = bodies.flatMap(b => keysIn(b.body).map(k => ({ ...k, where: b.probe.path })));
  const bad = found.filter(k => k.secret);
  return bad.length
    ? { status: "fail", summary: "A secret key is sent to the browser.", evidence: bad.map(k => `${k.where}: ${k.kind}`), fix: "Revoke that key now, then send only the public (anon or publishable) key to the browser." }
    : { status: "pass", summary: found.length ? "The browser gets public keys only." : "The browser gets no keys.", evidence: found.map(k => `${k.where}: ${k.kind}`) };
}

export function leakCheck(seen: Seen[]): Result {
  const problems: string[] = [];
  for (const s of seen) {
    if (s.error) continue;
    const label = `${s.probe.name} ${s.probe.path}`;
    if (s.headers["x-powered-by"]) problems.push(`${label}: X-Powered-By: ${s.headers["x-powered-by"]}`);
    if (/\d+\.\d+/.test(s.headers["server"] ?? "")) problems.push(`${label}: Server: ${s.headers["server"]}`);
    if (s.status >= 400 && /\n\s+at [^\n]+\.(js|ts|mjs):\d+/.test(s.body)) problems.push(`${label}: the error body holds a stack trace`);
    if (s.status >= 400 && /(ECONNREFUSED|SQLSTATE|syntax error at or near|relation ".*" does not exist|duplicate key value)/.test(s.body)) problems.push(`${label}: the error body names an internal error`);
  }
  return problems.length
    ? { status: "fail", summary: "Some responses reveal how the server is built.", evidence: problems, fix: "Remove X-Powered-By and version numbers, and answer errors with a short message only." }
    : { status: "pass", summary: `None of ${seen.length} responses reveals the server stack or an error trace.`, evidence: seen.filter(s => !s.error).map(s => `checked: ${s.probe.name} ${s.probe.method ?? "GET"} ${s.probe.path} → ${s.status}`) };
}

const KEYWORDS = /^('self'|'none'|'unsafe-inline'|'unsafe-eval'|'strict-dynamic'|'wasm-unsafe-eval'|'nonce-.*'|'sha(256|384|512)-.*'|data:|blob:|https:|wss:|mediastream:|filesystem:)$/;
const GENERIC = new Set(["www", "com", "co", "io", "net", "org", "app", "dev", "cdn", "api", "static", "assets", "eu", "us"]);

/** Outside origins a CSP allows. */
export function cspOrigins(csp: string): string[] {
  const out = new Set<string>();
  for (const dir of csp.split(";")) {
    const [, ...vals] = dir.trim().split(/\s+/);
    for (const v of vals) if (v && !KEYWORDS.test(v)) out.add(v);
  }
  return [...out];
}

const loopback = (o: string) => /^(https?:\/\/)?(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?/.test(o);

/** Is an origin's company named in the notice? Matches a distinctive label of its host name. */
export function namedIn(origin: string, notice: string): boolean {
  const host = origin.replace(/^[a-z]+:\/\//, "").replace(/[:/].*$/, "").replace(/^\*\./, "");
  const labels = host.split(".").filter(l => l && !GENERIC.has(l) && !/^[a-z0-9]{16,}$/.test(l));
  return labels.some(l => new RegExp(`\\b${l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(notice)) || notice.includes(host);
}

export function cspNoticeCheck(seen: Seen[], notice: string | null): Result {
  const home = seen.find(x => x.probe.path === "/");
  const csp = home?.headers["content-security-policy"];
  if (!csp) return { status: "fail", summary: "The home page sends no Content-Security-Policy, so there's no list of allowed origins.", evidence: [`GET / → ${home?.status ?? "no response"}: no content-security-policy header`], fix: "Send a CSP (item 10.1)." };
  if (notice === null) return { status: "fail", summary: "No privacy notice to compare the CSP with.", evidence: [`CSP: ${csp}`] };
  const origins = cspOrigins(csp);
  const local = origins.filter(loopback);
  const outside = origins.filter(o => !loopback(o));
  const unnamed = outside.filter(o => !namedIn(o, notice));
  const ev = [`CSP: ${csp}`, ...local.map(o => `${o}: local stack, skipped (the deployed host is checked when the scan targets it)`)];
  return unnamed.length
    ? { status: "fail", summary: `${unnamed.length} origins in the CSP aren't named in the privacy notice.`, evidence: [...ev, ...unnamed.map(o => `not named: ${o}`)], fix: "Name each outside service, what it receives and why, in the privacy notice." }
    : { status: outside.length ? "pass" : "info", summary: outside.length ? `Every outside origin in the CSP (${outside.length}) is named in the privacy notice.` : "The CSP allows no outside origins here.", evidence: ev };
}
