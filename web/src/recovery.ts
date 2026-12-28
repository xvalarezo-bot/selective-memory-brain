// Which sign-in is here only to choose a new password: the one a reset link made.
//
// The mark is in localStorage, beside the sign-in it is about, so every window of
// this browser goes by it: a reloaded one, a new one, one that was asleep. It is
// written just before that sign-in is stored (late-signin.ts), so no window can
// read the sign-in without it. It names the sign-in itself (signInKey: account and
// session), so it never applies to another account, or to the same account signed
// in some other way. It goes when the new password is saved, and when that sign-in
// leaves this browser.

const KEY = "password-recovery";
const CHANNEL = "password-recovery";

type Done = { type: "recovery-done"; userId: string; key?: string };

/** Resets that this page knows are over: late news of their link starts nothing again. */
const over = new Set<string>();
/** For a browser that keeps nothing: this page alone. */
let here: string | null = null;

/** The sign-in that still has to choose a new password, or null. */
export function resetPending(): string | null {
  let key = here;
  try { key = localStorage.getItem(KEY); } catch { /* nothing is kept */ }
  return key && !over.has(key) ? key : null;
}
export function resetStarted(key: string) {
  if (over.has(key)) return;
  here = key; try { localStorage.setItem(KEY, key); } catch { /* this page only */ }
}
/** That sign-in has left this browser, or has its new password. Another one's mark is not touched. */
export function resetOver(key: string) {
  over.add(key); if (here === key) here = null;
  try { if (localStorage.getItem(KEY) === key) localStorage.removeItem(KEY); } catch { /* nothing kept */ }
}

const ofUser = (key: string | null, userId: string) => !!key && key.startsWith(`${userId}:`);
/** The page has just opened, with the sign-in `key` stored: what is marked is all it knows of. Before, the mark was each tab's own, in
 *  sessionStorage, and named the account: a tab that was choosing a new password then goes on. */
export function resetOnOpening(key: string | null | undefined) {
  over.clear();
  try {
    const old = sessionStorage.getItem(KEY); if (old === null) return;
    sessionStorage.removeItem(KEY); if (key && ofUser(key, old)) resetStarted(key);
  } catch { /* nothing kept */ }
}

function channel(): BroadcastChannel | null {
  try { return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL); } catch { return null; }
}
/** The new password for the sign-in `key` is saved: no window asks for it any more. */
export function resetSaved(key: string) {
  resetOver(key);
  const c = channel(); if (!c) return;
  c.postMessage({ type: "recovery-done", userId: key.slice(0, key.indexOf(":")), key } satisfies Done);
  c.close();
}
/** Calls `changed` with the sign-in whose reset another window started or finished. Returns the unsubscribe. */
export function onResetElsewhere(changed: (key: string) => void): () => void {
  const stored = (e: StorageEvent) => {
    if (e.key !== KEY) return;
    if (e.oldValue && e.newValue !== e.oldValue) over.add(e.oldValue);
    for (const key of [e.oldValue, e.newValue]) if (key) changed(key);
  };
  window.addEventListener("storage", stored);
  const c = channel();
  if (c) c.onmessage = (e: MessageEvent) => {
    const d = e.data as Partial<Done> | null;
    if (!d || d.type !== "recovery-done" || typeof d.userId !== "string") return;
    // A window of an app from before this names the account only.
    const key = typeof d.key === "string" ? d.key : resetPending();
    if (key && ofUser(key, d.userId)) { resetOver(key); changed(key); }
  };
  return () => { window.removeEventListener("storage", stored); c?.close(); };
}
