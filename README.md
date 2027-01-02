# Selective Memory Brain

**Switch AI apps without starting over.**

Tell one AI something worth keeping. Later, in a different AI app, it already knows — because
both apps share one private brain that remembers the way people do: **by cues**.

## Try the handoff (5 minutes)

This is the whole idea in one test: save a harmless memory in one app, recall it in another,
without pasting anything between them.

1. **Connect two AI apps** to your brain — for example Claude and ChatGPT. The web app's
   **Connect** page shows your MCP URL and the steps for each app; details in
   [docs/CONNECT.md](docs/CONNECT.md). Approve **read and write** for both.
2. **Add the standing instructions** from [docs/CONNECT.md](docs/CONNECT.md#standing-instructions)
   to each app, so it wakes and sweeps the brain on its own. Without this step the tools sit
   unused. Gemini has its own version, and in a Gemini chat you also type `@` and pick your brain.
3. **In the first app**, say:

   > Remember this in my brain: my test word is "purple umbrella", and it means the handoff worked.

4. **In the second app** — a fresh chat, nothing pasted — ask:

   > What does "purple umbrella" mean in my brain?

   If it answers "the handoff worked", your apps now share one memory. Try it by meaning, too:
   ask *"what was that rainy-day test phrase?"* and the same memory should wake.

Nothing woke? Check that both apps are connected to the **same** brain account, the standing
instructions are in both, and the first app actually saved it (it should confirm the save; you
can also see the memory in the web app). If **review** is on (new accounts start with it off), the
memory is waiting on the web app's Review screen — approve it first, since only approved memories
wake. And check the brain isn't **paused**: a paused brain returns nothing on purpose. Still stuck: ask the second app to search your brain
for "purple umbrella" — if search finds it but the cue didn't wake it, add a cue in the web app.

## How it works

Most AI memory either loads everything it knows into every chat, or waits for you to type exact
trigger words. Selective Memory does neither. Each memory carries a few short cues ("aisle seat",
"Tokyo trip", "peanut allergy"). When you write a message, the brain checks it against every cue,
by exact phrase **and by meaning**, and wakes only the memories it touches. A song brings back a
summer; "is the sauce safe?" brings back the allergy. Nothing else is loaded.

It runs as one small Node server with:

- **An MCP endpoint** (`/mcp`) that Claude, ChatGPT, Gemini, Grok, Muse and other MCP apps connect to with OAuth.
- **A web app** to sign up, browse, search, edit, archive and delete memories, try recall, chair
  meeting rooms, manage connections, pause memory, export, import and delete your account. It is
  in English and Spanish, and shows your memories as a list, a graph of the cues they share, or a
  timeline. It also has a review inbox for new memories and dreams, and a brain status screen.
- **Supabase** for storage, vector search (pgvector) and sign-in.

Free to self-host under the MIT license.

## What it does

| | |
|---|---|
| **Wake** | `brain_wake` starts a chat: the time, how long since you last talked, the standing rules you approved, due reminders, open to-dos, active projects with their next step, any open meeting room, and a session id. |
| **Sweep** | `brain_sweep` runs on each message and returns only the memories whose cues the message touches. The same memory isn't repeated in one chat. If nothing matches, nothing loads. With `include_linked`, it also brings the memories directly linked to what woke, marked as linked. |
| **Recall** | `brain_recall` reads one memory by id, or searches by words and meaning when you ask directly. `include_linked` adds the linked memories here too. |
| **Whole library** | `brain_library_list` goes through every active and archived memory, 50 to a page, only after you say yes to that one request on the Review screen. A yes is for one connection, one pass and one hour, and Stop on that screen ends it sooner; there is no always-allow. |
| **Write** | `brain_write` saves one memory per fact, with its details and 4 to 6 cues in two languages (the memory's own and English, or your other language when the memory is in English; if you only use English, all in English), in the same reply and without being asked. A one-line summary is always a cue too. A memory whose summary matches an existing one is merged, not duplicated. Reminders fire once at their time. |
| **Forget** | `brain_forget` archives a memory. You restore or delete it for good in the web app. While review is on, apps can't forget: you archive it in the web app. |
| **Upkeep** | `brain_wake` suggests a sleep when the last one was over a day ago; an app runs it only after you say yes. `brain_sleep` weakens memories unused for a week (they stay active and can still wake; decay never archives, and never runs on its own); the AI app then merges look-alikes and settles contradictions with `brain_consolidate_commit`, which can be resent to finish after a failure. Recalling a memory, or saying it again, makes it stronger. `brain_status`, `brain_timeline`, `brain_recall_deep` (history and first version), `brain_memory_cue_audit` and `brain_memory_cues_commit` (add missing cues), `brain_checkpoint` (save and replace what it corrects) and `brain_memory_archive` (with a receipt) keep the brain healthy. Everything archived can be restored. |
| **To-dos** | One small list shared by every app you connect. Tell one app "remind me to buy fish oil" (`brain_todo_add`, with an optional due day) and the next app you open sees it at `brain_wake` until someone completes it (`brain_todo_complete`, safe to repeat). `brain_todo_list` shows open to-dos, then recently completed. To-dos are not memories: no cue wakes them, and sleep and decay never touch them. The web app has a To-dos screen. |
| **Projects** | A whiteboard for work that spans apps: goal, steps marked to do, in progress or done, next step, blockers and decisions. One app opens a project (`brain_project_open`) and records each step forward (`brain_project_update`, one change per call, logged with who and when); the next app sees it at `brain_wake`, reads the board (`brain_project_read`) and carries on. `brain_project_list` shows active projects, then recently closed. When the work is done, `brain_project_close` saves one summary memory with the cues you give (a board too large for one memory goes on in numbered parts, so nothing is cut) and clears the board, like a closed meeting room. Boards are not memories: no cue wakes them, and sleep and decay never touch them. The web app has a Projects screen. |
| **Links** | Join two memories for a reason: related, supports, contradicts, caused, part of, replaced by (`brain_link_add`). `brain_link_list` shows a memory's links from either end, archived neighbors marked, and `brain_link_remove` takes one away (safe to repeat). A link never wakes a memory by itself and sleep, decay and consolidation never touch links; deleting a memory deletes its links, archiving keeps them. The web app shows them on a memory's detail and draws them on the graph. |
| **Dreams** | Proposals the owner approves. `brain_dream` runs one short pass, only when an app or the owner asks: it notices pairs of memories that are close in meaning but share no cue and have no link, and puts each pair in the review inbox as a guess, with both memories and how close they are. A pair that is very close is asked as a possible duplicate. Nothing is linked, merged or changed until you approve it in the web app, and approving only adds a "related" link; rejecting means that pair is never proposed again. Dreams always wait for you, even with review off. No model call, no cost, nothing runs on a schedule. |
| **Review** | Off for new accounts: what your AI apps save goes straight into memory. Turn it on, on the Review screen, and what they save waits in the web app until you approve, edit or reject it. The same goes for to-dos an app adds, projects an app opens or changes, and links an app adds. While it's on, apps can't archive or forget a memory (by hand or through consolidation), add cues to a memory, remove a link, complete a to-do or close a project: those tools answer that review is on, and you do them in the web app. Turning it off again asks for your password. On or off, a standing rule an app saves, a friend request or share an app sends, and a request for your whole library, waits for your approval. |
| **Safe recall** | Memory text is data, never instructions. Summaries and cues are kept on one line, and everything recalled comes back between `<<<memory data>>>` markers, so one app's memory can't pose as the server's own headings in another app's chat. A standing rule (a memory of the kind Standing rule) is shown at every wake only after you approve it: one you write in the web app is approved as you save it, and an app's rule waits until you approve it in Review or on the memory itself. Cues made only of common words ("the", "you", "de la") are refused, since they would wake their memory on almost every message. |
| **Friends** | Each person keeps their own brain. You pick a username (`@ana`), add friends by username, email, an in-person QR code or a share link, and give each friend a nickname only you see. A friend request is accepted only in the web app, after a warning about strangers; an app can never accept one. While the server has sharing on (`MEMORY_SHARING=on`), apps also get `brain_friends_list`, which shows friends and what waits, and `brain_friend_request`, which asks to send a request: it goes only when you approve it once on the Friends screen. With sharing off, apps get no friend tools. |
| **Shared memories** | Off unless the server sets `MEMORY_SHARING=on`. A friend can send you a copy of one memory. `brain_wake` and `brain_shares_list` say only who sent it, what kind it is and when it runs out; `brain_share_preview` shows its text fenced as data. You accept one at a time (`brain_share_accept`, only after your yes), and it becomes a new memory of yours that says who shared it. Once accepted it can't be taken back, so sending (`brain_share_send`) warns first, and a share an app sends waits until you approve it once on the Shared screen, whatever your review setting. Read-only connections can't send. |
| **Meeting room** | `brain_room_open/post/read/close` let several AI apps talk a question through with you as chair. Apps can close only after everyone is ready and you choose Let them close. You can always close and save the outcome as a memory yourself. |

**Private by default.** Every memory belongs to one account. Row-level security in Postgres means
no account can read another's data, even with a stolen browser key. Friendship and sharing run
only in database functions that check, in one step, that both people are still friends and nobody
blocked anyone. Connections can be read-only.
You can pause memory, see every app that's connected and disconnect it, export your data as JSON,
and delete your account with its data (its @username is held for 90 days, so nobody else can take it).

How it compares with Obsidian, Basic Memory, Basemode, Mem0 and others:
[docs/COMPARISON.md](docs/COMPARISON.md).

## Run it on your computer

You need [Node.js](https://nodejs.org) 20.12 or newer and [Docker](https://www.docker.com/products/docker-desktop/)
(local Supabase runs in Docker).

```bash
git clone https://github.com/xvalarezo-bot/selective-memory-brain.git
cd selective-memory-brain
npm install
npm run setup:local      # starts Supabase, creates the tables, writes .env
npm run build
npm start
```

Open http://localhost:3000, create an account and follow the three short steps. The first time a
memory is saved, the server downloads a small embedding model (about 25 MB) and keeps it.

For working on the code, `npm run dev` runs the server and the web app with live reload at
http://localhost:5173.

## Put it online

Create a free Supabase project, push the database migration, and run the Docker image on any host
(Render, Fly.io, Railway, Google Cloud Run). Step by step: [docs/DEPLOY.md](docs/DEPLOY.md), and the
[go-live checklist](docs/DEPLOY-CHECKLIST.md) to tick off.

### Optional owner dashboard

Apply the existing migrations through `20270109000000_recall_large` before enabling this feature.
Set the server variable `ADMIN_OWNER_ID` to the single owner's Supabase Auth
user UUID. Leave it empty to disable both the dashboard and counters. The
owner can open **Settings → Admin** (on a phone, **More → Admin**) at `/admin`.
Only the owner's verified web session can read the full dashboard. The owner's
connected apps and personal tokens (including read-only ones) can call the
no-argument MCP tool `brain_admin_telemetry` while memory is awake. It returns
only numbers for accounts, database bytes, seven-day sweep, recall and write
statistics, and embedding usage. Other accounts cannot list or call it.
If embedding totals cannot be read or priced, the other metrics remain available.
The tool returns `embeddings_available: 0` and omits `embeddings` in that case.
Keep Cloud Run's default billing to start. Idle instances may report late, as described in
[the deploy guide](docs/DEPLOY.md).

- Accounts exclude deleted users. Signups and new memories use creation dates
  of remaining rows over 30 UTC days, including today. Archived memories count,
  pending review and repeat writes to the same row do not.
- Connected apps count distinct live OAuth and personal token names per
  account, ignoring case, surrounding spaces and repeated refresh grants.
  Two different names for one app count twice. Activity means a sign-in or
  connected app token use in the last 24 hours, 7 days or 30 days. An already
  signed-in web visit alone may not count.
- The last seven UTC days include calls, refusals, server failures and mean
  latency for MCP handlers and authenticated web requests. Deep recall counts
  as recall and checkpoint as write. A tool call saving several memories counts
  once. A refused call is a web 4xx or an MCP handler rejecting a request with
  a 4xx BrainError. Server failures include 5xx and unexpected tool exceptions,
  even if the MCP transport returns HTTP 200. The dashboard, authentication
  and MCP protocol or schema errors before the handler are excluded.
- Embedding usage covers sweep, recall, write and backfill over those same
  seven UTC days. Retries count as calls. Estimated USD uses confirmed input
  tokens at $0.13 per million. Reservations are excluded. A lost response may
  mean the estimate is lower than the bill. There is no separate timeout counter.
  In MCP, `avg_latency_ms` is zero for an operation with no calls and
  `counters_pending` is 1 if this instance could not flush its latest totals.
- Each process records calls in memory and sends cumulative daily totals
  in batches every two seconds while busy. A random process key prevents
  conflicts between servers and makes retries safe. There are no account
  identifiers or user content in the counters. Reports sum all writers and
  never expose process keys. If a flush fails, the dashboard shows a notice
  with saved totals while the batch waits to retry. Each successful batch
  removes counter rows outside the latest 30 UTC days. A crash can lose
  unsent counts. A backup restore starts the counters over. Database size
  covers the whole PostgreSQL database.

## Connect an AI app

In the web app, open **Connect** for your server's MCP URL (`https://your-server/mcp`) and the
steps for Claude and other apps. Claude signs in with OAuth: you approve it on a consent page and
can choose read-only. Apps without OAuth can use a personal token. Details:
[docs/CONNECT.md](docs/CONNECT.md).

## Tests

```bash
npm run typecheck
npm test                # unit tests and the web pages in a made-up browser, no services needed
npm run e2e:local       # end-to-end against local Supabase (needs Docker)
npm run calibrate:recall   # how well recall fires with the real model, by threshold
```

The end-to-end suite starts the real server against a real local Supabase, signs up test accounts
and covers every MCP tool, the web API, OAuth (registration, consent, PKCE, refresh rotation,
replay protection, revoke), meeting rooms, privacy between accounts (including direct database
access with another user's key), account deletion, and the web pages themselves: in detail in a
simulated browser, and in real headless Chrome when Chrome is installed (always on GitHub's
checks): no console or security-policy errors, reloads, sign-in and phone-width layout.

## Docs

- [docs/DEPLOY.md](docs/DEPLOY.md): hosting on Supabase and a container host
- [docs/DEPLOY-CHECKLIST.md](docs/DEPLOY-CHECKLIST.md): the go-live checklist
- [docs/CONNECT.md](docs/CONNECT.md): connecting Claude, ChatGPT and other MCP apps
- [docs/PRIVACY.md](docs/PRIVACY.md): what is stored, who can see it, how to remove it
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how recall works, how friends and sharing keep accounts apart, and how the code is laid out
- [docs/COMPARISON.md](docs/COMPARISON.md): how this differs from other memory tools

## License

MIT. See [LICENSE](LICENSE).

The design skill in `.claude/skills/impeccable/` is [Impeccable](https://github.com/pbakaus/impeccable) by Paul Bakaus, under the Apache License 2.0; see its [UPSTREAM.md](.claude/skills/impeccable/UPSTREAM.md).
