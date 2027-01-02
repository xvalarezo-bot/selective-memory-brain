import { createClient, isAuthApiError, isAuthRetryableFetchError, type Session } from "@supabase/supabase-js";
import { authMessage } from "./auth-errors";
import { startAuth, type LinkProblem } from "./auth-url";
import { STRINGS, currentLang } from "./i18n";
import { clearInvite } from "./invite";
import { guardSignIns, tellKept } from "./late-signin";
import type { OpenAIAnswer } from "./openai-state";
import { resetOver, resetStarted } from "./recovery";
import { SignInOrder, orderBetweenWindows, type Who } from "./signin-order";
import { serverError } from "./server-errors";
import { useState } from "react";

declare global {
  interface Window { __BRAIN_CONFIG__?: { supabaseUrl: string; supabaseAnonKey: string; publicUrl: string; disclaimerVersion?: string; openaiConsentVersion?: string } }
}

const cfg = window.__BRAIN_CONFIG__;
export const configured = !!cfg?.supabaseUrl && !!cfg?.supabaseAnonKey;
export const publicUrl = cfg?.publicUrl ?? window.location.origin;
/** The version of the beta disclaimer the server asks people to accept now. */
export const disclaimerVersion = cfg?.disclaimerVersion ?? "";
/** The wording to agree to before any text goes to OpenAI; empty when this server never uses it. */
export const openaiConsentVersion = cfg?.openaiConsentVersion ?? "";
// The account the app shows now: null on the signed-out screens, undefined
// while nothing is shown yet. The browser's sign-in is shared by every window,
// so it can change a moment before this page hears of it.
let shown: string | null | undefined;
let shownAs: SignInId | null = null;
let readAgain: () => void = () => {};
/** Cancels the email link check in flight (see verifyEmailLink). */
let verifyAbort: AbortController | null = null;
/** The sign-in token the server has just ended everywhere, while this browser forgets it too (signOut). */
let ended: string | null = null;
/** The auth client's fetch: the email link check gets a signal that can cancel it, and a sign-in the server
 *  has ended already isn't sent to be ended again, which it would refuse (403). */
const authFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (verifyAbort && /\/auth\/v1\/verify(?:[?#]|$)/.test(url)) init = { ...init, signal: verifyAbort.signal };
  if (ended && url.includes("/auth/v1/logout?scope=local") && new Headers(init?.headers).get("Authorization") === `Bearer ${ended}`) return Promise.resolve(new Response(null, { status: 204 }));
  return signIns.watch(url, shown, () => globalThis.fetch(input, init), usesReset(url, init?.body));
};
/** Whether this request signs in with a password reset link: one tapped on its page, or a code this browser asked for. */
function usesReset(url: string, body: unknown): boolean {
  if (url.includes("grant_type=pkce")) return auth.recoveryCode;
  if (!/\/auth\/v1\/verify(?:[?#]|$)/.test(url)) return false;
  try { return JSON.parse(String(body)).type === "recovery"; } catch { return false; }
}
/** A sign-in answered after another account signed in here is not kept: that account stays (late-signin.ts). */
const signIns = guardSignIns(({ token, refresh }) => {
  // One nobody will use doesn't stay open on the auth server. A refreshed one is an older sign-in, which may still be open elsewhere.
  if (!refresh) { void supabase.auth.admin.signOut(token, "local").catch(() => {}); tellKept(true); }
  readAgain();
}, () => tellKept(false), (s, before) => {
  const key = keyOf(s), was = keyOf(before);
  if (was && was !== key) resetOver(was);   // it never got its new password, and never will
  if (key !== order.last() || key === null) tellOthers(key);
}, s => resetStarted(keyOf(s)!));
/** Which sign-in came last in this browser, whatever order its windows hear of it in. */
export const order = new SignInOrder();
let tellOthers: (key: Who) => void = () => {};
let onTold: () => void = () => {};
export function whenTold(fn: () => void) { onTold = fn; }
const auth = startAuth(options => {
  const client = createClient(cfg?.supabaseUrl ?? "http://invalid.local", cfg?.supabaseAnonKey ?? "missing", { auth: { ...options, ...(signIns.storage ? { storage: signIns.storage } : {}) }, global: { fetch: authFetch } });
  const under = (client.auth as unknown as { storageKey: string }).storageKey;
  signIns.keepsUnder(under); order.restart(storedSignIn() ?? null);
  tellOthers = orderBetweenWindows(order, `${under}-order`, () => onTold());
  return client;
});
export const supabase = auth.client;
/** How long the page waits for the browser's storage to say what another window's news says, before it says that it
 *  is waiting. A deadline never authorizes a conflicting session. Tests shorten it. */
export const switchSettings = { waitMs: 3_000, everyMs: 50, laterMs: 500, newsMs: 250 };
/** The sign-in that requests go out as, as this page reads the browser's storage; undefined when there is no storage. */
export function storedSignIn(): Who | undefined {
  const held = signIns.held();
  return held === undefined ? undefined : keyOf(held);
}
/** That sign-in itself. */
export function storedSession(): Session | null { const held = signIns.held(); return held && keyOf(held) ? held as Session : null; }
function keyOf(s: Partial<Session> | null): Who { return s?.user && s.access_token ? signInKey(s as Session)! : null; }
export const aboutSignIn = signIns.about;
/** What the page is told of a sign-in: whether it is still news, or another account has come since. */
export function hearSignIn(s: Session): boolean { if (signIns.replaced(s.access_token)) return false; signIns.seen(s.user.id); return true; }
/** What went wrong with the sign-in link this page was opened from, if anything. */
export const linkProblem: Promise<LinkProblem | null> = auth.linkProblem;

/** An auth client apart from this browser's sign-in: what it holds stays in memory and goes with it. */
function apart(name: string) {
  const items = new Map<string, string>();
  return createClient(cfg?.supabaseUrl ?? "http://invalid.local", cfg?.supabaseAnonKey ?? "missing", { auth: {
    persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: `${name}-${Date.now()}`,
    storage: { getItem: k => items.get(k) ?? null, setItem: (k, v) => { items.set(k, v); }, removeItem: k => { items.delete(k); } },
  } });
}

/** Saves a new password for the account of `session`, by that sign-in's own
 *  token and apart from this browser's sign-in. The browser's own auth client
 *  would write its sign-in back once the answer is in, over whoever signed in
 *  meanwhile. Throws what the auth server said. */
export async function savePassword(session: Session, password: string, current?: string): Promise<void> {
  const client = apart("password-save");
  // No refresh token goes along, so this can never renew the sign-in under the browser's own client.
  const { error } = await client.auth.setSession({ access_token: session.access_token, refresh_token: "none" });
  if (error) throw error;
  const saved = await client.auth.updateUser(current ? { password, current_password: current } : { password });
  if (saved.error) throw saved.error;
}

/**
 * Whether `password` is the account's current password, checked on a separate,
 * throwaway client so the session this page runs on is left as it is. The
 * session the check makes is ended at once. Throws on anything but a clear
 * yes or no (a rate limit, the network).
 */
export async function checkPassword(email: string, password: string): Promise<boolean> {
  const probe = apart("password-check");
  const { data, error } = await probe.auth.signInWithPassword({ email, password });
  if (data.session) { await probe.auth.signOut({ scope: "local" }); return true; }
  if (error && (error.code === "invalid_credentials" || /^Invalid login credentials$/i.test(error.message))) return false;
  throw error ?? new Error("no answer");
}

/** Why a request failed: the server said no (http), it never answered in time
 *  (timeout), it couldn't be reached (network), the sign-in couldn't be read
 *  (session), the sign-in has ended and this browser was signed out (signedOut),
 *  the server refused a freshly refreshed sign-in (service), or another account
 *  signed in while the request was under way, so it was stopped (changed). */
export type ApiFailure = "http" | "timeout" | "network" | "session" | "signedOut" | "service" | "changed";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly kind: ApiFailure = "http", readonly code: string | null = null,
    /** The memory to look at, when code is "memory_changed", "memory_replaced" or "memory_exists". */
    readonly memoryId: string | null = null,
    /** The server's own words, as they came. Null when it gave none, or none that could be read, such as a proxy's error page. */
    readonly said: string | null = null) { super(message); }
}

/** A fresh sign-in made for one protected step (export, delete, a new token),
 *  apart from this browser's own sign-in. Its token goes in the X-Reauth header.
 *  The sign-in stays alive until end() is called, which the caller does in a
 *  finally once the step has finished: ending it revokes it on the auth server,
 *  and the server would then refuse the token. */
export interface Reauth { token: string; end(): Promise<void> }

/** Which account and sign-in session a page is running on (see SignIn). */
export interface SignInId { userId: string; sessionId: string | null }

/** The account and sign-in session this page runs on now, or null when signed out. */
export async function currentSignIn(): Promise<SignInId | null> {
  const s = signInOf(await readSession());
  return s && { userId: s.userId, sessionId: s.sessionId };
}

/** The account and sign-in session a protected step (export, delete, new token)
 *  is bound to. Both must be known before anything is sent: signed out, or a
 *  sign-in whose session can't be read, throws and nothing goes out. */
export async function protectedSignIn(): Promise<SignInId> {
  const as = await currentSignIn();
  if (!as) throw new ApiError(words().signedOut, 401, "signedOut");
  if (as.sessionId === null) throw new ApiError(words().refused, 401, "service");
  return as;
}

/** The same account and the same sign-in session (a refreshed token still counts). */
export const sameSignInId = (a: SignInId | null, b: SignInId | null) =>
  !!a && !!b && a.userId === b.userId && a.sessionId !== null && a.sessionId === b.sessionId;

/** The account and sign-in session a stored session belongs to. */
export const signInIdOf = (session: Session | null | undefined): SignInId | null =>
  session ? { userId: session.user.id, sessionId: sessionIdOf(session.access_token) } : null;

/** Signs in once more with the password of the account `as` names, apart from
 *  this browser's sign-in, for one protected step. Gives null for a wrong
 *  password. Refuses (ApiError "changed") if this page is no longer signed in
 *  as `as`, or if the password signs in to another account. */
export async function reauthSignIn(password: string, as: SignInId): Promise<Reauth | null> {
  const session = await readSession();
  if (!sameSignInId(signInIdOf(session), as)) throw changedError();
  const email = session!.user.email;
  if (!email) throw new ApiError(words().session, 0, "session");
  const probe = apart("reauth");
  const { data, error } = await probe.auth.signInWithPassword({ email, password });
  if (data.session) {
    let ended = false;
    const end = async () => {
      if (ended) return;
      ended = true;
      await probe.auth.signOut({ scope: "local" }).catch(() => {});
    };
    if (data.session.user.id !== as.userId) { await end(); throw changedError(); }
    return { token: data.session.access_token, end };
  }
  if (error && (error.code === "invalid_credentials" || /^Invalid login credentials$/i.test(error.message))) return null;
  // The auth library's own error, with only its words changed, because the screen that asked shows them as they are.
  // Never an ApiError: that would read as the step's own answer, such as a 409 about a memory that changed.
  const failed = error ?? new Error("no answer");
  throw Object.assign(failed, { message: authMessage(failed) });
}

/** The header that carries a fresh sign-in for a step that asks for one. */
export const REAUTH_HEADER = "X-Reauth";

/** How long a request (or reading the sign-in) may take before the app says it failed. Tests shorten it. */
export const apiSettings = { timeoutMs: 20_000 };

const words = () => STRINGS[currentLang()].errors;

/** How long the confirm page waits for the auth server before it stops waiting. */
export const confirmSettings = { timeoutMs: 20_000 };

/**
 * Uses an email link's token (see confirm-link.ts). With no answer within
 * `ms`, the request is cancelled, so the page never waits with no way out, and
 * `timedOut` is set. A cancelled or lost answer can't say whether the auth
 * server used the link: the page has to say so.
 */
export async function verifyEmailLink(tokenHash: string, type: "email" | "signup" | "recovery", ms = confirmSettings.timeoutMs) {
  const controller = new AbortController();
  verifyAbort = controller;
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
    return { session: data.session, error: error as unknown, timedOut: controller.signal.aborted };
  } catch (e) {
    return { session: null, error: e, timedOut: controller.signal.aborted };
  } finally {
    clearTimeout(timer);
    if (verifyAbort === controller) verifyAbort = null;
  }
}

/** Waits for `p`, or fails once `ms` have passed. */
export function withTimeout<T>(p: Promise<T>, ms = apiSettings.timeoutMs): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = setTimeout(() => reject(new ApiError(words().timeout, 0, "timeout")), ms);
    p.then(v => { clearTimeout(id); resolve(v); }, e => { clearTimeout(id); reject(e); });
  });
}

