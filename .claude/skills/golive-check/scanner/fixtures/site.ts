// A tiny fixture site for the scanner's own tests. "bad" plants a violation for
// every SCAN item it can; "good" should pass them all. Everything is made up and
// served on 127.0.0.1. The outside addresses in "bad" are never reached: the
// browser checks record and block every outside request.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import type { Draft, Lang, Screen } from "../disclaimer.js";

// The good fixture shows the drafted beta disclaimer word for word, so the
// fixture tests move with the drafts.
const DRAFT = JSON.parse(readFileSync(new URL("../../drafts/beta-disclaimer.json", import.meta.url), "utf8")) as Draft;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function disclaimerHtml(screen: Screen, lang: Lang): string {
  const d = DRAFT.screens[screen]![lang]!;
  const c = COPY[lang];
  return `<p>${esc(d.text)}</p><p><a href="${esc(d.links.privacy)}">${c.privacy}</a> · <a href="${esc(d.links.terms)}">${c.terms}</a></p>`;
}

export type Profile = "bad" | "good";

/** A JWT-shaped string with the given role. Not a key for anything: the signature is filler. */
export function fakeJwt(role: string, iss = "golive-fixture"): string {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "HS256", typ: "JWT" })}.${b({ iss, role, exp: 1999999999 })}.${"fixture-signature-".repeat(2)}`;
}

const GOOD_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://fixtureproject.supabase.co; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const COPY = {
  en: {
    title: "Fixture Memory: sign in",
    h1: "Sign in to Fixture Memory",
    appTitle: "Fixture Memory: your memories", appH1: "Your memories", settings: "Settings", empty: "No memories yet.",
    consentTitle: "Fixture Memory: connect an app", consentH1: "Connect Golive Synthetic App?", allow: "Allow", deny: "Deny",
    privacy: "Privacy policy", terms: "Terms of service",
    contact: "Run by Fixture Example Ltd. Contact: hello@example.com",
    email: "Email", button: "Send sign-in link",
  },
  es: {
    title: "Fixture Memory: inicia sesión",
    h1: "Inicia sesión en Fixture Memory",
    appTitle: "Fixture Memory: tus recuerdos", appH1: "Tus recuerdos", settings: "Ajustes", empty: "Aún no hay recuerdos.",
    consentTitle: "Fixture Memory: conectar una app", consentH1: "¿Conectar Golive Synthetic App?", allow: "Permitir", deny: "Denegar",
    privacy: "Política de privacidad", terms: "Términos del servicio",
    contact: "Lo gestiona Fixture Example Ltd. Contacto: hello@example.com",
    email: "Correo", button: "Enviar enlace de acceso",
  },
};

const LOREM = "This page is part of a test fixture. It explains what data the fixture keeps, why it keeps it and for how long. ".repeat(5);

function goodPage(lang: "en" | "es"): string {
  const c = COPY[lang];
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${c.title}</title><link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head>
<body><main>
<h1>${c.h1}</h1>
${disclaimerHtml("signin", lang)}
<form><label for="email">${c.email}</label> <input id="email" type="email" autocomplete="email"> <button type="submit">${c.button}</button></form>
<p>${c.contact}</p>
</main></body></html>`;
}

function shell(lang: Lang, title: string, body: string): string {
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head>
<body>${body}</body></html>`;
}

/** The main screen after sign-in: the fixture "signs in" by opening it. */
function goodApp(lang: Lang, sub = ""): string {
  const c = COPY[lang];
  return shell(lang, c.appTitle, `<header>${disclaimerHtml("main", lang)}<nav><a href="/app">${c.appH1}</a> · <a href="/app/settings">${c.settings}</a></nav></header>
<main><h1>${sub === "settings" ? c.settings : c.appH1}</h1><p>${c.empty}</p></main>`);
}

function goodConsent(lang: Lang): string {
  const c = COPY[lang];
  return shell(lang, c.consentTitle, `<main><h1>${c.consentH1}</h1>${disclaimerHtml("mcp_consent", lang)}<form><button type="button">${c.allow}</button> <button type="button">${c.deny}</button></form></main>`);
}

function legalPage(kind: "privacy" | "terms"): string {
  const h = kind === "privacy" ? "Privacy policy" : "Terms of service";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${h}</title></head>
<body><main><h1>${h}</h1><p>${LOREM}</p><p>We use Supabase to store accounts. We don't use your memories to train AI models. Contact: hello@example.com</p></main></body></html>`;
}

