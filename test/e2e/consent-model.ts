// What the server keeps about answers to OpenAI, in a few lines: the yes that
// may count, the tickets a yes goes with, the no's, the record of every answer,
// and whether text may go. The browser tables use it as their made-up server;
// openai-consent-table.test.ts and openai-consent-order.test.ts hold the real
// server and database to exactly the same outcomes, so the two can't part.
export type State = "agreed" | "declined" | "withdrawn";
export interface Logged { owner: string; state: State; version: string; source: string; lang: string | null }
/** As the page sends it. With no ticket, a yes is given on a page that has just looked; with no id, a no is a new one. */
export interface Given { agree: boolean; source: string; lang: string | null; ticket?: string; id?: string; seen?: number }
interface Row { yes?: { nos: number; rev: number }; rev: number; ticket?: { id: string; nos: number }; /** By id: whether it counts. */ nos: Map<string, boolean> }
let made = 0;
export class ConsentModel {
  rows = new Map<string, Row>();
  log: Logged[] = [];
  constructor(readonly version: string) {}
  private of(owner: string) { let r = this.rows.get(owner); if (!r) this.rows.set(owner, r = { rev: 0, nos: new Map() }); return r; }
  private count(owner: string) { return [...this.rows.get(owner)?.nos.values() ?? []].filter(Boolean).length; }
  state(owner: string): State | "none" {
    const r = this.rows.get(owner), nos = this.count(owner);
    return r?.yes ? (r.yes.nos === nos ? "agreed" : "withdrawn") : nos ? "declined" : "none";
  }
  /** Says how it is, and hands out a ticket unless it is on: no other yes given before now can be saved any more. */
  check(owner: string) {
    if (this.may(owner)) return { ...this.view(owner), ticket: null };
    const r = this.of(owner); r.rev++; r.ticket = { id: `ticket-${++made}`, nos: this.count(owner) };
    return { ...this.view(owner), ticket: r.ticket.id };
  }
  /** A yes that has everything but its commit; nothing shows until the function it returns is run. Null: it is refused. */
  begin(owner: string, b: { source: string; lang: string | null; ticket?: string }): (() => void) | null {
    if (this.may(owner)) return () => {};
    const r = this.of(owner), t = r.ticket, rev = r.rev;
    if (!t || t.id !== b.ticket || t.nos !== this.count(owner)) return null;
    return () => { r.yes = { nos: t.nos, rev }; r.ticket = undefined; this.record(owner, "agreed", b); };
  }
  private record(owner: string, state: State, b: { source: string; lang: string | null }) { this.log.push({ owner, state, version: this.version, source: b.source, lang: b.lang }); }
  /** Null: a yes whose ticket is no longer good, so nothing is saved. */
  answer(owner: string, b: Given) {
    if (b.agree) {
      const save = this.begin(owner, { ...b, ticket: b.ticket ?? this.check(owner).ticket ?? undefined });
      if (!save) return null;
      save();
    } else {
      const r = this.of(owner), id = b.id ?? `no-${++made}`;
      if (!r.nos.has(id)) {
        // Finished late, and the person agreed since: it only uses up its id.
        const counts = !(this.may(owner) && b.seen !== undefined && r.yes!.rev > b.seen);
        if (counts) this.record(owner, r.yes ? "withdrawn" : "declined", b);
        r.nos.set(id, counts);
      }
    }
    return this.view(owner);
  }
  carryOver(owner: string) {
    if (this.rows.get(owner)?.yes || this.rows.get(owner)?.nos.size || this.log.some(x => x.owner === owner && x.source !== "carried_over")) return "already_answered";
    const r = this.of(owner); r.yes = { nos: 0, rev: 0 }; r.ticket = undefined; this.record(owner, "agreed", { source: "carried_over", lang: null });
    return "carried_over";
  }
  /** What /me, a read and the answer itself say. */
  view(owner: string) {
    const state = this.state(owner), r = this.rows.get(owner);
    return { state, version: this.version, allowed: state === "agreed", ask: state === "none", clearing: false, rev: r?.rev ?? 0, open: !!r?.ticket && r.ticket.nos === this.count(owner) };
  }
  /** mayUseOpenAI in src/openai-consent.ts. */
  may(owner: string) { return this.state(owner) === "agreed"; }
  /** The database rebuilt from a backup: the record is kept, what counts is not. */
  rebuilt() { this.rows.clear(); }
}
