-- Omega part 4: sharing a memory with a friend.
--
-- A share is a copy, not a link. The sender's text is snapshotted when it is
-- sent, so editing or forgetting the original later changes nothing the friend
-- sees. When the friend accepts, a dedicated insert makes a brand-new memory in
-- their brain: never the approve or merge path, never owner-approved, its
-- importance capped, and with its own fresh id. From then on the copy is
-- theirs; there is no live sync.
--
-- Every step that crosses two accounts runs here, in one transaction, under
-- the pair's advisory lock: are they friends, is either blocked, is this the
-- recipient. So a block committed before an accept stops that accept, at the
-- very operation that would make the copy.
--
-- Like the other Omega tables these have row level security on and no
-- policies, and only the server's service role can touch them.

-- ------------------------------------------------------------------ shares
create table public.memory_shares (
  id                uuid primary key default gen_random_uuid(),
  sender_id         uuid not null references auth.users(id) on delete cascade,
  recipient_id      uuid not null references auth.users(id) on delete cascade,
  -- The sender's memory, while it lasts. The snapshot below is what is shared.
  source_memory_id  uuid,
  type              text not null check (type in ('episodic', 'semantic', 'procedural')),
  summary           text not null check (char_length(summary) between 1 and 500),
  body              text check (body is null or char_length(body) <= 20000),
  cues              text[] not null default '{}' check (cardinality(cues) <= 12),
  salience          real not null default 0.5 check (salience between 0 and 1),
  -- held: an AI app sent it from an account with review on; waits for the sender.
  -- pending: waits for the recipient.
  -- staged: the recipient's AI app accepted it on an account with review on;
  --         waits for the recipient.
  status            text not null default 'pending' check (status in
                      ('held', 'pending', 'staged', 'accepted', 'declined', 'cancelled', 'closed', 'expired', 'undone')),
  sent_by           text not null check (char_length(sent_by) between 1 and 80),
  decided_by        text check (decided_by is null or char_length(decided_by) <= 80),
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null default now() + interval '30 days',
  decided_at        timestamptz,
  copy_memory_id    uuid,
  -- When the recipient was told at wake that an AI app accepted this for them.
  announced_at      timestamptz,
  check (sender_id <> recipient_id),
  check (expires_at > created_at),
  foreign key (sender_id, source_memory_id) references public.memories (owner_id, id) on delete set null (source_memory_id),
  foreign key (recipient_id, copy_memory_id) references public.memories (owner_id, id) on delete set null (copy_memory_id)
);
create index memory_shares_recipient_idx on public.memory_shares (recipient_id, status, created_at desc);
create index memory_shares_sender_idx on public.memory_shares (sender_id, status, created_at desc);
-- One live share of a memory to a friend at a time.
create unique index memory_shares_live_once on public.memory_shares (sender_id, recipient_id, source_memory_id)
  where status in ('held', 'pending', 'staged');

alter table public.memory_shares enable row level security;
revoke all on public.memory_shares from public, anon, authenticated;
grant select, insert, update, delete on public.memory_shares to service_role;

-- ------------------------------------------------------------- provenance
-- Who a copy came from. The sender's account id is kept so the app can show
-- their current handle; if they delete their account it becomes null and the
-- copy shows as from a deleted account. Deleting the sender never deletes the
-- recipient's copy. Import never writes this table: a "shared by" line in an
-- imported file is not proof of anything.
create table public.memory_provenance (
  owner_id     uuid not null,
  memory_id    uuid not null,
  sender_id    uuid references auth.users(id) on delete set null,
  share_id     uuid references public.memory_shares(id) on delete set null,
  shared_at    timestamptz not null,
  accepted_at  timestamptz not null default now(),
  accepted_by  text not null check (char_length(accepted_by) between 1 and 80),
  primary key (owner_id, memory_id),
  foreign key (owner_id, memory_id) references public.memories (owner_id, id) on delete cascade
);
create index memory_provenance_sender_idx on public.memory_provenance (sender_id);
create index memory_provenance_share_idx on public.memory_provenance (share_id);

alter table public.memory_provenance enable row level security;
revoke all on public.memory_provenance from public, anon, authenticated;
grant select, insert, update, delete on public.memory_provenance to service_role;

-- ------------------------------------------------ what ends with a friendship
-- Replaces part 2's version: removing or blocking a friend now also ends every
-- share still waiting between them, both ways. Accepted copies stay.
create or replace function public.social_close_pair(p_a uuid, p_b uuid) returns void
language sql security invoker set search_path = public, pg_temp as $$
  update public.friend_requests set status = 'closed', decided_at = now()
  where status = 'pending'
    and ((sender_id = p_a and recipient_id = p_b) or (sender_id = p_b and recipient_id = p_a));
  update public.memory_shares set status = 'closed', decided_at = now()
  where status in ('held', 'pending', 'staged')
    and ((sender_id = p_a and recipient_id = p_b) or (sender_id = p_b and recipient_id = p_a));
