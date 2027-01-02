import { useEffect, useRef, useState } from "react";
import { useApi, type Me, type Plan } from "../api";
import { useReauth } from "../reauth";
import { useT } from "../i18n";
import { ErrorNote, navigate } from "../ui";

/** How often, and how many times, the page asks whether a payment just made is in. */
export const paidChecks = { everyMs: 2000, times: 6 };
/** Goes to a page at Stripe. Apart, so tests can look at where it would go. */
export const leave = { to: (url: string) => window.location.assign(url) };

/** The plan: how much the account holds, buying the paid plan, and ending it.
 *  People pay on Stripe's own page; nothing typed here is a payment detail. */
export function PlanPage({ me, onChange }: { me: Me; onChange: () => Promise<void> | void }) {
  const api = useApi();
  const { t, lang } = useT();
  const s = t.plan;
  // The newest of what /me and this page's own steps said.
  const [own, setOwn] = useState<{ of: Me; plan: Plan } | null>(null);
  const plan = own && own.of === me ? own.plan : me.plan;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const reauth = useReauth();
  const here = useRef(true);
  const meNow = useRef(me);
  meNow.current = me;
  const note = useRef<HTMLParagraphElement>(null), toNote = useRef(false);
  // The button that was pressed is gone, so whoever can't see the page is taken to what happened.
  useEffect(() => { if (toNote.current && notice) { toNote.current = false; note.current?.focus(); } }, [notice]);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

  // Back from Stripe's page. Its word that it was paid is only an address anyone
  // can open: the server asks Stripe, and the page says what came of it.
  const back = useRef(new URLSearchParams(window.location.search).has("paid"));
  useEffect(() => {
    if (!back.current) return;
    back.current = false;
    navigate("/plan", { replace: true });
    void (async () => {
      setNotice(s.checking);
      for (let i = 0; i < paidChecks.times && here.current; i++) {
        if (i) await new Promise(r => setTimeout(r, paidChecks.everyMs));
        if (!here.current) return;
        try {
          const { plan: now } = await api<{ plan: Plan | null }>("/billing/check", { method: "POST" });
          if (now?.kind === "paid") { if (here.current) { setOwn({ of: meNow.current, plan: now }); setNotice(s.paidNow); } void onChange(); return; }
        } catch { /* asked again below */ }
      }
      if (here.current) setNotice(s.notYet);
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!plan) return <section data-testid="plan-page"><header className="page-head"><div><h1>{s.title}</h1></div></header><p>{s.none}</p></section>;

  const n = (v: number) => v.toLocaleString("en-US");
  const money = (cents: number, currency: string) => (cents / 100).toLocaleString(lang === "es" ? "es-US" : "en-US",
    { style: "currency", currency: currency.toUpperCase(), minimumFractionDigits: cents % 100 ? 2 : 0 });
  const day = (iso: string) => new Date(iso).toLocaleDateString(lang, { dateStyle: "long" });

  async function step(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try { await fn(); } catch (e: any) { if (here.current) setError(e?.message ?? t.failed); }
    finally { if (here.current) setBusy(false); }
  }
  const buy = (every: "month" | "year", amount: number) => step(async () => {
    const { url } = await api<{ url: string }>("/billing/checkout", { body: { every, amount, account: me.id } });
    leave.to(url);
  });
  const cancel = () => step(async () => {
    const { plan: now } = await api<{ plan: Plan | null }>("/billing/cancel", { body: { account: me.id } });
    if (!here.current) return;
    setAsking(false);
    if (now) setOwn({ of: me, plan: now });
    const end = now?.subscription?.ends_at;
    toNote.current = true;
    setNotice(end ? s.cancelled(day(end)) : s.cancelledNow);
    void onChange();
  });
  const portal = () => step(async () => {
    const r = await reauth.run(init => api<{ url: string }>("/billing/portal", { ...init, method: "POST" }));
    if (r) leave.to(r.url);
  });

  const sub = plan.subscription, full = plan.limit !== null && plan.used >= plan.limit;
  const price = sub && sub.amount !== null && sub.currency ? s.price(money(sub.amount, sub.currency), sub.every === "year" ? "year" : "month") : null;
  const state = !sub ? null
    : sub.ends_at ? (sub.money_back ? s.endsRefunded(day(sub.ends_at)) : s.ends(day(sub.ends_at)))
    : sub.money_back ? s.refunded(sub.period_end ? day(sub.period_end) : null)
    : sub.status === "past_due" ? s.pastDue
    : !sub.paid ? s.unpaid
    : sub.period_end ? s.renews(day(sub.period_end)) : null;

  return (
    <section data-testid="plan-page">
      <header className="page-head"><div><h1>{s.title}</h1><p className="muted">{s.lead}</p></div></header>
      <ErrorNote error={error} />
      {notice && <p className="ok" role="status" tabIndex={-1} ref={note} data-testid="plan-notice">{notice}</p>}
      <div className="card stack">
        <h2 data-testid="plan-kind">{s.kinds[plan.kind]}</h2>
        {plan.kind === "kept_free" && <p>{s.keptFree}</p>}
        <p data-testid="plan-used">{s.used(n(plan.used), plan.limit === null ? null : n(plan.limit))}</p>
        {plan.limit !== null && <div className="meter one" aria-hidden="true"><i className="strong" style={{ width: `${Math.min(100, plan.used / plan.limit * 100)}%` }} /></div>}
        <p className="muted small">{s.counts}</p>
        {full && <p data-testid="plan-full">{s.full}</p>}
      </div>
      {sub && <div className="card stack" data-testid="plan-subscription">
        <h2>{s.yours}</h2>
        {price && <p><strong>{price}</strong></p>}
        {state && <p>{state}</p>}
        {asking && !sub.ends_at ? <div className="stack" role="group" aria-label={s.cancel}>
          <p>{sub.paid && sub.status !== "past_due" && sub.period_end ? s.cancelAsk(day(sub.period_end)) : s.cancelAskNow}</p>
          <div className="actions">
            <button className="btn danger" disabled={busy} onClick={cancel} data-testid="plan-cancel-yes">{s.cancelYes}</button>
            <button className="btn" disabled={busy} onClick={() => setAsking(false)}>{s.keep}</button>
          </div>
        </div> : !sub.ends_at && <div><button className="btn" onClick={() => { setNotice(null); setAsking(true); }} data-testid="plan-cancel">{s.cancel}</button></div>}
      </div>}
      {plan.offer && <div className="card stack" data-testid="plan-offer">
        <h2>{s.offerTitle}</h2>
        <p>{s.offer(plan.paid_limit === null ? null : n(plan.paid_limit))}</p>
        <div className="actions">
          <button className="btn primary" disabled={busy} onClick={() => buy("month", plan.offer!.month)} data-testid="plan-month">{s.buy(money(plan.offer.month, plan.offer.currency), "month")}</button>
          <button className="btn" disabled={busy} onClick={() => buy("year", plan.offer!.year)} data-testid="plan-year">{s.buy(money(plan.offer.year, plan.offer.currency), "year")}</button>
        </div>
        <ul className="small">
          <li>{s.renewal}</li><li>{s.howToCancel}</li><li>{s.refunds(plan.refund_days)}</li><li>{s.stripe}</li>
        </ul>
        <p className="small"><a href={`/legal/terms?lang=${lang}`} target="_blank" rel="noreferrer">{t.beta.terms}</a> · <a href={`/legal/refunds?lang=${lang}`} target="_blank" rel="noreferrer">{s.refundsLink}</a></p>
      </div>}
      {plan.customer && <div className="card stack">
        <h2>{s.receipts}</h2>
        <p>{s.receiptsBody}</p>
        {reauth.prompt}
        <div><button className="btn" disabled={busy} onClick={portal} data-testid="plan-portal">{s.openStripe}</button></div>
      </div>}
    </section>
  );
}
