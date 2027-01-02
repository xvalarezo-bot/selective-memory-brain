// The paid plan: how much an account may hold, buying the plan, ending it, and
// keeping up with what Stripe says about it.
//
// Off unless BILLING=on, and then every account keeps the full limit, as before.
//
// Stripe is the truth, and billing_accounts is a copy of it. An event from
// Stripe is only a knock on the door: whatever it says, the server reads the
// customer from Stripe again and saves that (20270202000000_billing says why an
// older read can't undo a newer one). So events that are sent twice, late, out
// of order or not at all need no rules of their own.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BrainError } from "./brain-core.js";
import { Stripe, StripeError, eventSubject, isLive, lastPayment, mainSubscription, planState, takesMoney, type Every, type StripeSettings } from "./stripe.js";

/** What the plan costs, in cents. The server refuses to sell a Stripe price
 *  that says anything else, so what the app shows is what is charged. */
export const PLAN: Readonly<Record<Every, number> & { currency: string }> = Object.freeze({ month: 900, year: 9000, currency: "usd" });
export const DEFAULT_FREE_MEMORIES = 1_000;
/** How many accounts stay free for good. The list itself is the database's (billing_places). */
export const KEPT_FREE = 10;

export interface BillingConfig {
  /** Whether the free limit applies and the plan is sold. Off with `stripe` set: nobody new pays, but whoever does can still cancel. */
  on: boolean;
  freeMemories: number;
  /** For how many days after a payment people can have all of it back. */
  refundDays: number;
  stripe: StripeSettings | null;
}

