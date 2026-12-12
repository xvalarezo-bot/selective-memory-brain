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

## Upkeep

The upkeep tools follow the private Selective Memory brain, cut down to what is safe for a shared,
self-hosted service. Everything is per account, and nothing is deleted: what upkeep removes is
archived with a reason (`RETIRED`, `SUPERSEDED`, `MERGED`, `REFUTED`, or `FORGOTTEN` when you
archive by hand) and you can restore it. Nothing runs on its own: upkeep happens only when an AI app
calls a tool or you press a button.

- **Decay.** Memories unused for a week lose strength: 0.98 per week that really passed since the
  last sleep, a little less for memories recalled often. Strength stops at 0.1, or 0.4 for a painful
  lesson (valence -0.5 or lower). Decay never archives or deletes: a faded memory stays active and
  can still wake. It runs only at `brain_sleep` or when you press **Run sleep**; the first sleep
  starts its clock. Waking the brain never runs it, and read-only apps can't.
- **Strengthening.** Each recall adds 15% of what's left to full strength, so it gives less each
  time. Writing the same thing again adds 10% and counts as more evidence.
- **Sleep and consolidation.** `brain_sleep` runs decay and returns recent memories. The AI app
  sends back merges and contradictions once per cycle with `brain_consolidate_commit`. Decisions
  and corrections are never merged. A merge keeps the strongest feeling and the sum of evidence.
  The cycle is claimed as `processing` with the plan saved, and each step is recorded as it's
  applied; if a call fails part-way, sending the same plan again finishes the rest without
  repeating a step, and only then is the cycle marked done with its counts.
- **Checkpoints.** `brain_checkpoint` saves memories that may name older ones they correct
  (`supersedes`); those are archived and linked, and `brain_recall_deep` shows the chain.
- **Staged review.** With review on, what an AI app writes (including a merge or a room's summary)
  is saved as `staged`: it can't wake, be recalled or replace anything until you approve it in the
  web app. Approving applies what it replaces; rejecting deletes it, since it never woke. While
  review is on, consolidation refuses contradictions, so no AI decision archives a memory without
  you.
- **Status.** `brain_status` and the web app's Brain status screen show counts, strength, decay
  health (warns after a week without sleep, fails after two), the last sleep, cue coverage and memories with
  fewer than two hand-picked cues. **Run sleep** in the web app only decays; merging needs an AI app.
- **Paused** memory refuses every upkeep tool and reveals nothing.

## To-dos

A small list shared by every app connected to one account, kept apart from memories on purpose.

- **Own table.** `todos` holds the text (up to 500 characters), an optional due day, who added it
  and who completed it. It has no cues, so sweep and recall never return a to-do, and sleep, decay,
  consolidation and archive never read or change one. Completing a to-do writes no memory. An open
  to-do stays open until it is completed.
- **Three tools.** `brain_todo_add`, `brain_todo_list` (open first, soonest due then oldest, up to
  50, then the 10 most recently completed, with a note when there are more) and
  `brain_todo_complete` (by id; completing again changes nothing and says so). `brain_wake` lists
  up to 10 open to-dos the same way, with how many more are open.
- **Same rules as memories.** Every query is scoped to the account and RLS lets an owner read only
  their own rows and change none directly. Another account's to-do is not found (404). Read-only
  connections can list but not add or complete. While paused, apps get nothing back and can't add
  or complete; the owner still sees the list in the web app but can't change it until they resume.
  With review on, a to-do an app adds waits as `staged` in Review and is not open until approved;
  what the owner adds or completes in the web app never waits. `MAX_OPEN_TODOS_PER_ACCOUNT`
  (default 500, 0 for no cap) caps open and waiting to-dos per account.
- **No scheduler.** Due days are shown, never pushed: nothing runs on a timer and nothing sends a
  notification.

Left out on purpose: backups, migrations and other operator tools, the self-model, dreaming and
links between memories.

## Code layout

```
src/
  index.ts        entry point (reads .env)
  config.ts       environment settings
  app.ts          Express app: /mcp, /api (web app), /oauth, static web app
  mcp.ts          the twenty-one MCP tools
  brain.ts        memories, cues, wake, sweep, recall, write, forget, export/import,
                  decay, sleep, consolidation, status, timeline, staged review
  maintenance.ts  upkeep rules and the text the upkeep tools return
  todos.ts        the shared to-do list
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
| `/health` | your host | none |

The MCP endpoint is stateless (a fresh MCP server per request), so it scales horizontally.