/** Reads the sign-in this page runs on. A sign-in that can't be read (offline,
 *  the auth server down, no answer in time) is an error, never "signed out". */
export async function readSession(): Promise<Session | null> {
  let result: Awaited<ReturnType<typeof supabase.auth.getSession>>;
  try { result = await withTimeout(supabase.auth.getSession()); }
  catch (e) { throw e instanceof ApiError ? new ApiError(words().session, 0, e.kind) : new ApiError(words().session, 0, "session"); }
  if (result.error && isAuthRetryableFetchError(result.error)) throw new ApiError(words().session, 0, "network");
  // Only an auth server that refused the sign-in makes "no session" an answer; any other error is not knowing.
  if (result.error && !result.data.session && !refusedByAuthServer(result.error)) throw new ApiError(words().session, 0, "session");
  return result.data.session;
}

/** The auth server itself answered that the sign-in is no good (not a network failure or a discarded refresh). */
function refusedByAuthServer(error: unknown): boolean {
  return isAuthApiError(error) && [400, 401, 403].includes(error.status ?? 0);
}

let sessionEnded = false;
/** True once a request found the sign-in had ended and signed this browser out; the sign-in form says so. */
export const signInEnded = () => sessionEnded;
export const forgetSignInEnded = () => { sessionEnded = false; };

/**
 * Signs this browser out and forgets what was kept on this device for the
 * account, such as a friend's code waiting to be used. If the server can't be
 * told (offline), this device is still signed out.
 *
 * This device is signed out after that, and only once it is confirmed that the
 * sign-in in place is still the one being signed out: another account may have
 * signed in meanwhile, and it stays.
 */
export async function signOut(scope: "global" | "local" | "others" = "global") {
  const on = shown;
  if (scope !== "others") {
    // Sign out on a screen is about the account on it: another one that signed in meanwhile stays, and is shown instead.
    try { await stillShown(); } catch (e) { if (e instanceof ApiError && e.kind === "changed") return readAgain(); }
    clearInvite();
  }
  let original: SignIn | null = null;
  if (scope === "global") {
    try { original = signInOf(await readSession()); } catch { original = null; }
    if (on && original && original.userId !== on) return readAgain();
  }
  // A sign-in that can't be named is left to the auth client, which changes nothing it can't read either.
  if (scope !== "global" || !original) { await supabase.auth.signOut({ scope }).catch(() => {}); return; }
  // Everywhere first, by this sign-in's own token, then here. The auth client's own global sign-out removes
  // whichever sign-in is in place once its request is answered, which may be another account's by then.
  const { error } = await supabase.auth.admin.signOut(original.token, "global").catch((e: unknown) => ({ error: e }));
  let now: SignIn | null;
  // A sign-in that can't be read can't be confirmed as the original, so it is left alone.
  try { now = signInOf(await readSession()); } catch { return; }
  if (!stillSignedInAs(now, original)) return;
  if (!error) ended = original.token;
  try { await supabase.auth.signOut({ scope: "local" }); } catch { /* signed out here all the same */ } finally { ended = null; }
}

