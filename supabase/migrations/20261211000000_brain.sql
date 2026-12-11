-- selective-memory-brain schema.
--
-- Every row belongs to exactly one account (owner_id = auth.users.id).
-- Row level security limits every table to its owner, so memories are private
-- by default: nobody else, including other signed-in users, can read them.
-- The server uses the service role and scopes every query to the caller's
-- owner_id itself; RLS is the second line of defence for direct API access.

create extension if not exists vector with schema extensions;

-- ---------------------------------------------------------------- memories
create table public.memories (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references auth.users(id) on delete cascade,
  actor         text not null default 'unknown' check (char_length(actor) between 1 and 64),
  type          text not null default 'semantic'
                check (type in ('episodic', 'semantic', 'procedural')),
  summary       text not null check (char_length(summary) between 1 and 500),
  summary_norm  text not null,
  body          text check (body is null or char_length(body) <= 20000),
  salience      real not null default 0.5 check (salience between 0 and 1),
  strength      real not null default 0.5 check (strength between 0 and 1),
  fire_count    integer not null default 0,
  status        text not null default 'active' check (status in ('active', 'archived')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_fired_at timestamptz
);
create index memories_owner_status_idx on public.memories (owner_id, status, created_at desc);
create unique index memories_owner_summary_active_idx
  on public.memories (owner_id, summary_norm) where status = 'active';

-- A cue is what wakes a memory. Semantic cues carry an embedding and match by
-- exact phrase or by meaning; temporal cues fire once inside a time window.
create table public.memory_cues (
  id          uuid primary key default gen_random_uuid(),
  memory_id   uuid not null references public.memories(id) on delete cascade,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  kind        text not null default 'semantic' check (kind in ('semantic', 'temporal')),
  cue_text    text not null check (char_length(cue_text) between 1 and 200),
  cue_norm    text not null,
  embedding   extensions.vector(384),
  fires_after timestamptz,
  fires_until timestamptz,
  fired_at    timestamptz,
  auto        boolean not null default false, -- true: generated from the summary
  created_at  timestamptz not null default now(),
  check (kind = 'semantic' or fires_after is not null)
);
create index memory_cues_owner_kind_idx on public.memory_cues (owner_id, kind);
create index memory_cues_memory_idx on public.memory_cues (memory_id);
create index memory_cues_embedding_idx on public.memory_cues
  using hnsw (embedding extensions.vector_cosine_ops);

-- One row per brain_wake: gives "time since last session" and lets sweep
-- avoid repeating a memory it already surfaced in the same session.
create table public.brain_sessions (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references auth.users(id) on delete cascade,
  actor      text not null,
  started_at timestamptz not null default now()
);
create index brain_sessions_owner_idx on public.brain_sessions (owner_id, started_at desc);

create table public.session_recalls (
  session_id  uuid not null references public.brain_sessions(id) on delete cascade,
  memory_id   uuid not null references public.memories(id) on delete cascade,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  surfaced_at timestamptz not null default now(),
  primary key (session_id, memory_id)
);

-- ---------------------------------------------------------- meeting room
-- A room is a shared thread for the AI apps connected to one account. At most
-- one room per account is open (or waiting to close) at a time. When a room
-- closes, its summary becomes a memory and the turns are deleted.
create table public.rooms (
  id                 uuid primary key default gen_random_uuid(),
  owner_id           uuid not null references auth.users(id) on delete cascade,
  topic              text not null check (char_length(topic) between 1 and 200),
  state              text not null default 'open' check (state in ('open', 'closing', 'closed')),
  opened_by          text not null,
  opened_at          timestamptz not null default now(),
  chair_approved_at  timestamptz,
  closed_at          timestamptz,
  closed_by          text,
  summary_memory_id  uuid references public.memories(id) on delete set null
);
create unique index rooms_one_live_per_owner_idx
  on public.rooms (owner_id) where state in ('open', 'closing');
create index rooms_owner_idx on public.rooms (owner_id, opened_at desc);

create table public.room_turns (
  id         bigint generated always as identity primary key,
  room_id    uuid not null references public.rooms(id) on delete cascade,
  owner_id   uuid not null references auth.users(id) on delete cascade,
  seq        integer not null,
  actor      text not null,
  post_type  text not null check (post_type in ('TURN', 'NOTE', 'CHAIR')),
  content    text not null check (char_length(content) <= 50000),
  prompt     text,
  ready      boolean,
  handoff    text,
  created_at timestamptz not null default now(),
  unique (room_id, seq)
);

create table public.room_presence (
  room_id       uuid not null references public.rooms(id) on delete cascade,
  owner_id      uuid not null references auth.users(id) on delete cascade,
  actor         text not null,
  last_seen_seq integer not null default 0,
  last_seen_at  timestamptz not null default now(),
  primary key (room_id, actor)
);

-- ------------------------------------------------------------ access tokens
-- Tokens that let an AI app reach the MCP endpoint. Only a SHA-256 hash is
-- stored. kind: 'personal' (made in the web app), 'oauth' (access token
-- issued to a connector), 'refresh' (OAuth refresh token).
create table public.access_tokens (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null references auth.users(id) on delete cascade,
  kind         text not null check (kind in ('personal', 'oauth', 'refresh')),
  name         text not null check (char_length(name) between 1 and 100),
  token_hash   text not null unique,
  scope        text not null default 'write' check (scope in ('read', 'write')),
  client_id    text,
  grant_id     uuid not null default gen_random_uuid(),
  expires_at   timestamptz,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
create index access_tokens_owner_idx on public.access_tokens (owner_id, created_at desc);
create index access_tokens_grant_idx on public.access_tokens (grant_id);

-- Per-account switches. paused = the brain neither recalls nor saves.
create table public.brain_settings (
  owner_id   uuid primary key references auth.users(id) on delete cascade,
  paused     boolean not null default false,
  onboarded  boolean not null default false,
  updated_at timestamptz not null default now()
);

-- OAuth clients (dynamic registration) and authorization codes. Server only:
-- RLS is on with no policies, so only the service role can touch them.
create table public.oauth_clients (
  client_id     text primary key,
  client_name   text not null,
  redirect_uris text[] not null,
  created_at    timestamptz not null default now()
);

create table public.oauth_codes (
  code_hash      text primary key,
  client_id      text not null references public.oauth_clients(client_id) on delete cascade,
  owner_id       uuid not null references auth.users(id) on delete cascade,
  redirect_uri   text not null,
  code_challenge text not null,
  resource       text,
  scope          text not null default 'write' check (scope in ('read', 'write')),
  expires_at     timestamptz not null,
  used_at        timestamptz,
  created_at     timestamptz not null default now()
);

-- ---------------------------------------------------------------- security
alter table public.memories        enable row level security;
alter table public.memory_cues     enable row level security;
alter table public.brain_sessions  enable row level security;
alter table public.session_recalls enable row level security;
alter table public.rooms           enable row level security;
alter table public.room_turns      enable row level security;
alter table public.room_presence   enable row level security;
alter table public.access_tokens   enable row level security;
alter table public.oauth_clients   enable row level security;
alter table public.brain_settings  enable row level security;
alter table public.oauth_codes     enable row level security;

-- Signed-in users may READ their own rows directly. Every change goes through
-- the server (service role), which enforces pause, limits, cue rules and
-- normalisation, so there are no write policies and no write grants.
create policy "owner reads memories"   on public.memories for select to authenticated using (owner_id = (select auth.uid()));
create policy "owner reads cues"   on public.memory_cues for select to authenticated using (owner_id = (select auth.uid()));

create policy "owner reads sessions" on public.brain_sessions for select to authenticated using (owner_id = (select auth.uid()));

create policy "owner reads settings" on public.brain_settings for select to authenticated using (owner_id = (select auth.uid()));

create policy "owner reads rooms"   on public.rooms for select to authenticated using (owner_id = (select auth.uid()));
create policy "owner reads turns"   on public.room_turns for select to authenticated using (owner_id = (select auth.uid()));
create policy "owner reads presence" on public.room_presence for select to authenticated using (owner_id = (select auth.uid()));

-- Token hashes are never readable from the browser; the server lists tokens.
revoke all on public.access_tokens  from anon, authenticated;
revoke all on public.oauth_clients  from anon, authenticated;
revoke all on public.oauth_codes    from anon, authenticated;
revoke all on public.session_recalls from anon, authenticated;
-- Nothing is readable without signing in.
revoke all on public.memories, public.memory_cues, public.brain_sessions,
              public.rooms, public.room_turns, public.room_presence,
              public.brain_settings from anon;
-- Signed-in users can read their own rows (policies above) and change nothing.
revoke insert, update, delete, truncate, references, trigger
  on public.memories, public.memory_cues, public.brain_sessions,
     public.rooms, public.room_turns, public.room_presence,
     public.brain_settings from authenticated;

-- ------------------------------------------------------------------ recall
-- Best cue match per memory for one owner: an exact phrase hit always wins,
-- otherwise cosine similarity must reach p_threshold. Callers pass the
-- message already normalised the same way cue_norm is.
create or replace function public.brain_match_cues(
  p_owner uuid,
  p_embedding extensions.vector(384),
  p_message_norm text,
  p_threshold double precision default 0.5,
  p_limit integer default 8
)
returns table (
  memory_id uuid, summary text, type text, actor text, strength real, salience real,
  created_at timestamptz, last_fired_at timestamptz,
  cue_text text, exact boolean, similarity double precision
)
language sql stable
set search_path = public, extensions
as $$
  with scored as (
    select c.memory_id, c.cue_text,
           (c.cue_norm <> '' and position(' ' || c.cue_norm || ' ' in ' ' || p_message_norm || ' ') > 0) as exact,
           case when c.embedding is null or p_embedding is null then null
                else 1 - (c.embedding <=> p_embedding) end as similarity
    from memory_cues c
    where c.owner_id = p_owner and c.kind = 'semantic'
  ), best as (
    select distinct on (s.memory_id) s.*
    from scored s
    where s.exact or s.similarity >= p_threshold
    order by s.memory_id, s.exact desc, s.similarity desc nulls last
  )
  select m.id, m.summary, m.type, m.actor, m.strength, m.salience, m.created_at, m.last_fired_at,
         b.cue_text, b.exact, b.similarity
  from best b join memories m on m.id = b.memory_id
  where m.owner_id = p_owner and m.status = 'active'
  order by b.exact desc, b.similarity desc nulls last
  limit greatest(1, least(p_limit, 50));
$$;

revoke execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer) from public, anon, authenticated;
grant execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer) to service_role;

-- Strengthen recalled memories (reconsolidation).
create or replace function public.brain_touch_memories(p_owner uuid, p_ids uuid[])
returns void
language sql
set search_path = public
as $$
  update memories
     set fire_count = fire_count + 1,
         last_fired_at = now(),
         strength = least(1, strength + 0.05)
   where owner_id = p_owner and id = any(p_ids);
$$;
revoke execute on function public.brain_touch_memories(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.brain_touch_memories(uuid, uuid[]) to service_role;

-- Keep updated_at honest.
create or replace function public.touch_updated_at() returns trigger
language plpgsql set search_path = public as $$
begin new.updated_at = now(); return new; end $$;
create trigger memories_updated_at before update on public.memories
  for each row execute function public.touch_updated_at();
