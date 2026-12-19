// A fetch wrapper for tests that unmount a page and then remove its window:
// it keeps each request until its response body has been read to the end,
// so the test can wait for all of them first. A response whose headers came
// back but whose body is still downloading counts as in flight, because the
// page's code after it (a state update, for one) only runs once the body is in.

/** Wraps `base`; `inFlight` holds one promise per request not yet finished. */
export function trackedFetch(base: typeof fetch) {
  const inFlight = new Set<Promise<void>>();
  const fetch = ((input: any, init?: any) => {
    const sent = base(input, init);
    // A clone is read here, so the page's own copy of the body is untouched.
    const done: Promise<void> = sent.then(r => r.clone().arrayBuffer()).then(() => {}, () => {});
    inFlight.add(done);
    void done.then(() => inFlight.delete(done));
    return sent;
  }) as typeof globalThis.fetch;
  /** Resolves once nothing has been in flight for `quietTicks` turns of `tick`. */
  async function idle(tick: () => Promise<unknown>, quietTicks = 2) {
    for (let quiet = 0; quiet < quietTicks;) {
      if (inFlight.size) { quiet = 0; await Promise.allSettled([...inFlight]); }
      else quiet++;
      await tick();
    }
  }
  return { fetch, inFlight, idle };
}
