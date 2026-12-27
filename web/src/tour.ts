// Finishing or skipping the short tour is kept on the server, for the account.
// When it can't be saved (no connection), it waits in this browser under that
// account's id, so the tour doesn't come back meanwhile, and it is sent again
// until it is saved: when the connection is back, when the person comes back
// to the page, after a while anyway, and when the app opens again. Another
// account here is not touched by it.
import { api, withTimeout } from "./api";

const key = (account: string) => `pending-tour-done-${account}`;
/** The first wait before trying again; it doubles up to `longestMs`. Tests shorten it. */
export const tourRetry = { firstMs: 5_000, longestMs: 5 * 60_000 };

/** This account finished or skipped it here, and the server may not know yet. */
export function tourWaits(account: string): boolean {
  try { return localStorage.getItem(key(account)) !== null; } catch { return false; }
}
export function forgetTour(account: string) { try { localStorage.removeItem(key(account)); } catch { /* nothing kept */ } }

/** Saves it. However many ask at the same time, one request goes out (api() joins the same one under way).
 *  True once the server has it; the person never waits long, and goes on either way. */
export async function saveTour(account: string): Promise<boolean> {
  try { localStorage.setItem(key(account), "1"); } catch { /* no storage: it is only tried now */ }
  try { await withTimeout(api("/onboarding/tour", { body: { account } }), 5000); } catch { return false; }
  forgetTour(account);
  return true;
}

/** Sends what waits for this account now, and again until it is saved or stop() is called.
 *  It listens from the start, so a skip that fails later on the same page is sent
 *  when the connection comes back, without a reload. later(): one just failed. */
export function keepSavingTour(account: string, onSaved: () => void): { later: () => void; stop: () => void } {
  let stopped = false, wait = tourRetry.firstMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = () => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(now, wait);
    wait = Math.min(wait * 2, tourRetry.longestMs);
  };
  const now = () => {
    clearTimeout(timer);
    if (stopped || !tourWaits(account)) return;
    void saveTour(account).then(ok => { if (stopped) return; if (ok) onSaved(); else later(); });
  };
  const seen = () => { if (document.visibilityState === "visible") now(); };
  window.addEventListener("online", now); document.addEventListener("visibilitychange", seen);
  now();
  return { later, stop: () => { stopped = true; clearTimeout(timer); window.removeEventListener("online", now); document.removeEventListener("visibilitychange", seen); } };
}
