// Which account, in this tab, is signed in only to choose a new password after a
// reset link, and telling the other tabs once that password is saved.
//
// The mark lives in sessionStorage, so it belongs to this tab (a duplicated tab
// copies it). It holds the account's id, so it never applies to another account
// signed in later in the same tab. It is cleared the moment the new password is
// saved, before the success message, so a reload never asks again.

const KEY = "password-recovery";
const CHANNEL = "password-recovery";

type Done = { type: "recovery-done"; userId: string };

/** The account this tab is recovering, or null. */
export function recoveringAccount(storage: Storage = window.sessionStorage): string | null {
  try {
    const v = storage.getItem(KEY);
    // "1" was the mark before it named an account: it can't say whose, so it doesn't count.
    return v && v !== "1" ? v : null;
  } catch { return null; }
}

export function markRecovering(userId: string, storage: Storage = window.sessionStorage) {
  try { storage.setItem(KEY, userId); } catch { /* private mode: this visit only */ }
}

export function clearRecovering(storage: Storage = window.sessionStorage) {
  try { storage.removeItem(KEY); } catch { /* nothing kept */ }
}

/** Whether this tab should show the new-password screen to the account signed in now. */
export function isRecovering(userId: string | undefined, storage: Storage = window.sessionStorage): boolean {
  return !!userId && recoveringAccount(storage) === userId;
}

function channel(): BroadcastChannel | null {
  try { return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL); } catch { return null; }
}

/** The new password for `userId` is saved: clear this tab's mark and tell the other tabs. */
export function recoveryDone(userId: string, storage: Storage = window.sessionStorage) {
  if (recoveringAccount(storage) === userId) clearRecovering(storage);   // another account's mark is not this one's to clear
  const c = channel();
  if (!c) return;
  c.postMessage({ type: "recovery-done", userId } satisfies Done);
  c.close();
}

/**
 * Calls `onDone` when another tab saved the new password for the account this
 * tab is recovering, after clearing this tab's mark. Returns the unsubscribe.
 */
export function onRecoveryDoneElsewhere(onDone: (userId: string) => void, storage: Storage = window.sessionStorage): () => void {
  const c = channel();
  if (!c) return () => {};
  c.onmessage = (e: MessageEvent) => {
    const d = e.data as Partial<Done> | null;
    if (!d || d.type !== "recovery-done" || typeof d.userId !== "string") return;
    if (recoveringAccount(storage) !== d.userId) return;
    clearRecovering(storage);
    onDone(d.userId);
  };
  return () => c.close();
}
