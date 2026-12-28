// Which sign-in came last in this browser.
//
// Every window of this browser shares one stored sign-in, but a window may hear of
// a change late (it was asleep, or busy), hear an old one again (the auth client
// says who is signed in whenever a window opens or is looked at), or hear of one
// before it can read it. So news alone doesn't tell which sign-in is the last, and
// neither does the storage. The window that writes or removes the sign-in tells the
// others when it did, and the latest of those is the one that counts, in whatever
// order they arrive.
//
// It tells them just before the auth client's news of it goes out. A window that still
// runs an app from before this doesn't tell the time: its news counts as new when it is
// first heard, and what was heard before stays old.

/** A sign-in, as signInKey names it; null when nobody is signed in. */
export type Who = string | null;
export interface Written { key: Who; at: number }

export class SignInOrder {
  private at = new Map<Who, number>();
  /** Those whose time is only when this window first heard of them. */
  private guessed = new Set<Who>();
  /** Sign-outs whose time has come but not yet the auth client's news of them: every sign-out has the same name. */
  private outs = 0;
  /** When the last sign-out was, of those whose time is known. */
  private lastOut = 0;
  constructor(first: Who = null) { this.restart(first); }

  /** The page has just opened, with this sign-in stored. */
  restart(first: Who) { this.at = new Map([[first, 0]]); this.guessed.clear(); this.outs = this.lastOut = 0; }
  /** Of two written in the same millisecond, every window takes the same one. */
  last(): Who { let key: Who = null, top = -1; for (const [k, t] of this.at) if (t > top || (t === top && `${k}` > `${key}`)) { key = k; top = t; } return key; }
  /** Later than all this window knows of, also if the clock was set back. */
  private next() { return Math.max(Date.now(), this.at.get(this.last())! + 1); }

  /** This window has just written `key` to the storage, or removed what was there (null). Gives what to tell the others. */
  wrote(key: Who): Written {
    const at = this.next();
    this.at.set(key, at); this.guessed.delete(key);
    if (key === null) { this.outs++; this.lastOut = at; }
    return { key, at };
  }
  /** Another window says when it wrote. */
  told({ key, at }: Written) {
    const guess = this.guessed.delete(key);
    if (key !== null) { this.at.set(key, at); return; }
    this.lastOut = Math.max(at, this.lastOut); this.at.set(null, this.lastOut);
    if (!guess) this.outs++;
  }
  /** The auth client says that `key` is signed in, or that nobody is. `now`: the page reads just that from the storage, and waits for nothing else. */
  heard(key: Who, now: boolean) {
    if (key === null && this.outs) { this.outs--; return; }
    if (key !== null && this.at.has(key) && !(now && this.last() !== key)) return;
    if (key === null && this.last() === null) return;
    const at = this.next();
    this.at.set(key, at); this.guessed.add(key);
  }
}

const isWritten = (d: any): d is Written => !!d && (d.key === null || typeof d.key === "string") && Number.isFinite(d.at);
/** The windows of this browser tell each other when they wrote, apart from the auth client's own news. */
export function orderBetweenWindows(order: SignInOrder, name: string, onTold: () => void): (key: Who) => void {
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(name);
    channel.onmessage = e => { if (isWritten(e.data)) { order.told(e.data); onTold(); } };
    (channel as { unref?: () => void }).unref?.();   // a test's process doesn't wait for it
  } catch { /* no channel: the news counts as it is heard */ }
  return key => { const w = order.wrote(key); try { channel?.postMessage(w); } catch { /* closed */ } };
}
