// The few things this server asks Stripe, over its HTTP API, and the check that
// an event really came from Stripe. No card detail ever passes through here:
// people type those on Stripe's own pages.

import { createHmac, timingSafeEqual } from "node:crypto";

export interface StripeSettings {
  key: string;
  webhookSecret: string;
  /** The prices sold, by how often they renew. */
  prices: Record<Every, string>;
  /** Tests only: a stand-in for api.stripe.com. Never read from the environment, so the key can't be sent elsewhere by a setting. */
  apiBase?: string;
}
export type Every = "month" | "year";

/** The shape of every answer is fixed by this version, whatever the account's own default is. */
const VERSION = "2025-03-31.basil";
const WAIT_MS = 8_000;

/** Stripe said no, or didn't answer. The message holds Stripe's code at most,
 *  never the key, an address or what was sent. */
export class StripeError extends Error {
  /** `status` 0: no answer, so it may or may not have been done. */
  constructor(readonly status: number, readonly code: string | null) { super(`Stripe answered ${status}${code ? ` (${code})` : ""}`); }
  /** The thing asked about isn't there (any more). */
  get missing() { return this.status === 404 || this.code === "resource_missing"; }
}

type Value = string | number | boolean;
export class Stripe {
  constructor(private readonly settings: StripeSettings) {}

  async call(method: "GET" | "POST" | "DELETE", path: string, params: Record<string, Value> = {}, once?: string): Promise<any> {
    const form = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const query = method === "GET" && form.size ? `?${form}` : "";
    let res: Response, body: any;
    try {
      res = await fetch(`${this.settings.apiBase ?? "https://api.stripe.com"}/v1/${path}${query}`, {
        method, redirect: "error", signal: AbortSignal.timeout(WAIT_MS),
        headers: { Authorization: `Bearer ${this.settings.key}`, "Stripe-Version": VERSION,
          ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...(once ? { "Idempotency-Key": once } : {}) },
        ...(method === "POST" ? { body: form.toString() } : {}),
      });
      body = await res.json();
    } catch { throw new StripeError(0, null); }
    if (!res.ok) throw new StripeError(res.status, typeof body?.error?.code === "string" ? body.error.code.slice(0, 60) : null);
    return body;
  }
}

/** How old a signed event may be, as in Stripe's own libraries. */
export const SIGNATURE_SECONDS = 300;

/** Whether the header looks like one Stripe would send now, before any of the body is read. */
export function signatureHeader(header: string | undefined, now = Date.now()): { t: number; v1: string[] } | null {
  if (!header || header.length > 4000) return null;
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const at = part.indexOf("="), name = part.slice(0, at).trim(), value = part.slice(at + 1).trim();
    if (name === "t") { if (t !== null || !/^\d{1,12}$/.test(value)) return null; t = Number(value); }
    // v0 is Stripe's fake scheme for tests, and anything else is only there to help with debugging.
    if (name === "v1" && /^[0-9a-f]{64}$/.test(value)) v1.push(value);
  }
  return t !== null && v1.length && v1.length <= 10 && Math.abs(now / 1000 - t) <= SIGNATURE_SECONDS ? { t, v1 } : null;
}

/** The event, if the exact bytes that came were signed with our secret in the last few minutes; else null. */
export function verifiedEvent(raw: Buffer, header: string | undefined, secret: string, now = Date.now()): any {
  const h = signatureHeader(header, now);
  if (!h) return null;
  const want = createHmac("sha256", secret).update(`${h.t}.`).update(raw).digest();
  // Every one is compared: while the secret is being changed Stripe signs with both.
  if (!h.v1.map(v => timingSafeEqual(Buffer.from(v, "hex"), want)).some(Boolean)) return null;
  try { return JSON.parse(raw.toString("utf8")); } catch { return null; }
}

// ------------------------------------------------------------- what it means

/** A subscription that hasn't ended: there may be more payments, so there must not be a second one. */
const LIVE = new Set(["trialing", "active", "past_due", "unpaid", "paused", "incomplete"]);
/** ...and one that counts as paid for. past_due: a renewal failed and Stripe is still trying, so nothing is taken away yet. */
const PAID = new Set(["trialing", "active", "past_due"]);
export const isLive = (sub: any) => LIVE.has(sub?.status);

/** The copy of a customer's state that billing_save keeps. */
export interface PlanState {
  status: string; live: boolean; paid: boolean; money_back: boolean;
  amount: number | null; currency: string | null; every: string | null; every_count: number | null;
  period_end: string | null; ends_at: string | null;
}
export const NO_PLAN: PlanState = { status: "none", live: false, paid: false, money_back: false,
  amount: null, currency: null, every: null, every_count: null, period_end: null, ends_at: null };

const iso = (s: unknown) => typeof s === "number" && s > 0 ? new Date(s * 1000).toISOString() : null;

/** The subscription that counts, of all a customer ever had. */
export function mainSubscription(subs: any[]): any {
  const rank = (s: any) => PAID.has(s.status) ? 2 : LIVE.has(s.status) ? 1 : 0;
  return [...subs].filter(s => typeof s?.status === "string").sort((a, b) => rank(b) - rank(a) || (b.created ?? 0) - (a.created ?? 0))[0] ?? null;
}
/** The newest payment made for it, or null. A customer is one account's alone,
 *  so a payment from before it was for an earlier subscription (the first one
 *  is made at the same moment, give or take). */
export function lastPayment(sub: any, charges: any[]): any {
  return charges.filter(c => c?.status === "succeeded" && c.paid && c.created >= (sub.created ?? 0) - 600).sort((a, b) => b.created - a.created)[0] ?? null;
}

/** What a subscription comes to. `back`: its last payment was refunded in full, or is disputed. */
export function planState(sub: any, back: boolean): PlanState {
  if (!sub) return NO_PLAN;
  const item = sub.items?.data?.[0], price = item?.price;
  const live = isLive(sub);
  const end = item?.current_period_end ?? sub.current_period_end;
  return {
    status: sub.status.slice(0, 40), live, paid: PAID.has(sub.status) && !back, money_back: live && back,
    amount: Number.isSafeInteger(price?.unit_amount) ? price.unit_amount : null, currency: price?.currency ?? null,
    every: price?.recurring?.interval ?? null, every_count: price?.recurring?.interval_count ?? null,
    period_end: iso(end),
    // Cancelled from here sets cancel_at_period_end; Stripe's own page may set cancel_at instead.
    ends_at: live ? iso(sub.cancel_at) ?? (sub.cancel_at_period_end ? iso(end) : null) : null,
  };
}

/** Disputes that took the money back, or may yet: an early inquiry hasn't, and one that was won gave it back. */
export const takesMoney = (dispute: any) => ["needs_response", "under_review", "lost"].includes(dispute?.status);

/** The Stripe customer an event is about. A dispute names only its charge. */
export function eventSubject(event: any): { customer: string } | { charge: string } | null {
  const o = event?.data?.object;
  if (!o || typeof o !== "object") return null;
  const id = (v: any) => typeof v === "string" ? v : typeof v?.id === "string" ? v.id : null;
  const customer = o.object === "customer" ? id(o) : id(o.customer);
  if (customer && /^cus_[A-Za-z0-9]{1,200}$/.test(customer)) return { customer };
  const charge = o.object === "dispute" ? id(o.charge) : null;
  return charge && /^(ch|py)_[A-Za-z0-9]{1,200}$/.test(charge) ? { charge } : null;
}
