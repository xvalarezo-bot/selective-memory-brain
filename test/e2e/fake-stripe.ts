// A stand-in for Stripe: the few things src/stripe.ts asks, over HTTP, with
// made-up customers and payments. Nothing here reaches Stripe, and the keys are
// not keys. It checks what real Stripe checks where a mistake of ours would
// otherwise pass: the key, unknown customers, a page that is past closing.
import { createServer, type Server } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { BillingConfig } from "../../src/billing.js";

const id = (kind: string) => `${kind}_${randomUUID().replaceAll("-", "")}`;
export const nowS = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;

export interface Asked { method: string; path: string; params: Record<string, string>; once: string | null }

export class FakeStripe {
  readonly key = "sk_test_madeup";
  readonly webhookSecret = "whsec_madeup";
  readonly priceIds = { month: "price_month", year: "price_year" };
  customers = new Map<string, any>();
  subs = new Map<string, any>();
  charges: any[] = [];
  disputes: any[] = [];
  pages = new Map<string, any>();
  prices = new Map<string, any>();
  asked: Asked[] = [];
  /** Answers instead of the real thing when it returns a status (0: no answer at all). Runs after the request is noted, and may wait. */
  trouble: (a: Asked) => number | undefined | Promise<number | undefined | void> | void = () => undefined;
  /** Runs once the answer is made, before it is sent: for answers that come late. */
  late: (a: Asked) => Promise<void> | void = () => undefined;
  private server!: Server;
  base = "";

