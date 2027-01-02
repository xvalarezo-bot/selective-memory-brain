# Privacy Policy

Last updated: 2027-01-03

Selective Memory is a memory service for your AI apps, now in beta. This policy says what we keep,
why, who else handles it, how long we keep it and what you can do about it. "We" means the people
who run this Selective Memory service. You can reach us at
[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app).

Selective Memory is built so that your memories are yours: private by default, loaded only when
cued, and easy to take with you or delete.

## In short

- We never sell or share your personal data, for advertising or anything else.
- We don't use your memories, or anything else you store, to train AI models, and we don't let
  anyone else do that with them.
- There are no ads, third-party analytics or tracking cookies.
- The service owner can see totals for accounts, connected apps, activity, signups,
  memory creation and database size. The owner's connected apps can read service totals
  for accounts, database size, performance and embedding usage, including input token
  counts and estimated cost. Daily service counters keep totals for calls,
  refusals, failures and processing time per operation. A random server process key
  lets us retry updates without counting them twice. Counters contain no account
  identifiers, email addresses, app names, messages or memory text. Each successful counter
  update removes totals outside the most recent 30 UTC days.
- We ask only for what the service needs: an email address and a password. No name, birthdate
  or phone number. Payment details come in only if you buy the paid plan, and you give those to Stripe, not to us.
- Delete a memory or your whole account in the app and its text is gone from the live service at once. An
  account's @username stays held for 90 days after that, so nobody else can take it. The
  search index can keep some numbers made from it for a while (see "How long we keep it"). The database
  is backed up every night and each backup is kept for 35 days, so a copy can stay in one until then.
- You must be at least 18 years old to create an account. Accounts from before this rule can stay (see "Children").

## What is stored

| Stored | Not stored |
|---|---|
| Your email and sign-in (Supabase Auth), with the address and browser of each sign-in that is still open | Your chat messages. `brain_sweep` reads a message to match cues and keeps only which memories it woke, so they aren't repeated in the same chat |
| Memories: summary, details, kind, importance, who wrote them, when they were recalled | Passwords (Supabase handles them) |
| Cues and their embeddings (384 numbers each, and 3,072 more for recall, for matching by meaning) | Tokens in readable form. Only a SHA-256 hash of each token is kept |
| Meeting room turns, until the room closes | Anything from other accounts |
| Your to-dos, project boards, links between memories, dreams and settings | |
| Connected apps and personal tokens (name, access level, last used) | |
| Your username, your friends, the nicknames you gave them, who you blocked, requests and codes. Friends find you by username and never see your email; a request by email never says whether you have an account | |
| Shared memories: a copy of the text from when it was sent, and on yours, who shared it and when | QR codes and share links in readable form. Only a hash of each is kept |
| Each time you accepted the beta notice: which version, when, on which screen and in which language | |
| Your acceptance of the Terms and this policy: which versions, when, that you said you met the minimum age in them (18 or older in the current ones), on which screen, in which language, and the address you connected from | Your birthdate, which we never ask |
| Each answer you gave about OpenAI: yes or no, to which wording, when and in which language | |
| Each time an app asked for the list of your whole library: which app, when, what you answered and how far it got | |
| Whether your account is one of the first 10, which stay free | |
| If you go to buy the paid plan: your customer number at Stripe and a copy of the plan's state (its price, whether it is paid, and when it renews or ends) | Your card number, which you type on Stripe's own page and never reaches us. Stripe can show us its last four digits and your billing details; we don't keep those here |
| Server logs: the address you connect from, the time and the page or tool asked for | |
| Use limits: how many requests your account made in the current minute or hour, and how much text it sent to OpenAI in a day, as numbers. The last ones stay until new ones replace them. Never what the text was | |

## Who can see it

- **You.** Each private account record has an owner. Postgres row-level security lets a signed-in user read only
  their own rows, and nobody, owners included, can change rows directly with a browser key: every
  change goes through the server, which applies pause, limits and cue rules. The end-to-end tests
  check both, with a second account's key and with the owner's own key.
- **The server** uses the Supabase secret key and filters private records by the requesting account.
  Only aggregate totals are available in the service dashboard. That key stays on the server and is never sent to the browser.
