-- Beta disclaimer: who accepted which version, when, where and in which language.
--
-- Each row records one explicit accept: the owner ticked the box or pressed
-- Accept on the sign-in screen, on the main screen, or on the consent screen
-- for an AI app (then client_id names that app). Rows are never changed; a
-- new version of the disclaimer needs a new accept, so a new row.
--
-- This migration only adds a table, so it is safe to apply before the server
-- that uses it is deployed: the running server never reads it.

create table public.disclaimer_acceptances (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  version     text not null check (char_length(version) between 1 and 32),
  screen      text not null check (screen in ('signin', 'main', 'mcp_consent')),
  lang        text not null check (lang in ('en', 'es')),
  client_id   text check (client_id is null or char_length(client_id) between 1 and 200),
  accepted_at timestamptz not null default now(),
  check ((screen = 'mcp_consent') = (client_id is not null))
);
create index disclaimer_acceptances_owner_idx on public.disclaimer_acceptances (owner_id, version, accepted_at desc);

-- Same rule as every other table: the owner may read their own rows, nobody
-- else can read anything, and only the server (service role) adds rows.
alter table public.disclaimer_acceptances enable row level security;
create policy "owner reads disclaimer acceptances" on public.disclaimer_acceptances
  for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.disclaimer_acceptances from anon;
revoke insert, update, delete, truncate, references, trigger on public.disclaimer_acceptances from authenticated;
