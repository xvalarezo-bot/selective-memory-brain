// Reading by many ids without one long request.
//
// supabase-js turns `.in("col", ids)` into the request's address: each id adds
// about 37 characters, and a few hundred ids make an address longer than the
// Supabase gateway accepts. Reads that may name hundreds of ids split them
// into small batches, run a few at a time, and merge what comes back.

/** Ids one request names: about 1.9 KB of address, well under any gateway's limit. */
export const IDS_PER_REQUEST = 50;
/** Batches read at the same time. */
export const PARALLEL_REQUESTS = 4;

/** Splits a list into runs of at most `size`, in order. */
export function batches<T>(items: readonly T[], size = IDS_PER_REQUEST): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("batch size must be a positive whole number");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Runs `fn` on every item, at most `limit` at once, and keeps the results in
 *  the items' order. The first failure is what it throws. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** A database error as one log line: supabase-js keeps a failed fetch's real
 *  reason (and its own hint, such as an over-long address) out of `message`,
 *  so the server's log said only "fetch failed". This adds them back. It is
 *  for the server's log; the web app still gets only "internal error". */
export function dbErrorText(e: { message: string; details?: string | null; hint?: string | null }): string {
  const cause = /Caused by: ([^\n]+)/.exec(e.details ?? "")?.[1];
  return [e.message, cause ? `(caused by ${cause})` : "", e.hint ? `hint: ${e.hint}` : ""].filter(Boolean).join(" ");
}
