# Backups and disaster recovery

Supabase's free plan keeps no backups you can restore yourself. This sets up a daily backup of
everything needed to rebuild every account, into a private Cloud Storage bucket that only you can
read, and explains how to rebuild a fresh project from one.

- **What runs:** a Cloud Run job built from [`backup/`](../backup) runs `pg_dump` once a day,
  started by Cloud Scheduler, and uploads one gzipped SQL file to your bucket.
- **Who can read it:** only you. The job's own account can add files to the bucket but can't read,
  replace or delete any. Google encrypts every file at rest; there is nothing to turn on.
- **How long it's kept:** a bucket lifecycle rule deletes each file after 35 days (the retention
  cap). The job itself never deletes anything.
- **Proof it restores:** `npm run e2e:local` ends with a drill
  ([test/drill/restore-drill.test.ts](../test/drill/restore-drill.test.ts)) that fills a local stack
  with synthetic accounts, backs it up with the same script, wipes it back to a fresh project and
  restores it, then checks every table row for row, signs in with the old passwords and checks that
  the apps' old tokens no longer work. It also feeds the restore damaged, incomplete and tampered
  backups and checks that each restores nothing and prints no row. CI runs it on every pull request.
- **When it fails:** two alerts email you (setup step 6).

## What a backup holds

One `pg_dump --data-only` run, so every table comes from the same moment. The tables are listed by
name in [`backup/tables.txt`](../backup/tables.txt):

| Kept | Left out (running state, rebuilt as people use the brain) |
|---|---|
| every account's memories, cues, links, provenance, dreams and review items | wake sessions and what they already recalled (`brain_sessions`, `session_recalls`) |
| friends, requests, blocks, invites, usernames, shared memories | half-used sign-in codes (`oauth_codes`) |
| projects and their logs, to-dos, meeting rooms and their turns | who is in a meeting room right now (`room_presence`) |
| settings, recall switch audit history, beta-notice acceptances, the record of answers about OpenAI, records of imports from an older brain | limit counters (`social_attempts`, `account_limits`) and the day's OpenAI count (`openai_spend_daily`, `openai_spend_accounts`), which starts again at 0 |
| AI app connections and personal tokens (stored hashed) | restores in progress (`import_runs`, `import_run_pieces`, `import_run_chunks`) |
| sign-in records: `auth.users` (email, hashed password) and `auth.identities` | open web sessions (`auth.sessions`, refresh tokens) |

So after a rebuild people sign in to the web app again with their usual password and reconnect their
AI apps: the restore revokes every app token, open invite link and emailed sign-in link in the
backup, so one revoked or used after the backup can't come back to life ([After a rebuild](#after-a-rebuild-what-comes-back-from-the-past)).

A table that a later migration adds is not backed up until it's listed in `backup/tables.txt`, and a
test fails until it is, so every new table is a choice. Both the job and the restore refuse a backup
whose tables aren't exactly that list: one that lacks a table (a restore without `brain_settings`
would quietly unpause every paused brain), one that holds rows of a table left out on purpose, or
one that holds anything but table rows.

Each backup's first line records its **format**, the version of that table list (`format` in
`tables.txt`), and the restore reads only its own format. The format goes up whenever a table joins
or leaves the list, so an older backup is restored with the `backup/` folder from a commit that has
its format (rebuild step 2).

Format 3 adds the OpenAI recall switch and its history. Rebuild the backup job after applying
migration `20270111000000`. Keep `RECALL_EMBEDDER=off` during recovery until you verify the
restored setting. Older backups have no switch history and use the environment default.

