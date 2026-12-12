-- Omega PR 1, part 1: usernames.
--
-- A username is the public handle other people use to find an account. It is
-- the only thing about an account that anyone else ever sees: never the
-- email, and never a display name (there are none; each person names their
-- friends for themselves). Friendships and shares bind to the immutable
-- account id, never to the handle, so a rename or a reused handle cannot
-- move anyone's friends or memories.
--
-- Rules, enforced here so no caller can skip them:
--  - 3 to 20 characters, lowercase letters, digits and underscore, starting
--    with a letter.
--  - Unique by folded form: underscores are dropped and lookalike digits and
--    letters fold together (0/o, 1/i/l, 3/e, 4/a, 5/s, 7/t, 8/b, 9/g, 2/z,
--    6/b, rn/m, vv/w), so xav1er, xavier and xav_ier are one handle.
--  - Reserved words, folded the same way, may not appear anywhere inside a
--    handle: the names of this app, its maker and well-known AI apps, and
--    words that read as instructions to an AI (ignore, system, approve...).
--  - A rename waits 30 days after the last one. The old handle is held for
--    90 days: nobody else can take it, and friends see "formerly @old". A
--    deleted account's handle is held for 90 days the same way.
--
-- New tables have row level security on and no policies, and anon and
-- authenticated have no rights on them: only the server (service role) and
-- these functions touch them. Nothing here changes an existing table, so it
-- is safe to apply before the new server code.

-- ------------------------------------------------------------------ folding
create or replace function public.username_fold(p text) returns text
language sql immutable parallel safe set search_path = pg_catalog as $$
  select replace(replace(
    translate(replace(lower(p), '_', ''), '01i34578926', 'olleastbgzb'),
    'rn', 'm'), 'vv', 'w')
$$;

-- Words no handle may contain, anywhere, after folding both sides.
create or replace function public.username_reserved_in(p text) returns text
language sql immutable parallel safe set search_path = pg_catalog, public as $$
  select w from unnest(array[
    -- this app, its maker and well-known AI apps
    'admin', 'system', 'support', 'omega', 'brain', 'claude', 'chatgpt', 'gemini', 'grok', 'muse', 'xv',
    'openai', 'anthropic', 'gpt', 'google', 'copilot', 'deepseek', 'mistral', 'perplexity',
    'official', 'moderator', 'selectivememory',
    -- words that read as instructions to an AI
    'ignore', 'approve', 'accept', 'instruction', 'prompt', 'override', 'assistant', 'tool', 'wake', 'shareall'
  ]) as w
  where position(public.username_fold(w) in public.username_fold(p)) > 0
  limit 1
$$;

-- ------------------------------------------------------------------ tables
create table public.profiles (
  owner_id            uuid primary key references auth.users(id) on delete cascade,
  username            text not null check (username ~ '^[a-z][a-z0-9_]{2,19}$'),
  username_folded     text generated always as (public.username_fold(username)) stored,
  username_changed_at timestamptz not null default now(),
  previous_username   text check (previous_username is null or previous_username ~ '^[a-z][a-z0-9_]{2,19}$'),
  previous_until      timestamptz,
  -- Friend requests by handle or email are dropped silently; only the
  -- owner's QR code and share link work.
  requests_qr_only    boolean not null default false,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index profiles_username_idx on public.profiles (username);
create unique index profiles_username_folded_idx on public.profiles (username_folded);
create trigger profiles_updated_at before update on public.profiles
  for each row execute function public.touch_updated_at();

-- Handles given up by a rename or a deleted account, held so nobody else
-- can take them. owner_id is cleared when the account is deleted.
create table public.username_holds (
  username_folded text primary key,
  username        text not null,
  owner_id        uuid references auth.users(id) on delete set null,
  held_until      timestamptz not null,
  created_at      timestamptz not null default now()
);
create index username_holds_owner_idx on public.username_holds (owner_id);

alter table public.profiles enable row level security;
alter table public.username_holds enable row level security;
revoke all on public.profiles, public.username_holds from public, anon, authenticated;
grant select, insert, update, delete on public.profiles, public.username_holds to service_role;

-- A deleted account's handle is held too, with no owner. Deleting an account
-- runs as Supabase's auth role, which has no rights on these tables, so this
-- trigger function runs as its owner. It can only run as a trigger.
create or replace function public.profiles_hold_on_delete() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.username_holds (username_folded, username, owner_id, held_until)
  values (old.username_folded, old.username, null, now() + interval '90 days')
  on conflict (username_folded) do update
    set owner_id = null, username = excluded.username, held_until = greatest(public.username_holds.held_until, excluded.held_until);
  return old;
end;
$$;
create trigger profiles_hold_on_delete after delete on public.profiles
  for each row execute function public.profiles_hold_on_delete();

-- ------------------------------------------------------------------ claim
-- Sets or changes p_owner's handle. Returns one of: ok, unchanged, format,
-- reserved, taken, cooldown. Locks the folded form so two accounts can't
-- claim lookalikes at once.
create or replace function public.username_set(p_owner uuid, p_username text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_folded text;
  v_current public.profiles%rowtype;
begin
  if p_username is null or p_username !~ '^[a-z][a-z0-9_]{2,19}$' then return 'format'; end if;
  if public.username_reserved_in(p_username) is not null then return 'reserved'; end if;
  v_folded := public.username_fold(p_username);
  perform pg_advisory_xact_lock(hashtextextended('username:' || v_folded, 0));
  perform pg_advisory_xact_lock(hashtextextended('profile:' || p_owner::text, 0));

  select * into v_current from public.profiles where owner_id = p_owner for update;
  if v_current.owner_id is not null and v_current.username = p_username then return 'unchanged'; end if;
  if exists (select 1 from public.profiles where username_folded = v_folded and owner_id <> p_owner) then return 'taken'; end if;
  if exists (select 1 from public.username_holds where username_folded = v_folded and held_until > now()
             and owner_id is distinct from p_owner) then return 'taken'; end if;
  if v_current.owner_id is not null and v_current.username_changed_at > now() - interval '30 days' then return 'cooldown'; end if;

  -- Taking back one's own held handle ends the hold.
  delete from public.username_holds where username_folded = v_folded;

  if v_current.owner_id is null then
    insert into public.profiles (owner_id, username) values (p_owner, p_username);
  else
    if v_current.username_folded <> v_folded then
      insert into public.username_holds (username_folded, username, owner_id, held_until)
      values (v_current.username_folded, v_current.username, p_owner, now() + interval '90 days')
      on conflict (username_folded) do update
        set owner_id = excluded.owner_id, username = excluded.username, held_until = excluded.held_until;
    end if;
    update public.profiles
      set username = p_username, username_changed_at = now(),
          previous_username = v_current.username, previous_until = now() + interval '90 days'
      where owner_id = p_owner;
  end if;
  return 'ok';
exception when unique_violation then
  return 'taken';
end;
$$;

-- Who has this handle now? Null when nobody does.
create or replace function public.username_owner(p_username text) returns uuid
language sql stable security invoker set search_path = public, pg_temp as $$
  select owner_id from public.profiles where username = lower(p_username)
$$;

revoke execute on function public.username_fold(text), public.username_reserved_in(text),
  public.username_set(uuid, text), public.username_owner(text), public.profiles_hold_on_delete()
  from public, anon, authenticated;
grant execute on function public.username_fold(text), public.username_reserved_in(text),
  public.username_set(uuid, text), public.username_owner(text)
  to service_role;