$$;

-- ------------------------------------------------------------------- send
-- Shares one of p_sender's active memories with one friend. p_status is
-- 'pending', or 'held' when an AI app sends from an account with review on.
-- Returns the outcome and, when sent, the share's id:
--   sent, not_friends, not_found (no such active memory), already (this memory
--   is already waiting with this friend), rate_limited, pending_cap.
create or replace function public.share_send(
  p_sender uuid, p_recipient uuid, p_memory uuid, p_status text, p_sent_by text, p_daily int, p_pending_cap int
) returns table (outcome text, share_id uuid)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_mem public.memories;
  v_n int;
  v_id uuid;
begin
  if p_status not in ('pending', 'held') then raise exception 'share_send: bad status %', p_status; end if;
  if p_sender = p_recipient then return query select 'not_friends'::text, null::uuid; return; end if;
  perform public.social_pair_lock(p_sender, p_recipient);
  if not public.social_are_friends(p_sender, p_recipient) or public.social_blocked(p_sender, p_recipient) then
    return query select 'not_friends'::text, null::uuid; return;
  end if;
  select * into v_mem from public.memories where owner_id = p_sender and id = p_memory and status = 'active';
  if v_mem.id is null then return query select 'not_found'::text, null::uuid; return; end if;
  if exists (select 1 from public.memory_shares where sender_id = p_sender and recipient_id = p_recipient
             and source_memory_id = p_memory and status in ('held', 'pending', 'staged') and expires_at > now()) then
    return query select 'already'::text, null::uuid; return;
  end if;
  -- A run-out share no longer counts as live.
  update public.memory_shares set status = 'expired', decided_at = now()
    where sender_id = p_sender and recipient_id = p_recipient and source_memory_id = p_memory
      and status in ('held', 'pending', 'staged') and expires_at <= now();
  if not public.social_attempt(p_sender, 'share', p_daily) then return query select 'rate_limited'::text, null::uuid; return; end if;
  select count(*) into v_n from public.memory_shares
    where sender_id = p_sender and status in ('held', 'pending', 'staged') and expires_at > now();
  if v_n >= p_pending_cap then return query select 'pending_cap'::text, null::uuid; return; end if;
  insert into public.memory_shares (sender_id, recipient_id, source_memory_id, type, summary, body, cues, salience, status, sent_by)
  values (p_sender, p_recipient, p_memory, v_mem.type, v_mem.summary, v_mem.body,
          coalesce((select array_agg(c.cue_text order by c.cue_text) from (
              select cue_text from public.memory_cues
              where owner_id = p_sender and memory_id = p_memory and kind = 'semantic' and not auto
              order by cue_text limit 12) c), '{}'),
          v_mem.salience, p_status, p_sent_by)
  returning id into v_id;
  return query select 'sent'::text, v_id;
end;
$$;

