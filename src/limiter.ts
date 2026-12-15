import type { Request, Response } from "express";

/** Simple fixed-window limiter per key, kept in memory. */
export function limiter(max: number, windowMs: number, keyFor: (req: Request) => string = req => req.ip ?? "unknown") {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: () => void) => {
    const now = Date.now();
    const key = keyFor(req);
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) { res.status(429).json({ error: "too_many_requests" }); return; }
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}
