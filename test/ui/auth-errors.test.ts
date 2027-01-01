// Every form that talks to the auth server says what went wrong in the
// person's words. The whole app in a made-up browser; the auth server is down,
// broken or out of reach. Its library's own words are never on the page.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { AuthApiError, AuthInvalidJwtError, AuthRetryableFetchError, AuthSessionMissingError, AuthUnknownError, AuthWeakPasswordError } from "@supabase/supabase-js";
import { fake, fakeSession, json, mount, unmount, sleep, startApp, stopApp, until, click, button, byTest, EMAIL, STORAGE_KEY, USER_ID } from "../e2e/fake-app.js";

const PASSWORD = "a-long-password-1";
const Q = "client_id=c1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb&state=s&code_challenge=x&code_challenge_method=S256";
/** How the auth server fails, and what the page then says. */
const html = (status: number, statusText = "") => new Response("<!doctype html><h1>nginx</h1>", { status, statusText, headers: { "Content-Type": "text/html" } });
const FAILS: Record<string, { answer: () => Response; says: "network" | "server" }> = {
  "no connection (Chrome)": { answer: () => { throw new TypeError("Failed to fetch"); }, says: "network" },
  "no connection (Safari)": { answer: () => { throw new TypeError("Load failed"); }, says: "network" },
  "a gateway's error page": { answer: () => html(502, "Bad Gateway"), says: "server" },
  "a gateway's error page, with no reason (HTTP/2)": { answer: () => html(504), says: "server" },
  "a failure of its own": { answer: () => json({ code: 500, error_code: "unexpected_failure", msg: "Database error saving new user" }, 500), says: "server" },
  "an answer nobody can read": { answer: () => html(403), says: "server" },
  "a refusal with no reason in it": { answer: () => json({ code: 403, details: { reason: "temporarily_unavailable" } }, 403), says: "server" },
  "an empty refusal": { answer: () => json({}, 400), says: "server" },
  "a refusal that is only a code": { answer: () => json({ msg: "temporarily_unavailable" }, 403), says: "server" },
  "a list inside the reason": { answer: () => json({ msg: 'Access denied: [null, "temporarily_unavailable"]' }, 403), says: "server" },
  "a page's markup as the reason": { answer: () => json({ msg: "<b>Access denied</b> by policy" }, 403), says: "server" },
};
const RAW = /failed to fetch|load failed|bad gateway|http 50\d|database error|unexpected token|not valid json|doctype|[{}<>]|temporarily_unavailable|access denied/i;
const WORDS = {
  en: { network: "Couldn't reach the server. Check your connection and try again.", server: "The server had a problem. Try again in a moment." },
  es: { network: "No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.", server: "El servidor tuvo un problema. Inténtalo de nuevo en un momento." },
};

const fill = async (el: Element, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
});
const all = (sel: string, within: ParentNode = document) => [...within.querySelectorAll(sel)] as HTMLInputElement[];
const signForm = async (tab: number) => {
  await click(all('[role="tab"]')[tab]);
  await fill(document.querySelector('input[type="email"]')!, EMAIL);
  await fill(document.querySelector('input[type="password"]')!, PASSWORD);
  for (const box of all('input[type="checkbox"]')) if (!box.checked) await click(box);
};
const send = (within: ParentNode = document) => click(within.querySelector('form button[type="submit"]'));
/** Asks for the password: the server wants a recent sign-in for this step. */
const askAgain = json.bind(null, { error: "Confirm it's you", code: "reauth_required" }, 403);

