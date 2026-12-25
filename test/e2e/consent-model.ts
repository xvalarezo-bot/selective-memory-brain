// What the server keeps about answers to OpenAI, in a few lines: the row that
// counts, the record of every answer, and whether text may go. The browser
// tables use it as their made-up server; openai-consent-table.test.ts holds the
// real server and database to exactly the same outcomes, so the two can't part.
export type State = "agreed" | "declined" | "withdrawn";
export interface Kept { owner: string; state: State; version: string; source: string; lang: string | null }
export class ConsentModel {
  rows = new Map<string, Kept>();
  log: Kept[] = [];
  constructor(readonly version: string) {}
  /** `at` is the server's time when the answer gets to be saved: after the one it was given, it isn't. */
  answer(owner: string, b: { agree: boolean; source: string; lang: string | null; by?: number }, at = 0) {
    const had = this.rows.get(owner)?.state;
    const state: State = b.agree ? "agreed" : had === "agreed" || had === "withdrawn" ? "withdrawn" : "declined";
    if (state !== had && !(b.by! <= at)) { const k = { owner, state, version: this.version, source: b.source, lang: b.lang }; this.rows.set(owner, k); this.log.push(k); }
    return this.view(owner);
  }
  /** What /me and the answer itself say. */
  view(owner: string) {
    const state = this.rows.get(owner)?.state ?? "none";
    return { state, version: this.version, allowed: state === "agreed", ask: state === "none", clearing: false };
  }
  /** mayUseOpenAI in src/openai-consent.ts. */
  may(owner: string) { return this.rows.get(owner)?.state === "agreed"; }
  /** The database rebuilt from a backup: the record is kept, the row that counts is not. */
  rebuilt() { this.rows.clear(); }
}
