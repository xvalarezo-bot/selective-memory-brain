-- Memory links: a typed connection between two memories of one account,
-- saying why they belong together ("caused", "contradicts", ...).
--
-- Links are not memories. They live in their own table, have no cues, and
-- nothing that works on memories (sweep, recall, search, sleep, decay,
-- consolidation, archive) reads or changes them. Deleting a memory deletes its
-- links; archiving one keeps them, so restoring it brings its links back.
--
-- related, supports and contradicts read the same both ways, so they are
-- stored once, with the smaller id first. caused, part_of and replaced_by have
-- a direction: from_id caused / is part of / was replaced by to_id.
--
-- This migration only adds a table, an index and a function, so it is safe to
-- apply before the server that uses them is deployed: the running server never
-- reads them.

-- Lets a link point at a memory together with its owner, so the database
-- itself refuses a link between two accounts' memories. id is already unique,
-- so this always holds.
create unique index memories_owner_id_id_idx on public.memories (owner_id, id);

create table public.memory_links (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  from_id     uuid not null,
  to_id       uuid not null,
  type        text not null check (type in ('related', 'supports', 'contradicts', 'caused', 'part_of', 'replaced_by')),
  note        text check (note is null or char_length(note) between 1 and 300),
  -- staged: added by an AI app while the owner has review on; it is not on the
  -- graph or in recall until the owner approves it in the web app.
  status      text not null default 'active' check (status in ('active', 'staged')),
  created_by  text not null check (char_length(created_by) between 1 and 64),
  created_at  timestamptz not null default now(),
  approved_at timestamptz,
  foreign key (owner_id, from_id) references public.memories (owner_id, id) on delete cascade,
  foreign key (owner_id, to_id) references public.memories (owner_id, id) on delete cascade,
  check (from_id <> to_id),
  check (type not in ('related', 'supports', 'contradicts') or from_id < to_id)
);
create unique index memory_links_once_idx on public.memory_links (owner_id, from_id, to_id, type);
create index memory_links_from_idx on public.memory_links (owner_id, from_id, created_at);
create index memory_links_to_idx on public.memory_links (owner_id, to_id, created_at);
create index memory_links_staged_idx on public.memory_links (owner_id, created_at) where status = 'staged';

-- Same rule as every other table: the owner may read their own rows, nobody
-- else can read anything, and only the server (service role) changes rows.
alter table public.memory_links enable row level security;
create policy "owner reads memory links" on public.memory_links for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.memory_links from anon;
revoke insert, update, delete, truncate, references, trigger on public.memory_links from authenticated;

-- Add one link, all or nothing. Under a per-account lock it checks both
-- memories, the caps and an existing identical link, then inserts. Adding the
-- same link again returns the one already there and adds nothing; if that one
-- is waiting for review and this add would not wait, it is let in instead.
-- p_from and p_to arrive already in stored order. Returns
-- {outcome, link}: outcome is created, existing, approved, not_found,
-- staged_memory, memory_cap or account_cap.
create or replace function public.memory_link_add(
  p_owner uuid, p_from uuid, p_to uuid, p_type text, p_note text, p_actor text, p_staged boolean,
  p_max_per_memory integer, p_max_per_account integer
) returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_link public.memory_links;
  v_bad integer;
  v_n integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('memory_links:' || p_owner::text, 0));

  select count(*) into v_n from public.memories
   where owner_id = p_owner and id in (p_from, p_to);
  if v_n < 2 then return jsonb_build_object('outcome', 'not_found'); end if;
  select count(*) into v_bad from public.memories
   where owner_id = p_owner and id in (p_from, p_to) and status = 'staged';
  if v_bad > 0 then return jsonb_build_object('outcome', 'staged_memory'); end if;

  select * into v_link from public.memory_links
   where owner_id = p_owner and from_id = p_from and to_id = p_to and type = p_type;
  if found then
    if v_link.status = 'staged' and not p_staged then
      update public.memory_links set status = 'active', approved_at = now()
       where id = v_link.id returning * into v_link;
      return jsonb_build_object('outcome', 'approved', 'link', to_jsonb(v_link));
    end if;
    return jsonb_build_object('outcome', 'existing', 'link', to_jsonb(v_link));
  end if;

  if p_max_per_memory > 0 then
    select max(c) into v_n from (
      select count(*) as c from public.memory_links
       where owner_id = p_owner and (from_id = p_from or to_id = p_from)
      union all
      select count(*) from public.memory_links
       where owner_id = p_owner and (from_id = p_to or to_id = p_to)
    ) s;
    if v_n >= p_max_per_memory then return jsonb_build_object('outcome', 'memory_cap'); end if;
  end if;
  if p_max_per_account > 0 then
    select count(*) into v_n from public.memory_links where owner_id = p_owner;
    if v_n >= p_max_per_account then return jsonb_build_object('outcome', 'account_cap'); end if;
  end if;

  insert into public.memory_links (owner_id, from_id, to_id, type, note, status, created_by, approved_at)
  values (p_owner, p_from, p_to, p_type, p_note, case when p_staged then 'staged' else 'active' end,
          p_actor, case when p_staged then null else now() end)
  returning * into v_link;
  return jsonb_build_object('outcome', 'created', 'link', to_jsonb(v_link));
end;
$$;
revoke execute on function public.memory_link_add(uuid, uuid, uuid, text, text, text, boolean, integer, integer) from public, anon, authenticated;
grant execute on function public.memory_link_add(uuid, uuid, uuid, text, text, text, boolean, integer, integer) to service_role;