/** The sign-in in place is still `original`: the same account and sign-in session,
 *  or, for a token whose sign-in session can't be read, the very same token. */
const stillSignedInAs = (now: SignIn | null, original: SignIn) =>
  sameSignIn(now, original) || (!!now && now.userId === original.userId && now.token === original.token);

/** The app says which account it shows, on which sign-in session, and how it reads the sign-in again. */
export function showAccount(userId: string | null | undefined, as: SignInId | null = null) { shown = userId; shownAs = as; if (userId) signIns.seen(userId); }
export function rereadSignInWith(fn: () => void) { readAgain = fn; }
/** A request found another account's sign-in here than the one on the page: the page goes by what is here, so its buttons never fail for good. */
export function followIfChanged(e: unknown) { if (e instanceof ApiError && e.kind === "changed") readAgain(); }
/** The app still shows this account. What arrives late for another one is never handed to whoever is here now. */
export const showing = (userId: string) => shown === undefined || shown === userId;
/** What is pressed on a screen counts for the account on that screen, or for
 *  nobody: throws, before anything is sent, when the sign-in in this browser is
 *  another account's. `on` is the account shown at the press, not when the
 *  sign-in was read: the page may have gone on to the other account meanwhile. */
function checkShown(on: string | null | undefined, userId: string | undefined) {
  if (on && userId && userId !== on) throw changedError();
}
/** The same check for a step that goes straight to the auth server. */
export async function stillShown() { const on = shown; checkShown(on, (await readSession())?.user.id); }

export type Api = typeof api;
/** The requests of one screen, held to the account it was opened for. A press
 *  that sends, waits and sends again (or reads the list again) outlives its
 *  screen: once another account is on the page, nothing more of it goes out. */
export function useApi(): Api {
  const [mine] = useState(() => {
    const on = shown;
    const held: Api = (path, init = {}) => !!on && shown !== on ? Promise.reject(changedError()) : call(path, init, on);
    return held;
  });
  return mine;
}

/** One press that takes several steps and must not go on for anyone else: it is
 *  held to the account and the sign-in session on the page when it was pressed. */
export interface Press {
  /** Sends as that sign-in only, or not at all. */
  api: Api;
  /** The page still shows that sign-in. What comes after a wait goes on only then. */
  live: () => boolean;
  /** Another account is on the page now. */
  other: () => boolean;
  /** That sign-in is on the page and in this browser too: gives its session, for a step that goes straight to the auth server, or throws. */
  session: () => Promise<Session | null>;
}
export function press(): Press {
  const on = shown, as = shownAs;
  // A sign-in session that can't be told is held by its account alone.
  const same = (now: SignInId | null) => as?.sessionId ? sameSignInId(now, as) : !on || !now || now.userId === on;
  const live = () => on === undefined || (shown === on && same(shownAs));
  return {
    live, other: () => !!on && !!shown && shown !== on,
    api: (path, init = {}) => call(path, { ...init, live, ...(as?.sessionId ? { as } : {}) }, on),
    session: async () => {
      const s = await readSession();
      if (!live() || (on && s?.user.id !== on) || !same(signInIdOf(s))) throw changedError();
      return s;
    },
  };
}

/** Which sign-in a request was made with: the account, and the sign-in session
 *  of that account (it stays the same when the token is refreshed). */
interface SignIn { userId: string; sessionId: string | null; token: string }

function signInOf(session: Session | null): SignIn | null {
  if (!session) return null;
  return { userId: session.user.id, sessionId: sessionIdOf(session.access_token), token: session.access_token };
}

/** The session_id claim of an access token, if it can be read. */
function sessionIdOf(token: string): string | null {
  try {
    const part = token.split(".")[1] ?? "";
    const payload = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=")));
    return typeof payload.session_id === "string" ? payload.session_id : null;
  } catch { return null; }
}

/** Same account and same sign-in session (a refreshed token still counts as the same).
 *  A token whose sign-in session can't be read is never taken as the same: nothing is retried for it. */
const sameSignIn = (a: SignIn | null, b: SignIn | null) =>
  !!a && !!b && a.userId === b.userId && a.sessionId !== null && a.sessionId === b.sessionId;

/** Names the account and its sign-in session, so the app reloads only when they change,
 *  never when the same sign-in only gets a new token. */
export function signInKey(session: Session | null | undefined): string | null | undefined {
  if (!session) return session;
  return `${session.user.id}:${sessionIdOf(session.access_token) ?? ""}`;
}