// The bad page: trackers and a font CDN before consent, a banner with no Reject,
// no lang, no beta disclaimer, no legal links, an image with no alt text, and
// the same English text whatever the browser language.
const BAD_PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">
<script async src="https://www.googletagmanager.com/gtag/js?id=G-FIXTURE"></script>
<script src="/bad.js"></script>
</head><body>
<img src="/logo.png">
<div>Welcome to Fixture Memory</div>
<input type="text" placeholder="Email">
<div id="banner"><span>We use cookies.</span> <button style="font-size:20px;padding:12px 32px">Accept all</button></div>
</body></html>`;

// Signed in, the bad fixture says only "Beta" with no links, and its consent
// screen has no disclaimer at all.
const BAD_APP = `<!doctype html><html><head><meta charset="utf-8"><title>App</title></head>
<body><div>Beta</div><div><a href="/app">Memories</a></div><div>No memories yet.</div></body></html>`;
const BAD_CONSENT = `<!doctype html><html><head><meta charset="utf-8"><title>Connect</title></head>
<body><div>Connect Golive Synthetic App?</div><button>Allow</button></body></html>`;

const BAD_JS = `document.cookie = "_ga=GA1.1.fixture; path=/";
localStorage.setItem("_hjSession_fixture", "1");`;

function pickLang(req: IncomingMessage): Lang {
  return /^es\b/i.test(String(req.headers["accept-language"] ?? "")) ? "es" : "en";
}

export async function startFixtureSite(profile: Profile): Promise<{ base: string; stop: () => Promise<void> }> {
  const server = createServer((req, res) => handle(profile, req, res));
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, stop: () => new Promise(r => server.close(() => r())) };
}

function handle(profile: Profile, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://fixture");
  const send = (status: number, type: string, body: string, extra: Record<string, string> = {}) => {
    const h: Record<string, string> = { "Content-Type": type, ...extra };
    if (profile === "good") Object.assign(h, GOOD_HEADERS);
    else Object.assign(h, { "X-Powered-By": "Express", Server: "nginx/1.25.3" });
    res.writeHead(status, h).end(req.method === "HEAD" ? undefined : body);
  };
  const json = (status: number, o: unknown) => send(status, "application/json", JSON.stringify(o));
  const p = url.pathname;

  if (profile === "good") {
    if (p === "/" || p === "/privacy") return send(200, "text/html; charset=utf-8", goodPage(pickLang(req)));
    if (p === "/app" || p === "/app/settings") return send(200, "text/html; charset=utf-8", goodApp(pickLang(req), p.slice(5)));
    if (p === "/connect") return send(200, "text/html; charset=utf-8", goodConsent(pickLang(req)));
    if (p === "/legal/privacy") return send(200, "text/html; charset=utf-8", legalPage("privacy"));
    if (p === "/legal/terms") return send(200, "text/html; charset=utf-8", legalPage("terms"));
    if (p === "/app.js") return send(200, "text/javascript", "document.documentElement.dataset.ready = '1';");
    if (p === "/app.css") return send(200, "text/css", "body{font-family:system-ui,sans-serif;color:#111;background:#fff}a{color:#0645ad}");
    if (p === "/config.js") return send(200, "text/javascript", `window.CONFIG = ${JSON.stringify({ supabaseUrl: "https://fixtureproject.supabase.co", anonKey: fakeJwt("anon") })};`);
    if (p === "/.well-known/security.txt") {
      const exp = new Date(Date.now() + 180 * 86400_000).toISOString();
      return send(200, "text/plain; charset=utf-8", `Contact: mailto:security@example.com\nExpires: ${exp}\nPreferred-Languages: en, es\n`);
    }
    if (p === "/api/me" && req.method === "POST") return json(400, { error: "Bad request" });
    if (p.startsWith("/api/")) return json(p === "/api/me" ? 401 : 404, { error: p === "/api/me" ? "Sign in first" : "Not found" });
    if (p === "/mcp") return json(req.method === "POST" ? 401 : 405, { error: "unauthorized" });
    if (p === "/health") return json(200, { ok: true });
    return send(404, "text/html; charset=utf-8", "<!doctype html><html lang=\"en\"><head><title>Not found</title></head><body><h1>Not found</h1></body></html>");
  }

  // bad
  if (p === "/" || p === "/privacy") return send(200, "text/html", BAD_PAGE);
  if (p === "/app") return send(200, "text/html", BAD_APP);
  if (p === "/connect") return send(200, "text/html", BAD_CONSENT);
  if (p === "/bad.js") return send(200, "text/javascript", BAD_JS);
  if (p === "/logo.png") return send(200, "image/png", "");
  if (p === "/config.js") return send(200, "text/javascript", `window.CONFIG = { url: "https://fixtureproject.supabase.co", key: "${fakeJwt("service_role")}" };`);
  if (p === "/api/me" && req.method === "POST") return send(500, "text/plain", "SyntaxError: Unexpected token n in JSON\n    at JSON.parse (<anonymous>)\n    at parse (/srv/fixture/server.js:42:17)\n");
  if (p === "/health") return send(200, "text/plain", "ok");
  return send(404, "text/plain", "Cannot GET " + p);
}