- **Connected AI apps** see what the tools return for your account: woken memories, recall results,
  active memories made around a date, room turns, your to-do list and your project boards. A read-only
  connection can't save or archive anything, add or complete a to-do, or open, change or close a project.
  An app can also ask for the list of your whole library: the summary, kind and date of every active and
  archived memory. It gets that list only after you say yes to that one request on the Review screen. Your yes is for
  that connection, for one pass through the list and for one hour; there is no always-allow. Within that hour it can
  get its last page again, and you can stop it on the Review screen at any time. Memories waiting
  for your review are never in it. What an app does with what it read follows its own terms.
- **Friends** see your @username (and their own nickname for you), never your email. When you
  send them a memory, the notice says only that it is from you, what kind it is and when it runs out;
  they can open it and read its text before they accept it. They never see a memory you didn't send. Once they accept one, the copy is
  theirs: you can't take it back. They don't see how many memories you have or what you've been doing.
  Their apps never get to read your brain: search, recall, sweep, the review inbox and export reach
  only the account they belong to, and the end-to-end tests try each one from a friend's account
  and from an unrelated third one.
- **The people who run this service** can see the database, as with any hosted service. We look
  only when we must: to keep the service running, to fix a problem you report or to answer a legal
  demand we are bound by.

## Why we use it (legal basis)

- **To provide the service you signed up for** (performance of our contract with you): storing
  your memories, waking them for the apps you connect, your friends and shares, export and
  deletion, and taking the payment if you buy the paid plan.
- **To keep it secure and working** (our legitimate interests): sign-in, rate limits, logs, and the
  record that you accepted the Terms and this policy, with the time and address, so we can show it if it is ever questioned.
  We keep these as short as we can and never use them to profile you.
- **To meet the law** (legal obligation): for example, answering a valid legal request.

## Who else handles it (service providers)

We use these service providers to run Selective Memory. They process your data only on our
instructions, to provide their service to us, and they may store or process it outside your
country, including in the United States.

| Provider | What it does | What it handles |
|---|---|---|
| Supabase | Database, sign-in and its own daily backups | Everything listed under "What is stored" |
| Google Cloud | Runs the server (Cloud Run), keeps its logs and holds our nightly backups | Requests while they are handled, server logs, and a copy of the database in each backup |
| Resend | Sends the sign-in, confirmation and password emails | Your email address, and the email with its one-time link |
| OpenAI | Turns text into embeddings for recall (text-embedding-3-large), through its API, only if you agreed to it, and from the date the app's notice gives | The text of the cues of your active memories, which includes each memory's summary (up to 200 characters, saved as a cue automatically), and the text of each message or search recall matches, to turn it into embeddings |
| Stripe | Takes the payment for the paid plan, when there is one, and only if you go to buy it | Your email address and your account's id, which we send when you go to pay, and the card and billing details you type on its page |

Stripe also handles payments under its own privacy policy, and keeps the records the law asks of it, also after
you delete your account here.

Cue and message text is sent to OpenAI only to be turned into embeddings; what comes back is
the embedding, kept with the cue as listed under "What is stored", and messages are still not
stored.