type Check = "refreshed" | "ended" | "unreachable" | "changed" | "unclear";
/** One refresh at a time per sign-in when several requests find it rejected together. */
let checking: { for: SignIn; result: Promise<Check> } | null = null;
/** The server refused the sign-in a request was made with: refresh it once, but
 *  only while it is still the sign-in this page runs on. Only a refresh the auth
 *  server itself refuses ends the sign-in ("ended"). A refresh it couldn't be asked
 *  for ("unreachable"), or one with no clear answer, such as a refresh discarded
 *  because the stored sign-in changed under it ("unclear"), ends nothing. */
function recheckSignIn(original: SignIn): Promise<Check> {
  if (checking && sameSignIn(checking.for, original)) return checking.result;
  const result = (async (): Promise<Check> => {
    // Another account (or none) signed in meanwhile: nothing of the old sign-in is refreshed or resent.
    if (!sameSignIn(signInOf(await readSession()), original)) return "changed";
    try {
      const { data, error } = await withTimeout(supabase.auth.refreshSession());
      if (data.session && !error) return sameSignIn(signInOf(data.session), original) ? "refreshed" : "changed";
      if (error && isAuthRetryableFetchError(error)) return "unreachable";
      if (error && refusedByAuthServer(error)) return "ended";
      return "unclear";
    } catch { return "unreachable"; }
  })();
  const entry = { for: original, result };
  checking = entry;
  const clear = () => { if (checking === entry) checking = null; };
  // Handled both ways, so a failed check never leaves a promise nobody waits on.
  result.then(clear, clear);
  return result;
}

/** The auth server refused to refresh the sign-in a request was made with. The
 *  browser is signed out only once it is confirmed that the sign-in in place is
 *  still that one; a sign-in that can't be read is kept, and another account
 *  signed in meanwhile stays signed in. */
async function endSignIn(original: SignIn): Promise<never> {
  let session: Session | null;
  try { session = await readSession(); }
  catch { throw new ApiError(words().session, 0, "session"); }
  const now = signInOf(session);
  if (now && !sameSignIn(now, original)) throw changedError();
  sessionEnded = true;
  // Confirmed the same sign-in: sign it out. Already gone (the auth client dropped it): only what waits on this device goes.
  if (now) await signOut("local"); else clearInvite();
  throw new ApiError(words().signedOut, 401, "signedOut");
}

const changedError = () => new ApiError(words().changed, 0, "changed");

/** For a step that must go out on one sign-in only (the password prompt's
 *  steps): `as` is the account and sign-in session it was started on, and
 *  `live` says whether it is still wanted. Both are checked against the sign-in
 *  read at the moment of sending, after every wait, so a step is never sent on
 *  another sign-in, or once it was dropped (the screen that asked went away). */
export interface Dispatch { as: SignInId; live?: () => boolean }

type ApiInit = {
  method?: string; body?: unknown; headers?: Record<string, string>;
  /** Gives up on all of it after this long: reading the sign-in, refreshing it, sending, sending again and reading the answer. Nothing goes out after that. */
  withinMs?: number;
} & Partial<Dispatch>;

/** Throws, sending nothing, unless the sign-in about to be used is the one the step was bound to and it is still wanted. */
function checkDispatch(init: ApiInit, now: SignIn | null) {
  if (init.live && !init.live()) throw changedError();
  if (init.as !== undefined && !sameSignInId(now && { userId: now.userId, sessionId: now.sessionId }, init.as)) throw changedError();
}

/** Writes still on their way to the server, by account, sign-in session,
 *  method, address, headers and body. */
const inFlight = new Map<string, Promise<unknown>>();
/** Calls the server. A write sent again, the same in every part, by the same
 *  account and sign-in session, while the first is still on its way (a double
 *  tap on Save, Enter pressed twice) is not sent twice: both callers get the
 *  first one's answer, so nothing is made twice. Each call reads its own
 *  sign-in first, so the same write after an account switch, even one made
 *  while an earlier read is still pending, is always sent. With no sign-in to
 *  tell, nothing is combined. */
export function api<T = any>(path: string, init: ApiInit = {}): Promise<T> { return call<T>(path, init, shown); }
/** `on`: the account on the page when this was pressed, or when its screen was opened. */
async function call<T>(path: string, init: ApiInit, on: string | null | undefined): Promise<T> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  // Reads repeat safely, and a step bound to one sign-in is checked on its own.
  if (method === "GET" || init.as !== undefined || init.live) return request<T>(path, init, on);
  const content = JSON.stringify([method, path, init.headers ?? null, init.body ?? null]);
  const original = signInOf(await readSession());
  if (!original || original.sessionId === null) return request<T>(path, init, on, original);
  // No await between this check and the set: whichever identical write from
  // this sign-in finishes its read first claims the key, and the other joins it.
  const key = JSON.stringify([original.userId, original.sessionId, content]);
  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;
  const p = request<T>(path, init, on, original).finally(() => { inFlight.delete(key); });
  inFlight.set(key, p);
  return p;
}

