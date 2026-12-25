// How much request body this server takes in at once.
//
// A JSON body can take many times its own size in memory once it is parsed
// (small nested values: about 28 times), so the size limit on one request is
// not enough by itself. Bodies are read only after the caller is known (see
// app.ts), and the ones being worked on are counted here: per account while
// they arrive, and across the server once they are about to be parsed. A body
// that doesn't fit is refused with "busy", and nothing in it is parsed.

import express from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";

const KB = 1024, MB = 1024 * 1024;

/** Bodies over this many bytes count as large. Everyday calls are far smaller. */
export const LARGE_BODY = 256 * KB;
/** The largest body taken when the request doesn't say how long it is. */
export const UNSIZED_BODY_LIMIT = 1 * MB;

export interface BodyLimits {
  /** Bytes one account may have on their way in at once. */
  arrivingPerAccount: number;
  /** Large bodies being worked on, across the server: one of the largest size, or several smaller ones. */
  large: number;
  /** Small bodies being worked on, across the server and for one account.
   *  Counted apart, so someone's big import never stops everyday calls. */
  small: number;
  smallPerAccount: number;
}
export const DEFAULT_BODY_LIMITS: Readonly<BodyLimits> = Object.freeze({
  arrivingPerAccount: 12 * MB, large: 10 * MB, small: 4 * MB, smallPerAccount: 1 * MB,
});

/** The body was refused unparsed because too much is being worked on already. */
export class BodyBusy extends Error {
  readonly type = "body.busy";
  readonly status: number;
  /** `account`: this account's own requests fill its share; else the server's are full. */
  constructor(account: boolean) {
    super(account ? "this account is sending too much at once; try again in a few seconds" : "the server is busy with other large requests; try again in a few seconds");
    this.status = account ? 429 : 503;
  }
}
export const BUSY_RETRY_SECONDS = 2;

/** One request's body, counted from when it starts to arrive until the answer
 *  is sent and the work on it is over. */
export class BodyHold {
  private phase: "arriving" | "parsed" | "done" = "arriving";
  private work = 0;
  private closed = false;
  constructor(private readonly budget: BodyBudget, private readonly account: string, private bytes: number) {}

  /** The whole body is here and is about to be parsed: count its real size. Throws BodyBusy when it doesn't fit. */
  parse(bytes: number) {
    if (this.phase !== "arriving") return;
    this.budget.arrived(this.account, this.bytes);
    this.phase = "done";
    this.budget.take(this.account, bytes);
    this.bytes = bytes;
    this.phase = "parsed";
  }
  /** Work that still uses the body, even if the answer goes out (or the caller leaves) before it ends. */
  until(work: Promise<unknown>) {
    this.work++;
    const over = () => { this.work--; this.settle(); };
    work.then(over, over);
  }
  /** The answer went out, or the caller left. */
  close() { this.closed = true; this.settle(); }
  private settle() {
    if (!this.closed || this.work > 0 || this.phase === "done") return;
    if (this.phase === "arriving") this.budget.arrived(this.account, this.bytes); else this.budget.give(this.account, this.bytes);
    this.phase = "done";
  }
}

export class BodyBudget {
  private readonly arriving = new Map<string, number>();
  private readonly smallBy = new Map<string, number>();
  private large = 0;
  private small = 0;
  constructor(private readonly limits: BodyLimits = DEFAULT_BODY_LIMITS) {}

  /** Starts counting a body of `bytes`. Throws BodyBusy when the account has too much on its way already. */
  open(account: string, bytes: number): BodyHold {
    const now = this.arriving.get(account) ?? 0;
    if (now + bytes > this.limits.arrivingPerAccount) throw new BodyBusy(true);
    this.arriving.set(account, now + bytes);
    return new BodyHold(this, account, bytes);
  }
  arrived(account: string, bytes: number) { lower(this.arriving, account, bytes); }
  take(account: string, bytes: number) {
    if (bytes > LARGE_BODY) {
      if (this.large + bytes > this.limits.large) throw new BodyBusy(false);
      this.large += bytes;
      return;
    }
    const mine = this.smallBy.get(account) ?? 0;
    if (mine + bytes > this.limits.smallPerAccount) throw new BodyBusy(true);
    if (this.small + bytes > this.limits.small) throw new BodyBusy(false);
    this.smallBy.set(account, mine + bytes);
    this.small += bytes;
  }
  give(account: string, bytes: number) {
    if (bytes > LARGE_BODY) { this.large -= bytes; return; }
    lower(this.smallBy, account, bytes);
    this.small -= bytes;
  }
  /** What is counted now; all zero when nothing is being worked on. */
  inUse() { return { arriving: [...this.arriving.values()].reduce((a, b) => a + b, 0), large: this.large, small: this.small }; }
}
function lower(m: Map<string, number>, key: string, by: number) {
  const left = (m.get(key) ?? 0) - by;
  if (left > 0) m.set(key, left); else m.delete(key);
}

export type WithBody = Request & { bodyHold?: BodyHold };

/** Reads a JSON body of at most `limit` bytes, for a caller who is already
 *  known: use it only after the check of who is calling. */
export function jsonBody(budget: BodyBudget, limit: number, accountOf: (req: Request) => string): RequestHandler {
  const verify = (req: unknown, _res: unknown, buf: Buffer) => { (req as WithBody).bodyHold?.parse(buf.length); };
  const sized = express.json({ limit, verify });
  // Sent in chunks or compressed, a body's real size shows only as it is read, so less of it is taken.
  const unsized = express.json({ limit: Math.min(limit, UNSIZED_BODY_LIMIT), verify });
  return (req: WithBody, res: Response, next: NextFunction) => {
    // No body, or not JSON: nothing is read, so there is nothing to count.
    if (!req.is("application/json")) return sized(req, res, next);
    const encoded = (req.get("content-encoding") ?? "identity").toLowerCase() !== "identity";
    const said = req.get("content-length");
    const known = said !== undefined && !encoded;
    // Over the limit: the parser refuses it (413) without keeping any of it, so there is nothing to count.
    if (!known || Number(said) <= limit) {
      let hold: BodyHold;
      try { hold = budget.open(accountOf(req), known ? Number(said) : LARGE_BODY); } catch (e) { return next(e); }
      req.bodyHold = hold;
      res.once("close", () => hold.close());
    }
    (known ? sized : unsized)(req, res, next);
  };
}
