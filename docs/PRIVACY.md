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

## Who can see it

- **Only you.** Every row has an owner. Postgres row-level security lets a signed-in user read only
  their own rows, and lets no one write directly. The browser key can't read anyone else's data;
  the end-to-end tests check this with a second account's key.
- **The server** uses the Supabase secret key and always filters by the account the request
  belongs to. That key stays on the server and is never sent to the browser.
- **Connected AI apps** see what the tools return for your account: woken memories, recall results,
  room turns. A read-only connection can't save or archive anything.
- **Whoever runs the server and the Supabase project** can see the database, as with any hosted
  service. If that's you, nobody else can. If you use someone else's server, they can.

## Where text goes

With the default `EMBED_PROVIDER=local`, cue and message text is turned into embeddings inside the
server and goes nowhere else. With `EMBED_PROVIDER=openai`, that text is sent to OpenAI's
embeddings API. The AI apps you connect see the memories they're given, under their own privacy
terms.

## Your controls (web app)

- **Pause memory**: nothing is recalled or saved until you resume. Apps are told memory is paused.
- **Connections**: see every connected app and personal token, when it was last used, and
  disconnect it. Disconnecting ends its access and refresh tokens at once.
- **Archive, restore, delete** any memory.
- **Export** everything as JSON, and **import** it into another server.
- **Delete account**: removes your account and, through database cascades, every memory, cue,
  session, room, token and setting.

## Security details

- OAuth 2.1 with PKCE (S256 only), exact redirect matching, single-use codes that expire in
  minutes, hour-long access tokens, refresh token rotation. Reusing an old refresh token ends the
  whole connection, which stops a stolen token from being used quietly.
- Tokens are random 256-bit values, stored only as hashes.
- The consent page shows the app's name and where it will send you, and lets you choose read only.

To report a security problem, open a private security advisory on the GitHub repository rather
than a public issue.
