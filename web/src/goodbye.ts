// After the account is deleted, the app signs this browser out and shows the
// sign-in screen. That screen says the account is gone, so a deleted account
// never ends on a page that looks like an ordinary sign-out.
//
// Kept for this page only: a reload or a new sign-in by another account drops it.

import { currentSignIn, signOut, type SignInId } from "./api";

let deletedId: string | null = null;
let deleted = false;
// The server deleted this account, but the sign-in on this page couldn't be read
// to check it was still that account, so nothing was signed out yet.
let unchecked: string | null = null;
// A manual and an automatic check can overlap. Only the latest one may
// change the notice or initiate local sign-out.
let revision = 0;
let signedInUser: string | null = null;
const listeners = new Set<() => void>();
const notify = () => { for (const fn of [...listeners]) fn(); };

/** For useSyncExternalStore: screens redraw when a deletion finishes or is forgotten. */
export function subscribeDeletion(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

/** Called once the server has deleted the account, before signing out. */
export function markAccountDeleted(userId: string | null) { deleted = true; deletedId = userId; notify(); }
/** True once this page deleted an account and nobody else has signed in since. */
export const accountDeleted = () => deleted;
/** The account that was deleted, when it was known. */
export const accountDeletedId = () => deletedId;
export function forgetAccountDeleted() {
  if (!deleted && deletedId === null) return;
  deleted = false; deletedId = null; notify();
}
/** An auth event can identify a different account even when reads fail. */
export function observeDeletionSession(userId: string | null) {
  signedInUser = userId;
  if (!userId) return;
  if (userId !== deletedId) forgetAccountDeleted();
  if (unchecked && unchecked !== userId) {
    ++revision;
    unchecked = null;
    notify();
  }
}

/** The deleted account whose sign-in check is still owed, if any. */
export const deletionUnchecked = () => unchecked;

/** Ends this browser's sign-in for an account the server has already deleted.
 *  Only that account is ever signed out: if another account is signed in now,
 *  it is left alone and hears nothing of it. If the sign-in can't be read, even
 *  after one retry, nothing is signed out and the check waits for
 *  checkDeletionAgain(). This never sends the deletion again. */
export async function finishDeletion(userId: string): Promise<"done" | "other" | "unreadable"> {
  if (signedInUser && signedInUser !== userId) return "other";
  const mine = ++revision;
  const current = () => mine === revision && (!signedInUser || signedInUser === userId);
  let now: SignInId | null;
  try { now = await currentSignIn(); }
  catch {
    if (!current()) return "other";
    try { now = await currentSignIn(); }
    catch {
      if (!current()) return "other";
      unchecked = userId; notify(); return "unreadable";
    }
  }
  if (!current()) return "other";
  if (unchecked === userId) { unchecked = null; notify(); }
  if (now && now.userId !== userId) return "other";
  // The sign-in screen that follows says the account was deleted, not just signed out.
  markAccountDeleted(userId);
  // Only this device: the deleted account's sign-ins are already gone on the server.
  if (now) await signOut("local");
  return "done";
}

/** Checks the sign-in again for a deletion whose check is still owed. */
export async function checkDeletionAgain(): Promise<"done" | "other" | "unreadable"> {
  const userId = unchecked;
  return userId ? finishDeletion(userId) : "done";
}
