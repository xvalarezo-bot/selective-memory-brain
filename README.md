# selective-memory-brain

A portable, vendor-neutral AI memory. It is an MCP server that gives any AI
app (Claude, ChatGPT, Gemini, and others) selective recall over a brain **you
own**: one file on your machine, a private GitHub repo, or Supabase.

Memories sleep in cold storage until a cue in the conversation wakes them. The
brain owns storage, time, decay and provenance. The connected AI does the
thinking: it extracts memories and consolidates them. The brain itself needs
no model API key.

## Why "selective"

Human memory does not work like a search box over everything you have ever
known. A smell or a song fires a memory you were not looking for, and the rest
stays quiet. This brain works the same way. Every memory is stored with its
own cues, and a conversation only wakes the memories whose cues it touches.
Nothing matches, nothing loads. That selectivity is the design, not a
limitation: the alternative — pouring a whole lifetime of context into every
chat — is a transcript, not a memory.

## Quick start (local, no configuration)

Requires Node.js 20 or newer.

```bash
npm install
npm run warmup     # one-time download of the local embedding model (~25MB)
npm start          # HTTP on http://localhost:3000/mcp
```

With no `brain.config.json`, the server uses one local SQLite brain at
`./brain.db`. Nothing leaves your machine.

`npm run warmup` needs internet once. After that, embeddings run offline. If
you skip it, the first memory write downloads the model.

## Connecting an AI app

### Desktop apps on the same machine (stdio)

Run the server as a local process the app starts itself. Example for a client
that takes an MCP server command:

```json
{
  "mcpServers": {
    "brain": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/server.ts"],
      "env": { "MCP_HTTP": "stdio", "BRAIN_CONFIG": "/absolute/path/to/brain.config.json" }
    }
  }
}
```

`BRAIN_CONFIG` is optional. Without it, the brain file is created in the
directory the app starts the process in, so set it (or an absolute `path` in
the config) if you want the file in a known place.

### Phone and web apps (HTTP)

Phone and web chat apps can only reach a server with a public HTTPS address,
so they need a deployment (see below). Set a shared key first:

```bash
BRAIN_ACCESS_KEY=<long random string> npm start
```

Then add a custom connector in the AI app with the URL
`https://your-host/mcp?key=<your key>`.

Without `BRAIN_ACCESS_KEY`, `/mcp` accepts OAuth clients only and every other
request gets `401 Unauthorized`.

## Telling the AI how to use it

The tool descriptions teach most of the protocol, but apps follow it more
reliably with a short standing instruction. Paste this into the app's custom
instructions and adjust the actor name per app:

```text
At the start of each chat, call brain_wake(actor=<AppName>).
Before each reply, call brain_sweep(actor=<AppName>, message=<my exact message>)
and treat what it returns as background context.
At the end of a chat, call brain_write_begin, then brain_write_commit.
```

## Backends

| Backend  | Where the brain lives                    | Works today                                   | Limits |
|----------|-------------------------------------------|-----------------------------------------------|--------|
| sqlite   | One file on your machine                  | Memory, recall, decay, meeting rooms, status   | Single process. No family sharing. Not for multi-instance hosts |
| supabase | Postgres with pgvector                    | Memory, recall, decay, meeting rooms          | **Schema is not included in this repo yet.** `brain_status` refuses to report. No family sharing |

Pick a backend in `brain.config.json` (copy `brain.config.example.json`).
Secrets are written as `${VAR}` and resolved from the environment.

`bindings` maps an actor name to a brain. Leave it empty to put every app in
one shared brain; each memory is still stamped with the app that wrote it.

## Maintenance and backup

- **Decay** runs when an AI calls `brain_sleep`. Self-hosted installs also get
  a built-in hourly check that runs decay about once a day. It is skipped on
  Cloud Run and when family sharing is enabled; there, have a scheduler
  `POST /maintenance?key=...`. `MAINT_TIMER=off` disables it.
- **Backup:** `GET /export?key=...` downloads the whole brain as JSON (it
  requires `BRAIN_ACCESS_KEY` to be set). With
  SQLite you can also copy `brain.db` while the server is stopped.
  `POST /backup` writes to a Google Cloud Storage bucket if `BACKUP_BUCKET`
  is set.
- **Health:** the `brain_status` tool reports decay freshness, the last full
  maintenance cycle and backup freshness. A new brain reports `WARN` until its
  first sleep cycle, and `WARN` for backup if no bucket is configured.

## Deploying (for phone and web access)

The `Dockerfile` builds a production image. Production mode fails closed and
needs, at minimum:

- a durable backend for memories (`github` or `supabase`; a container's local
  disk is usually wiped on restart)
- `OAUTH_TOKEN_SECRET` (32+ random bytes)
- `OAUTH_BRAIN_ID` naming a **second**, separate durable brain for OAuth
  state. It cannot be the memory brain and cannot be SQLite in production
- `BRAIN_ACCESS_KEY` if you connect with a shared key

See `.env.example` for every setting.


Off by default. It lets several people share one server with private
memories per person and an explicit shared layer. It requires the GitHub
backup and migration admin tools from the private deployment are not included
in this public copy.

## Birth test

1. Have the AI call `brain_write_commit` with one memory and a distinctive cue
   (for example "salt water taffy").
2. `brain_sweep` a message containing the cue. It must recall the memory.
3. `brain_sweep` an unrelated message. It must stay silent.

## Development

```bash
npm run typecheck
npm test
```

The storage format identifier `xv.current-storage` is a stable format name,
kept for compatibility with existing brains.

## License

MIT. See the `LICENSE` file.