/** One call to the server. `on` is the account the app showed when it was made; `known` is the sign-in already read for it. */
async function request<T>(path: string, init: ApiInit, on: string | null | undefined, known?: SignIn | null): Promise<T> {
  if (init.withinMs === undefined) return attempt<T>(path, init, on, known);
  const over = new AbortController(), timer = setTimeout(() => over.abort(), init.withinMs);
  const late = new Promise<never>((_, no) => over.signal.addEventListener("abort", () => no(new ApiError(words().timeout, 0, "timeout"))));
  try { return await Promise.race([attempt<T>(path, init, on, known, over.signal), late]); }
  finally { clearTimeout(timer); }
}
async function attempt<T>(path: string, init: ApiInit, on: string | null | undefined, known?: SignIn | null, over?: AbortSignal): Promise<T> {
  const original = known !== undefined ? known : signInOf(await readSession());
  checkShown(on, original?.userId);
  checkDispatch(init, original);
  const first = await send(path, init, original, over);
  if (first.status !== 401 || !original) return finish<T>(first);
  // A token whose sign-in session can't be told is never refreshed or resent for it, and nothing is signed out.
  if (original.sessionId === null) throw new ApiError(words().refused, 401, "service");
  // The server didn't accept the sign-in: it may only need refreshing.
  const check = await recheckSignIn(original);
  if (check === "changed") throw changedError();
  if (check === "unreachable") throw new ApiError(words().session, 0, "network");
  if (check === "unclear") throw new ApiError(words().session, 0, "session");
  if (check === "ended") return endSignIn(original);
  // Sent again only as the same account and sign-in session, with its refreshed token.
  const now = signInOf(await readSession());
  if (!sameSignIn(now, original)) throw changedError();
  checkDispatch(init, now);
  const again = await send(path, init, now, over);
  // Refreshed, and still refused: the server is having trouble, not the sign-in. Nothing is signed out.
  if (again.status === 401) throw new ApiError(words().refused, 401, "service");
  return finish<T>(again);
}

interface Answer { status: number; json: any; unreadable: boolean }