**This is your choice.** Unless you agree in the app, none of your text goes to
OpenAI: a smaller model inside our own server matches by meaning instead, and everything else works
the same. If we can't read your answer, we treat it as a no. You can change it any time under
Privacy & data. When you stop, nothing more is sent and the embeddings OpenAI made for you are
deleted from our database, though the search index can keep those numbers for a while (see "How long we
keep it"); text already sent can't be called back. A few people we had told about this
ourselves before the question existed were carried over as having agreed, and can stop it the same way.
If a friend accepts a memory you shared, the copy is theirs, and their own answer decides for it.

Nothing is sent before the date the app announces, and cues of archived memories and of
memories waiting for your review are never sent. The 384-number embeddings are made inside our
server. The AI apps you connect are not our providers: you choose them,
they see the memories they're given, and they handle them under their own privacy terms.

We never sell or share your personal data, and we don't give it to anyone else unless the law
requires it.

## Training AI models

We don't use your memories, cues, to-dos, projects, rooms or anything else you store to train AI
models, and we don't let our providers do that with them. The AI apps you connect read what you
let them read; whether they train on it is set by their own terms and your settings there.

## How long we keep it (retention)

- **Your account and memories**: until you delete them, or your account. Memories you archive
  stay until you delete them.
- **Deleting**: when you delete a memory or your account in the app, its text is gone from the live service at once.
  An account's @username is held for 90 days, some numbers can stay in the search index for a while, and a copy stays in the backups, as the next lines say.
- **Your username, after you change it or delete your account**: the old @username is held for 90 days, so nobody
  else can take it and pass for you. After you delete your account it is kept without your account's id or your email, and you
  can't take it back yourself during those 90 days. After them anyone can, and the record of it (the name and its dates) stays
  until someone does. A friend request that someone sent you by username stays in their account with the name they typed.
- **Search index**: to find memories by meaning, the database turns each cue into a list of numbers, a kind of
  numeric fingerprint, and keeps it in an index. When you delete a memory or your account, or stop sending to
  OpenAI, those numbers can stay inside the index for a while, until it is next cleaned up or rebuilt. We can't
  give a fixed date for that. They were made from your words, but they hold no text, name or account, and search
  doesn't return them.
- **Backups**: we back up the database every night and keep each backup for 35 days. Something you
  delete stays in the backups made before that until they are deleted. We use them only to rebuild
  the service after a failure, so we can't bring back a single item for you: Export in the app is
  the way to keep your own copy. Google Cloud can keep a deleted backup file for about a week more.
- **Supabase's own backups**: Supabase also makes a daily copy of the database and keeps each one for 7 days.
- **Database and sign-in logs** (at Supabase): 7 days.
- **Server logs** (at Google Cloud): up to 30 days.
- **Use limits**: your account's last counts, until the next ones replace them or you delete your account.
- **Meeting room turns**: until the room closes.
- **Requests for the list of your whole library**: until you delete your account. Ones older than 30 days go
  the next time an app asks.
- **Your acceptance of the Terms and this policy, with its address**: as long as your account exists.
- **Beta notice accepts and your answers about OpenAI**: as long as your account exists.
- **Your plan**: our copy, as long as your account exists. When you delete your account we delete your customer
  record at Stripe too, which ends the plan. Of a place among the first 10 accounts, the number and the day it was given stay, without your account.

## Cookies and browser storage

Selective Memory sets no cookies, shows no ads, and has no analytics and nothing embedded from another
site: no videos, maps, social buttons or outside fonts. The [cookies page](COOKIES.md) says the same on its own. It keeps these few items in your browser's storage so the app
works; none of them tracks you, and none is shared with anyone.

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

## Your rights

Wherever you live, you can:

- **access** your data and **export** it (the right to data portability): Export in the app gives
  you a file (see "Your controls" for what it holds and what it leaves out);
- **correct** it: edit any memory in the app;
- **delete** it (the right to erasure): delete any memory, or your whole account, in the app;
- **object** to or **restrict** how we use it, and **withdraw** a choice you made;
- **not be discriminated against** for using any of these rights.

For anything the app doesn't do for you, write to
[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app). We answer within 30 days. We may need to confirm
the request comes from the account's owner.

## Complaints

If you think we have mishandled your data, please tell us first at
[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app). You also have the right to complain to a data
protection authority, such as the supervisory authority where you live or work, or, in the United
States, your state's attorney general.

## Children

You must be at least 18 years old to create an account. If you accepted an earlier version of the
[Terms](TERMS.md), when the minimum age was lower, you can keep your account. In either case, if the
law where you live sets a higher age for using a service like this on your own, you must be at least
that age. We don't knowingly keep an account whose owner was below the minimum age when it was
created; if you think we do, write to us and we will delete it.

## Changes to this policy

When we change this policy we update the date at the top. If a change matters, we tell you in the
app before it applies.

## Your controls (web app)

- **Pause memory**: until you resume, connected apps get nothing back and change nothing. Sweep,
  recall, write, forget and every meeting room tool answer only that memory is paused. Wake answers
  with the time and that memory is paused: no memory count, last session, rules, reminders or
  rooms, and it records no session. You can still see and edit everything in the web app.
- **Connections**: see every connected app and personal token, when it was last used, and
  disconnect it. Disconnecting ends its access and refresh tokens at once.
- **Review**: while it is on, what an app saves waits for you until you approve, edit or reject it.
  While it is off, it goes straight into your memory. The Review screen shows which it is, and you
  switch it there. Either way, dreams, and friend requests and shares an app sends, wait for you, and a
  rule an app saves is not a standing rule until you approve it. An app's request for the list of your whole
  library waits for you either way too. Apps can't close a meeting room while review
  is on; you close it on the Meeting room screen. When you save, or approve, a memory with the same
  summary as one an app saved and you never approved, the app's memory is never approved along with
  it: Review shows both, and you choose whether yours replaces it.
- **Standing rules** come back at every wake only once you approve them. A rule an app saves stays
  an ordinary memory, recalled by its cues, until you approve it.
- **Friends**: accept a friend request only in the web app, after a warning about strangers. Remove
  or block anyone at any time; that ends every request and share waiting between you, both ways.
  Turn on "requests only through my QR" so typing your username or email can't reach you. Turn off
  a QR code or every share link at once.
- **Shared memories** wait until you read and accept one at a time, and an app can accept one only
  after you say yes; the next time an app wakes it says which app added it, even if it removed it
  again, so you can undo it within 7 days, while you haven't changed, approved, archived or linked
  it. Once you change it, its cues included, it no longer says it was shared by your friend, only that it started from their share.
  A friend request or share an app sends always waits for you to approve it once, showing all of
  it, whatever your review setting; there is no always-allow. With review on, one an app accepts
  waits too, and apps can't decline or undo for you. When you decline, the sender is
  never told: it looks to them like it is still waiting, until it runs out.
- **Archive, restore, delete** any memory.
- **Export** your data as JSON, and **import** it into another server. Export includes your
  memories and their cues, to-dos, project boards, links between memories, dreams, meeting rooms
  and their turns, your settings, your username, each time you accepted the beta notice, the Terms and this policy, each answer about OpenAI, and your plan.
  It leaves out sign-in and upkeep bookkeeping (hashes of your access tokens, short-lived codes,
  sessions, sleep runs and apps' requests for the list of your library) and, for now, your friends, friend requests, blocks and shares on their
  way, because those also hold other people's details. You see all of these in the app. Import brings back memories, the links between the memories it brings back,
  and the dreams you rejected between them; it lists what it doesn't bring back. It never copies a
  username, settings, an accept, an answer about OpenAI or a plan: the new account sets its own.
- **Dreams** are guesses about which memories belong together. They stay in your review inbox
  until you approve or reject them, and no app can approve one.
- **Delete account**: removes your account and, through database cascades, every memory, cue,
  session, room, token, setting, accept, answer about OpenAI and our copy of your plan, and your friendships, requests and shares.
  A plan you pay for ends first, and nothing more is charged; if that can't be made sure of, the account isn't deleted yet and the app says so. Copies a friend
  already accepted stay theirs, marked as from a deleted account. Your @username is held for 90 days, as
  "How long we keep it" says.

## Security details

- OAuth 2.1 with PKCE (S256 only), exact redirect matching, single-use codes that expire in
  minutes, hour-long access tokens, refresh token rotation. Reusing an old refresh token ends the
  whole connection, which stops a stolen token from being used quietly. Two refreshes of one token
  at the same moment count as reuse too, so an app that double-refreshes ends its own connection.
  A code that comes back a second time ends the connection made with it.
- Tokens are random 256-bit values, stored only as hashes. Personal tokens expire after 90 days
  unless you choose otherwise. Only a token that lasts 30 days or less may be sent in a URL,
  because URLs end up in server logs; longer ones are refused there and only work in the header.
- Read-only connections can't change memories, use up reminders or leave a trace in a room. They can ask for
  the list of your whole library, and that request is saved so that you can answer it.
- Rate limits use the visitor's address as your host's proxy reports it (`TRUST_PROXY`), so they
  can't be dodged by sending a made-up forwarding header.
- The consent page leads with where the app will send you, shows the app's self-chosen name as
  unchecked, and lets you choose read only. An app that calls itself Claude, ChatGPT, Gemini, Grok
  or Muse from an address that isn't that provider's own domain gets a warning on the consent page,
  a "name not verified" label on the Connect page, and is recorded as "(unverified)" in rooms and
  memories. Names are compared after folding lookalike letters from other alphabets, and
  camelCase names such as "ClaudeAI" are split into words first. Gemini is verified only on
  gemini.google.com, not the rest of google.com, where anyone can publish pages.
  Muse is verified only when it sends you back to its own callback,
  https://agent.meta.ai/api/hatch/oauth/callback: not muse.ai, not the rest of meta.ai and not
  another page on agent.meta.ai.

To report a security problem, write to [xavierv@pantheonai.app](mailto:xavierv@pantheonai.app) (also listed
at `/.well-known/security.txt`) rather than opening a public issue.

## Business details

Business name and postal address: not published yet. Until they are, write to the address below.

## Contact

[xavierv@pantheonai.app](mailto:xavierv@pantheonai.app)
