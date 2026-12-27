// A sign-in that answers late never takes the place of another account.
//
// This browser keeps one sign-in, shared by all its windows. Between the press
// (or the opened email link) and the auth server's answer, another account may
// have signed in here, in this window or in another. The auth client would then
// store the late one over it. Every sign-in is stored through `storage` below,
// whichever way it was made (password, new account, email link, reset link,
// refreshed token), so it is stopped there: the check and the write are one
// step, with no wait between them.
//
// Two windows whose sign-ins are answered at almost the same moment each write
// theirs before they hear of the other, and the one written last stays. A window
// whose own sign-in met another's like that shows nobody until the storage tells
// which one stayed (App.tsx), and what was ticked for an account goes out only once
// that moment has passed.
//
// Known limit: a window reads its own writing at once, so when both are answered at
// almost the same moment and the storage also takes longer than
// `switchSettings.waitMs` to show the other's, the page goes by its own until it does.
import { AuthError, type Session } from "@supabase/supabase-js";
import { SIGNED_IN_ELSEWHERE } from "./auth-url";

/** One request that may bring a sign-in: the account that was here when it went out, and whether another one has come since. */
interface Flight { from: string | null; overtaken: boolean; refresh: boolean; link: boolean }
type Kept = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const read = (raw: string | null): Partial<Session> | null => { try { return JSON.parse(raw ?? "null"); } catch { return null; } };
/** So close together, two sign-ins may have been written before either window heard of the other. */
export const NEAR_MS = 250;
const userOf = (raw: string | null) => read(raw)?.user?.id ?? null;

/** `onRefused`: one came too late. `onKept`: one that was asked for here is in place now. */
export function guardSignIns(onRefused: (late: { token: string; refresh: boolean }) => void, onKept: () => void = () => {}) {
  const flights = new Set<Flight>(), answered = new Map<string, Flight>();
  let kept: Kept | null = null, key = "", linked: string | null = null, last: string | null = null, mineAt: { token: string; at: number } | null = null;
  try { kept = window.localStorage; } catch { /* no storage: the auth client keeps the sign-in in this page alone */ }

  const storage: Kept | undefined = kept ? {
    getItem: k => kept!.getItem(k),
    removeItem: k => kept!.removeItem(k),
    setItem: (k, value) => {
      const late = k === key ? read(value) : null, token = late?.access_token ?? "", flight = answered.get(token);
      if (flight) {
        const mine = late!.user?.id ?? null, now = userOf(kept!.getItem(key));
        // Overtaken by the account heard of last: the storage may not say so yet.
        if ((flight.overtaken && last !== mine) || (now !== mine && (flight.overtaken || (now !== null && now !== flight.from)))) {
          onRefused({ token, refresh: flight.refresh });
          throw new AuthError("Another account signed in here first.", undefined, SIGNED_IN_ELSEWHERE);
        }
        // The client may write the same sign-in again: from here on it holds its own place, and still takes nobody else's.
        flight.from = mine; flight.overtaken = false;
        if (flight.link) linked = mine;
      }
      kept!.setItem(k, value);
      if (token) mineAt = { token, at: performance.now() };
      if (flight && !flight.refresh) onKept();
    },
  } : undefined;

  return {
    storage,
    /** Where the auth client keeps the sign-in; known once it is made. */
    keepsUnder(k: string) { key = k; },
    /** What this browser holds now, as this page reads it; undefined when it keeps nothing. News from another window can come
     *  before the page reads what that window wrote (Firefox does this). */
    held: (): Partial<Session> | null | undefined => kept ? read(kept.getItem(key)) : undefined,
    /** How long ago this window itself wrote the sign-in it reads now; null when another window wrote it. */
    ownAge: (): number | null => mineAt && kept && read(kept.getItem(key))?.access_token === mineAt.token ? performance.now() - mineAt.at : null,
    /** Whether a change to the browser's storage is about the sign-in. */
    about: (e: StorageEvent) => e.key === null || e.key === key,
    /** This sign-in was answered here, and another account's has taken its place since: news of it is old. */
    replaced(token: string): boolean {
      const flight = answered.get(token), now = flight ? userOf(kept!.getItem(key)) : null;
      return now !== null && now !== flight!.from;
    },
    /** The account that the link this page was opened from signed in, if it did. */
    linked: () => linked,
    /** This account is signed in here now, or the page shows it: a sign-in still on its way for anyone else comes too late, even if this one leaves again. */
    seen(userId: string) { last = userId; for (const f of [...flights, ...answered.values()]) if (f.from !== userId) f.overtaken = true; },
    /** Sends a request to the auth server, and notes whose place its answer may take. `shown`: the account on the page, undefined while nothing is shown yet. */
    async watch(url: string, shown: string | null | undefined, send: () => Promise<Response>): Promise<Response> {
      if (!kept || !/\/auth\/v1\/(?:token|signup|verify)(?:[?#]|$)/.test(url)) return send();
      const flight: Flight = { from: shown === undefined ? userOf(kept.getItem(key)) : shown, overtaken: false,
        refresh: url.includes("grant_type=refresh_token"), link: url.includes("grant_type=pkce") };
      flights.add(flight);
      try {
        const res = await send();
        const token = res.ok ? read(await res.clone().text())?.access_token : undefined;
        if (token) { answered.set(token, flight); if (answered.size > 8) answered.delete(answered.keys().next().value!); }
        return res;
      } finally { flights.delete(flight); }
    },
  };
}

// Said over every screen, until it is read or a sign-in here goes through: whoever pressed Sign in now sees
// another account's app, or the sign-in form again if that account has left already.
let told = false, out = false;
const hearing = new Set<() => void>();
export const subscribeKept = (f: () => void) => { hearing.add(f); return () => { hearing.delete(f); }; };
export const otherKept = (): false | "stays" | "left" => told && (out ? "left" : "stays");
/** The page shows the sign-in form: nobody is signed in here now. */
export function nobodyHere(on: boolean) { if (out === on) return; out = on; for (const f of hearing) f(); }
export function tellKept(on: boolean) { told = on; for (const f of hearing) f(); }
