-- Output safety (security audit M1).
--
-- 1. Standing rules become owner-approved only. A procedural memory is shown
--    to every app at wake as a standing rule only when owner_approved is true.
--    The server sets it when the owner writes a memory in the web app,
--    approves one in Review, or marks one as a standing rule. Every existing
--    row starts unapproved, including procedural ones, so no rule an app wrote
--    keeps its place at wake without the owner's say.
--
-- 2. New accounts start with review on. Every account that exists now gets a
--    settings row that keeps review as it is today (off unless the owner
--    turned it on), and only rows created after this migration default to on.
--
-- Both changes only add a column, add rows and change a default, so this is
-- safe to apply before the new server: the running server never reads
-- owner_approved, and it writes review_writes explicitly whenever it saves
-- settings. Apply this migration first, then deploy the server.

alter table public.memories add column owner_approved boolean not null default false;

-- Existing accounts keep review exactly as it is: an account with no settings
-- row has review off today, so it gets a row that says so.
insert into public.brain_settings (owner_id, review_writes)
select u.id, false from auth.users u
where not exists (select 1 from public.brain_settings s where s.owner_id = u.id)
on conflict (owner_id) do nothing;

alter table public.brain_settings alter column review_writes set default true;
