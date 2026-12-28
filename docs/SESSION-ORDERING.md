# Which sign-in counts, when several windows change it

All windows of a browser share one stored sign-in. A window can hear of a change
late (it was asleep or busy), hear an old one again (the auth client says who is
signed in whenever a window opens or is looked at), or hear of one before it can
read it. So neither the news nor the storage alone says which sign-in is the last.

## How it is decided

- The window that writes or removes the stored sign-in tells the others *when* it
  did, on a channel of its own (`<storage key>-order`), just before the auth
  client's news of it goes out. The message holds the account's id, the session's
  id and the time: no token, no address. It never leaves the browser.
- The latest time counts, in whatever order the messages and the news arrive
  (`web/src/signin-order.ts`). A window's own change is always later than all it
  knows of, also when the clock was set back.
- The page shows that sign-in once the storage holds it (`follow` in
  `web/src/App.tsx`). Until then it shows nobody and sends nothing. After 3 seconds
  it says that it is waiting and offers to reload, and it goes on by itself when
  the storage changes. No time that passes puts another account on the page.
- A window that still runs an app from before this sends no time. Its news counts
  as new when it is first heard, and what was heard before stays old.

## What was ticked on a form

It is sent 3 seconds after the sign-in, and only if that sign-in is still the one
stored. An account that has accepted before doesn't wait for it: its app opens at
once. Only an account that still has to accept sees "Loading" meanwhile.

## What remains

- Two windows that sign in within the same moment can write in one order and tell
  the time in the other. Then both wait, and Reload goes by what is stored.
- While some windows still run an app from before this, an old sign-out of theirs
  that is heard only after a newer sign-in makes the page wait until Reload.
- If neither a message, nor news, nor the changed storage reaches a window within
  3 seconds, it can't know that another account has signed in.

## Tests

`test/unit/signin-order.test.ts` goes through every order of up to three changes.
`test/ui/late-signin.test.ts` does it on the page, with the storage early and late.
`test/e2e/chrome.test.ts` has the two-window tests in real Chrome. No automatic test
runs Firefox.
