-- Security audit L3 and composite foreign keys.
--
-- 1. Caps that hold under concurrency. The memory, to-do and project caps
--    were checked by counting and then inserting in two requests, so
--    parallel requests could all pass the count and overshoot. Each insert
--    now goes through a function that takes a per-account advisory lock,
--    counts and inserts in one transaction, the same pattern as
--    memory_link_add and the dream functions. A cap of 0 means no cap and
--    takes no lock.
--
-- 2. Composite foreign keys. Child rows carry an owner_id, but most were
--    tied to their parent by id alone, so the database itself would accept
--    a child row whose owner differs from its parent's. Every link below now
--    references (owner_id, id), as memory_links and dream_proposals already
--    do. Nullable links clear only their own column on delete.
--
-- Safe to apply before the new server code, and safe under the old code:
-- the old code always writes children with their parent's owner, and the
-- new functions are only called by the new code. The migration first checks
-- that no existing row breaks the new rules and stops, changing nothing, if
-- one does.

-- ------------------------------------------------------------------ checks
do $$
declare
  v_bad bigint;
  v_where text;
begin
  for v_where, v_bad in
    select 'memory_cues.memory_id', count(*) from public.memory_cues c
      left join public.memories m on m.id = c.memory_id and m.owner_id = c.owner_id where m.id is null
    union all select 'session_recalls.session_id', count(*) from public.session_recalls r
      left join public.brain_sessions s on s.id = r.session_id and s.owner_id = r.owner_id where s.id is null
    union all select 'session_recalls.memory_id', count(*) from public.session_recalls r
      left join public.memories m on m.id = r.memory_id and m.owner_id = r.owner_id where m.id is null
    union all select 'room_turns.room_id', count(*) from public.room_turns t
      left join public.rooms r on r.id = t.room_id and r.owner_id = t.owner_id where r.id is null
    union all select 'room_presence.room_id', count(*) from public.room_presence p
      left join public.rooms r on r.id = p.room_id and r.owner_id = p.owner_id where r.id is null
    union all select 'project_log.project_id', count(*) from public.project_log l
      left join public.projects p on p.id = l.project_id and p.owner_id = l.owner_id where p.id is null
    union all select 'memories.superseded_by', count(*) from public.memories c
      left join public.memories m on m.id = c.superseded_by and m.owner_id = c.owner_id
      where c.superseded_by is not null and m.id is null
    union all select 'rooms.summary_memory_id', count(*) from public.rooms r
      left join public.memories m on m.id = r.summary_memory_id and m.owner_id = r.owner_id
      where r.summary_memory_id is not null and m.id is null
    union all select 'projects.outcome_memory_id', count(*) from public.projects p
      left join public.memories m on m.id = p.outcome_memory_id and m.owner_id = p.owner_id
      where p.outcome_memory_id is not null and m.id is null
    union all select 'dream_proposals.link_id', count(*) from public.dream_proposals d
      left join public.memory_links l on l.id = d.link_id and l.owner_id = d.owner_id
      where d.link_id is not null and l.id is null
  loop
    if v_bad > 0 then
      raise exception 'caps_and_fks: % has % row(s) whose owner differs from its parent''s; nothing was changed', v_where, v_bad;
    end if;
  end loop;
end;
$$;

-- --------------------------------------------- (owner_id, id) on the parents
-- memories already has memories_owner_id_id_idx.
create unique index if not exists brain_sessions_owner_id_id_idx on public.brain_sessions (owner_id, id);
create unique index if not exists rooms_owner_id_id_idx on public.rooms (owner_id, id);
create unique index if not exists projects_owner_id_id_idx on public.projects (owner_id, id);
create unique index if not exists memory_links_owner_id_id_idx on public.memory_links (owner_id, id);

-- -------------------------------------------------- swap to composite keys
-- Each new key is added NOT VALID and then validated, which keeps the time
-- writes are blocked short; the old single-column key goes once the new
-- one holds.
alter table public.memory_cues
  add constraint memory_cues_owner_memory_fkey foreign key (owner_id, memory_id)
    references public.memories (owner_id, id) on delete cascade not valid;
alter table public.memory_cues validate constraint memory_cues_owner_memory_fkey;
alter table public.memory_cues drop constraint if exists memory_cues_memory_id_fkey;

alter table public.session_recalls
  add constraint session_recalls_owner_session_fkey foreign key (owner_id, session_id)
    references public.brain_sessions (owner_id, id) on delete cascade not valid,
  add constraint session_recalls_owner_memory_fkey foreign key (owner_id, memory_id)
    references public.memories (owner_id, id) on delete cascade not valid;
alter table public.session_recalls validate constraint session_recalls_owner_session_fkey;
alter table public.session_recalls validate constraint session_recalls_owner_memory_fkey;
alter table public.session_recalls drop constraint if exists session_recalls_session_id_fkey,
  drop constraint if exists session_recalls_memory_id_fkey;

alter table public.room_turns
  add constraint room_turns_owner_room_fkey foreign key (owner_id, room_id)
    references public.rooms (owner_id, id) on delete cascade not valid;
alter table public.room_turns validate constraint room_turns_owner_room_fkey;
alter table public.room_turns drop constraint if exists room_turns_room_id_fkey;

alter table public.room_presence
  add constraint room_presence_owner_room_fkey foreign key (owner_id, room_id)
    references public.rooms (owner_id, id) on delete cascade not valid;
