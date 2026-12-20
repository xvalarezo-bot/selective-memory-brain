// A fetch wrapper for tests that unmount a page and then remove its window:
// it keeps each request until its response body has been read to the end,
// so the test can wait for all of them first. A response whose headers came
// back but whose body is still downloading counts as in flight, because the
// page's code after it (a state update, for one) only runs once the body is in.

/** Wraps `base`; `inFlight` holds one promise per request not yet finished. */
export function trackedFetch(base: typeof fetch) {
  const inFlight = new Set<Promise<void>>();
  // Counts every request ever sent, so idle can tell that one started and
  // finished inside a single tick, which inFlight alone wouldn't show.
  let sentCount = 0;
  const fetch = ((input: any, init?: any) => {
    sentCount++;
    const sent = base(input, init);
    // A clone is read here, so the page's own copy of the body is untouched.
    const done: Promise<void> = sent.then(r => r.clone().arrayBuffer()).then(() => {}, () => {});
    inFlight.add(done);
    void done.then(() => inFlight.delete(done));
    return sent;
  }) as typeof globalThis.fetch;
  /** Resolves once `quietTicks` turns of `tick` in a row passed with nothing
   *  in flight before them, nothing sent during them and nothing in flight
   *  after them. A request the page sends during the last turn starts the
   *  count again, so idle never comes back while it is still downloading. */
  async function idle(tick: () => Promise<unknown>, quietTicks = 2) {
    for (let quiet = 0; quiet < quietTicks;) {
      const busy = inFlight.size > 0;
      if (busy) await Promise.allSettled([...inFlight]);
      const before = sentCount;
      await tick();
      quiet = busy || sentCount !== before || inFlight.size > 0 ? 0 : quiet + 1;
    }
  }
  return { fetch, inFlight, idle };
}