/** Each form: where it is, who is signed in, and the press that asks the auth server. `ok` answers what comes before the failure. */
interface Form { at: string; signedIn: boolean; before?: () => void; press: () => Promise<void>; ok?: (url: string) => Response | undefined }
const FORMS: Record<string, Form> = {
  "sign in": { at: "/", signedIn: false, press: async () => { await signForm(0); await send(); } },
  "create account": { at: "/", signedIn: false, press: async () => { await signForm(1); await send(); } },
  "create account, asked for by an app": { at: `/connect?${Q}`, signedIn: false, press: async () => { await signForm(1); await send(); } },
  "send the confirmation email again": { at: "/", signedIn: false, ok: url => url.includes("/signup") ? json({ id: USER_ID, email: EMAIL, identities: [{ provider: "email" }] }) : undefined,
    press: async () => { await signForm(1); await send(); await until("the note", () => byTest("confirm-note")); await click(byTest("confirm-note")!.querySelector("button")); } },
  "a new password after a reset link": { at: "/", signedIn: true, before: () => localStorage.setItem("password-recovery", `${USER_ID}:sid-1`),
    press: async () => { await until("the form", () => byTest("recover-page")); for (const f of all('input[type="password"]')) await fill(f, PASSWORD); await send(); } },
  "change password: the current one": { at: "/profile", signedIn: true,
    press: async () => { const c = await until("the card", () => byTest("profile-password")); for (const f of all('input[type="password"]', c)) await fill(f, PASSWORD); await send(c); } },
  "change password: saving it": { at: "/profile", signedIn: true, ok: url => url.includes("/token") ? json(fakeSession({ sid: "sid-check" })) : url.includes("/logout") ? new Response(null, { status: 204 }) : undefined,
    press: async () => { const c = await until("the card", () => byTest("profile-password")); for (const f of all('input[type="password"]', c)) await fill(f, PASSWORD); await send(c); } },
  "a reset link to myself": { at: "/profile", signedIn: true, press: async () => { const c = await until("the card", () => byTest("profile-password")); await click(button(/^(Email me a reset link|Enviarme un enlace para restablecerla)$/, c)); } },
  "the password prompt for a new token": { at: "/connect-apps", signedIn: true, press: async () => {
    const f = await until("the form", () => document.querySelector("form.row-form")); await fill(f.querySelector("input")!, "Synthetic"); await click(f.querySelector('button[type="submit"]'));
    const box = await until("the prompt", () => byTest("reauth")); await fill(box.querySelector("input")!, PASSWORD); await click(byTest("reauth-confirm")); } },
  "the password prompt for an app": { at: `/connect?${Q}`, signedIn: true, press: async () => {
    await click(await until("the box", () => byTest("beta-accept"))); await click(all(".actions button")[0]);
    const box = await until("the prompt", () => byTest("reauth")); await fill(box.querySelector("input")!, PASSWORD); await click(byTest("reauth-confirm")); } },
};

let broken: (() => Response) | null = null, ok: Form["ok"], started = false, asked = 0;
fake.api = (path, init) => {
  if (path.startsWith("/oauth/client")) return json({ client_name: "An app", redirect_host: "app.example.com", reserved_name: null, provider_domains: [], name_verified: false });
  if ((path === "/oauth/decision" || path === "/tokens") && init.method === "POST") return askAgain();
  if (path === "/friends") return json({ friends: [], incoming: [], outgoing: [], held: [] });
  if (path === "/blocks") return json({ blocked: [] });
  if (path === "/invites") return json({ invites: [] });
  return undefined;
};
async function open(f: Form, lang: "en" | "es") {
  const ready = () => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem("lang", lang); if (f.signedIn) localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession())); f.before?.(); };
  broken = null; asked = 0;
  if (!started) {
    started = true;
    await startApp({ url: `https://brain.example.test${f.at}`, before: ready });
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      if (!broken || !url.includes("/auth/v1/")) return real(input, init);
      const fine = ok?.(url); if (fine) return fine;
      asked++; return broken();
    }) as typeof fetch;
    (window as any).fetch = globalThis.fetch;
  } else { await unmount(); ready(); window.history.replaceState(null, "", f.at); await mount(); }
  await act(async () => { await sleep(30); });
}
after(async () => { broken = null; if (started) await stopApp(); });