  constructor() { this.resetPrices(); }
  resetPrices() {
    for (const [every, amount] of [["month", 900], ["year", 9000]] as const)
      this.prices.set(this.priceIds[every], { id: this.priceIds[every], object: "price", active: true, type: "recurring", billing_scheme: "per_unit",
        unit_amount: amount, currency: "usd", recurring: { interval: every, interval_count: 1, usage_type: "licensed" } });
  }

  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => { void this.answer(req, Buffer.concat(chunks).toString(), res); });
    });
    await new Promise<void>(r => this.server.listen(0, "127.0.0.1", () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop() { this.server.closeAllConnections(); return new Promise<void>(r => this.server.close(() => r())); }

  config(over: Partial<BillingConfig> = {}): BillingConfig {
    return { on: true, freeMemories: 3, refundDays: 14, stripe: { key: this.key, webhookSecret: this.webhookSecret, prices: this.priceIds, apiBase: this.base }, ...over };
  }

  private async answer(req: any, body: string, res: any) {
    const url = new URL(req.url, "http://x");
    const params = Object.fromEntries(req.method === "GET" ? url.searchParams : new URLSearchParams(body));
    const a: Asked = { method: req.method, path: url.pathname.replace(/^\/v1\//, ""), params, once: req.headers["idempotency-key"] ?? null };
    this.asked.push(a);
    const bad = await this.trouble(a);
    if (bad === 0) return void req.socket.destroy();
    let out: [number, any];
    if (req.headers.authorization !== `Bearer ${this.key}`) out = [401, { error: { code: "invalid_key" } }];
    else if (!req.headers["stripe-version"]) out = [400, { error: { code: "no_version" } }];
    else out = bad ? [bad, { error: { code: "made_up_trouble", message: "secret detail" } }] : this.does(a);
    await this.late(a);
    res.writeHead(out[0], { "Content-Type": "application/json" }).end(JSON.stringify(out[1]));
  }

  private does(a: Asked): [number, any] {
    const missing: [number, any] = [404, { error: { code: "resource_missing" } }];
    const noCustomer: [number, any] = [400, { error: { code: "resource_missing" } }];
    const list = (data: any[]): [number, any] => [200, { object: "list", data: data.slice(0, Number(a.params.limit ?? 10)), has_more: false }];
    const alive = (c: string) => this.customers.has(c) && !this.customers.get(c).deleted;
    const [kind, one, more] = a.path.split("/");
    const at = `${a.method} ${kind}${one ? "/:id" : ""}${more ? `/${more}` : ""}`;
    switch (at) {
      case "GET prices/:id": return this.prices.has(one) ? [200, this.prices.get(one)] : missing;
      case "GET customers": return list([...this.customers.values()].filter(c => !c.deleted && c.email === a.params.email));
      case "POST customers": return [200, this.customer(a.params["metadata[account]"], a.params.email)];
      case "GET customers/:id": return this.customers.has(one) ? [200, this.customers.get(one)] : missing;
      case "DELETE customers/:id": {
        if (!alive(one)) return missing;
        this.customers.set(one, { id: one, object: "customer", deleted: true });
        for (const s of this.subs.values()) if (s.customer === one && s.status !== "canceled") { s.status = "canceled"; s.canceled_at = nowS(); }
        return [200, { id: one, object: "customer", deleted: true }];
      }
      case "GET subscriptions": return alive(a.params.customer) ? list([...this.subs.values()].filter(s => s.customer === a.params.customer)) : noCustomer;
      case "POST subscriptions/:id": {
        const s = this.subs.get(one);
        if (!s || s.status === "canceled") return missing;
        if (a.params.cancel_at_period_end === "true") s.cancel_at_period_end = true;
        return [200, s];
      }
      case "DELETE subscriptions/:id": {
        const s = this.subs.get(one);
        if (!s || s.status === "canceled") return missing;
        s.status = "canceled";
        return [200, s];
      }
      case "GET charges": return list(this.charges.filter(c => c.customer === a.params.customer).sort((x, y) => y.created - x.created));
      case "GET charges/:id": { const c = this.charges.find(x => x.id === one); return c ? [200, c] : missing; }
      case "GET disputes": return list(this.disputes.filter(d => d.charge === a.params.charge));
      case "POST checkout/:id": {
        if (!alive(a.params.customer)) return noCustomer;
        const s = { id: id("cs_test"), object: "checkout.session", status: "open", customer: a.params.customer, price: a.params["line_items[0][price]"],
          expires_at: Number(a.params.expires_at), url: "" };
        s.url = `https://checkout.stripe.com/c/pay/${s.id}`;
        this.pages.set(s.id, s);
        return [200, s];
      }
      case "POST checkout/:id/": return missing;
      case "POST billing_portal/:id": return alive(a.params.customer) ? [200, { url: `https://billing.stripe.com/p/session/${a.params.customer}` }] : noCustomer;
    }
    const expire = /^checkout\/sessions\/([^/]+)\/expire$/.exec(a.path);
    if (a.method === "POST" && expire) {
      const s = this.pages.get(expire[1]);
      if (!s) return missing;
      if (s.status !== "open") return [400, { error: { code: "checkout_session_not_open" } }];
      s.status = "expired";
      return [200, s];
    }
    return [404, { error: { code: `not_made_up: ${at}` } }];
  }

  // ------------------------------------------------------- what people do there
  customer(account: string, email?: string) {
    const c = { id: id("cus"), object: "customer", email: email ?? null, metadata: account ? { account } : {}, created: nowS() };
    this.customers.set(c.id, c);
    return c;
  }
  /** Someone pays on the page that was opened. Throws if it can't be paid on any more, as Stripe's page would say. */
  pay(pageUrl: string) {
    const page = this.pages.get(pageUrl.split("/").at(-1)!);
    if (!page || page.status !== "open" || this.customers.get(page.customer)?.deleted) throw new Error("this page can't be paid on");
    page.status = "complete";
    return this.subscribe(page.customer, page.price === this.priceIds.year ? "year" : "month");
  }
  subscribe(customer: string, every: "month" | "year" = "month", over: Record<string, unknown> = {}) {
    const start = nowS();
    const s: any = { id: id("sub"), object: "subscription", customer, status: "active", created: start, cancel_at_period_end: false, cancel_at: null,
      items: { data: [{ current_period_end: start + (every === "year" ? 365 : 30) * DAY, price: this.prices.get(this.priceIds[every]) }] }, ...over };
    this.subs.set(s.id, s);
    return { sub: s, charge: this.charge(customer) };
  }
  charge(customer: string, over: Record<string, unknown> = {}) {
    const c = { id: id("ch"), object: "charge", customer, status: "succeeded", paid: true, refunded: false, disputed: false, created: nowS(), amount: 900, ...over };
    this.charges.push(c);
    return c;
  }
  dispute(charge: any, status: string) {
    charge.disputed = true;
    const d = { id: id("dp"), object: "dispute", charge: charge.id, status };
    this.disputes.push(d);
    return d;
  }

  // ---------------------------------------------------------------- its events
  event(type: string, object: unknown) { return { id: id("evt"), object: "event", type, created: nowS(), data: { object } }; }
  sign(body: string, over: { t?: number; secret?: string; scheme?: string } = {}) {
    const t = over.t ?? nowS();
    return `t=${t},${over.scheme ?? "v1"}=${createHmac("sha256", over.secret ?? this.webhookSecret).update(`${t}.${body}`).digest("hex")}`;
  }
  async send(server: string, event: unknown, over: { signature?: string | null; body?: string } = {}) {
    const body = over.body ?? JSON.stringify(event);
    const signature = over.signature === undefined ? this.sign(body) : over.signature;
    const r = await fetch(`${server}/stripe/webhook`, { method: "POST", body, headers: { "Content-Type": "application/json", ...(signature ? { "Stripe-Signature": signature } : {}) } });
    return { status: r.status, text: await r.text() };
  }
}
