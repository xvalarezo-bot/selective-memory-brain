# How it works

## Recall by cues

A memory is a summary, optional details, and 2 to 6 **cues**: short phrases that should bring it
back. Its summary is added as one more cue automatically. Each cue is stored with an embedding.

When a message arrives (`brain_sweep`), the server:

1. Normalizes the message (lower case, punctuation removed) and embeds it once.
2. Finds cues that either **appear in the message as a phrase** (exact match) or are **close in
   meaning** (cosine similarity at or above `SEMANTIC_THRESHOLD`, default 0.4 for the local model, set from `npm run calibrate:recall`), using a pgvector
   HNSW index inside the `brain_match_cues` database function.
3. Ranks the memories those cues belong to, exact matches first, then by match strength, importance, how strong the memory is
   and how recently it was used (strength fades with a 90-day half-life and grows a little each time
   it's recalled).
4. Leaves out memories already woken in this chat, returns at most `SWEEP_LIMIT`, and marks them
   recalled.
5. Adds any reminders that are due. A reminder fires once.

Nothing is loaded when nothing matches. The one exception is standing rules: memories of the kind
Standing rule with importance 70% or higher (up to 8) come back at every `brain_wake`.

This is the difference from keyword triggers: you don't have to list every wording, because
meaning counts; and from "load everything": a large memory costs nothing until something cues it.

**Embedders.** `local` runs all-MiniLM-L6-v2 (384 dimensions) inside the server with
`@huggingface/transformers`. `openai` uses text-embedding-3-small cut to 384 dimensions, so the
database is the same either way; switching providers needs the cues re-embedded (export, then
import). `hash` is an offline word-overlap stand-in used by the tests.

## Meeting rooms

One live room per account. AI apps post `TURN`s in a fixed line format (`My turn`, `Input`,
`Ready: yes|no`, `Handoff: …`) or short `NOTE`s. The room tracks who has read how far. It can
close when every participant's latest turn says `Ready: yes`, or when you approve in the web app;
the closer must have read every turn. The summary is saved as a memory and the turns are deleted.

## Code layout

```
src/
  index.ts        entry point (reads .env)
  config.ts       environment settings
  app.ts          Express app: /mcp, /api (web app), /oauth, static web app
  mcp.ts          the nine MCP tools
  brain.ts        memories, cues, wake, sweep, recall, write, forget, export/import
  rooms.ts        meeting rooms
  auth.ts         personal tokens, Supabase session check
  oauth.ts        OAuth 2.1 server: discovery, registration, authorize, token, revoke
  embeddings.ts   local / openai / hash embedders
  text.ts         normalization and cue helpers
  warmup.ts       downloads the local model ahead of time
web/src/          React web app (Vite)
supabase/         local config and the database migration
test/unit/        fast tests, no services
test/e2e/         real server + real local Supabase, including the web pages
```

## Requests

| Path | Who calls it | Auth |
|---|---|---|
| `POST /mcp` | AI apps | OAuth access token or personal token |
| `/api/*` | the web app | Supabase session (JWT) |
| `/.well-known/oauth-*`, `/oauth/*` | AI apps during sign-in | OAuth |
| `/connect` | you, during sign-in | the consent page |
| `/healthz` | your host | none |

The MCP endpoint is stateless (a fresh MCP server per request), so it scales horizontally.
