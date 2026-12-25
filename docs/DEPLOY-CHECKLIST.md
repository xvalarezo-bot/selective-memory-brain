# Go-live checklist

Work through this list when you put a brain online for real people, including yourself. The how-to
for each step is in [DEPLOY.md](DEPLOY.md); this page is the list you tick off.

## Before you deploy

- [ ] **Supabase project created** in a region near your host, with the database password saved in
      a password manager.
- [ ] **Migrations applied** with `npx supabase db push --remote`. In the Supabase dashboard, **Table Editor**
      shows `memories`, `memory_cues`, `rooms` and the other tables, each marked *RLS enabled*.
- [ ] **Auth URLs set** under Authentication > URL Configuration: Site URL is your `PUBLIC_URL`,
      Redirect URLs include `PUBLIC_URL/**`.
- [ ] **Email templates set** under Authentication > Emails > Templates: *Confirm signup* and
      *Reset password* link to `/auth/confirm` with `token_hash` and `type`, as in
      [DEPLOY.md](DEPLOY.md), so the links work in any browser.
- [ ] **Email decided.** Only you: the built-in sender is fine. Other people: your own SMTP provider
      under Authentication > Emails, or confirmation emails will stop after a few an hour.
- [ ] **Sign-up decided.** If the server is only for you, turn off *Allow new users to sign up* under
      Authentication > Sign In / Providers after you have made your own account.
- [ ] **Password changes guarded.** Under Authentication > Sign In / Providers > Email, turn on
      *Secure password change* and, if your project offers it, the setting that asks for the
      current password. The app works with both.
- [ ] **Embedder chosen, once.** `EMBED_PROVIDER=local` (free, runs in the server, needs 1 GB of
      memory) or `openai`. Pick before you save memories: cues are stored as vectors from that
      model, and switching later leaves old cues matching only by exact phrase until they are
      saved again. (The larger recall space, `RECALL_EMBEDDER=openai-large`, is separate: it
      keeps these vectors and has its own re-embed, `npm run reembed:large`; see DEPLOY.md.)
- [ ] **Before sign-up opens beyond family accounts** (with `RECALL_EMBEDDER=openai-large`): add a
      versioned acknowledgment of the recall notice, so an account stays on MiniLM until it
      accepts, and a line in `brain_wake` for people who only use connected apps. Until then the
      notice is in the web app only.
- [ ] **Recall checked with that embedder.** On a machine with internet access run
      `npm run calibrate:recall` (or `EMBED_PROVIDER=openai npm run calibrate:recall`). It scores
      labelled examples across thresholds and prints the best one. The default for `local` (0.4)
      comes from this check, which runs on every PR. With `openai` the default 0.5 is not
      calibrated yet: run the script and set `SEMANTIC_THRESHOLD` from it.

## Host settings

- [ ] `PUBLIC_URL` is the final `https://` address, with no trailing slash. In production the server
      refuses to start with a plain `http://` address other than localhost.
- [ ] `SUPABASE_URL`, `SUPABASE_ANON_KEY` set; `SUPABASE_SERVICE_ROLE_KEY` stored as a **secret**,
      never in git, a chat or a screenshot.
- [ ] `TRUST_PROXY=1` on Render, Fly.io, Cloud Run, Railway or any host with a proxy in front.
      Without it, every visitor looks like the proxy and per-person rate limits stop working.
- [ ] Memory: at least 1 GB with `EMBED_PROVIDER=local`.
- [ ] Health check path `/health`.
- [ ] `MEMORY_SHARING` unset until you mean to turn shared memories on.
- [ ] Optional: `MAX_MEMORIES_PER_ACCOUNT` if 10000 active memories per account is not the cap you
      want (0 turns it off), `RATE_LIMIT_*` if the per-account rate limits in DEPLOY.md don't fit,
      `MAX_OPEN_TODOS_PER_ACCOUNT`
      if 500 open to-dos per account is not the cap you want, `MAX_ACTIVE_PROJECTS_PER_ACCOUNT`
      if 20 active projects per account is not, and `MAX_LINKS_PER_ACCOUNT` if 5000 links per account
      is not.

## Right after the first deploy

- [ ] `npm run check:deploy -- https://your-server` passes. It checks, from outside and without
      keys: https, health, that a real embedding model is in use, security headers, that the browser
      settings hold no secret, OAuth discovery, that `/mcp` refuses strangers, and deep links.
- [ ] Open the site in a private window, create your account, finish the three setup steps, and see
      your test memory wake on the *Try recall* page.
- [ ] Connect one AI app ([CONNECT.md](CONNECT.md)), call `brain_wake`, save a memory with
      `brain_write`, and see it wake with `brain_sweep`.
- [ ] On the **Privacy** page, pause memory and check the app now gets only "memory is paused";
      resume it.
- [ ] Export your memories once from the Privacy page, so you know the export works.

## Keeping it running

- [ ] **Backups.** Supabase's free plan gives you no backups you can restore yourself. Set up the
      daily backup to a private bucket and read how to rebuild from it: [BACKUP.md](BACKUP.md).
      Exports from the Privacy page are each person's own copy, not a backup of the brain.
- [ ] **Free-plan pausing.** Supabase pauses free projects after a week without use; the server
      then fails its health check until you resume the project in the dashboard.
- [ ] **Updates.** Pull the latest code, run `npx supabase db push --remote` if `supabase/migrations/` has
      new files, redeploy, then run `npm run check:deploy` again. Apply migrations first: they only
      add tables and columns, so the server still running keeps working until the new one is up.
- [ ] **Leaked key.** If the service key ever leaks, rotate it in Supabase (Project Settings > API),
      update the host secret and redeploy. People's AI app connections keep working; they are
      stored in the database, not tied to that key.
- [ ] **Leaked app token.** Revoke it on the **Connect** page; it stops working at once. If you
      think someone was in the account itself, change the password: that ends every token and every
      other session.
