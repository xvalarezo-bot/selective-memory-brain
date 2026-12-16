import type { Request, Response } from "express";

/** A fixed-window counter per key, kept in memory on this server instance.
 *  take() counts hits for a key and says how long to wait when the window is
 *  full; a refused take counts nothing. */
export class RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  constructor(readonly max: number, readonly windowMs: number) {
    if (!Number.isSafeInteger(max) || max < 1) throw new Error("a rate limit must allow at least 1");
  }

  /** 0 when the hits are allowed (and counted), else the whole seconds until
   *  the window resets. */
  take(key: string, n = 1, now = Date.now()): number {
    const h = this.hits.get(key);
    if (!h || h.reset <= now) {
      if (n > this.max) return Math.max(1, Math.ceil(this.windowMs / 1000));
      this.hits.set(key, { n, reset: now + this.windowMs });
    } else {
      if (h.n + n > this.max) return Math.max(1, Math.ceil((h.reset - now) / 1000));
      h.n += n;
    }
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    return 0;
  }
}

/** Express middleware: a fixed-window limit per key (the caller's IP unless
 *  told otherwise). Answers 429 with Retry-After when the window is full. */
export function limiter(max: number, windowMs: number, keyFor: (req: Request) => string = req => req.ip ?? "unknown") {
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
