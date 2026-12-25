import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import type { Request, Response } from "express";

/** How many keys one limiter counts one by one (about 145 bytes each, so about 7 MB). */
export const MAX_LIMITER_KEYS = 50_000;
/** Counts shared by the keys that come once it is full. */
const SHARED_COUNTS = 1024;

interface Count { n: number; reset: number }

/** A fixed-window counter per key, kept in memory on this server instance.
 *  take() counts hits for a key and says how long to wait when the window is
 *  full; a refused take counts nothing.
 *
 *  It never holds more than `maxKeys` counts. When that many are live, the
 *  ones it has stay as they are and a new key shares a count with others.
 *  Making room by dropping a live count would let someone with many addresses
 *  wipe out the very count that is stopping them, and refusing every new key
 *  would let them lock everyone out. Sharing means a flood can at worst fill
 *  the shared counts, and only until their window ends. */
export class RateLimiter {
  // Every window is as long as the next, and a count is put at the end when its
  // window starts, so the first ones in the map are always the first to end.
  private hits = new Map<string, Count>();
  private shared = new Map<number, Count>();
  constructor(readonly max: number, readonly windowMs: number, readonly maxKeys = MAX_LIMITER_KEYS) {
    if (!Number.isSafeInteger(max) || max < 1) throw new Error("a rate limit must allow at least 1");
  }

  /** 0 when the hits are allowed (and counted), else the whole seconds until
   *  the window resets. */
  take(key: string, n = 1, now = Date.now()): number {
    this.dropEnded(now);
    const own = this.hits.get(key);
    const h = own ?? (this.hits.size >= this.maxKeys ? this.shared.get(sharedSlot(key)) : undefined);
    if (!h || h.reset <= now) {
      if (n > this.max) return Math.max(1, Math.ceil(this.windowMs / 1000));
      const fresh = { n, reset: now + this.windowMs };
      if (own) this.hits.delete(key);   // so it goes to the end
      if (this.hits.size < this.maxKeys) this.hits.set(key, fresh); else this.shared.set(sharedSlot(key), fresh);
    } else {
      if (h.n + n > this.max) return Math.max(1, Math.ceil((h.reset - now) / 1000));
      h.n += n;
    }
    return 0;
  }

  /** Gives one hit back, if its window is still the current one. */
  giveBack(key: string, now = Date.now()) {
    const h = this.hits.get(key) ?? this.shared.get(sharedSlot(key));
    if (h && h.reset > now && h.n > 0) h.n--;
  }

  /** Counts kept now. */
  get size() { return this.hits.size + this.shared.size; }

  /** Drops counts whose window has ended. They come first, so this stops at
   *  the first live one: each count is looked at once, however many there are. */
  private dropEnded(now: number) {
    for (const [k, v] of this.hits) { if (v.reset > now) break; this.hits.delete(k); }
  }
}
function sharedSlot(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0) % SHARED_COUNTS;
}

/** The key an address is counted under. An IPv6 customer is handed a whole
 *  block of addresses (a /64 or more) and can use a new one for every request,
 *  so IPv6 is counted by its /64. */
export function addressKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const v6 = ip.split("%")[0].toLowerCase();
  if (!isIPv6(v6)) return ip;
  const v4 = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (v4) return v4[1];
  const [head, tail] = v6.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":") : [];
    // An IPv4 ending ("1.2.3.4") stands for two groups.
    const missing = 8 - groups.length - after.length - (after.at(-1)?.includes(".") ? 1 : 0);
    groups.push(...Array(Math.max(0, missing)).fill("0"), ...after);
  }
  return `${groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** How long a credential that was accepted skips the per-address count. */
const KNOWN_MS = 15 * 60_000;
const KNOWN_MAX = 10_000;

/** Looks up who a token or session belongs to, and limits how often one
 *  address may present ones that turn out to be wrong: each costs a lookup.
 *
 *  Only wrong ones count, and a credential accepted in the last few minutes
 *  is always looked up. Many people can share an address (the apps of one AI
 *  provider do), so one caller's bad tokens must not lock the others out.
 *  Being known only skips the count: every request is still looked up, so a
 *  revoked token stops working at once. */
export class SignInLookups {
  private readonly wrong: RateLimiter;
  private readonly known = new Map<string, number>();
  constructor(wrongPerMinute: number) { this.wrong = new RateLimiter(wrongPerMinute, 60_000); }

  /** The caller, or null when nobody has this credential; `wait` (seconds)
   *  when the address has presented too many wrong ones to look up another. */
  async find<T>(address: string, credential: string | null, lookup: () => Promise<T | null>): Promise<{ caller: T | null; wait: number }> {
    if (!credential) return { caller: null, wait: 0 };
    // Kept as a hash, so no credential stays in memory.
    const key = createHash("sha256").update(credential).digest("hex");
    const known = (this.known.get(key) ?? 0) > Date.now();
    if (!known) {
      // Counted before the lookup, so many at once can't all get past the count.
      const wait = this.wrong.take(address);
      if (wait) return { caller: null, wait };
    }
    const caller = await lookup().catch(() => null);
    this.known.delete(key);
    if (caller) {
      if (!known) this.wrong.giveBack(address);
      this.known.set(key, Date.now() + KNOWN_MS);
      if (this.known.size > KNOWN_MAX) this.known.delete(this.known.keys().next().value!);   // the one used longest ago
    }
    return { caller, wait: 0 };
  }
}

/** Express middleware: a fixed-window limit per key (the caller's address unless
 *  told otherwise). Answers 429 with Retry-After when the window is full. */
export function limiter(max: number, windowMs: number, keyFor: (req: Request) => string = req => addressKey(req.ip)) {
  return limitWith(new RateLimiter(max, windowMs), keyFor);
}

/** The same, with a limiter that other routes can share. */
export function limitWith(l: RateLimiter, keyFor: (req: Request) => string) {
  return (req: Request, res: Response, next: () => void) => {
    const wait = l.take(keyFor(req));
    if (wait) { res.set("Retry-After", String(wait)).status(429).json({ error: "too_many_requests", retry_after: wait }); return; }
    next();
  };
}
