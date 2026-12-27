// Finishing or skipping the short tour is kept on the server, for the account.
// When it can't be saved (no connection), it waits in this browser under that
// account's id, so the tour doesn't come back meanwhile, and it is sent again
// each time the app reads the account. Another account here is not touched by it.
import { api, withTimeout } from "./api";

const key = (account: string) => `pending-tour-done-${account}`;

/** This account finished or skipped it here, and the server may not know yet. */
export function tourWaits(account: string): boolean {
  try { return localStorage.getItem(key(account)) !== null; } catch { return false; }
}
export function forgetTour(account: string) { try { localStorage.removeItem(key(account)); } catch { /* nothing kept */ } }

/** Saves it. True once the server has it; the person never waits long, and goes on either way. */
export async function saveTour(account: string): Promise<boolean> {
  try { localStorage.setItem(key(account), "1"); } catch { /* no storage: it is only tried now */ }
  try { await withTimeout(api("/onboarding/tour", { body: { account } }), 5000); } catch { return false; }
  forgetTour(account);
  return true;
}
