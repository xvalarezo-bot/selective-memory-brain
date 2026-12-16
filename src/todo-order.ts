// The order apps read open to-dos in.
//
// The owner can drag to-do cards into their own order in the web app; it is
// saved as brain_settings.todo_display_order. brain_todo_list and brain_wake
// both follow it. Pure functions with no imports, so brain.ts and todos.ts can
// share them without importing each other.

/** brain_wake lifts a to-do above the owner's order when it is overdue or due
 *  within this many days. Due days are calendar days with no time zone and the
 *  server keeps no time zone per account, so "today" is the UTC day. Two days
 *  of reach covers today and tomorrow in every time zone, so a to-do due
 *  tomorrow for the owner is never read as three days off. */
export const WAKE_DUE_SOON_DAYS = 2;

interface Ordered { id: string; due_on: string | null }

/** The owner's saved order first, then every open to-do they haven't placed
 *  (new ones, or ones added since they last moved a card) in the order given,
 *  which callers keep as soonest due, then oldest. Saved ids that are no
 *  longer open are skipped. `open` must already be in due order. */
export function ownerOrder<T extends Ordered>(open: readonly T[], saved: readonly string[] | null | undefined): T[] {
  const unplaced = new Map(open.map(t => [t.id, t]));
  const placed: T[] = [];
  for (const id of saved ?? []) {
    const t = unplaced.get(id);
    if (!t) continue;
    placed.push(t);
    unplaced.delete(id);
  }
  return [...placed, ...open.filter(t => unplaced.has(t.id))];
}

/** The last due day that counts as due soon on the UTC day of `now`, YYYY-MM-DD. */
export function dueSoonCutoff(now: Date, days = WAKE_DUE_SOON_DAYS): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days)).toISOString().slice(0, 10);
}

/** brain_wake's order: overdue and due-soon to-dos first, soonest due first,
 *  so nothing urgent is buried under the owner's order; then the owner's
 *  order for the rest. `open` must already be in due order. */
export function wakeOrder<T extends Ordered>(open: readonly T[], saved: readonly string[] | null | undefined, now: Date): T[] {
  const cutoff = dueSoonCutoff(now);
  const soon = (t: T) => t.due_on !== null && t.due_on <= cutoff;
  return [...open.filter(soon), ...ownerOrder(open.filter(t => !soon(t)), saved)];
}
