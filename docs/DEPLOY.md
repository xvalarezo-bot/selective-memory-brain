# Putting your brain online

Going live for real use? Tick off [DEPLOY-CHECKLIST.md](DEPLOY-CHECKLIST.md) as you go.

You need two things: a **Supabase project** (database and sign-in, free tier is enough to start)
and a **host for the server** that runs a Docker container. Plan on about 20 minutes.

## 1. Create the Supabase project

1. Sign up at [supabase.com](https://supabase.com) and create a new project. Pick a region close to
   where you'll host the server and save the database password somewhere safe.
2. From your copy of this repo, link the project and create the tables:

   ```bash
   npx supabase login
   npx supabase link --project-ref <your-project-ref>   # the id in your project's URL
   npx supabase db push --remote      # without --remote it targets a local stack
   ```

   This applies `supabase/migrations/`, which turns on `pgvector`, creates the tables and locks
   every table to its owner with row-level security.
3. In **Project Settings > API** note three values: the **Project URL**, the **anon / publishable
   key** and the **service_role / secret key**. Keep the secret key out of git and out of chats;
   it goes only into your host's secret settings.

## 2. Choose a public address

Decide where the server will live, for example `https://brain.example.com` or the address your host
gives you, like `https://my-brain.onrender.com`. This is your `PUBLIC_URL`.

In Supabase, open **Authentication > URL Configuration**:

- **Site URL**: your `PUBLIC_URL`
- **Redirect URLs**: add `PUBLIC_URL/**` (for example `https://brain.example.com/**`)

Sign-in links and confirmation emails send people back to these addresses.

**Email links that work in any browser.** People often open these emails in a mail app or on another
device. Point the two emails at the app's tap-to-confirm page, which works anywhere. In
**Authentication > Emails > Templates**, in each template's message body, use this link:

- **Confirm signup**: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email`
- **Reset password**: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery`

The page does nothing until the person taps its button, so a mail scanner that opens the link
doesn't use it up. Full templates are in [supabase/templates](../supabase/templates), the same ones
the local stack uses.

**Email:** Supabase's built-in email sender is for testing and only sends a few emails an hour. If
other people will sign up, add your own SMTP provider under **Authentication > Emails > SMTP
Settings**. If it's only for you, you can leave email confirmation on and use the built-in sender.

## 3. Run the server

The repo's `Dockerfile` builds one image with the server, the MCP endpoint and the web app. It also
bakes in the small embedding model, so the server starts without downloading anything.

Set these environment variables on your host (see `.env.example` for all of them):

| Variable | Value |
|---|---|
| `PUBLIC_URL` | your public address, `https://…`, no trailing slash |
| `SUPABASE_URL` | Project URL from step 1 |
| `SUPABASE_ANON_KEY` | anon / publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role / secret key (mark it secret) |
| `PORT` | usually set by the host; defaults to 3000 |
| `TRUST_PROXY` | `1` on Render, Fly.io, Cloud Run, Railway and other hosts that put a proxy in front of your container. Leave it unset (0) only if people reach the server directly |
| `EMBED_PROVIDER` | `local` (default). `openai` is refused: it would send every account's text, agreed or not |
| `RECALL_EMBEDDER` | leave unset (off), or `openai-large` for recall with text-embedding-3-large (below); needs `OPENAI_API_KEY` from a secret |
| `MEMORY_SHARING` | leave unset (off) to keep shared memories off; `on` lets friends send each other memories, and gives AI apps the friend and share tools. In the web app, usernames, friends and QR codes work either way |

Give the container at least **1 GB of memory** with `EMBED_PROVIDER=local`; the model needs it.

### Render
New > Web Service > connect your fork > Runtime **Docker**. Add the variables above. Health check
path: `/health`. Pick an instance with 1 GB or more.

### Fly.io
```bash
fly launch --no-deploy            # uses the Dockerfile; set internal port 3000
fly secrets set SUPABASE_URL=… SUPABASE_ANON_KEY=… SUPABASE_SERVICE_ROLE_KEY=… PUBLIC_URL=https://<app>.fly.dev TRUST_PROXY=1
fly scale memory 1024
fly deploy
```

### Google Cloud Run
```bash
gcloud run deploy selective-memory-brain --source . --port 3000 --memory 1Gi \
  --allow-unauthenticated --set-env-vars PUBLIC_URL=https://…,TRUST_PROXY=1,SUPABASE_URL=…,SUPABASE_ANON_KEY=… \
  --set-secrets SUPABASE_SERVICE_ROLE_KEY=<secret-name>:latest
```
`--allow-unauthenticated` is needed because AI apps and browsers reach the server directly; the
server checks every request itself.
Cloud Run keeps every path that ends in `z` for itself, so its own front end answers `/healthz`
with a 404. Use `/health` for any health check there.

#### Optional owner dashboard on Cloud Run

Before the server deploy, confirm that `20270108000000_admin_metrics` and
`20270109000000_recall_large` are applied, in that order. The dashboard
uses the first for the core report and the second for embedding usage.
This works with OpenAI recall turned off. For the server revision
with the dashboard, set the owner's Supabase Auth user UUID. Keep Cloud Run's
default request-based billing to start. Updating the variable alone leaves
the service's billing setting unchanged.

```bash
gcloud run services update <service> --region <region> \
  --update-env-vars ADMIN_OWNER_ID=<owner-uuid>
```

Tools and web requests count locally before replying. Each process sends
totals every two seconds while busy and retries a failed batch after ten
seconds. Between requests, Cloud Run can suspend those timers. A dashboard
read flushes only the process serving that request. Other processes can lag
until they receive traffic or shut down gracefully. A crash or extended
outage can lose unsent totals.

Check **Settings → Admin** after a test call. If a counter write fails but
the report can still load, a notice appears above the saved usage totals.
Refresh to retry. Verify that a refused request raises Refusals while Server
failures stays unchanged.

Only consider `--no-cpu-throttling` if the delay between requests is a
problem. It selects instance-based billing and can charge for idle CPU.
Leave `ADMIN_OWNER_ID` unset to disable the dashboard, its MCP tool and server counters.
Only the configured owner's connections can list and call `brain_admin_telemetry`.
Use a trusted connection for that account. Read-only tokens also have access.

For local development, earlier drafts of this unreleased migration used the
same timestamp. A development stack that already applied a draft needs a
fresh local database with the final migrations. Preserve local data first.
Never reset a hosted database to update this feature.

### Railway or any Docker host
Deploy from the Dockerfile, set the variables, expose the port in `PORT`.

### Recall with text-embedding-3-large

Recall can match in OpenAI's text-embedding-3-large space (3,072 numbers per cue) beside the
384-number vectors (ARCHITECTURE.md, "The larger recall space"). Cue text, which includes each
memory's summary, and message text then go to OpenAI to be embedded, so the privacy policy and an
in-app notice come first: nothing is sent before `RECALL_OPENAI_FROM`, and then only for accounts
whose owners agreed (see "Who agreed", below). The key lives only in Secret
Manager and reaches the server and the re-embed as an environment variable; it is never in git,
plain config or logs. Use a key for this alone (here `openai-recall-key`), apart from any used
for experiments, so its usage, rotation and spending alerts stay separate.

1. **Migration first:** `npx --yes supabase db push` applies `20270109000000_recall_large` and
   `20270110000000_recall_large_halfvec`. They only add (and convert the larger vectors to half
   precision with an index), and give `admin_count` an optional third argument; the running server
   keeps working exactly as before. The second needs pgvector 0.8 or later: in the SQL editor,
   `select extversion from pg_extension where extname = 'vector';`, and if it is older,
   `alter extension vector update;` first (the migration stops with that advice otherwise).
   Apply `20270111000000_admin_recall` before deploying the admin switch. It adds the
   switch history and leaves the current provider unchanged until the first flip.
2. **Key as a secret** (once): `read -rs K && printf %s "$K" | gcloud secrets create
   openai-recall-key --data-file=- && unset K`, and let the server's service account read it
   (`roles/secretmanager.secretAccessor` on that secret).
3. **Notice:** pick the start, far enough ahead for people to see the notice (for example a
   week), and deploy with `--update-secrets OPENAI_API_KEY=openai-recall-key:latest
   --update-env-vars RECALL_EMBEDDER=openai-large,RECALL_OPENAI_FROM=<UTC time>` (written in full,
   such as `2027-01-05T15:00:00Z`; `EMBED_PROVIDER` must stay `local`). From now on the
   web app shows the notice and the updated privacy policy; recall stays on the 384-number vectors
   and nothing is sent until that time.
   `check:deploy` requires `recall_ready: true` on `/health`. This public check
   reports database readiness and configured provider only. If the setting cannot be read,
   recall uses MiniLM and the check fails. Readiness can take five seconds to refresh.
   Check the effective switch position in Admin. Enabling requires a recent owner sign-in
   and confirmation. Disabling takes effect on the next request without another sign-in.
4. **After the start,** fill existing cues from a machine that may read the keys:
   ```bash
   export SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY="$(gcloud secrets versions access latest --secret=<service-role-secret>)"
   export RECALL_OPENAI_FROM=<the same UTC time>
   npm run reembed:large                                   # plan: counts and the most it can cost, no API call
   OPENAI_API_KEY="$(gcloud secrets versions access latest --secret=openai-recall-key)" npm run reembed:large -- --run
   ```
   Until an account's active cues all have a larger vector, its recall stays on the 384-number
   vectors (sweeps also fill 50 at a time), so nothing goes unrecalled meanwhile. Running it again
   embeds only what is still missing; it never passes `--max-usd` (default $1), nor what is left of the
   day's `OPENAI_DAILY_USD`, where it says it stopped for today. It prints the
   requests it sent (retries included), the tokens OpenAI confirmed and their cost, and apart from
   those the most it held against the cap. A batch whose cues changed before a retry is left for
   the next run ("left for the next run").

Check **Admin → Embedding usage** or call `brain_admin_telemetry` from the owner account.
Both show the last seven UTC days including today, with one call per attempt and
estimated cost at $0.13 per million confirmed input tokens. The backfill lane includes
the bulk command and automatic processing of missing vectors.

If embedding usage is unavailable, refresh the dashboard. The core report
stays visible and MCP returns `embeddings_available: 0` without the embedding
totals. Check that the recall migration is applied and the server can read
`admin_embedding_daily`. An unknown provider or model also hides the card's
figures until pricing is defined for it. A successful read with no usage
returns `embeddings_available: 1` and zeroes for all four lanes.

**Turning it back on after the Dec 21 timeout** (the larger vectors are already filled): apply
`20270110000000_recall_large_halfvec` as in step 1, then `gcloud run services update <service>
--update-env-vars RECALL_EMBEDDER=openai-large`. Measure a cold sweep before relying on it: once
the new revision serves, make the first sweep from an app and read its time in the logs
(`gcloud logging read 'resource.labels.service_name="<service>" AND textPayload:"match cues"'`
should show no timeout). Then `npm run check:deploy`, and `npm run reembed:large` should report 0
cues without a larger vector.

**To go back to MiniLM recall:** `gcloud run services update <service> --update-env-vars
RECALL_EMBEDDER=off` (or `--remove-env-vars RECALL_EMBEDDER`). Recall is on the 384-number vectors
again at once; nothing needs re-embedding. To also remove the larger vectors, the claims and the embedding usage counts, run
`supabase/rollback/20270110000000_recall_large_halfvec_down.sql` and then
`supabase/rollback/20270109000000_recall_large_down.sql` afterwards, in that order (each says
how). The first alone puts back full-precision vectors without the index.

#### Who agreed

Text goes to OpenAI only for accounts whose owners agreed in the web app; everyone else's recall runs
on the built-in model. The first deploy with this check needs one extra step, for people you had
already told yourself. In this order:

1. `npx --yes supabase db push --remote` applies `20270120000000_openai_consent`. It agrees for
   nobody. The server still running doesn't read it.
2. Carry over the people you told. The first command lists every account with its id, a shortened
   email, when it was made and how many memories it has, and changes nothing. Pick out the ones you
   told, and name each one's id in the second:
   ```bash
   npm run openai:carry-over
   npm run openai:carry-over -- --told <account id> --told <account id>
   ```
   Leave out anyone you don't recognize or aren't sure of: they are asked in the app and lose
   nothing meanwhile. Accounts made after the rule was set (Dec 25 2026, 12:32 UTC) and ones that
   already answered are refused. `-- --clear-others` also removes the vectors OpenAI had already
   made for accounts without a yes.
3. Deploy the server. Then `npm run check:deploy`: `recall_ready` is false if step 1 was missed (recall
   then runs on the built-in model for everyone).
4. Rebuild the backup job (BACKUP.md): the record of answers joins the backup, format 4.

Skipping step 2 is safe: every account, yours included, stays on the built-in model until its owner
agrees in the app.

**Before going back to a server from before this check,** turn OpenAI recall off in Admin or with
`RECALL_EMBEDDER=off`, and keep it off: that server asks nobody.

## 4. Check it

1. Run `npm run check:deploy -- https://your-server` from your copy of the repo. Every line should
   say `ok`.
2. Open `https://your-server/`, create your account and finish the three setup steps.
3. Connect an AI app: [CONNECT.md](CONNECT.md).

`PUBLIC_URL` must be an `https://` address in production; the server refuses to start with a plain
`http://` one (except localhost), because AI apps won't sign in to it and tokens would travel
unencrypted. Once it is https, the server also tells browsers to always use https.

## Updating

Pull the latest code, run `npx supabase db push --remote` if there are new files in `supabase/migrations/`,
then redeploy the container and run `npm run check:deploy` again.
Always apply the migrations first: each one only adds to the database, so the server that is
still running keeps working while the new one deploys. On Cloud Run that order is:

```
npx --yes supabase db push --remote
gcloud run deploy <service> --source . --region <region>
npm run check:deploy -- https://your-server
```

Backups and rebuilding a lost project: [BACKUP.md](BACKUP.md).

Shared memories stay off until you set `MEMORY_SHARING=on` and redeploy; turn it on only after
friends, the wake notices and accepting have been tried on the deployed server.

**Reserved usernames.** Nobody can pick a username that contains a reserved word (the app's name,
well-known AI apps, `xv`, `admin` and the like, see [ARCHITECTURE.md](ARCHITECTURE.md#friends-and-shared-memories)).
As the operator you can still give an account one, in the Supabase SQL editor:
`insert into public.profiles (owner_id, username) values ('<account id>', '<name>')`. The folded
uniqueness rule still applies.

## Legal pages and who accepted them

1. `npx --yes supabase db push --remote` applies `20270121000000_legal_acceptances` and
   `20270122000000_tour_done`, both before the server.
2. Deploy the server, then run `npm run check:deploy`. It reads every legal page and the sitemap.
3. Rebuild the backup job ([BACKUP.md](BACKUP.md)), so the record of who accepted is backed up.

An account made from Dec 26 2026 21:33 UTC on accepts the Terms and the Privacy Policy before the web app
does anything for it. An older one sees a note it can put aside. When the wording of either page changes in a
way that matters, change its date, `TERMS_VERSION` or `PRIVACY_VERSION` in `src/legal-versions.ts`, and everyone sees the note.
The minimum age is `MIN_AGE` in the same file. The app is built with all three and sends them with each accept, so a page
opened before a deploy can't have its ticks recorded as ones on the new wording: it is told to reload.

Before you open the service to strangers, fill in what only the owner knows: the business name and postal address
(`docs/PRIVACY`, `TERMS` and `SUPPORT`) and the registered copyright agent (`docs/COPYRIGHT`), in both languages.
Until then those lines say "not published yet".

## Proving you own the domain (official MCP Registry)

Optional. The [official MCP Registry](https://github.com/modelcontextprotocol/registry) lists a server under your own domain
only if the domain shows your public key at `/.well-known/mcp-registry-auth`. Set `MCP_REGISTRY_PUBLIC_KEY` and the server
answers there with one plain-text line, `v=MCPv1; k=ed25519; p=<public key>`. Unset, the address is a 404. This publishes nothing.

The private key stays with you: never in this repo, the server's settings or a chat. Whoever holds it can publish under your
domain.

### Making the key, and changing it

Three steps, in bash with OpenSSL 3, in your home folder and not in your copy of the repo. **What they promise:** steps 2 and 3
use the key in the folder that `KEY` names, and no other. Name an old folder, and step 2 shows that old key again. If `KEY` is
empty or its folder has no key, step 2 changes nothing and step 3 says HOLD. No step moves, changes or deletes a key file.

1. Make a key pair, in a new folder of its own. It sets `KEY` for this terminal. In a new terminal, paste the `KEY=` line it
   printed first.

   ```bash
   KEY=$(umask 077; D=$(mktemp -d ~/mcp-registry-key.XXXXXX) && openssl genpkey -algorithm ed25519 -out "$D/private.pem" && echo "$D")
   [ -n "$KEY" ] && printf 'DONE. The key folder is:\nKEY=%q\n' "$KEY" || echo "STOP: no key was made"
   ```

2. Show its public half on the page, in place of any other key. This changes that one variable and leaves the others.

   ```bash
   PUB=$(openssl pkey -in "${KEY:?}/private.pem" -pubout | sed -n 2p)
   case "$PUB" in
     MCowBQYDK2VwAyEA*) gcloud run services update <service> --region <region> --update-env-vars "MCP_REGISTRY_PUBLIC_KEY=$PUB" ;;
     *) echo "STOP: no key in that folder, so nothing was changed" ;;
   esac
   ```

3. Check the page the way the registry does. PASS means the whole answer came, with a 200 and exactly this key. On a HOLD, wait
   a minute and run it again.

   ```bash
   PUB=$(openssl pkey -in "${KEY:?}/private.pem" -pubout | sed -n 2p)
   (set -o pipefail; [ -n "$PUB" ] &&
     curl -sS -m 10 -A mcp-registry/1.0 -H 'Accept: text/plain' -w '\n%{http_code}' https://your-server/.well-known/mcp-registry-auth |
     cmp -s - <(printf 'v=MCPv1; k=ed25519; p=%s\n\n200' "${PUB#MCowBQYDK2VwAyEA}")) &&
     echo "PASS: the page shows the key in $KEY, and only that" || echo "HOLD: no complete answer with only the key in $KEY"
   ```

**To change the key,** or if it's lost or somebody may have seen it, do the same three steps: step 1 makes a new folder. Delete the
old folder by hand, and only after a PASS. The old key stops counting once the new one is shown (a sign-in just made with it lasts
about 5 more minutes). If you can't get to a PASS and somebody may have the key that is shown, take the page down until you can:

```bash
gcloud run services update <service> --region <region> --remove-env-vars MCP_REGISTRY_PUBLIC_KEY
```

Going back to an earlier server revision brings back the key that revision had, so run step 3 after one.

On another host, set `MCP_REGISTRY_PUBLIC_KEY` yourself to what `echo "$PUB"` prints after the first line of step 2. If the page
is a 404, the log says whether the value was refused: anything but one or two such public keys is, so that a private key put there
by mistake is never shown. The rest of the server runs on either way.

## What limits spending

Nobody is charged for using the service, so these limits protect the owner's bill, not the user's:

- **OpenAI, who**: only accounts that agreed can cause a paid request. The switch in Admin stops all of them at once.
  Usage and its estimated cost are counted only when `ADMIN_OWNER_ID` is set.
- **OpenAI, how much a day**: `OPENAI_DAILY_USD` (5) for the whole service and `OPENAI_DAILY_USD_PER_ACCOUNT` (0.50) for
  any one account, by UTC day, in one count that every server instance shares. Both take 0 to 1000; 0 sends
  nothing. `npm run reembed:large` counts toward the day's total too, but not toward an account's share.
  - What $5 is: about 190,000 sweeps with a message of 200 characters, or 4,800 with one of the longest kind (8,000
    characters). The 50 cents: about 19,000, or 480.
  - The count is a ceiling and not a bill. Each request is counted before it goes, at the most it could cost, and
    nothing is given back, so with ordinary English the real cost of a full day is about a quarter of it.
  - At the ceiling, and whenever the count can't be read, nothing goes to OpenAI: recall goes on with the smaller model
    inside the server until midnight UTC, and saving, importing and sweeping never fail for it.
  - To see it: `brain_admin_telemetry` shows today's count, whether the ceiling was reached and how many accounts are at
    their share, as numbers only. The server logs one line a day for each of the two.
- **Requests and storage**: the per-account limits below.
- **Elsewhere**: also set a monthly budget in OpenAI's own settings, and budget alerts at Google Cloud and Supabase.

**Deploying it.** Migrations first: `npx --yes supabase db push --remote` applies `20270123000000_openai_spend` and
`20270124000000_account_limits`, and the server already running never notices them. Then deploy the server and run
`npm run check:deploy`. In the other order nothing breaks either: until the migrations are there the new server sends
nothing to OpenAI, `/health` says `recall_ready: false`, and request limits are counted per instance as before. The
backup's format stays the same, so its job needs no rebuild; after a rebuild from a backup the day's count starts at 0.
To undo: put the server before this one back first, then run the two files in `supabase/rollback`.

`20270125000000_project_text` goes in the same way, before the server: it lets a project's decision or note be 4,000 characters
long. In the other order only those over 1,000 are refused until it is there.

`20270126000000_cue_checks` goes in the same way, before the server: the new server adds cues and fires reminders through the two
functions it makes. It changes nothing stored, and the server before it works with it, so there is no hurry between the two. The
backup job stays as it is. In the other order, adding cues and a sweep with a reminder due fail until it is there.

`20270127000000_accent_folding` needs no new server: `npx --yes supabase db push --remote` is the whole deploy, and sweeps
ignore accents from then on. It adds an empty column to `memory_cues`, a trigger and functions, and writes no row, so no
vector index is rebuilt or grows (on 6,400 cues it took about 15 ms). It waits at most 5 seconds for the table and stops with
an error, changing nothing, if something holds it longer: run it again. The backup job stays as it is; restore a backup made
after it into a database that has it. To undo, run `supabase/rollback/20270127000000_accent_folding_down.sql`, whatever server
is running.

`20270129000000_review_off_at_sign_up` goes in before the server. From then on a new account starts with Review off, on the
server already running too; every account made before it keeps what it has, and none changes between the two. The new
server only brings the texts that say so. In the other order new accounts start with Review on until it is there, and the
screens say that. It waits at most 5 seconds for sign-ups and sign-ins under way and stops with an error, changing nothing, if
that is too short: run it again. The backup job stays as it is, and a restore gives each account the setting the backup holds;
one without a settings row has Review on. To undo, run
`supabase/rollback/20270129000000_review_off_at_sign_up_down.sql`, whatever server is running: new accounts start with Review on
again, and no account that exists changes.

`20270130000000_approve_keeps_update` goes in before the server. It gives every waiting memory the whole list of what
approving it replaces, and a list holds 200 at most. Where one would need more it stops with an error and changes nothing: the
error says how many, in which accounts, and that their owner approves or rejects some of what waits in Review first. Then run
it again. To know before you deploy, run `supabase/checks/20270130000000_before.sql` on the live database: it only reads, and
returns two counts. `over_200` must be 0. Until the migration is done nothing can read or save a memory: pages, apps and
sweeps all wait. That is usually under a second for a few hundred waiting memories, but far longer where corrections go in a
circle, each one replacing the next and the last one the first: a single circle of 201 took between 1 and 30 seconds in local
tests, and every further circle adds to that. The check doesn't show circles, so run the migration at a quiet time. The backup
job stays as it is. A backup made before this migration holds the short lists: restore it into a database with the migrations
up to `20270129000000`, then run this one. To undo, put the server before this one back, then run
`supabase/rollback/20270130000000_approve_keeps_update_down.sql`; its first lines say what that loses.

`20270131000000_step_in_progress` goes in before the server. It lets a project's log say that a step was marked in progress, has the
database check each change of a step's state against the board it ends on, and changes no row. In the other order, marking a step
in progress is refused until it is there. The server before this one may keep running meanwhile. It can't put a step in progress, or
one that is in progress back to to do: approving an app's request for that is refused, nothing changes, and it stays in Review for the
new server. If the step is in the state asked for already, the approval goes through, no step changes, and the log says that it was
already so. That server shows a step in progress as to do, and can't word the log line that marked it.

To undo it, put the server before this one back, then run `supabase/rollback/20270131000000_step_in_progress_down.sql`. Steps in
progress go back to to do. Every request to change a step's state that still waits in Review, "done" too, becomes a note of what was
asked, and approving it changes no step: mark those steps by hand on the board. The script tries for 5 seconds to find no change to a
board under way, and stops with an error, changing nothing, if there always is one: run it again. An approval that was on its way when
it ran finds its request gone and changes nothing. Putting the migration in again later doesn't bring them back. Lines of the log that
marked a step in progress, or put one back that wasn't done, become notes that say so. A backup made while this migration was in goes
into a database that has it; then run the undo script there.

`20270201000000_library_requests` goes in before the server. It adds one empty table and three functions, and changes no row; the server
already running never uses them. In the other order, `brain_library_list` answers that it can't take requests yet, no request shows in Review,
and everything else works. Backups leave the table out on purpose and their format stays the same, so the backup job needs no rebuild.

To undo it, put the server before this one back, then run `supabase/rollback/20270201000000_library_requests_down.sql`. With that server
the tool is gone, and a yes being used just runs out within its hour. With the script, every request and yes is gone at once, and putting the
migration in again brings none back. A page on its way when the script runs is finished first; the next one is refused. An answer pressed in
Review at that moment says that the request isn't waiting any more.

`20270202000000_billing` goes in before the server. It adds two tables for the paid plan, and gives the 10 earliest accounts with a
confirmed email their places, which keep them free for good; the next accounts get what is left of the 10 as they confirm theirs. It
limits nobody and sells nothing. It waits at most 5 seconds for sign-ups under way and stops with an error, changing nothing, if that
is too short: run it again. The server already running never uses the tables. In the other order the app works, and only the export
fails until the migration is there. Rebuild the backup job after it ([BACKUP.md](BACKUP.md), format 6), or the next backup stops.

To undo it, put the server before this one back, then run `supabase/rollback/20270202000000_billing_down.sql`. It refuses while
anyone has a plan that hasn't ended, and its first lines say how to keep the list of the first 10.

## Charging for a plan

Off until you set `BILLING=on`, and every account then keeps the full limit. What the plan is, once on:

| | Free | Paid, $9 a month or $90 a year | The first 10 accounts |
|---|---|---|---|
| Active and waiting memories | `FREE_MAX_MEMORIES` (1,000) | `MAX_MEMORIES_PER_ACCOUNT` (10,000) | the same as paid, free for good |
| Everything else | the same | the same | the same |

The prices are in `src/billing.ts` (`PLAN`), because the app shows them; the server sells nothing if Stripe's price says otherwise.
Who the first 10 are, in the SQL editor:
`select p.n, u.email, u.created_at from public.billing_places p left join auth.users u on u.id = p.owner_id order by p.n`.
A place whose account was deleted stays used, without an email.

**Before you turn it on**

1. Decide the refund rule. `BILLING_REFUND_DAYS` is what the refunds page and the plan page promise, in both languages, and you give
   refunds by hand at Stripe. `0` says that a period that has started isn't refunded.
2. Fill in the business name and address on the legal pages (see [above](#legal-pages-and-who-accepted-them)).
3. Look into sales tax and VAT. Nothing here adds or collects any: people pay the price shown.
4. Say it in the app first. Deploy this version with `BILLING` unset: the Terms and the Privacy Policy that come with it speak of the plan,
   and everyone sees the note about them.

**At Stripe**, first all of it in a sandbox, then again with the live account:

1. One product with two prices in US dollars: $9 every month and $90 every year. Keep both ids (`price_...`).
2. A restricted key that can **write** Customers, Subscriptions, Checkout Sessions and Customer portal, and **read** Prices, Charges and
   Disputes. Nothing else.
3. Settings > Billing > Customer portal: let people change their card, see invoices and cancel at the end of the period. Leave switching
   plans off. Save it once, or the "Open at Stripe" button fails.
4. Settings > Billing > Subscriptions and emails: when every retry of a payment has failed, cancel the subscription. Turn on the emails for
   receipts, failed payments and renewals.
5. A webhook endpoint at `https://your-server/stripe/webhook`, with **snapshot** events (not thin ones):
   `customer.subscription.created`, `.updated`, `.deleted`, `.paused` and `.resumed`, `customer.deleted`, `invoice.paid`,
   `invoice.payment_failed`, `charge.refunded`, `charge.dispute.created`, `.updated`, `.closed`, `.funds_withdrawn` and
   `.funds_reinstated`. Keep its signing secret (`whsec_...`).

**Turning it on** (Cloud Run; the two secrets go in Secret Manager first):

```bash
gcloud run services update <service> --region <region> \
  --update-secrets STRIPE_SECRET_KEY=<secret-name>:latest,STRIPE_WEBHOOK_SECRET=<secret-name>:latest \
  --update-env-vars BILLING=on,BILLING_REFUND_DAYS=<days>,STRIPE_PRICE_MONTHLY=<price id>,STRIPE_PRICE_YEARLY=<price id>
npm run check:deploy -- https://your-server
```

A server with a setting missing or in the wrong shape doesn't start, so Cloud Run keeps the one before it, and the log names the
setting. Then buy the plan once yourself, with an account that isn't one of the first 10, cancel it in the app and refund it at Stripe.

**Afterwards**

- **Turning it off**: `BILLING=off` and leave the `STRIPE_` settings in. Nobody new can buy and nobody is limited. Whoever pays goes on
  paying until they cancel or you do it at Stripe, and can still see, cancel and delete in the app.
- **A refund**: give back the whole payment at Stripe, and cancel the subscription there too; a refund alone turns the plan off here but
  doesn't stop the next payment. Part of a payment given back changes nothing here.
- **Deleting an account from the Supabase dashboard** doesn't end its plan. Delete its customer at Stripe first. In the app both happen
  together. If one was missed, the log says so, with the customer's id, at Stripe's next event about it.
- **After a rebuild from a backup**, the plans are as they were then. Each one is read from Stripe again at its next event, or
  three days after the end of its period at the latest. Somebody who paid after the backup gets the plan back with Stripe's next event;
  in the Stripe dashboard you can send an old event again.
- **If the log says** that an account has a second customer, look at Stripe for two customers with the same `account` in their metadata, and
  cancel and refund the one the app doesn't show.

## Limits for a shared server

`MAX_MEMORIES_PER_ACCOUNT` caps active memories per account. It defaults to 10000; only an explicit
0 means no cap. It keeps one account from filling the database. With the paid plan on, a free account has a smaller one:
see [Charging for a plan](#charging-for-a-plan).
Each account also has rate limits, counted across all of its tokens, sessions and server instances:
`RATE_LIMIT_API_PER_MINUTE` (600 web API requests), `RATE_LIMIT_MCP_PER_MINUTE` (600 MCP messages; a batch counts
each one in it, up to 100, and one larger than this limit never fits),
`RATE_LIMIT_SWEEP_PER_MINUTE` (120 sweeps, from apps and the web app together),
`RATE_LIMIT_WAKE_PER_MINUTE` (30 wakes) and `RATE_LIMIT_IMPORT_PER_HOUR` (10 imports). Each must be 1
or more. The shared count is kept in the database. If it can't be read, each instance counts alone, so
requests go on. Importing also needs a sign-in from the last 5 minutes, at every step that saves something.
Before anyone is known, limits are per address and per instance (sharing them would mean keeping people's
addresses), so `TRUST_PROXY` has to be right:
`RATE_LIMIT_BAD_SIGN_INS_PER_MINUTE` (300) counts tokens and sessions that turn out to be wrong.
An account has at most 20 live personal tokens, with no two of the same name, and at most 50 live app
connections. A new token is read-only unless write is chosen.
`MAX_OPEN_TODOS_PER_ACCOUNT` caps open to-dos (and those waiting for review) per account. It
defaults to 500; 0 means no cap.
`MAX_ACTIVE_PROJECTS_PER_ACCOUNT` caps active project boards (and those closing or waiting for review) per
account. It defaults to 20; 0 means no cap.
`MAX_LINKS_PER_ACCOUNT` caps links between memories (and those waiting for review) per account. It
defaults to 5000; 0 means no cap. Each memory holds at most 50 links whatever this is set to.
The database counts each cap under a lock for the account, so parallel requests can't go past it.
`DREAM_THRESHOLD` and `DREAM_DUPLICATE_THRESHOLD` set how close two memories must be for a dream
to propose them (defaults depend on the embedder; see [ARCHITECTURE.md](ARCHITECTURE.md#dreams)).
`DREAM_MAX_SCAN` (500), `DREAM_MAX_NEW` (10 per pass), `DREAM_MAX_PENDING` (50 waiting) and
`DREAM_MIN_MEMORIES` (5) bound each pass. Dreams run only when asked; nothing is scheduled.
