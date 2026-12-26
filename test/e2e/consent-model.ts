// What the server keeps about answers to OpenAI, in a few lines: the row that
// counts, the mark that puts answers in order, the record of every answer, and
// whether text may go. The browser tables use it as their made-up server;
// openai-consent-table.test.ts and openai-consent-order.test.ts hold the real
// server and database to exactly the same outcomes, so the two can't part.
export type State = "agreed" | "declined" | "withdrawn";
export interface Kept { owner: string; state: State; version: string; source: string; lang: string | null }
export interface Given { agree: boolean; source: string; lang: string | null; mark?: string | null }
let marks = 0;
export class ConsentModel {
  rows = new Map<string, Kept>();
  marks = new Map<string, string>();
  log: Kept[] = [];
  constructor(readonly version: string) {}
  mark(owner: string) { return this.marks.get(owner) ?? null; }
  /** Null: a yes given before something changed, so nothing is saved. With no mark at all, it was given just now. */
  answer(owner: string, b: Given) {
    const had = this.rows.get(owner)?.state;
    const state: State = b.agree ? "agreed" : had === "agreed" || had === "withdrawn" ? "withdrawn" : "declined";
    if (b.agree && state !== had && b.mark !== undefined && b.mark !== this.mark(owner)) return null;
    if (!b.agree || state !== had) this.marks.set(owner, `mark-${++marks}`);
    if (state !== had) { const k = { owner, state, version: this.version, source: b.source, lang: b.lang }; this.rows.set(owner, k); this.log.push(k); }
    return this.view(owner);
  }
  /** Rules out every yes given before now; `stop` is a no whose reply was lost. */
  settle(owner: string, stop?: Omit<Given, "agree">) {
    if (stop && stop.mark === this.mark(owner)) return this.answer(owner, { ...stop, agree: false })!;
    if (!this.may(owner)) this.marks.set(owner, `mark-${++marks}`);
    return this.view(owner);
  }
  /** What /me and the answer itself say. */
  view(owner: string) {
    const state = this.rows.get(owner)?.state ?? "none";
    return { state, version: this.version, allowed: state === "agreed", ask: state === "none", clearing: false, mark: this.mark(owner) } as const;
  }
  /** mayUseOpenAI in src/openai-consent.ts. */
  may(owner: string) { return this.rows.get(owner)?.state === "agreed"; }
  /** The database rebuilt from a backup: the record is kept, the row that counts is not. */
  rebuilt() { this.rows.clear(); this.marks.clear(); }
}
