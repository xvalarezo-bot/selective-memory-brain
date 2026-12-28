// Request limits per account, held across every server instance.
//
// Each limit is counted twice. This server's own count (RateLimiter) answers
// first, without a wait, so a flood from one account is stopped before it costs
// a database call. Then the count every server shares (20270124000000) decides,
// so an account gets each limit once, however many instances run.
//
// If the shared count can't be read, the request goes on under this server's
// own count, as it did before there was a shared one. These limits keep one
// account from crowding out the rest; refusing everybody because the count is
// away would do that harm to all of them. What costs money fails the other way
// (openai-spend.ts).
//
// Limits per address, from before anyone is known, stay per instance: sharing
// them would mean keeping people's addresses in the database (limiter.ts).

import type { Request, Response } from "express";
import type { SupabaseClient } from "@supabase/supabase-js";
import { RateLimiter } from "./limiter.js";

export interface AccountLimit { kind: string; max: number; windowMs: number }
/** The shared count is given up after this long. */
const SHARED_MS = 1_000;

export class AccountLimits {
  private readonly own = new Map<string, RateLimiter>();
  private toldAt = 0;
  constructor(private db: SupabaseClient, private sharedMs = SHARED_MS) {}

  /** This server's own count: 0 when allowed (and counted), else the seconds to wait. */
  here(l: AccountLimit, owner: string, n = 1): number {
    let own = this.own.get(l.kind);
    if (!own) this.own.set(l.kind, own = new RateLimiter(l.max, l.windowMs));
    return own.take(owner, n);
  }

  /** The count all servers share, for limits this server already allowed, in one call. */
  async everywhere(owner: string, hits: readonly (readonly [AccountLimit, number])[]): Promise<number> {
    try {
      const { data, error } = await this.db.rpc("account_limits_take", {
        p_owner: owner, p_hits: hits.map(([l, n]) => ({ kind: l.kind, n, max: l.max, window_ms: l.windowMs })),
      }).abortSignal(AbortSignal.timeout(this.sharedMs));
      if (!error && Number.isSafeInteger(data) && data >= 0) return data;
    } catch { /* below */ }
    if (Date.now() - this.toldAt > 60_000) { this.toldAt = Date.now(); console.warn("the shared request limits could not be read; this server counts alone"); }
    return 0;
  }

  /** Both: 0 when allowed, else the seconds to wait. */
  async take(l: AccountLimit, owner: string, n = 1): Promise<number> {
    return this.here(l, owner, n) || this.everywhere(owner, [[l, n]]);
  }

  /** Express middleware: answers 429 with Retry-After when the limit is reached. */
  guard(l: AccountLimit, ownerOf: (req: Request) => string) {
    return (req: Request, res: Response, next: (err?: unknown) => void) => {
      this.take(l, ownerOf(req)).then(wait => {
        if (!wait) return next();
        res.set("Retry-After", String(wait)).status(429).json({ error: "too_many_requests", retry_after: wait });
      }).catch(next);
    };
  }
}