-- The sender lets a held share go to their friend (from the web app). The
-- friendship is checked again; the 30 days start now.
create or replace function public.share_release(p_sender uuid, p_share uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_s public.memory_shares;
begin
  select * into v_s from public.memory_shares where id = p_share and sender_id = p_sender;
  if v_s.id is null then return 'not_found'; end if;
  perform public.social_pair_lock(v_s.sender_id, v_s.recipient_id);
  select * into v_s from public.memory_shares where id = p_share and sender_id = p_sender for update;
  if v_s.status <> 'held' or v_s.expires_at <= now() then return 'not_found'; end if;
  if not public.social_are_friends(v_s.sender_id, v_s.recipient_id) or public.social_blocked(v_s.sender_id, v_s.recipient_id) then
    update public.memory_shares set status = 'closed', decided_at = now() where id = p_share;
    return 'not_friends';
  end if;
  update public.memory_shares set status = 'pending', created_at = now(), expires_at = now() + interval '30 days'
    where id = p_share;
  return 'ok';
end;
$$;

-- ----------------------------------------------------------------- accept
-- The recipient accepts one share. Always a new memory row with a fresh id;
-- never merges into, approves or changes an existing memory. The text and cues
-- come in already cleaned and embedded by the server, from the snapshot.
--
-- p_stage: an AI app accepted on an account with review on, so the share waits
--   as 'staged' for the recipient to approve in the web app, and no copy is made.
-- p_announce: the AI app accepted it straight away, so the next wake says so
--   with an undo. The web app passes false.
-- Outcomes: accepted (with the copy's id, also on a retry), staged, not_found
-- (no such waiting share for this recipient, run out, or no longer friends),
-- duplicate (an active memory already has this summary), full (memory cap).
create or replace function public.share_accept(
  p_owner uuid, p_share uuid, p_actor text, p_stage boolean, p_announce boolean,
  p_summary text, p_summary_norm text, p_body text, p_salience real, p_cues jsonb, p_max int
) returns table (outcome text, copy_id uuid)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_s public.memory_shares;
  v_n int;
  v_id uuid;
  v_sal real := least(greatest(coalesce(p_salience, 0.5), 0), 0.5);
begin
  select * into v_s from public.memory_shares where id = p_share and recipient_id = p_owner;
  if v_s.id is null then return query select 'not_found'::text, null::uuid; return; end if;
  -- The pair lock first, as block and unfriend take it, then the row.
  perform public.social_pair_lock(v_s.sender_id, v_s.recipient_id);
  select * into v_s from public.memory_shares where id = p_share and recipient_id = p_owner for update;
  -- Accepting twice gives the same one copy.
  if v_s.status = 'accepted' then return query select 'accepted'::text, v_s.copy_memory_id; return; end if;
  if v_s.status not in ('pending', 'staged') then return query select 'not_found'::text, null::uuid; return; end if;
  if v_s.expires_at <= now() then
    update public.memory_shares set status = 'expired', decided_at = now() where id = p_share;
    return query select 'not_found'::text, null::uuid; return;
  end if;
  if not public.social_are_friends(v_s.sender_id, v_s.recipient_id) or public.social_blocked(v_s.sender_id, v_s.recipient_id) then
    update public.memory_shares set status = 'closed', decided_at = now() where id = p_share;
    return query select 'not_found'::text, null::uuid; return;
  end if;
  if p_stage then
    if v_s.status = 'pending' then
      update public.memory_shares set status = 'staged', decided_by = p_actor where id = p_share;
    end if;
    return query select 'staged'::text, null::uuid; return;
  end if;
  if exists (select 1 from public.memories where owner_id = p_owner and status = 'active' and summary_norm = p_summary_norm) then
    return query select 'duplicate'::text, null::uuid; return;
  end if;
  if p_max > 0 then
    perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
    select count(*) into v_n from public.memories where owner_id = p_owner and status in ('active', 'staged');
    if v_n >= p_max then return query select 'full'::text, null::uuid; return; end if;
  end if;

  insert into public.memories (owner_id, actor, owner_approved, type, summary, summary_norm, body, origin_body,
                               salience, strength, valence, claim_kind, status)
  values (p_owner, p_actor, false, v_s.type, p_summary, p_summary_norm, p_body, p_body,
          v_sal, 0.4 + 0.4 * v_sal, 0, null, 'active')
  returning id into v_id;
  insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding)
  select v_id, p_owner, 'semantic', c.auto, c.text, c.norm, c.embedding::extensions.vector(384)
  from jsonb_to_recordset(p_cues) as c(text text, norm text, auto boolean, embedding text);
  insert into public.memory_provenance (owner_id, memory_id, sender_id, share_id, shared_at, accepted_by)
  values (p_owner, v_id, v_s.sender_id, v_s.id, v_s.created_at, p_actor);
  update public.memory_shares
    set status = 'accepted', decided_at = now(), decided_by = p_actor, copy_memory_id = v_id,
        announced_at = case when p_announce then null else now() end
    where id = p_share;
  return query select 'accepted'::text, v_id;
end;
$$;

-- The recipient turns a waiting share down. The sender sees it as not accepted.
create or replace function public.share_decline(p_owner uuid, p_share uuid, p_actor text) returns boolean
language sql security invoker set search_path = public, pg_temp as $$
  with d as (
    update public.memory_shares set status = 'declined', decided_at = now(), decided_by = p_actor
    where id = p_share and recipient_id = p_owner and status in ('pending', 'staged')
    returning 1)
  select exists (select 1 from d);
$$;

-- The sender takes back a share that hasn't been accepted.
create or replace function public.share_cancel(p_sender uuid, p_share uuid) returns boolean
language sql security invoker set search_path = public, pg_temp as $$
  with d as (
    update public.memory_shares set status = 'cancelled', decided_at = now()
    where id = p_share and sender_id = p_sender and status in ('held', 'pending', 'staged')
    returning 1)
  select exists (select 1 from d);
$$;

-- The recipient undoes an accepted share: their copy is deleted. Only the
-- recipient's own copy; the sender's memory is never touched.
create or replace function public.share_undo(p_owner uuid, p_share uuid) returns boolean
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_s public.memory_shares;
begin
  select * into v_s from public.memory_shares where id = p_share and recipient_id = p_owner and status = 'accepted' for update;
  if v_s.id is null then return false; end if;
  if v_s.copy_memory_id is not null then
    delete from public.memories where owner_id = p_owner and id = v_s.copy_memory_id;
  end if;
  update public.memory_shares set status = 'undone', decided_at = now(), announced_at = coalesce(announced_at, now())
    where id = p_share;
  return true;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'social_close_pair(uuid, uuid)',
    'share_send(uuid, uuid, uuid, text, text, integer, integer)',
    'share_release(uuid, uuid)',
    'share_accept(uuid, uuid, text, boolean, boolean, text, text, text, real, jsonb, integer)',
    'share_decline(uuid, uuid, text)',
    'share_cancel(uuid, uuid)',
    'share_undo(uuid, uuid)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
