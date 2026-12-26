-- Who accepted the Terms and the Privacy Policy, which versions, when and from
-- which address. One row per account and pair of versions; the first one counts.
--
-- The two boxes are on the sign-up form, but signing up goes from the browser
-- straight to Supabase, so this server never sees that request. It records the
-- acceptance at the first request of the new account, and until there is one it
-- answers nothing else for that account (src/legal-consent.ts). So a sign-up
-- sent without the form gets an account that is asked before it can do anything.
--
-- An account made before this was asked for (Dec 26 2026 21:33 UTC) is never
-- blocked: its owner sees a note with the same two boxes and can go on without.
--
-- Apply it after 20270120000000, then deploy the server. The server before
-- this one never reads the table. To undo: roll the server back first, then
-- supabase/rollback/20270121000000_legal_acceptances_down.sql.

create table public.legal_acceptances (
  id              uuid primary key default gen_random_uuid(),
  owner_id        uuid not null references auth.users(id) on delete cascade,
  -- The "Last updated" dates of the two documents (src/legal-consent.ts).
  terms_version   text not null check (char_length(terms_version) between 1 and 32),
  privacy_version text not null check (char_length(privacy_version) between 1 and 32),
  -- "I'm 13 or older", part of the Terms box. No birthdate is asked or kept.
  age_confirmed   boolean not null check (age_confirmed),
  screen          text not null check (screen in ('signup', 'gate', 'notice')),
  lang            text not null check (lang in ('en', 'es')),
  -- The address the request came from; empty if the server couldn't tell.
  ip              inet,
  accepted_at     timestamptz not null default now(),
  unique (owner_id, terms_version, privacy_version)
);

alter table public.legal_acceptances enable row level security;
revoke all on public.legal_acceptances from public, anon, authenticated, service_role;
grant select on public.legal_acceptances to service_role;

-- Records it once: the same versions accepted again (two windows, a request
-- sent twice) change nothing, so the first time and address stay.
create function public.legal_accept(p_owner uuid, p_terms text, p_privacy text, p_age boolean, p_screen text, p_lang text, p_ip inet)
returns void language sql security definer set search_path = '' as $$
  insert into public.legal_acceptances (owner_id, terms_version, privacy_version, age_confirmed, screen, lang, ip)
    values (p_owner, p_terms, p_privacy, p_age, p_screen, p_lang, p_ip)
  on conflict (owner_id, terms_version, privacy_version) do nothing;
$$;

-- blocked: a new account that never accepted any version. ask: these versions
-- aren't accepted yet. An account that isn't there is blocked.
create function public.legal_status(p_owner uuid, p_terms text, p_privacy text)
returns table (blocked boolean, ask boolean)
language sql stable security definer set search_path = '' as $$
  select coalesce((select u.created_at from auth.users u where u.id = p_owner), 'infinity') >= timestamptz '2026-12-26 21:33:00+00'
           and not exists (select 1 from public.legal_acceptances a where a.owner_id = p_owner),
         not exists (select 1 from public.legal_acceptances a
                      where a.owner_id = p_owner and a.terms_version = p_terms and a.privacy_version = p_privacy);
$$;

revoke execute on function public.legal_accept(uuid, text, text, boolean, text, text, inet) from public, anon, authenticated;
revoke execute on function public.legal_status(uuid, text, text) from public, anon, authenticated;
grant execute on function public.legal_accept(uuid, text, text, boolean, text, text, inet) to service_role;
grant execute on function public.legal_status(uuid, text, text) to service_role;
