// The server's connection to the database, and the one error it sends a
// request again for.
//
// pgvector before 0.8.4 has a bug: a save that runs while Postgres cleans up
// a vector index can meet an entry the cleanup has just emptied, and the whole
// request fails with one of the messages below ("Fixed possible error with
// inserts during HNSW vacuuming", its change log for 0.8.4). Nothing is wrong
// with what was sent, and the same request goes through a moment later.
//
// Any request that writes a row of memory_cues can meet it, not only one that
// saves a vector: Postgres adds a changed row to the vector indexes again. So
// it is handled here, once, under every request the server makes.
//
// Why sending it again is safe: PostgREST runs one request as one transaction
// and answers with this error only after all of it was rolled back. What it
// checks inside (pause, review, limits, claims, versions, consent) it checks
// again. So a request that writes cues must check inside itself all that its
// save depends on: what an earlier request read may no longer hold by the
// second try (20270126000000, test/e2e/retry-save.test.ts).
// A request with no answer may have been saved, so it is never sent again
// here, and what was done outside the database (an embedding, its count
// against the day's limit) isn't part of the request, so it isn't repeated.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/** The waits before the second and the third try. */
export const RETRY_WAITS_MS = [100, 400];
/** No new try starts later than this after the first one was sent. */
export const RETRY_WITHIN_MS = 3_000;

/** An emptied entry has no numbers, so its size reads as 0 beside the size of
 *  a stored vector (3,072 in half precision, or 384). No stored vector and no
 *  vector the server sends has 0 numbers. */
const EMPTIED_ENTRY = new Set([
  "different halfvec dimensions 3072 and 0", "different halfvec dimensions 0 and 3072",
  "different vector dimensions 384 and 0", "different vector dimensions 0 and 384",
]);

/** True for pgvector's own error about an emptied entry, and nothing else. */
export function emptiedIndexEntry(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  return e?.code === "22000" && typeof e.message === "string" && EMPTIED_ENTRY.has(e.message);
}

/** `send`, except that a request answered with that error is sent again, at
 *  most twice. The last answer is handed back as it came, so when the error
 *  stays the caller fails as it does for any other database error. */
export function retryEmptiedIndexEntry(send: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  return async (input, init) => {
    const started = performance.now();
    /** Whether a try that starts this much later still starts in time. */
    const inTime = (wait: number) => performance.now() - started + wait <= RETRY_WITHIN_MS;
    for (let tries = 1; ; tries++) {
      const res = await send(input, init);
      if (res.ok || !emptiedIndexEntry(await res.clone().json().catch(() => null))) return res;
      const wait = RETRY_WAITS_MS[tries - 1];
      const again = wait !== undefined && inTime(wait);
      // The path only: a query can hold ids, and a body holds memories.
      const log = (then: string) => console.warn(`vector index entry emptied by a cleanup: ${new URL(String(input)).pathname}, try ${tries}, ${then}`);
      log(again ? "sending it again" : "giving up");
      if (!again) return res;
      await new Promise(r => setTimeout(r, wait));
      // A busy or paused server can wake up later than it asked to.
      if (!inTime(0)) { log("too late, giving up"); return res; }
    }
  };
}

/** A database client with the service key, for the server and the scripts that write memories. */
export function connect(url: string, serviceKey: string): SupabaseClient {
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: retryEmptiedIndexEntry() },
  });
}