alter table public.room_presence validate constraint room_presence_owner_room_fkey;
alter table public.room_presence drop constraint if exists room_presence_room_id_fkey;

alter table public.project_log
  add constraint project_log_owner_project_fkey foreign key (owner_id, project_id)
    references public.projects (owner_id, id) on delete cascade not valid;
alter table public.project_log validate constraint project_log_owner_project_fkey;
alter table public.project_log drop constraint if exists project_log_project_id_fkey;

-- Nullable links: deleting the parent clears only the link column, never
-- owner_id (ON DELETE SET NULL with a column list, Postgres 15 and later).
alter table public.memories
  add constraint memories_owner_superseded_by_fkey foreign key (owner_id, superseded_by)
    references public.memories (owner_id, id) on delete set null (superseded_by) not valid;
alter table public.memories validate constraint memories_owner_superseded_by_fkey;
alter table public.memories drop constraint if exists memories_superseded_by_fkey;

alter table public.rooms
  add constraint rooms_owner_summary_memory_fkey foreign key (owner_id, summary_memory_id)
    references public.memories (owner_id, id) on delete set null (summary_memory_id) not valid;
alter table public.rooms validate constraint rooms_owner_summary_memory_fkey;
alter table public.rooms drop constraint if exists rooms_summary_memory_id_fkey;

alter table public.projects
  add constraint projects_owner_outcome_memory_fkey foreign key (owner_id, outcome_memory_id)
    references public.memories (owner_id, id) on delete set null (outcome_memory_id) not valid;
alter table public.projects validate constraint projects_owner_outcome_memory_fkey;
alter table public.projects drop constraint if exists projects_outcome_memory_id_fkey;

alter table public.dream_proposals
  add constraint dream_proposals_owner_link_fkey foreign key (owner_id, link_id)
    references public.memory_links (owner_id, id) on delete set null (link_id) not valid;
alter table public.dream_proposals validate constraint dream_proposals_owner_link_fkey;
alter table public.dream_proposals drop constraint if exists dream_proposals_link_id_fkey;

-- ------------------------------------------------------------- capped adds
-- A new memory, if the account is under its cap. Active and staged
-- memories count. Returns the new id, or null at the cap.
create or replace function public.memory_insert_capped(
  p_owner uuid, p_max integer, p_actor text, p_owner_approved boolean, p_type text,
  p_summary text, p_summary_norm text, p_body text, p_salience real, p_strength real,
  p_valence real, p_claim_kind text, p_status text, p_staged_supersedes uuid[], p_staged_reason text
) returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_n integer;
  v_id uuid;
begin
  if p_max > 0 then
    perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
    select count(*) into v_n from public.memories where owner_id = p_owner and status in ('active', 'staged');
    if v_n >= p_max then return null; end if;
  end if;
  insert into public.memories (owner_id, actor, owner_approved, type, summary, summary_norm, body, origin_body,
                               salience, strength, valence, claim_kind, status, staged_supersedes, staged_reason)
  values (p_owner, p_actor, p_owner_approved, p_type, p_summary, p_summary_norm, p_body, p_body,
          p_salience, p_strength, p_valence, p_claim_kind, p_status, coalesce(p_staged_supersedes, '{}'), p_staged_reason)
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.memory_insert_capped(uuid, integer, text, boolean, text, text, text, text, real, real, real, text, text, uuid[], text) from public, anon, authenticated;
grant execute on function public.memory_insert_capped(uuid, integer, text, boolean, text, text, text, text, real, real, real, text, text, uuid[], text) to service_role;

-- A new to-do, if the account is under its cap. Open and staged to-dos
-- count. Returns the new id, or null at the cap.
create or replace function public.todo_add_capped(
  p_owner uuid, p_max integer, p_text text, p_due_on date, p_status text, p_added_by text
) returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_n integer;
  v_id uuid;
begin
  if p_max > 0 then
    perform pg_advisory_xact_lock(hashtextextended('todos:' || p_owner::text, 0));
    select count(*) into v_n from public.todos where owner_id = p_owner and status in ('open', 'staged');
    if v_n >= p_max then return null; end if;
  end if;
  insert into public.todos (owner_id, text, due_on, status, added_by)
  values (p_owner, p_text, p_due_on, p_status, p_added_by)
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.todo_add_capped(uuid, integer, text, date, text, text) from public, anon, authenticated;
grant execute on function public.todo_add_capped(uuid, integer, text, date, text, text) to service_role;

-- A new project, if the account is under its cap. Active, closing and
-- staged projects count. Returns the new id, or null at the cap.
create or replace function public.project_open_capped(
  p_owner uuid, p_max integer, p_title text, p_goal text, p_status text, p_opened_by text
) returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_n integer;
  v_id uuid;
begin
  if p_max > 0 then
    perform pg_advisory_xact_lock(hashtextextended('projects:' || p_owner::text, 0));
    select count(*) into v_n from public.projects where owner_id = p_owner and status in ('active', 'closing', 'staged');
    if v_n >= p_max then return null; end if;
  end if;
  insert into public.projects (owner_id, title, goal, status, opened_by)
  values (p_owner, p_title, p_goal, p_status, p_opened_by)
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.project_open_capped(uuid, integer, text, text, text, text) from public, anon, authenticated;
grant execute on function public.project_open_capped(uuid, integer, text, text, text, text) to service_role;
