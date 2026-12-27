# Cross-window sign-in ordering

PR103 follow-up, based on `3e6e101`.

The page waits for storage to match the latest announced session identity. An
intermediate session becoming readable cannot release that wait. The three-second
deadline displays the waiting explanation and Reload; it never authorizes a
conflicting session. Repeated announcements and newer targets keep the original
deadline.

Previously observed sessions are remembered for the lifetime of the mounted page.
A stale SDK visibility replay cannot replace a newer target. When no switch is
pending, an explicitly restored session already present in storage can be used.
An older asynchronous read cannot overwrite a newer notification.

Pending legal and beta choices now wait three seconds before checking storage,
instead of 250 ms. An announced switch cancels that attempt; the choices remain
for their own account. A refresh started without a displayed account, or while a
switch is pending, sends nothing.

There is no globally ordered cross-window transaction here. If both notifications
and competing storage writes remain invisible beyond the settling interval, a
page cannot distinguish that situation from an uncontested sign-in. If conflicting
announcements never converge, the page stays blocked until Reload instead of
choosing an account on a timer. Three earlier tests that expected that automatic
fallback now require the blocked state and no acceptance.

The four new simulated regressions reproduce the review findings on the original
head: delayed notification before acceptance, intermediate B after C, an old
session replay after visibility, and a repeated notification extending the wait.
These use the Supabase client with controlled storage and notification delivery;
they do not replace real PostgreSQL/Auth and Firefox/Chrome multi-window testing.

## Local verification

- All four new regressions fail against `3e6e101` and pass with this change.
- Late sign-in: 85 passed; account switch: 13 passed; held actions: 7 passed;
  OpenAI consent: 32 passed.
- Typecheck, production build and `git diff --check` pass. Vite retains its
  bundle-size warning.
- The held-action fixture now allows the three-second form-acceptance delay
  before holding the response. Its assertions are unchanged.
- Real PostgreSQL/Supabase Auth and Firefox/Chrome multi-window runs, hosted CI,
  and the full end-to-end aggregate were not rerun in this workspace.