/** BILLING and the settings that go with it. Null: this server has nothing to do with payments. */
export function billingConfig(maxMemories: number, env: NodeJS.ProcessEnv = process.env): BillingConfig | null {
  const get = (name: string) => (env[name] ?? "").trim();
  const v = get("BILLING");
  if (v !== "" && v !== "off" && v !== "on") throw new Error("BILLING must be on or off");
  const on = v === "on";
  // A value that doesn't fit is never repeated in the error: it may be a key put in the wrong place.
  const secret = (name: string, shape: RegExp, like: string) => {
    const s = get(name);
    if (!s) throw new Error(`${on ? "BILLING=on" : "Stripe"} needs ${name} (docs/DEPLOY.md, "Charging for a plan")`);
    if (!shape.test(s)) throw new Error(`${name} must look like ${like}`);
    return s;
  };
  let stripe: StripeSettings | null = null;
  if (on || ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_MONTHLY", "STRIPE_PRICE_YEARLY"].some(get)) {
    const price = /^price_[A-Za-z0-9]+$/;
    stripe = {
      key: secret("STRIPE_SECRET_KEY", /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/, "sk_... or rk_..."),
      webhookSecret: secret("STRIPE_WEBHOOK_SECRET", /^whsec_[A-Za-z0-9+/=]+$/, "whsec_..."),
      prices: { month: secret("STRIPE_PRICE_MONTHLY", price, "price_..."), year: secret("STRIPE_PRICE_YEARLY", price, "price_...") },
    };
    if (stripe.prices.month === stripe.prices.year) throw new Error("STRIPE_PRICE_MONTHLY and STRIPE_PRICE_YEARLY must be two prices");
  }
  if (!on && !stripe) return null;
  const count = (name: string, fallback: number | null, min: number, max: number) => {
    const raw = get(name);
    if (raw === "" && fallback !== null) return fallback;
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number between ${min} and ${max}`);
    return n;
  };
  const freeMemories = count("FREE_MAX_MEMORIES", DEFAULT_FREE_MEMORIES, 1, 10_000_000);
  if (on && maxMemories && freeMemories >= maxMemories) throw new Error("FREE_MAX_MEMORIES must be below MAX_MEMORIES_PER_ACCOUNT, which is what the plan gives");
  // No default: the page that sells the plan promises this.
  const refundDays = count("BILLING_REFUND_DAYS", on ? null : 0, 0, 365);
  return { on, freeMemories, refundDays, stripe };
}

/** One account's row, as billing_plan gives it. */
interface Row {
  kept_free: boolean; customer: string | null; status: string; live: boolean; paid: boolean; money_back: boolean;
  amount: number | null; currency: string | null; every: string | null; every_count: number | null; period_end: string | null; ends_at: string | null;
}

/** What the web app shows of an account's plan. */
export interface PlanView {
  kind: "free" | "paid" | "kept_free";
  /** Active and waiting memories together: both count toward the limit. */
  used: number;
  limit: number | null; free_limit: number; paid_limit: number | null;
  /** The plan as it can be bought; null when it can't be. */
  offer: { month: number; year: number; currency: string } | null;
  refund_days: number;
  subscription: Pick<Row, "status" | "paid" | "money_back" | "amount" | "currency" | "every" | "every_count" | "period_end" | "ends_at"> | null;
  /** Whether there is a customer at Stripe, so receipts and a card to look at. */
  customer: boolean;
}

const CANT_READ = "your plan couldn't be checked just now, so nothing was saved; try again in a moment";
const NO_STRIPE = "Payments couldn't be reached just now, so nothing was changed. Try again in a moment.";
export const NOT_SOLD = "There is no plan to buy here right now.";
export const ALREADY = "This account already has a plan. Reload the page to see it.";
export const PRICE_CHANGED = "The price changed since this page was opened. Reload the page to see it.";
export const OPENING = "A payment page is already being opened for this account. Wait a moment, then try again.";
export const KEEPS_PAYING = "We couldn't make sure that nothing more will be charged to you, so your account wasn't deleted. Try again in a few minutes, or write to us.";

/** After a period's end, this long for Stripe's events to come (it retries for three days) before the server asks by itself. */
const LATE_MS = 3 * 86_400_000;
/** ...and not more often than this for one account. */
const ASK_AGAIN_MS = 10 * 60_000;
const PAGE_SECONDS = 60 * 60;
const PRICE_MS = 5 * 60_000;

/** A page people pay on is only ever Stripe's. */
function stripePage(url: unknown): string {
  let u: URL | null = null;
  try { u = new URL(String(url)); } catch { /* below */ }
  if (u?.protocol !== "https:" || !u.hostname.endsWith(".stripe.com") || u.username || u.password) throw new StripeError(0, "unexpected_page");
  return u.href;
}

export class Billing {
  private readonly stripe: Stripe | null;
  private readonly prices = new Map<string, { ok: boolean; until: number }>();
  private readonly lateAsked = new Map<string, number>();
  constructor(private readonly db: SupabaseClient, readonly cfg: BillingConfig, private readonly maxMemories: number, private readonly publicUrl: string) {
    this.stripe = cfg.stripe ? new Stripe(cfg.stripe) : null;
  }

  private async rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(name, args);
    if (error) throw new Error(`${name}: ${error.message}`);
    return data as T;
  }
  private row(owner: string) { return this.rpc<Row>("billing_plan", { p_owner: owner }); }

  /** Whether the plan tables are there. */
  async readable(): Promise<boolean> {
    return this.row("00000000-0000-0000-0000-000000000000").then(r => r?.kept_free === false, () => false);
  }

  // --------------------------------------------------------------- the limit
  /** The most memories this account may hold (0: no limit). Read at each save.
   *  If it can't be read the save is refused and nothing is lost: the database
   *  that would keep the memory is the one that didn't answer. */
  async limitFor(owner: string): Promise<number> {
    if (!this.cfg.on) return this.maxMemories;
    let r: Row;
    try { r = await this.row(owner); } catch (e) { console.error("plan unreadable", (e as Error).message); throw new BrainError(CANT_READ, 503); }
    return this.limitOf(await this.caughtUp(owner, r));
  }
  private limitOf(r: Row) { return !this.cfg.on || r.kept_free || r.paid ? this.maxMemories : this.cfg.freeMemories; }

  /** A period that ended days ago with no word from Stripe: its events aren't
   *  getting here, so ask. If Stripe can't be asked either, the last answer
   *  stands: someone who pays isn't cut off because two servers can't talk. */
  private async caughtUp(owner: string, r: Row): Promise<Row> {
    const end = r.ends_at ?? r.period_end;
    if (!r.paid || !end || Date.now() < Date.parse(end) + LATE_MS) return r;
    if ((this.lateAsked.get(owner) ?? 0) > Date.now() - ASK_AGAIN_MS) return r;
    if (this.lateAsked.size > 10_000) this.lateAsked.clear();
    this.lateAsked.set(owner, Date.now());
    try { await this.refresh(owner); return await this.row(owner); } catch { return r; }
  }

  async view(owner: string, used: number): Promise<PlanView | null> {
    const r = await this.row(owner);
    // Switched off: only whoever still has something at Stripe has anything to see.
    if (!this.cfg.on && !r.live) return null;
    const limit = this.limitOf(r);
    return {
      kind: r.kept_free ? "kept_free" : r.paid ? "paid" : "free", used,
      limit: limit || null, free_limit: this.cfg.freeMemories, paid_limit: this.maxMemories || null,
      offer: this.cfg.on && !r.kept_free && !r.live ? { month: PLAN.month, year: PLAN.year, currency: PLAN.currency } : null,
      refund_days: this.cfg.refundDays,
      subscription: r.live ? { status: r.status, paid: r.paid, money_back: r.money_back, amount: r.amount, currency: r.currency,
        every: r.every, every_count: r.every_count, period_end: r.period_end, ends_at: r.ends_at } : null,
      customer: !!r.customer && !!this.stripe,
    };
  }

  // ------------------------------------------------------------- from Stripe
  /** Reads everything about the account's customer from Stripe and saves it. */
  async refresh(owner: string): Promise<void> {
    const customer = (await this.row(owner)).customer;
    if (!customer || !this.stripe) return;
    // The number comes before the read: whoever asked later saw at least as much.
    const ticket = await this.rpc<number | null>("billing_ask", { p_owner: owner });
    if (ticket === null) return;
    const state = await this.read(customer);
    await this.rpc<boolean>("billing_save", { p_owner: owner, p_customer: customer, p_ticket: ticket, p: state });
  }

  private async subscriptions(customer: string): Promise<any[]> {
    try { return (await this.stripe!.call("GET", "subscriptions", { customer, status: "all", limit: 100 })).data ?? []; }
    catch (e) { if (e instanceof StripeError && e.missing) return []; throw e; }
  }
  private async read(customer: string) {
    const sub = mainSubscription(await this.subscriptions(customer));
    if (!isLive(sub)) return planState(sub, false);
    const last = lastPayment(sub, (await this.stripe!.call("GET", "charges", { customer, limit: 100 })).data ?? []);
    let back = last?.refunded === true;
    if (!back && last?.disputed) back = ((await this.stripe!.call("GET", "disputes", { charge: last.id, limit: 20 })).data ?? []).some(takesMoney);
    return planState(sub, back);
  }

  /** An event whose signature was checked. Resolves once what it is about is
   *  saved, so Stripe sends again what wasn't. False: not in a shape we read. */
  async event(event: any): Promise<boolean> {
    if (!this.stripe) return false;
    // Without the object itself (Stripe's "thin" kind) there is no telling whose it is.
    if (typeof event?.type !== "string" || !event.data?.object) return false;
    const about = eventSubject(event);
    if (!about) return true;
    let customer: string;
    if ("customer" in about) customer = about.customer;
    else {
      let charge: any;
      try { charge = await this.stripe.call("GET", `charges/${about.charge}`); } catch (e) { if (e instanceof StripeError && e.missing) return true; throw e; }
      const found = eventSubject({ data: { object: charge } });
      if (!found || !("customer" in found)) return true;
      customer = found.customer;
    }
    const owner = await this.ownerOf(customer);
    if (!owner) return true;
    // Deleted by hand at Stripe, for good: the account can start anew with another one.
    if (event.type === "customer.deleted") await this.rpc("billing_forget", { p_owner: owner, p_customer: customer });
    else await this.refresh(owner);
    return true;
  }

  /** Whose customer it is: the account it is tied to here. One tied to nobody
   *  may be ours all the same, if saving it failed or the database was rebuilt
   *  from a backup older than the payment; the customer itself says for which
   *  account this server made it. Anyone else's is not ours to touch. */
  private async ownerOf(customer: string): Promise<string | null> {
    const { data, error } = await this.db.from("billing_accounts").select("owner_id").eq("customer_id", customer).maybeSingle();
    if (error) throw new Error(`read a customer's account: ${error.message}`);
    if (data) return data.owner_id as string;
    let c: any;
    try { c = await this.stripe!.call("GET", `customers/${customer}`); } catch (e) { if (e instanceof StripeError && e.missing) return null; throw e; }
    const owner = c?.deleted ? null : c?.metadata?.account;
    if (typeof owner !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(owner)) return null;
    const tied = await this.rpc<string | null>("billing_customer", { p_owner: owner, p_customer: customer });
    // Deleted some other way than in the app. Not ended from here: with the wrong database behind it, this server would end everybody's.
    if (!tied) console.error(`the account of ${customer} at Stripe is gone, and it may still be paying; look at it there (docs/DEPLOY.md, "Charging for a plan")`);
    if (tied && tied !== customer) console.error("an account has a second customer at Stripe; look for customers with the same account in their metadata");
    return tied === customer ? owner : null;
  }

  // ------------------------------------------------------------------ buying
  /** The address of a Stripe page where this account can pay, for the price the
   *  page showed. One page at a time, and none while there is a plan already, so
   *  nobody pays twice. */
  async checkout(owner: string, email: string | null, every: Every, amount: unknown): Promise<string> {
    const stripe = this.stripe;
    if (!this.cfg.on || !stripe) throw new BrainError(NOT_SOLD, 404);
    if (amount !== PLAN[every]) throw new BrainError(PRICE_CHANGED, 409);
    const r = await this.row(owner);
    if (r.kept_free) throw new BrainError("This account stays free, with the full limit. There is nothing to buy.", 409);
    if (!await this.priceIsRight(every)) throw new BrainError(NOT_SOLD, 503);
    const customer = r.customer ?? await this.newCustomer(owner, email);
    const claim = randomUUID();
    const got = await this.rpc<{ claimed: boolean; checkout: string | null }>("billing_claim", { p_owner: owner, p_claim: claim });
    if (!got.claimed) throw new BrainError(OPENING, 409);
    let opened: string | null = null;
    try {
      // The page opened before can't be paid on any more. If it just was, the next lines see the plan.
      if (got.checkout) await this.closePage(got.checkout);
      await this.refresh(owner);
      if ((await this.row(owner)).live) throw new BrainError(ALREADY, 409);
      const page = await stripe.call("POST", "checkout/sessions", {
        mode: "subscription", customer, "line_items[0][price]": this.cfg.stripe!.prices[every], "line_items[0][quantity]": 1,
        // Cards (and the wallets that hold them) only: paid there and then, or not at all.
        "payment_method_types[0]": "card", expires_at: Math.floor(Date.now() / 1000) + PAGE_SECONDS,
        success_url: `${this.publicUrl}/plan?paid=1`, cancel_url: `${this.publicUrl}/plan`,
      }, `checkout-${claim}`);
      const url = stripePage(page?.url);
      // Handed over only once it is written down, so the next one can close it.
      if (!await this.rpc<boolean>("billing_claim_done", { p_owner: owner, p_claim: claim, p_checkout: page.id })) {
        await this.closePage(page.id).catch(() => {});
        throw new BrainError(OPENING, 409);
      }
      opened = url;
      return url;
    } catch (e) {
      // The customer is gone at Stripe: the next try makes a new one.
      if (e instanceof StripeError && e.missing) await this.rpc("billing_forget", { p_owner: owner, p_customer: customer }).catch(() => {});
      throw e;
    } finally {
      if (!opened) await this.rpc("billing_claim_done", { p_owner: owner, p_claim: claim, p_checkout: null }).catch(() => {});
    }
  }

  /** Closes a payment page. One that was paid, or has run out, is past closing. */
  private async closePage(id: string) {
    try { await this.stripe!.call("POST", `checkout/sessions/${id}/expire`); }
    catch (e) { if (!(e instanceof StripeError) || e.status === 0 || e.status >= 500 || e.status === 429) throw e; }
  }

  private async newCustomer(owner: string, email: string | null): Promise<string> {
    let id: string | undefined;
    // After a rebuild from a backup the account may have one that only Stripe remembers.
    if (email) id = ((await this.stripe!.call("GET", "customers", { email, limit: 100 })).data ?? []).find((c: any) => c?.metadata?.account === owner)?.id;
    id ??= (await this.stripe!.call("POST", "customers", { ...(email ? { email } : {}), "metadata[account]": owner })).id;
    const tied = await this.rpc<string | null>("billing_customer", { p_owner: owner, p_customer: id });
    if (!tied) throw new BrainError("This account was deleted.", 404);
    return tied;
  }

  /** Whether the Stripe price costs what the app says. Otherwise nothing is sold. */
  private async priceIsRight(every: Every): Promise<boolean> {
    const id = this.cfg.stripe!.prices[every], known = this.prices.get(id);
    if (known && known.until > Date.now()) return known.ok;
    const p = await this.stripe!.call("GET", `prices/${id}`);
    const ok = p?.active === true && p.type === "recurring" && p.unit_amount === PLAN[every] && p.currency === PLAN.currency
      && p.billing_scheme === "per_unit" && p.recurring?.interval === every && p.recurring.interval_count === 1 && p.recurring.usage_type === "licensed";
    if (!ok) console.error(`the Stripe price for a ${every} isn't the one the app shows, so nothing is sold; check STRIPE_PRICE_${every === "month" ? "MONTHLY" : "YEARLY"}`);
    this.prices.set(id, { ok, until: Date.now() + PRICE_MS });
    return ok;
  }

  // ------------------------------------------------------------------ ending
  /** Stops every payment to come. What was paid for stays until its period
   *  ends; a plan that isn't paid for ends now. Doing it again changes nothing. */
  async cancel(owner: string): Promise<void> {
    const customer = (await this.row(owner)).customer;
    if (!customer) return;
    if (!this.stripe) throw new BrainError(NO_STRIPE, 503);
    for (const s of (await this.subscriptions(customer)).filter(isLive)) {
      try {
        if (s.status === "active" || s.status === "trialing") {
          if (!s.cancel_at_period_end && !s.cancel_at) await this.stripe.call("POST", `subscriptions/${s.id}`, { cancel_at_period_end: true });
        } else await this.stripe.call("DELETE", `subscriptions/${s.id}`);
      } catch (e) { if (!(e instanceof StripeError) || !e.missing) throw e; }
    }
    await this.refresh(owner);
  }

  /** Stripe's own page for this customer: the card, receipts, and keeping a plan that was cancelled. */
  async portal(owner: string): Promise<string> {
    const customer = (await this.row(owner)).customer;
    if (!customer || !this.stripe) throw new BrainError("There are no payments on this account.", 404);
    return stripePage((await this.stripe.call("POST", "billing_portal/sessions", { customer, return_url: `${this.publicUrl}/plan` }))?.url);
  }

  /** Before an account is deleted: its customer at Stripe goes first, and with
   *  it every subscription and open payment page. If that can't be done while
   *  there is something to pay, the account isn't deleted: once it is gone,
   *  nobody could stop the payments from here. Returns whether a plan was ended. */
  async endForDeletion(owner: string): Promise<boolean> {
    const r = await this.row(owner);
    if (!r.customer) return false;
    if (!this.stripe) { if (r.live) throw new BrainError(KEEPS_PAYING, 503); return false; }
    try {
      const { data, error } = await this.db.from("billing_accounts").select("checkout_id").eq("owner_id", owner).maybeSingle();
      if (error) throw new Error(error.message);
      if (data?.checkout_id) await this.closePage(data.checkout_id);
      try { await this.stripe.call("DELETE", `customers/${r.customer}`); } catch (e) { if (!(e instanceof StripeError) || !e.missing) throw e; }
      await this.rpc("billing_forget", { p_owner: owner, p_customer: r.customer });
    } catch (e) { console.error("a plan couldn't be ended for a deletion", (e as Error).message); throw new BrainError(KEEPS_PAYING, 503); }
    return r.live;
  }
}

/** Stripe's trouble, said the way the web app shows it. Anything else is passed on. */
export function plainly(e: unknown): unknown {
  if (!(e instanceof StripeError)) return e;
  console.error("payments:", e.message);
  return new BrainError(NO_STRIPE, 503);
}
