# Privacy

Selective Memory is built so that your memories are yours: private by default, loaded only when
cued, and easy to take with you or delete.

## What is stored

| Stored | Not stored |
|---|---|
| Your email and sign-in (Supabase Auth) | Your chat messages. `brain_sweep` reads a message to match cues and keeps only which memories it woke, so they aren't repeated in the same chat |
| Memories: summary, details, kind, importance, who wrote them, when they were recalled | Passwords (Supabase handles them) |
| Cues and their embeddings (384 numbers each, for matching by meaning) | Tokens in readable form. Only a SHA-256 hash of each token is kept |
| Meeting room turns, until the room closes | Anything from other accounts |
| Connected apps and personal tokens (name, access level, last used) | |
| Your username, your friends, the nicknames you gave them, who you blocked, requests and codes | Your email shown to anyone: friends find you by username; a request by email never says whether you have an account |
| Shared memories: a copy of the text from when it was sent, and on yours, who shared it and when | QR codes and share links in readable form. Only a hash of each is kept |

## Who can see it

- **Only you.** Every row has an owner. Postgres row-level security lets a signed-in user read only
  their own rows, and nobody, owners included, can change rows directly with a browser key: every
  change goes through the server, which applies pause, limits and cue rules. The end-to-end tests
  check both, with a second account's key and with the owner's own key.
- **The server** uses the Supabase secret key and always filters by the account the request
  belongs to. That key stays on the server and is never sent to the browser.
- **Connected AI apps** see what the tools return for your account: woken memories, recall results,
  room turns, your to-do list and your project boards. A read-only connection can't save or
  archive anything, add or complete a to-do, or open, change or close a project.
- **Friends** see your @username (and their own nickname for you), never your email. Before they
  accept something you shared, they see only that it is from you, what kind it is and when it runs
  out. They see a memory's text only if you send it to them, and once they accept it, the copy is
  theirs: you can't take it back. Nobody sees how many memories you have or what you've been doing.
  Their apps never get to read your brain: search, recall, sweep, the review inbox and export reach
  only the account they belong to, and the end-to-end tests try each one from a friend's account
  and from an unrelated third one.
- **Whoever runs the server and the Supabase project** can see the database, as with any hosted
  service. If that's you, nobody else can. If you use someone else's server, they can.

## Where text goes

With the default `EMBED_PROVIDER=local`, cue and message text is turned into embeddings inside the
server and goes nowhere else. With `EMBED_PROVIDER=openai`, that text is sent to OpenAI's
embeddings API. The AI apps you connect see the memories they're given, under their own privacy
terms.

## Your controls (web app)

- **Pause memory**: until you resume, connected apps get nothing back and change nothing. Sweep,
  recall, write, forget and every meeting room tool answer only that memory is paused. Wake answers
  with the time and that memory is paused: no memory count, last session, rules, reminders or
  rooms, and it records no session. You can still see and edit everything in the web app.
- **Connections**: see every connected app and personal token, when it was last used, and
  disconnect it. Disconnecting ends its access and refresh tokens at once.
- **Review** is on for a new account: what an app saves waits for you until you approve, edit or
  reject it. You can turn it off on the Review screen. Apps can't close a meeting room while review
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
  With review on, a share you send waits for you, showing all of it, and one an app accepts waits
  too; apps can't decline, undo or send friend requests for you. When you decline, the sender is
  never told: it looks to them like it is still waiting, until it runs out.
- **Archive, restore, delete** any memory.
- **Export** everything as JSON, and **import** it into another server. Export includes to-dos,
  project boards, links between memories and dreams; import brings back memories, the links between
  the memories it brings back, and the dreams you rejected between them.
- **Dreams** are guesses about which memories belong together. They stay in your review inbox
  until you approve or reject them, and no app can approve one.
- **Delete account**: removes your account and, through database cascades, every memory, cue,
  session, room, token and setting, and your friendships, requests and shares. Copies a friend
  already accepted stay theirs, marked as from a deleted account.

## Security details

- OAuth 2.1 with PKCE (S256 only), exact redirect matching, single-use codes that expire in
  minutes, hour-long access tokens, refresh token rotation. Reusing an old refresh token ends the
  whole connection, which stops a stolen token from being used quietly. Two refreshes of one token
  at the same moment count as reuse too, so an app that double-refreshes ends its own connection.
  A code that comes back a second time ends the connection made with it.
- Tokens are random 256-bit values, stored only as hashes. Personal tokens expire after 90 days
  unless you choose otherwise. Only a token that lasts 30 days or less may be sent in a URL,
  because URLs end up in server logs; longer ones are refused there and only work in the header.
- Read-only connections can't change memories, use up reminders or leave a trace in a room.
- Rate limits use the visitor's address as your host's proxy reports it (`TRUST_PROXY`), so they
  can't be dodged by sending a made-up forwarding header.
- The consent page leads with where the app will send you, shows the app's self-chosen name as
  unchecked, and lets you choose read only. An app that calls itself Claude, ChatGPT, Gemini, Grok
  or Muse from an address that isn't that provider's own domain gets a warning on the consent page,
  a "name not verified" label on the Connect page, and is recorded as "(unverified)" in rooms and
  memories. Names are compared after folding lookalike letters from other alphabets, and
  camelCase names such as "ClaudeAI" are split into words first. Gemini is verified only on
  gemini.google.com, not the rest of google.com, where anyone can publish pages.

To report a security problem, open a private security advisory on the GitHub repository rather
than a public issue.
