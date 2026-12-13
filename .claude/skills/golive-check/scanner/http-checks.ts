// [SCAN] checks over plain HTTP: the headers and bodies of every kind of response.
// Only the target is contacted.
import { isLoopbackOrigin } from "./net.js";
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

/** One year, the least HSTS max-age the preload list and OWASP accept. */
export const HSTS_MIN = 31536000;
const GOOD_REFERRER = /^(no-referrer|same-origin|strict-origin|strict-origin-when-cross-origin)$/i;
const GOOD_COOP = /^(same-origin|same-origin-allow-popups)\b/i;

/** Splits a CSP into directive name -> sources. */
export function parseCsp(csp: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const d of csp.split(";")) {
    const [name, ...vals] = d.trim().split(/\s+/);
    if (name && !m.has(name.toLowerCase())) m.set(name.toLowerCase(), vals);
  }
  return m;
}

/** What is weak in a CSP: "fail" problems let script or framing through; "warn" problems are weaker hardening. */
export function cspQuality(csp: string): { fail: string[]; warn: string[] } {
  const d = parseCsp(csp);
  const fail: string[] = [], warn: string[] = [];
  const script = d.get("script-src") ?? d.get("default-src");
  if (!script) fail.push("no script-src and no default-src, so any script may load");
  else {
    const from = d.has("script-src") ? "script-src" : "default-src";
    const nonceOrHash = script.some(v => /^'(nonce-|sha(256|384|512)-)/.test(v));
    if (script.includes("'unsafe-eval'")) fail.push(`${from} allows 'unsafe-eval'`);
    if (script.includes("'unsafe-inline'") && !nonceOrHash) fail.push(`${from} allows 'unsafe-inline' scripts`);
    for (const v of script) if (/^\*/.test(v) || /^(https?|data|blob):$/i.test(v)) fail.push(`${from} allows any source: ${v}`);
  }
  for (const [name, vals] of d) if (vals.includes("*")) fail.push(`${name} allows any origin: *`);
  const style = d.get("style-src") ?? d.get("default-src");
  if (style?.includes("'unsafe-inline'") && !style.some(v => /^'(nonce-|sha(256|384|512)-)/.test(v))) warn.push(`${d.has("style-src") ? "style-src" : "default-src"} allows 'unsafe-inline' styles`);
  const object = d.get("object-src") ?? d.get("default-src");
  if (!object?.includes("'none'")) warn.push("object-src isn't 'none'");
  if (!d.has("base-uri")) warn.push("no base-uri");
  if (!d.has("form-action")) warn.push("no form-action");
  return { fail, warn };
}

export function headerCheck(seen: Seen[], https: boolean): Result {
  const missing: string[] = [], ok: string[] = [];
  const csps = new Map<string, string[]>();
  for (const s of seen) {
    if (s.error) { missing.push(`${s.probe.name} ${s.probe.path}: no response (${s.error})`); continue; }
    const h = s.headers;
    const label = `${s.probe.name} ${s.probe.method ?? "GET"} ${s.probe.path} → ${s.status}`;
    const lack: string[] = [];
    if (!h["content-security-policy"]) lack.push("content-security-policy");
    else csps.set(h["content-security-policy"], [...(csps.get(h["content-security-policy"]) ?? []), s.probe.path]);
    if ((h["x-content-type-options"] ?? "").toLowerCase() !== "nosniff") lack.push("x-content-type-options: nosniff");
    if (!GOOD_REFERRER.test((h["referrer-policy"] ?? "").split(",").pop()!.trim())) lack.push(`referrer-policy that doesn't leak full addresses${h["referrer-policy"] ? ` (has ${h["referrer-policy"]})` : ""}`);
    const framed = /frame-ancestors\s+('none'|'self')/.test(h["content-security-policy"] ?? "") || /^(deny|sameorigin)$/i.test(h["x-frame-options"] ?? "");
    if (!framed) lack.push("frame-ancestors or x-frame-options");
    if (!h["permissions-policy"]) lack.push("permissions-policy");
    if (/text\/html/i.test(h["content-type"] ?? "") && !GOOD_COOP.test(h["cross-origin-opener-policy"] ?? "")) lack.push("cross-origin-opener-policy: same-origin (HTML pages)");
    if (https) {
      const age = Number(/max-age=(\d+)/i.exec(h["strict-transport-security"] ?? "")?.[1] ?? 0);
      if (age < HSTS_MIN) lack.push(`strict-transport-security max-age of at least ${HSTS_MIN} (one year)${age ? `; has ${age}` : ""}`);
    }
    if (lack.length) missing.push(`${label}: missing ${lack.join(", ")}`);
    else ok.push(label);
  }
  const cspFail: string[] = [], cspWarn: string[] = [];
  for (const [csp, paths] of csps) {
    const q = cspQuality(csp);
    const on = `CSP on ${paths.length} response kind${paths.length === 1 ? "" : "s"} (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", …" : ""})`;
    cspFail.push(...q.fail.map(x => `${on}: ${x}`));
    cspWarn.push(...q.warn.map(x => `${on}: ${x}`));
  }
  const notes = [https ? `HSTS required: at least ${HSTS_MIN} seconds` : "plain-http target: HSTS is checked only when the scan targets the https address", ...[...csps.keys()].map(c => `CSP seen: ${c}`)];
  if (missing.length || cspFail.length) return {
    status: "fail", summary: `${missing.length} of ${seen.length} response kinds lack a required security header${cspFail.length ? `, and the CSP has ${cspFail.length} weak spots` : ""}.`,
    evidence: [...missing, ...cspFail, ...cspWarn.map(w => `weaker: ${w}`), ...ok.map(o => `ok: ${o}`), ...notes],
    fix: "Set every header in one middleware that runs before every route, error handlers and 404s included: Permissions-Policy (e.g. camera=(), microphone=(), geolocation=()), Cross-Origin-Opener-Policy: same-origin, HSTS max-age=31536000 on https, and a CSP without unsafe or wildcard script sources.",
  };
  if (cspWarn.length) return { status: "warn", summary: `All ${seen.length} response kinds have the required headers; the CSP could be tighter.`, evidence: [...cspWarn, ...ok.map(o => `ok: ${o}`), ...notes], fix: "Tighten the CSP as listed (for example, move inline styles to the stylesheet so style-src can drop 'unsafe-inline')." };
  return { status: "pass", summary: `All ${seen.length} response kinds carry the security headers, and the CSP has no weak spots.`, evidence: [...ok, ...notes] };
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

const loopback = isLoopbackOrigin;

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
