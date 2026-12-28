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

## A password reset

A reset link signs the person in only to choose a new password. The browser keeps
which sign-in that is, by account and session (`password-recovery` in the storage,
`web/src/recovery.ts`), written just before the sign-in itself. So every window
that can read the sign-in also knows what it is for, however it came to it: a
reload, a new window, one that waited. Until the password is saved each of them
shows that one screen, and sends nothing but what the screen reads. It is over when
the password is saved, or when that sign-in leaves the browser. A later sign-in of
the same account is another session, so it is never asked.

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

`test/ui/sign-in-windows.test.ts` has the whole table: every screen that a window can
be on, against everything that another window can do to the sign-in, each heard early,
in time and late, and then left alone, loaded again, or opened in a new window. What
each must show is written down first.
`test/unit/signin-order.test.ts` goes through every order of up to three changes, and
`test/ui/late-signin.test.ts` does it on the page, with the storage early and late.
`test/e2e/windows.test.ts` runs two windows of a real browser against the real auth
server, in Chrome and in Firefox.