for (const [form, f] of Object.entries(FORMS)) test(`${form}: what the page says when the auth server fails, in English and Spanish`, async () => {
  const bad: string[] = [];
  for (const lang of ["en", "es"] as const) for (const [how, { answer, says }] of Object.entries(FAILS)) {
    await open(f, lang);
    broken = answer; ok = f.ok;
    const at = `${lang}, ${how}`;
    try { await f.press(); await until("an error", () => document.querySelector(".error"), 1500); }
    catch (e: any) { bad.push(`${at}: ${String(e.message).slice(0, 260)}`); continue; }
    const page = document.body.textContent ?? "", said = all(".error").map(e => e.textContent).join(" | ");
    if (!asked) bad.push(`${at}: the auth server was never asked`);
    if (RAW.test(page)) bad.push(`${at}: raw words on the page: ${said}`);
    else if (!said.includes(WORDS[lang][says])) bad.push(`${at}: said ${said}`);
    if (/can't be used|no se puede usar/.test(page)) bad.push(`${at}: the app's link is called unusable`);
  }
  assert.deepEqual(bad, []);
});

test("each kind of refusal has its own words, and one the app doesn't know keeps the server's reason", async () => {
  const { authMessage } = await import("../../web/src/auth-errors.ts" as string);
  const api = (msg: string, status: number, code?: string) => new AuthApiError(msg, status, code);
  const table: [unknown, RegExp, RegExp][] = [
    [api("Invalid login credentials", 400, "invalid_credentials"), /don't match an account/, /no coinciden con ninguna cuenta/],
    [api("Email not confirmed", 400, "email_not_confirmed"), /isn't confirmed yet/, /aún no está confirmado/],
    [api("For security purposes, you can only request this after 41 seconds.", 429, "over_email_send_rate_limit"), /^Too many tries/, /^Demasiados intentos/],
    [new AuthWeakPasswordError("Password should be at least 8 characters.", 422, ["length"]), /too weak/, /demasiado débil/],
    [api("New password should be different from the old password.", 422, "same_password"), /already your password/, /Esa ya es tu contraseña/],
    [api("Password update requires reauthentication", 400, "reauthentication_needed"), /sign out and sign back in/, /cierra sesión y vuelve a iniciarla/],
    [new AuthSessionMissingError(), /^Your sign-in ended/, /^Tu sesión terminó/],
    [new AuthInvalidJwtError("JWT has expired"), /^Your sign-in ended/, /^Tu sesión terminó/],
    [api("invalid JWT: token is expired", 403, "bad_jwt"), /^Your sign-in ended/, /^Tu sesión terminó/],
    [new AuthRetryableFetchError("Failed to fetch", 0), /^Couldn't reach the server\. /, /^No se pudo conectar con el servidor\. /],
    [new AuthRetryableFetchError("Service Unavailable", 503), /^The server had a problem\. Try/, /^El servidor tuvo un problema\. Inténtalo/],
    [new AuthUnknownError("Unexpected token '<'", new Error("x")), /^The server had a problem\. Try/, /^El servidor tuvo un problema\. Inténtalo/],
    // Reasons a person can act on, in the server's words: bare in English, introduced and quoted in Spanish.
    [api("Signups not allowed for this instance", 422, "signup_disabled"), /^Signups not allowed for this instance$/, /^El servidor no aceptó .*en inglés: "Signups not allowed for this instance"$/],
    [api("Unable to validate email address: invalid format", 400, "validation_failed"), /^Unable to validate email address: invalid format$/, /en inglés: "Unable to validate/],
    [api('Email address "pat@example" is invalid', 400, "email_address_invalid"), /^Email address "pat@example" is invalid$/, /en inglés: "Email address "pat@example" is invalid"$/],
    // Refusals with no reason a person can read.
    ...['{"code":403,"details":{"reason":"temporarily_unavailable"}}', "{}", "[]", '"temporarily unavailable"', "null", "", "HTTP 403", "Forbidden", "over_quota", "error: over_quota",
      'Request failed: {"code":403}', 'Access denied here: [null, "temporarily_unavailable"]', "The request failed: [403, 401]", "The request failed: [true]", "The request failed: {code: 403}", "Access <b>denied</b> for you", "<!doctype html><title>Access denied for you</title>"].map(m => [api(m, 403), /^The server had a problem\. Try/, /^El servidor tuvo un problema\. Inténtalo/] as [unknown, RegExp, RegExp]),
    // Not an answer at all: a fault in the page.
    [new TypeError("Cannot read properties of undefined (reading 'x')"), /^something went wrong$/, /^algo salió mal$/],
    [null, /^something went wrong$/, /^algo salió mal$/],
  ];
  for (const [err, en, es] of table) { assert.match(authMessage(err, "en"), en); assert.match(authMessage(err, "es"), es); }
});
