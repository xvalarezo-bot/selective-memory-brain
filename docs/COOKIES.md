# Cookies and browser storage

Last updated: 2026-12-31

Selective Memory sets no cookies. That is why you see no cookie banner: there is nothing to accept or
refuse.

## What we don't use

- No tracking or advertising cookies, pixels or fingerprinting.
- No analytics, ours or anyone else's, in your browser. The server keeps daily totals with no
  account in them, as the [Privacy Policy](PRIVACY.md) says.
- Nothing embedded from another site: no videos, maps, social buttons, chat widgets or outside fonts.
  Your browser talks only to this site and to Supabase, which signs you in.

## What stays in your browser

The app keeps these few items in your browser's storage so it works. None of them tracks you, and
none is shared with anyone.

| Name | Where | What it's for | How long it stays |
|---|---|---|---|
| `lang` | Local storage | Your language choice | Until you clear it |
| `memoriesView` | Local storage | Whether Memories shows a list, a graph or a timeline | Until you clear it |
| `memoriesGraphSize` | Local storage | How many memories the graph shows (200, 500 or all) | Until you clear it |
| `memorySkyMotion` | Local storage | Whether the graph moves, once you have pressed its Motion button: on or off | Until you clear it |
| `memorySkyLines` | Local storage | Whether the graph shows every link line, once you have pressed its Lines button: on or off | Until you clear it |
| `theme` | Local storage | Light or dark look, if you picked one instead of your device's setting | Until you clear it, or pick Match device |
| `pending-invite` | Local storage | A friend's code opened before you signed in | Until it is used, or 24 hours. After that it counts for nothing, and the app erases it the next time you open it or come back to it |
| `sb-<project>-auth-token` | Local storage | Keeps you signed in (Supabase Auth; `<project>` is the project's id) | Until you sign out |
| `sb-<project>-auth-token-code-verifier` | Local storage | A one-time code kept when you ask for a confirmation, sign-in or password email. It lets a sign-in link work only in the browser that asked for it | Until a sign-in link uses it, or you sign out. A confirmation or password link doesn't need it, so it stays after one of those |
| `sb-<project>-auth-token-flow-<id>-code-verifier` | Local storage | The same code, for one email | Until a sign-in link uses it, you sign out, or you ask for five newer emails |
| `sb-<project>-auth-token-flows-code-verifier` | Local storage | A list of the ids of those emails, up to five | Until none of their codes is left, or you sign out |
| `pending-disclaimer-accept` | Session storage | The beta notice you accepted on the sign-in form and the email you typed there, until it is recorded | Until it is sent, or the tab closes |
| `password-recovery` | Local storage | That you opened a password reset link: your account's id and that sign-in's id, so that every window asks for the new password before anything else | Until the new password is saved, or you sign out |
| `pending-legal-accept` | Local storage | The boxes you ticked on the sign-up form: the email you typed, the versions, the language and the time, until they are recorded with your account | Until your first sign-in with that email records them, or 24 hours. After that they count for nothing, and the app erases them while it is open, or the next time you open it |
| `pending-tour-done-<account id>` | Local storage | That this account finished or skipped the short tour, when it couldn't be saved at that moment | Until it is saved: as soon as the app is open with a connection |
| `openai-answers` | Session storage | An answer about OpenAI that is on its way or failed: your account's id, whether you were stopping, what is needed to finish a stop that got lost, whether it might still be saved, and why it failed | Until it is saved, or you press OK on the note about it, or the tab closes |

You can clear them any time in your browser's settings for this site. You will be signed out, and the app
goes back to its first language and look.

## If this changes

If we ever want something that isn't needed for the app to work, we will ask you first, and saying no
will be as easy as saying yes.

## Contact

[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app)