async function send(path: string, init: ApiInit, as: SignIn | null, over?: AbortSignal): Promise<Answer> {
  if (over?.aborted) throw new ApiError(words().timeout, 0, "timeout");
  const token = as?.token;
  const controller = new AbortController();
  over?.addEventListener("abort", () => controller.abort());
  const timer = setTimeout(() => controller.abort(), apiSettings.timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(`/api${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: {
          ...(init.headers ?? {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });
    } catch {
      throw controller.signal.aborted ? new ApiError(words().timeout, 0, "timeout") : new ApiError(words().network, 0, "network");
    }
    if (res.status === 204) return { status: 204, json: undefined, unreadable: false };
    let json: any = {};
    let unreadable = false;
    try { json = await res.json(); }
    catch {
      // An answer cut off by the time limit is a failure, not an empty answer.
      if (controller.signal.aborted) throw new ApiError(words().timeout, 0, "timeout");
      unreadable = true;
    }
    return { status: res.status, json, unreadable };
  } finally { clearTimeout(timer); }
}

function finish<T>(a: Answer): T {
  if (a.status === 204) return undefined as T;
  if (a.status < 200 || a.status >= 300) {
    if (a.status === 401) throw new ApiError(words().signedOut, 401, "signedOut");
    const code = !a.unreadable && typeof a.json?.code === "string" ? a.json.code : null;
    const said = !a.unreadable && typeof a.json?.error === "string" && a.json.error.trim() ? a.json.error : null;
    throw new ApiError(serverError(said ?? `request failed (${a.status})`, a.status, currentLang()), a.status, "http", code, typeof a.json?.memory_id === "string" ? a.json.memory_id : null, said);
  }
  // Every successful answer with a body is JSON: one that can't be read (cut off, broken) is a failure, never an empty success.
  if (a.unreadable) throw new ApiError(words().badAnswer, a.status, "http");
  return a.json as T;
}

export type { OpenAIAnswer };
export type MemoryType = "episodic" | "semantic" | "procedural";
export interface Cue { id: string; kind: "semantic" | "temporal"; cue_text: string; auto: boolean; fires_after: string | null; fired_at: string | null }
export type ArchiveReason = "FORGOTTEN" | "RETIRED" | "SUPERSEDED" | "MERGED" | "REFUTED";
export type ClaimKind = "FACT" | "INFERENCE" | "DECISION" | "SPECULATION" | "TODO" | "ERROR";
/** An active memory with the same summary as one waiting in Review: an app's that the owner never approved, or,
 *  as an update, one they did, whose details approving the waiting one replaces. */
export interface ReviewDuplicate {
  staged_id: string;
  memory: { id: string; actor: string; type: MemoryType; summary: string; body: string | null; salience: number; created_at: string };
}

/** Which version of a memory a decision is about. */
export interface Seen { id: string; version: number; status: "active" | "archived" | "staged" }

export interface Memory {
  /** Moves when what it says changes, cues included. */
  version: number;
  id: string; actor: string; type: MemoryType; summary: string; body: string | null; salience: number; strength: number;
  fire_count: number; status: "active" | "archived" | "staged"; created_at: string; updated_at: string; last_fired_at: string | null; cues: Cue[];
  valence: number; claim_kind: ClaimKind | null; evidence_count: number; archive_reason: ArchiveReason | null;
  archived_at: string | null; superseded_by: string | null; staged_supersedes: string[]; staged_reason: "SUPERSEDED" | "MERGED" | null;
  owner_approved: boolean;
}
export interface DeepMemory {
  id: string; summary: string; status: string; body: string | null; origin_body: string | null;
  strength: number; valence: number; fire_count: number; evidence_count: number; claim_kind: ClaimKind | null;
  last_fired_at: string | null; superseded_by: { id: string; summary: string } | null;
  replaces: { id: string; summary: string; reason: ArchiveReason | null }[];
}
export type Level = "OK" | "WARN" | "FAIL";
export interface SleepCycle {
  id: string; actor: string; started_at: string; weeks_elapsed: number; decayed: number;
  consolidation: "pending" | "processing" | "done" | "skipped"; consolidated_at: string | null; merged: number; refuted: number;
}
export interface BrainStatus {
  now: string; paused: boolean; review_writes: boolean;
  memories: { active: number; archived: number; staged: number; archived_by_reason: Record<string, number> };
  strength: { strong: number; steady: number; fading: number };
  decay: { level: Level; last_decay_at: string | null; hours_since: number | null };
  sleep: { last_cycle_at: string | null; pending_consolidation: number; last_cycle: SleepCycle | null };
  cues: { without_cues: number; weak_cues: number; histogram: Record<string, number> };
  reminders_waiting: number; dreams_pending?: number; last_session: { at: string; actor: string } | null;
}
export interface CueAudit {
  active: number; histogram: Record<string, number>;
  without_cues: { id: string; summary: string; type: MemoryType }[]; without_cues_total: number;
  weak_cues: { id: string; summary: string; type: MemoryType }[]; weak_cues_total: number;
}
export interface TimelineRow { id: string; created_at: string; type: MemoryType; summary: string }
export interface Hit { id: string; summary: string; type: MemoryType; actor: string; matched_cue: string; match: "exact" | "semantic"; similarity: number | null; score: number }
export interface Me {
  is_admin?: boolean;
  id: string; email: string | null; mcp_url: string; embeddings: string;
  /** The advance notice of recall sending text to OpenAI, while it applies. */
  recall_notice?: { provider: string; from: string };
  /** This account's answer about OpenAI; left out when the server never uses it. */
  openai?: OpenAIAnswer;
  /** The short tour was finished or skipped; it isn't shown again to this account. */
  tour_done?: boolean;
  settings: { paused: boolean; onboarded: boolean; review_writes: boolean }; memory_count: number; memory_limit: number | null;
  /** Left out while this server has no plan to show. */
  plan?: Plan;
  staged_count: number;
  todo_open_count: number; todo_staged_count: number;
  project_active_count: number; project_staged_count: number;
  link_staged_count: number;
  dream_pending_count?: number;
  /** Apps that asked to read the whole library: waiting for an answer, and all that show on Review. */
  library_waiting_count?: number; library_open_count?: number;
  sharing?: boolean; friend_request_count?: number; share_waiting_count?: number;
  friend_held_count?: number; share_held_count?: number;
  disclaimer?: { version: string; accepted: boolean; accepted_at: string | null };
  /** Whether the Terms and the Privacy Policy still have to be accepted (blocked), or are only asked for (ask). */
  legal?: { blocked: boolean; ask: boolean; terms: string; privacy: string };
}
/** What the account may hold and, if it pays, what for. `used` counts active and waiting memories. */
export interface Plan {
  kind: "free" | "paid" | "kept_free"; used: number; limit: number | null; free_limit: number; paid_limit: number | null;
  offer: { month: number; year: number; currency: string } | null; refund_days: number;
  subscription: { status: string; paid: boolean; money_back: boolean; amount: number | null; currency: string | null;
    every: string | null; every_count: number | null; period_end: string | null; ends_at: string | null } | null;
  customer: boolean;
}
/** Another account, named only by its handle: the server never sends their account id. */
export interface Person { username: string | null; previous_username: string | null }
/** Someone this account knows: their handle, and the name this account gave them. */
export interface Friend extends Person { nickname: string | null; since: string }
export interface IncomingRequest { id: string; from: Person; via: "username" | "email" | "link"; created_at: string; expires_at: string }
export interface OutgoingRequest { id: string; to: { username: string | null }; via: "username" | "link"; status: "pending"; created_at: string; expires_at: string }
/** A friend request an app asked to send. Nothing has gone until the owner approves it once. */
export interface HeldRequest { id: string; to: { username: string }; asked_by: string; created_at: string; expires_at: string }
/** An app asked to read the whole library. Nothing is given until the owner says yes to this one request; then it has an hour. */
export interface LibraryRequest { id: string; app: string; status: "waiting" | "approved" | "done"; created_at: string; expires_at: string;
  /** After a yes: how many memories are on its list, and how far down the list the app got. Ones deleted since the yes count as passed, not as given. */
  total: number | null; reached: number }
/** size: what a yes given now would be over. */
export interface LibraryListing { requests: LibraryRequest[]; size: { active: number; archived: number } }
export interface FriendListing { friends: Friend[]; incoming: IncomingRequest[]; outgoing: OutgoingRequest[]; held?: HeldRequest[] }
export type InviteKind = "in_person" | "link";
export interface Invite { id: string; kind: InviteKind; created_at: string; expires_at: string; used_at: string | null }
export interface SharePerson extends Person { nickname: string | null }
export interface IncomingShare { id: string; from: SharePerson; type: MemoryType; status: "pending" | "staged"; accepted_by: string | null; created_at: string; expires_at: string }
export interface OutgoingShare { id: string; to: SharePerson; summary: string; status: "held" | "waiting" | "accepted" | "not accepted"; memory_id: string | null; created_at: string; expires_at: string; held?: { body: string | null; cues: string[]; sent_by: string } }
export interface AcceptedShare { id: string; from: SharePerson; summary: string; memory_id: string | null; accepted_by: string | null; decided_at: string | null; can_undo: boolean }
export interface ShareListing { incoming: IncomingShare[]; outgoing: OutgoingShare[]; accepted: AcceptedShare[] }
export interface SharePreview { id: string; from: SharePerson; type: MemoryType; summary: string; body: string | null; cues: string[]; created_at: string; expires_at: string }
export interface Provenance { shared_by: Person | null; shared_at: string; accepted_at: string; accepted_by: string; changed: boolean }
export interface Profile { username: string | null; previous_username: string | null; previous_until: string | null; can_rename_at: string | null; requests_qr_only: boolean }
export interface Todo {
  id: string; text: string; due_on: string | null; status: "open" | "done" | "staged";
  added_by: string; completed_by: string | null; created_at: string; completed_at: string | null;
}
export interface TodoListing { open: Todo[]; display_order: string[]; open_total: number; open_more: boolean; done: Todo[]; done_more: boolean; staged: number }
/** started_by and started_at are there only while the step is in progress. */
export interface Step { n: number; text: string; done: boolean; done_by: string | null; done_at: string | null; started_by?: string; started_at?: string }
export type StepState = "todo" | "in_progress" | "done";
export interface Blocker { n: number; text: string; by: string; at: string }
export interface Decision { text: string; by: string; at: string }
export interface Project {
  id: string; title: string; goal: string | null; status: "active" | "closing" | "closed" | "staged";
  steps: Step[]; next_step: string | null; blockers: Blocker[]; decisions: Decision[];
  opened_by: string; closed_by: string | null; outcome_memory_id: string | null;
  created_at: string; updated_at: string; closed_at: string | null;
}
export type ProjectChangeKind = "note" | "add_step" | "step_in_progress" | "step_done" | "next_step" | "add_blocker" | "clear_blocker" | "decision"
  | "reopen_step" | "edit_step" | "delete_step" | "rename";
export interface LogEntry {
  id: string; project_id: string; actor: string; kind: "opened" | ProjectChangeKind; text: string | null; n: number | null;
  status: "applied" | "staged"; created_at: string; applied_at: string | null;
}
export interface ProjectListing { active: Project[]; active_total: number; active_more: boolean; closed: Project[]; closed_more: boolean; staged: number }
export interface ProjectBoard { project: Project; log: LogEntry[]; log_earlier: number; pending: number }
export interface Room { id: string; topic: string; state: "open" | "closing" | "closed"; opened_by: string; opened_at: string; closed_at: string | null; closed_by: string | null; summary_memory_id: string | null; invited?: string[] | null }
export interface Turn { seq: number; actor: string; post_type: "TURN" | "NOTE" | "CHAIR"; content: string; prompt: string | null; ready: boolean | null; handoff: string | null; created_at: string }
export type LinkType = "related" | "supports" | "contradicts" | "caused" | "part_of" | "replaced_by";
export const LINK_TYPES: LinkType[] = ["related", "supports", "contradicts", "caused", "part_of", "replaced_by"];
/** A link between two memories, as stored: symmetric types read the same both ways. */
export interface MemoryLink {
  id: string; from_id: string; to_id: string; type: LinkType; note: string | null; status: "active" | "staged";
  created_by: string; created_at: string; approved_at: string | null;
}
/** One link of a memory, seen from that memory: out = this memory is the from end. */
export interface LinkView {
  id: string; type: LinkType; direction: "out" | "in" | "both"; note: string | null; status: "active" | "staged";
  created_by: string; created_at: string; other: { id: string; summary: string; status: "active" | "archived" | "staged" };
}
export interface LinkListing { memory: { id: string; summary: string; status: string }; links: LinkView[]; more: boolean; staged: number }
export interface StagedLink extends MemoryLink { from_summary: string; to_summary: string }
export type { Session };

/** A dream: a guess that two memories belong together, waiting for the owner. */
export interface Dream {
  bulk_eligible: boolean;
  id: string; a_id: string; b_id: string; kind: "related" | "duplicate"; score: number; reason: string;
  status: "pending" | "approved" | "rejected"; created_by: string; created_at: string;
  a: { id: string; summary: string; status: string }; b: { id: string; summary: string; status: string };
}
export interface DreamPass {
  outcome: "staged" | "nothing_new" | "inbox_full" | "too_few";
  scanned: number; created: number; already_pending: number; pending: number; min_memories: number;
}
