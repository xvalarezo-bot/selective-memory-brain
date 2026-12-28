// A friend's QR code or share link opens /add#i=<code>. The code rides in the
// fragment, so it never reaches the server's logs or another site's Referer.
// It is taken out of the address as soon as the app starts and kept on this
// device until the person has signed in (or signed up) and chosen what to do
// with it. The server checks the code again when it is used, so a code that
// ran out or was revoked meanwhile simply stops working.

const KEY = "pending-invite";
/** How long a code waits on this device for sign-up to finish. */
const KEEP_MS = 24 * 60 * 60 * 1000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function store(): Storage | null { try { return window.localStorage; } catch { return null; } }

/** Run once when the app starts: moves a code out of the address into this device. */
export function captureInvite(loc: Location = window.location) {
  if (loc.pathname !== "/add" || !loc.hash) return;
  const code = new URLSearchParams(loc.hash.slice(1)).get("i");
  window.history.replaceState(window.history.state, "", loc.pathname + loc.search);
  if (code && TOKEN_RE.test(code)) store()?.setItem(KEY, JSON.stringify({ code, until: Date.now() + KEEP_MS }));
}

/** The code waiting on this device, if any. */
export function pendingInvite(): string | null {
  try {
    const saved = JSON.parse(store()?.getItem(KEY) ?? "null") as { code?: string; until?: number } | null;
    if (saved?.code && TOKEN_RE.test(saved.code) && (saved.until ?? 0) > Date.now()) return saved.code;
  } catch { /* fall through */ }
  clearInvite();
  return null;
}

/** With `code`, only that one: another may have been opened since. */
export function clearInvite(code?: string) { if (code === undefined || pendingInvite() === code) store()?.removeItem(KEY); }