Format 4 adds the record of who answered what about OpenAI (`openai_consent_log`). Rebuild the backup
job after applying migration `20270120000000`. Whether an account's text may go to OpenAI **now**
(`openai_consent` and `openai_consent_nos`) is left out on purpose: someone may have said no since the
backup, so after a rebuild nobody's text is sent until they agree again in the web app. The larger
vectors in the backup come back unused; `npm run openai:carry-over -- --clear-others` removes them for accounts without a
yes. A copy of the whole database made another way (Supabase's own backups) brings old answers back
with it: empty both tables after restoring one.

Format 5 adds the record of who accepted the Terms and the Privacy Policy (`legal_acceptances`, with
the address they accepted from). Rebuild the backup job after applying migration `20270121000000`.
Someone who accepted after the backup was made is asked again after a rebuild.

Format 6 adds the first 10 accounts (`billing_places`) and the copy of each paid plan (`billing_accounts`). Rebuild the backup job
after applying migration `20270202000000`. The places come back as they were. A plan may have changed since the backup: see
"After a rebuild" under [Charging for a plan](DEPLOY.md#charging-for-a-plan).

The file holds every email address, hashed password and memory in the brain. Treat it like the
database itself: keep it in the bucket and in Cloud Shell only, never on a laptop or in a chat, and
delete any copy you download once you're done.

## One-time setup

Run these in Cloud Shell from your copy of the repo. Fill in your own values first:

```bash
PROJECT_ID=<gcp-project-id>
REGION=<cloud-run-region>             # the region your server runs in
BUCKET=<private-backups-bucket>       # an existing private bucket, or a new one
OWNER=<your-google-account-email>
SA=smb-backup@$PROJECT_ID.iam.gserviceaccount.com
gcloud config set project $PROJECT_ID
```

### 1. A read-only database login

The job signs in as `smb_backup`, a login that can read every table and write nothing. Make a long
random password, then create the login as `postgres` (Supabase dashboard > **Connect** >
**Session pooler** gives the address; use your database password). Both values are exported so
`docker run -e` passes them in:

```bash
read -rs ADMIN_URL      # postgresql://postgres.<ref>:<db-password>@<pooler-host>:5432/postgres?sslmode=require
read -rs BACKUP_PW      # e.g. the output of: openssl rand -base64 32 | tr -d '/+='
export ADMIN_URL BACKUP_PW
docker run --rm -i -e ADMIN_URL -e BACKUP_PW -v "$PWD/backup:/backup:ro" postgres:17-bookworm \
  sh -c 'psql "$ADMIN_URL" -X -v ON_ERROR_STOP=1 -v password="$BACKUP_PW" -f /backup/reader-role.sql'
```

Then keep its address in Secret Manager. Through the session pooler the user name is
`smb_backup.<ref>`:

```bash
printf '%s' "postgresql://smb_backup.<ref>:$BACKUP_PW@<pooler-host>:5432/postgres?sslmode=require" \
  | gcloud secrets create smb-backup-db-url --data-file=-
unset ADMIN_URL BACKUP_PW
```

**What this login can read.** It reads every table in the database, including ones a backup leaves
out, such as Supabase's own sign-in sessions and refresh tokens. A narrower login isn't possible
with these scripts: `postgres` can grant `SELECT` on `auth.users` but not use of the `auth` schema
itself, so reading `auth.users` takes the built-in read-everything role. Keep its address in Secret
Manager only, where just the job's account can read it (step 2).

### 2. The job's own account

```bash
gcloud iam service-accounts create smb-backup --display-name="Selective Memory Brain backups"
gcloud secrets add-iam-policy-binding smb-backup-db-url \
  --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor
```

### 3. Lock the bucket to you

```bash
# A new bucket: gcloud storage buckets create gs://$BUCKET --location=$REGION
gcloud storage buckets update gs://$BUCKET --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=user:$OWNER --role=roles/storage.admin
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=roles/storage.objectCreator
# A new bucket lets every project owner, editor and viewer in by default. Take those out:
gcloud storage buckets remove-iam-policy-binding gs://$BUCKET --member=projectEditor:$PROJECT_ID --role=roles/storage.legacyBucketOwner
gcloud storage buckets remove-iam-policy-binding gs://$BUCKET --member=projectEditor:$PROJECT_ID --role=roles/storage.legacyObjectOwner
gcloud storage buckets remove-iam-policy-binding gs://$BUCKET --member=projectViewer:$PROJECT_ID --role=roles/storage.legacyBucketReader
gcloud storage buckets remove-iam-policy-binding gs://$BUCKET --member=projectViewer:$PROJECT_ID --role=roles/storage.legacyObjectReader
gcloud storage buckets get-iam-policy gs://$BUCKET
```

A remove that says the binding isn't there is fine. The last command should list only you,
`projectOwner` (that's you too, as the project's owner) and the job's account with `objectCreator`.

**Project-wide roles reach every bucket.** Anyone with Owner, Editor or a Storage role on the whole
project can read this bucket whatever the bucket says. That often includes Google's default service
accounts: the Compute Engine default account has Editor, and a Cloud Run service with no account of
its own runs as it. List who has them:

```bash
gcloud projects get-iam-policy $PROJECT_ID --flatten="bindings[].members" \
  --filter="bindings.role~^roles/(owner|editor|viewer|storage)" --format="table(bindings.role, bindings.members)"
gcloud run services describe <service> --region=$REGION --format="value(spec.template.spec.serviceAccountName)"
```

For the backups to be yours alone, only you should be on that list. If the server runs as the
default compute account (the second command prints it or nothing), give it its own account with only
access to its own secret, redeploy, and then take Editor off the default account. Do that as its own
change and run `npm run check:deploy` after it.

### 4. Retention cap

A lifecycle rule deletes each backup 35 days after it's made, so the bucket keeps about 35 daily
files. Setting lifecycle replaces the bucket's whole rule list, so read the current rules first and
keep them:

```bash
gcloud storage buckets describe gs://$BUCKET --format="json(lifecycle_config)"
```

Write `lifecycle.json` with the backup rule plus every rule that command showed. For a bucket that
already has one rule deleting every file after 90 days, that is:

```json
{
  "rule": [
    { "action": { "type": "Delete" }, "condition": { "age": 35, "matchesPrefix": ["db-export/"] } },
    { "action": { "type": "Delete" }, "condition": { "age": 90 } }
  ]
}
```

```bash
gcloud storage buckets update gs://$BUCKET --lifecycle-file=lifecycle.json
```

How the two rules meet: a file goes as soon as any rule matches it, so backups under `db-export/`
go at 35 days and the 90-day rule never reaches them first. Everything else, such as an older
`migration/` folder, still goes at 90 days. The unconditional 90-day rule also means **nothing in
this bucket can be kept longer than 90 days**: to keep, say, a monthly backup for a year, first
narrow that rule to its own folder (`"matchesPrefix": ["migration/"]`) and add a longer rule for a
`db-monthly/` folder. Lifecycle deletes can run up to a day late, and Cloud Storage's soft delete
keeps a deleted file restorable for 7 more days by default.

### 5. The job and its schedule

```bash
gcloud services enable run.googleapis.com cloudscheduler.googleapis.com cloudbuild.googleapis.com
gcloud run jobs deploy smb-backup --source backup --region=$REGION \
  --service-account=$SA --memory=1Gi --task-timeout=30m --max-retries=1 \
  --set-secrets=BACKUP_DATABASE_URL=smb-backup-db-url:latest \
  --set-env-vars=BACKUP_BUCKET=$BUCKET,BACKUP_PREFIX=db-export
gcloud run jobs execute smb-backup --region=$REGION --wait
gcloud storage ls -l "gs://$BUCKET/db-export/**"
```

The run's log names the file and its size and nothing else. Two warnings about circular foreign
keys on `memories` are expected: the restore loads with those checks off and then checks every key
itself. Then start it every night:

```bash
gcloud run jobs add-iam-policy-binding smb-backup --region=$REGION \
  --member=serviceAccount:$SA --role=roles/run.invoker
gcloud scheduler jobs create http smb-backup-daily --location=$REGION \
  --schedule="0 3 * * *" --time-zone="America/New_York" \
  --uri="https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$REGION/jobs/smb-backup:run" \
  --http-method=POST --oauth-service-account-email=$SA
```

The job doesn't change when the server deploys; redeploy it only when `backup/` changes. To see that
it keeps running: `gcloud run jobs executions list --job=smb-backup --region=$REGION --limit=7`.

### 6. Alerts when a backup fails

Two alert policies email you: one when a run of the job fails, one when Cloud Scheduler can't start
it. First an email channel:

```bash
gcloud services enable monitoring.googleapis.com
gcloud beta monitoring channels create --display-name="Backup alerts" --type=email \
  --channel-labels=email_address=$OWNER
CHANNEL=$(gcloud beta monitoring channels list --filter='displayName="Backup alerts"' --format='value(name)')
```

Then the two policies:

```bash
cat > backup-failed.json <<JSON
{
  "displayName": "Backup job failed",
  "combiner": "OR",
  "conditions": [{
    "displayName": "A run of smb-backup failed",
    "conditionThreshold": {
      "filter": "resource.type = \"cloud_run_job\" AND resource.labels.job_name = \"smb-backup\" AND metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"failed\"",
      "aggregations": [{ "alignmentPeriod": "300s", "perSeriesAligner": "ALIGN_SUM" }],
      "comparison": "COMPARISON_GT", "thresholdValue": 0, "duration": "0s"
    }
  }],
  "notificationChannels": ["$CHANNEL"]
}
JSON
cat > backup-not-started.json <<JSON
{
  "displayName": "Backup schedule could not start the job",
  "combiner": "OR",
  "conditions": [{
    "displayName": "smb-backup-daily logged an error",
    "conditionMatchedLog": {
      "filter": "resource.type=\"cloud_scheduler_job\" AND resource.labels.job_id=\"smb-backup-daily\" AND severity>=ERROR"
    }
  }],
  "alertStrategy": { "notificationRateLimit": { "period": "3600s" } },
  "notificationChannels": ["$CHANNEL"]
}
JSON
gcloud alpha monitoring policies create --policy-from-file=backup-failed.json
gcloud alpha monitoring policies create --policy-from-file=backup-not-started.json
rm backup-failed.json backup-not-started.json
```

To test the first one, run the job once with a folder it refuses (only this run; the job keeps its
settings). It stops before it reads the database, so nothing is dumped or uploaded:

```bash
gcloud run jobs execute smb-backup --region=$REGION --update-env-vars=BACKUP_PREFIX=/alert-test
```

An alert email should arrive within a few minutes. Neither alert fires if the schedule is paused or
deleted, so the monthly practice below is still worth doing.

## Rebuilding from a backup

Use this when the Supabase project is gone or its data can't be trusted. It rebuilds every account
in a **new, empty** project; the restore refuses a database that already has accounts or memories.
Anything saved after the backup was made is not in it.

1. **New project.** Create a Supabase project in the same region and note its ref and database
   password. Apply the migrations from the commit your server runs (or a newer one, never an older
   one):

   ```bash
   cd ~/smb-main
   npx supabase link --project-ref <new-ref>
   npx --yes supabase db push --remote
   ```

2. **Pick the backup.** The newest is usually right:

   ```bash
   gcloud storage ls "gs://$BUCKET/db-export/**" | sort | tail -3
   mkdir -m 700 -p ~/restore
   gcloud storage cp gs://$BUCKET/db-export/<yyyy/mm/dd>/smb-<stamp>.sql.gz ~/restore/
   ```

   Its first line says its format; the restore needs `backup/` with the same `format` line in
   `tables.txt`:

   ```bash
   gzip -dc ~/restore/smb-<stamp>.sql.gz | head -1     # -- smb-backup format 2
   grep '^format' ~/smb-main/backup/tables.txt          # format 2
   ```

   If they differ, restore with the `backup/` folder from a commit that has the backup's format,
   for example `git -C ~/smb-main log --oneline -S 'format 2' -- backup/tables.txt` finds them;
   `git -C ~/smb-main worktree add ~/smb-format <commit>` and use `~/smb-format/backup` in step 3.

3. **Restore.** Read [After a rebuild](#after-a-rebuild-what-comes-back-from-the-past) first: it
   decides whether to add `--reset-passwords`. Run the restore with psql 17, as `postgres` through
   the session pooler. It checks the file first, loads everything in one transaction, revokes every
   app token, open invite link and emailed sign-in link from the backup, and saves nothing if any row points at a row that
   isn't there or any step doesn't finish. Its errors name an error code, table and constraint,
   never a row:

   ```bash
   read -rs RESTORE_DATABASE_URL   # postgresql://postgres.<new-ref>:<db-password>@<pooler-host>:5432/postgres?sslmode=require
   export RESTORE_DATABASE_URL
   docker run --rm -e RESTORE_DATABASE_URL -v ~/restore:/restore:ro -v ~/smb-main/backup:/backup:ro \
     postgres:17-bookworm bash /backup/restore.sh /restore/smb-<stamp>.sql.gz
   unset RESTORE_DATABASE_URL
   ```

   It prints row counts for accounts, memories, cues, friendships, projects, to-dos and rooms. To
   clear every password as well, put `--reset-passwords` before the file name.

4. **Sign-in settings.** A new project starts with Supabase's defaults. Set the site and redirect
   URLs, both email templates and your SMTP sender again, as in [DEPLOY.md](DEPLOY.md#2-choose-a-public-address).

5. **Point the server at it.** Put the new project's URL, anon key and service key into the
   server's settings (the service key in Secret Manager), redeploy, then
   `npm run check:deploy -- https://your-server`. Sign in, check your memories, and ask an AI app to
   `brain_wake`.

6. **Back up the new project.** Create the `smb_backup` login there (setup step 1), put its address
   in a new version of the `smb-backup-db-url` secret
   (`gcloud secrets versions add smb-backup-db-url --data-file=-`), and run the job once by hand.

7. **Tell people.** Everyone signs in again and reconnects their AI apps. With `--reset-passwords`,
   everyone uses **Forgot password** first, so step 4's email settings must be in place.

8. **Clean up.** `rm -rf ~/restore`.

### After a rebuild: what comes back from the past

A backup is the brain as it was when it was made. Anything security-related that changed after it
comes back undone unless the restore or you undo it again:

| What | After the restore | What to do |
|---|---|---|
| AI app tokens and connections, refresh tokens | revoked by the restore | people reconnect their apps |
| invite links and QR codes not yet used | revoked by the restore | people make new ones |
| emailed links: password reset, sign-up confirmation, email change | cleared by the restore | people ask for a new email |
| web sign-in sessions | not in the backup | people sign in again |
| passwords | each account's password from the backup works again, including one changed since because it leaked | if any password was changed for safety after the backup, or you can't tell, restore with `--reset-passwords` |
| deleted accounts | an account deleted after the backup comes back, with its memories | see below |
| email addresses | an email changed after the backup reverts | the person changes it again |

**Accounts deleted after the backup.** The brain keeps no record of deletions outside its own
database, so if the old project is gone there is no list to check, and an account deleted in that
window comes back. If the old project can still be read (you're rebuilding because its data is
damaged, not lost), delete again every restored account that the old project no longer has. In the
old project's SQL editor, list its account ids:

```sql
select string_agg(quote_literal(id::text), ', ') from auth.users;
```

Then in the new project, with that list pasted in, see who would go, then delete them (their rows
go with them):

```sql
select id, email, created_at from auth.users where id::text not in (<the list>);
delete from auth.users where id::text not in (<the list>);
```

Anyone who tells you they deleted their account in that window can be deleted the same way, by
email, from the dashboard's **Authentication > Users**.

Rebuilding one account into a brain that still has the others is not covered here; for one person,
the Privacy page's export and import move an account's memories.

## Practising

The drill in CI proves the scripts on synthetic data. To practise on the real thing, restore the
newest backup into a throwaway Supabase project (steps 1 to 3 only, without pointing the server at
it), check the counts, then delete that project and `~/restore`. Doing this every month or so is
the only way to know a real backup restores.
