-- Migration importer (phase 1): the database side of moving memories in from
-- another brain. Development only: nothing here moves real data by itself.
--
-- One import is a run. A run is bound to the source revision it was converted
-- from, the sha256 of its manifest and the sha256 of its import file. The
-- importer resumes a run only when all three match, and refuses a changed input
-- until the run is cleaned up.
--
-- The migration map has one row per source record: the memory it became
-- (moved), the memory it was folded into by the conversion (merged), or no
-- memory with a reason (excluded). Several source ids may point at one memory.
-- It keeps the source's original author, date and summary. It is separate from
-- memory_provenance, which is only for memories accepted from a friend.
--
-- Each memory is saved with its cues and its map row in one transaction
-- (migration_import_memory), so a failure leaves nothing half saved and a
-- retry skips what is already mapped. Nothing here ever merges into an
-- existing memory: an active summary that is already taken is refused.
--
-- A run is also bound to the embedder that made its cue vectors, so a resume
-- can't mix two vector spaces.
--
-- Cleanup (migration_cleanup) removes what one run created: its memories with
-- the cues and links it made, its to-dos, its map rows and the run. It refuses,
-- and says what, when the owner's own work would go with them: a memory or
-- to-do edited since the import, a cue or link the owner added, a dream
-- proposal, a share or provenance row, or anything outside the run that points
-- at its memories (a memory it supersedes, a staged write that would replace
-- one, a project outcome, a room summary, a link from outside). What only
-- records use goes with the memory and is counted in the result: the recall
-- log, and strength and fire counts on the memory itself.
--
-- Lock order, the same everywhere: the account's advisory locks (migration,
-- memories, memory_links, todos) before any row lock on a run.
--
-- Like the Omega tables, these have row level security on and no policies,
-- and only the server's service role can touch them.

-- To-dos and links get composite foreign key targets, like the other parent tables.
create unique index if not exists todos_owner_id_id_idx on public.todos (owner_id, id);
create unique index if not exists memory_links_owner_id_id_idx on public.memory_links (owner_id, id);

-- What an import wrote for a memory's content and state. Cleanup compares it
-- with the memory now, so an edit by the owner (or an app) refuses cleanup.
-- Use (strength, fire count, last fired) and superseded_by, which the second
-- pass sets, are not part of it.
create or replace function public.migration_memory_fingerprint(m public.memories) returns text
language sql stable security invoker set search_path = public, pg_temp as $$
  select md5(jsonb_build_array(m.summary, m.body, m.type, m.salience, m.valence, m.claim_kind,
                               m.status, m.archive_reason, m.archived_at, m.owner_approved,
                               m.staged_supersedes, m.evidence_count)::text)
$$;
create or replace function public.migration_todo_fingerprint(t public.todos) returns text
language sql stable security invoker set search_path = public, pg_temp as $$
  select md5(jsonb_build_array(t.text, t.due_on, t.status, t.completed_by, t.completed_at)::text)
$$;

-- ------------------------------------------------------------------- runs
create table public.migration_runs (
  id              uuid primary key default gen_random_uuid(),
  owner_id        uuid not null references auth.users(id) on delete cascade,
  source_revision text not null check (char_length(source_revision) between 1 and 200),
  manifest_sha256 text not null check (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  file_sha256     text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  -- The embedder that made the run's cue vectors (Embedder.name). A resume
  -- with another embedder is refused.
  embedder        text not null check (char_length(embedder) between 1 and 100),
  -- running: started, maybe stopped halfway; it resumes with the same input.
  -- done: every record is accounted for; the report is kept.
  status          text not null default 'running' check (status in ('running', 'done')),
  report          jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  completed_at    timestamptz,
  check ((status = 'done') = (completed_at is not null)),
  unique (owner_id, id)
);
-- One run per account until it is cleaned up: a second input is refused.
create unique index migration_runs_one_per_owner on public.migration_runs (owner_id);

create trigger migration_runs_updated_at before update on public.migration_runs
  for each row execute function public.touch_updated_at();

-- -------------------------------------------------------------------- map
create table public.migration_map (
  owner_id            uuid not null,
  migration_id        uuid not null,
  source_id           text not null check (char_length(source_id) between 1 and 200),
  -- The memory this source record became or was folded into. Empty for an
  -- excluded record, and if the owner later deletes that memory.
  memory_id           uuid,
  outcome             text not null check (outcome in ('moved', 'merged', 'excluded')),
  original_actor      text check (original_actor is null or char_length(original_actor) between 1 and 64),
  original_created_at timestamptz,
  original_summary    text check (original_summary is null or char_length(original_summary) between 1 and 20000),
  reason              text check (reason is null or char_length(reason) between 1 and 500),
  -- On a moved row: the memory's fingerprint as the import saved it.
  fingerprint         text check (fingerprint is null or fingerprint ~ '^[0-9a-f]{32}$'),
  created_at          timestamptz not null default now(),
  primary key (migration_id, source_id),
  check (outcome <> 'excluded' or (memory_id is null and reason is not null)),
  foreign key (owner_id, migration_id) references public.migration_runs (owner_id, id) on delete cascade,
  foreign key (owner_id, memory_id) references public.memories (owner_id, id) on delete set null (memory_id)
);
create index migration_map_owner_memory_idx on public.migration_map (owner_id, memory_id) where memory_id is not null;

-- To-dos a run created, so cleanup removes exactly those.
create table public.migration_todos (
  owner_id     uuid not null,
  migration_id uuid not null,
  source_id    text not null check (char_length(source_id) between 1 and 200),
  todo_id      uuid,
  fingerprint  text check (fingerprint is null or fingerprint ~ '^[0-9a-f]{32}$'),
  created_at   timestamptz not null default now(),
  primary key (migration_id, source_id),
  foreign key (owner_id, migration_id) references public.migration_runs (owner_id, id) on delete cascade,
  foreign key (owner_id, todo_id) references public.todos (owner_id, id) on delete set null (todo_id)
);
create index migration_todos_owner_todo_idx on public.migration_todos (owner_id, todo_id) where todo_id is not null;

-- Links a run made, so cleanup can tell them from links the owner added
-- between migrated memories. A removed link takes its row with it.
create table public.migration_links (
  owner_id     uuid not null,
  migration_id uuid not null,
  link_id      uuid not null,
  created_at   timestamptz not null default now(),
  primary key (migration_id, link_id),
  foreign key (owner_id, migration_id) references public.migration_runs (owner_id, id) on delete cascade,
  foreign key (owner_id, link_id) references public.memory_links (owner_id, id) on delete cascade
);
create index migration_links_owner_link_idx on public.migration_links (owner_id, link_id);

alter table public.migration_runs enable row level security;
alter table public.migration_map enable row level security;
alter table public.migration_todos enable row level security;
alter table public.migration_links enable row level security;
revoke all on public.migration_runs, public.migration_map, public.migration_todos, public.migration_links from public, anon, authenticated;
grant select, insert, update, delete on public.migration_runs, public.migration_map, public.migration_todos, public.migration_links to service_role;

-- ------------------------------------------------------------- open a run
-- Starts the account's run, or finds it. Returns:
--   created  a new run
--   resume   the account's unfinished run for this same input
--   done     the account's finished run for this same input
--   mismatch the account already has a run for another input (clean it up first)
--   embedder the same input, but the run's cues were made by another embedder
create or replace function public.migration_run_open(
  p_owner uuid, p_source_revision text, p_manifest_sha256 text, p_file_sha256 text, p_embedder text
) returns table (outcome text, run_id uuid)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_r public.migration_runs;
begin
  perform pg_advisory_xact_lock(hashtextextended('migration:' || p_owner::text, 0));
  select * into v_r from public.migration_runs where owner_id = p_owner;
  if v_r.id is null then
    insert into public.migration_runs (owner_id, source_revision, manifest_sha256, file_sha256, embedder)
    values (p_owner, p_source_revision, p_manifest_sha256, p_file_sha256, p_embedder)
    returning * into v_r;
    return query select 'created'::text, v_r.id; return;
  end if;
  if v_r.source_revision is distinct from p_source_revision
     or v_r.manifest_sha256 is distinct from p_manifest_sha256
     or v_r.file_sha256 is distinct from p_file_sha256 then
    return query select 'mismatch'::text, v_r.id; return;
  end if;
  if v_r.embedder is distinct from p_embedder then
    return query select 'embedder'::text, v_r.id; return;
  end if;
  return query select (case when v_r.status = 'done' then 'done' else 'resume' end)::text, v_r.id;
end;
$$;

-- ------------------------------------------------------- save one memory
-- Saves one source memory, its cues (embedded by the server beforehand) and
-- its map rows in one transaction. p_merged lists the source records the
-- conversion folded into it: [{source_id, actor, created_at, summary}].
-- Returns:
--   created    saved now
--   already    this source id is already mapped in this run (a resumed run)
--   collision  an active memory with this summary already exists (never merged)
--   full       the account is at its memory cap
--   not_found  no running run of this account with that id
create or replace function public.migration_import_memory(
  p_owner uuid, p_run uuid, p_source_id text, p_original_summary text,
  p_actor text, p_created_at timestamptz, p_type text, p_summary text, p_summary_norm text, p_body text,
  p_salience real, p_valence real, p_claim_kind text, p_status text, p_archived_at timestamptz,
  p_archive_reason text, p_owner_approved boolean, p_evidence_count integer, p_cues jsonb, p_merged jsonb, p_max integer
) returns table (outcome text, memory_id uuid)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_n integer;
begin
  if p_status not in ('active', 'archived') then raise exception 'an imported memory is active or archived'; end if;
  -- The account's memory lock, as every other memory write takes it, before
  -- the run's row (the lock order cleanup uses too).
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  perform 1 from public.migration_runs where id = p_run and owner_id = p_owner and status = 'running' for share;
  if not found then return query select 'not_found'::text, null::uuid; return; end if;
  select m.memory_id into v_id from public.migration_map m where m.migration_id = p_run and m.source_id = p_source_id;
  if found then return query select 'already'::text, v_id; return; end if;
  if p_status = 'active' then
    if exists (select 1 from public.memories where owner_id = p_owner and status = 'active' and summary_norm = p_summary_norm) then
      return query select 'collision'::text, null::uuid; return;
    end if;
    if p_max > 0 then
      select count(*) into v_n from public.memories where owner_id = p_owner and status in ('active', 'staged');
      if v_n >= p_max then return query select 'full'::text, null::uuid; return; end if;
    end if;
  end if;

  insert into public.memories (owner_id, actor, owner_approved, type, summary, summary_norm, body, origin_body,
                               salience, strength, valence, claim_kind, evidence_count, status, archived_at, archive_reason, created_at)
  values (p_owner, p_actor, coalesce(p_owner_approved, false), p_type, p_summary, p_summary_norm, p_body, p_body,
          p_salience, 0.4 + 0.4 * p_salience, p_valence, p_claim_kind, coalesce(p_evidence_count, 1), p_status,
          case when p_status = 'archived' then p_archived_at end,
          case when p_status = 'archived' then p_archive_reason end,
          p_created_at)
  returning id into v_id;

  insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding, fires_after, fires_until, fired_at)
  select v_id, p_owner, c.kind, coalesce(c.auto, false), c.text, c.norm,
         c.embedding::extensions.vector(384), c.fires_after, c.fires_until, c.fired_at
  from jsonb_to_recordset(coalesce(p_cues, '[]'::jsonb))
    as c(kind text, text text, norm text, auto boolean, embedding text, fires_after timestamptz, fires_until timestamptz, fired_at timestamptz);

  insert into public.migration_map (owner_id, migration_id, source_id, memory_id, outcome,
                                    original_actor, original_created_at, original_summary, fingerprint)
  select p_owner, p_run, p_source_id, v_id, 'moved', p_actor, p_created_at, coalesce(p_original_summary, p_summary),
         public.migration_memory_fingerprint(m)
  from public.memories m where m.id = v_id;

  insert into public.migration_map (owner_id, migration_id, source_id, memory_id, outcome,
                                    original_actor, original_created_at, original_summary)
  select p_owner, p_run, g.source_id, v_id, 'merged', g.actor, g.created_at, g.summary
  from jsonb_to_recordset(coalesce(p_merged, '[]'::jsonb))
    as g(source_id text, actor text, created_at timestamptz, summary text);

  return query select 'created'::text, v_id;
end;
$$;

-- ---------------------------------------------------------- save one to-do
-- Returns created, already (mapped in this run) or not_found (no running run).
create or replace function public.migration_import_todo(
  p_owner uuid, p_run uuid, p_source_id text, p_text text, p_due_on date, p_status text,
  p_added_by text, p_completed_by text, p_created_at timestamptz, p_completed_at timestamptz
) returns table (outcome text, todo_id uuid)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('todos:' || p_owner::text, 0));
  perform 1 from public.migration_runs where id = p_run and owner_id = p_owner and status = 'running' for share;
  if not found then return query select 'not_found'::text, null::uuid; return; end if;
  select t.todo_id into v_id from public.migration_todos t where t.migration_id = p_run and t.source_id = p_source_id;
  if found then return query select 'already'::text, v_id; return; end if;
  insert into public.todos (owner_id, text, due_on, status, added_by, completed_by, created_at, completed_at)
  values (p_owner, p_text, p_due_on, p_status, p_added_by,
          case when p_status = 'done' then p_completed_by end, p_created_at,
          case when p_status = 'done' then p_completed_at end)
  returning id into v_id;
  insert into public.migration_todos (owner_id, migration_id, source_id, todo_id, fingerprint)
  select p_owner, p_run, p_source_id, v_id, public.migration_todo_fingerprint(t) from public.todos t where t.id = v_id;
  return query select 'created'::text, v_id;
end;
$$;

-- ---------------------------------------------------------- save one link
-- Saves one link between two of the run's memories as the owner's own
-- (approved) link, and records that the run made it. A link the same two
-- memories already have, which the run did not make, is left as it is.
-- Returns {outcome: created | already | other | not_found | <memory_link_add's refusal>}.
create or replace function public.migration_import_link(
  p_owner uuid, p_run uuid, p_from uuid, p_to uuid, p_type text, p_note text,
  p_max_per_memory integer, p_max_per_account integer
) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_link uuid;
  v_r jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('memory_links:' || p_owner::text, 0));
  perform 1 from public.migration_runs where id = p_run and owner_id = p_owner and status = 'running' for share;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  -- Both ends must be memories this run made.
  if (select count(distinct m.memory_id) from public.migration_map m
       where m.migration_id = p_run and m.owner_id = p_owner and m.memory_id in (p_from, p_to)) < 2 then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  select l.id into v_link from public.memory_links l
   where l.owner_id = p_owner and l.from_id = p_from and l.to_id = p_to and l.type = p_type;
  if found then
    if exists (select 1 from public.migration_links ml where ml.migration_id = p_run and ml.link_id = v_link) then
      return jsonb_build_object('outcome', 'already', 'link_id', v_link);
    end if;
    return jsonb_build_object('outcome', 'other', 'link_id', v_link);
  end if;
  v_r := public.memory_link_add(p_owner, p_from, p_to, p_type, p_note, 'migration', false, p_max_per_memory, p_max_per_account);
  if v_r->>'outcome' <> 'created' then return jsonb_build_object('outcome', v_r->>'outcome'); end if;
  v_link := (v_r->'link'->>'id')::uuid;
  insert into public.migration_links (owner_id, migration_id, link_id) values (p_owner, p_run, v_link);
  return jsonb_build_object('outcome', 'created', 'link_id', v_link);
end;
$$;

-- ------------------------------------------------- staged write targets
-- A staged write may only propose replacing memories of its own account that
-- exist. The named memories are locked FOR KEY SHARE, as a foreign key would
-- lock them, so a cleanup holding them FOR UPDATE makes the write wait; then
-- any id that no longer exists (or is not this account's, or is the write
-- itself, or a repeat) is dropped, so staged_supersedes never points at nothing. Approving
-- a staged write already ignored ids that were gone; this makes the array say
-- so too. It runs on every write path: insert, merge into a staged memory and
-- any direct update.
create or replace function public.memories_staged_targets() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  perform 1 from public.memories
    where owner_id = new.owner_id and id = any (new.staged_supersedes) and id <> new.id
    order by id for key share;
  select coalesce(array_agg(k.id order by k.ord), '{}') into new.staged_supersedes
    from (select distinct on (u.id) u.id, u.ord
            from unnest(new.staged_supersedes) with ordinality as u(id, ord)
           where u.id <> new.id
             and exists (select 1 from public.memories m where m.owner_id = new.owner_id and m.id = u.id)
           order by u.id, u.ord) k;
  return new;
end;
$$;

create trigger memories_staged_targets_insert before insert on public.memories
  for each row when (cardinality(new.staged_supersedes) > 0)
  execute function public.memories_staged_targets();
create trigger memories_staged_targets_update before update of staged_supersedes on public.memories
  for each row when (cardinality(new.staged_supersedes) > 0 and new.staged_supersedes is distinct from old.staged_supersedes)
  execute function public.memories_staged_targets();

-- --------------------------------------------------------------- cleanup
-- Removes what one run created, or refuses and says what is in the way.
-- Returns {outcome: removed | blocked | not_found, ...counts}.
--
-- The run's memories and to-dos are locked FOR UPDATE before anything is
-- counted. A writer that would point a new row at one of them (a share, a
-- project outcome, a room summary, a dream proposal, a recall, provenance)
-- takes a key-share lock on that memory for its foreign key, so it waits for
-- this transaction and then fails, instead of landing between the check and
-- the delete. A staged write's staged_supersedes is an array with no foreign
-- key, so memories_staged_targets (below) locks the memories it names the same
-- way: a staged write that names a run memory either waits for this cleanup
-- and then drops the deleted id, or commits first and is counted as a
-- blocker. Links take the account's links advisory lock, which this takes too.
create or replace function public.migration_cleanup(p_owner uuid, p_run uuid) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_ids uuid[];
  v_todos uuid[];
  v_block jsonb;
  v_mem integer;
  v_todo integer;
  v_map integer;
  v_links integer;
  v_recalls integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('migration:' || p_owner::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('memory_links:' || p_owner::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('todos:' || p_owner::text, 0));
  perform 1 from public.migration_runs where id = p_run and owner_id = p_owner for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;

  select coalesce(array_agg(distinct m.memory_id), '{}') into v_ids
    from public.migration_map m where m.migration_id = p_run and m.owner_id = p_owner and m.memory_id is not null;
  select coalesce(array_agg(t.todo_id), '{}') into v_todos
    from public.migration_todos t where t.migration_id = p_run and t.owner_id = p_owner and t.todo_id is not null;
  perform 1 from public.memories where owner_id = p_owner and id = any (v_ids) order by id for update;
  perform 1 from public.todos where owner_id = p_owner and id = any (v_todos) order by id for update;

  select jsonb_build_object(
    -- Rows outside the run that point at its memories.
    'superseded_memories', (select count(*) from public.memories
                             where owner_id = p_owner and superseded_by = any (v_ids) and not (id = any (v_ids))),
    'staged_supersedes',   (select count(*) from public.memories
                             where owner_id = p_owner and staged_supersedes && v_ids and not (id = any (v_ids))),
    'outside_links',       (select count(*) from public.memory_links
                             where owner_id = p_owner and ((from_id = any (v_ids)) <> (to_id = any (v_ids)))),
    'project_outcomes',    (select count(*) from public.projects where owner_id = p_owner and outcome_memory_id = any (v_ids)),
    'room_summaries',      (select count(*) from public.rooms where owner_id = p_owner and summary_memory_id = any (v_ids)),
    'shares',              (select count(*) from public.memory_shares
                             where (sender_id = p_owner and source_memory_id = any (v_ids))
                                or (recipient_id = p_owner and copy_memory_id = any (v_ids))),
    -- The owner's own work on the run's memories, which the run did not create.
    'dream_proposals',     (select count(*) from public.dream_proposals
                             where owner_id = p_owner and (a_id = any (v_ids) or b_id = any (v_ids))),
    'provenance',          (select count(*) from public.memory_provenance where owner_id = p_owner and memory_id = any (v_ids)),
    'own_links',           (select count(*) from public.memory_links l
                             where l.owner_id = p_owner and l.from_id = any (v_ids) and l.to_id = any (v_ids)
                               and not exists (select 1 from public.migration_links ml
                                                where ml.migration_id = p_run and ml.link_id = l.id)),
    -- A cue made by the import shares its transaction's timestamp with the
    -- memory's moved map row; any other cue was added later.
    'own_cues',            (select count(*) from public.memory_cues c
                             where c.owner_id = p_owner and c.memory_id = any (v_ids)
                               and not exists (select 1 from public.migration_map mm
                                                where mm.migration_id = p_run and mm.outcome = 'moved'
                                                  and mm.memory_id = c.memory_id and mm.created_at = c.created_at)),
    'edited_memories',     (select count(*) from public.migration_map mm join public.memories m on m.id = mm.memory_id
                             where mm.migration_id = p_run and mm.owner_id = p_owner and mm.outcome = 'moved'
                               and mm.fingerprint is distinct from public.migration_memory_fingerprint(m)),
    'edited_todos',        (select count(*) from public.migration_todos mt join public.todos t on t.id = mt.todo_id
                             where mt.migration_id = p_run and mt.owner_id = p_owner
                               and mt.fingerprint is distinct from public.migration_todo_fingerprint(t))
  ) into v_block;
  if exists (select 1 from jsonb_each(v_block) where value::int > 0) then
    return jsonb_build_object('outcome', 'blocked') || v_block;
  end if;

  select count(*) into v_recalls from public.session_recalls where owner_id = p_owner and memory_id = any (v_ids);
  select count(*) into v_links from public.migration_links where migration_id = p_run and owner_id = p_owner;
  delete from public.todos where owner_id = p_owner and id = any (v_todos);
  get diagnostics v_todo = row_count;
  -- The run's cues and links, and the recall log of its memories, go with them.
  delete from public.memories where owner_id = p_owner and id = any (v_ids);
  get diagnostics v_mem = row_count;
  select count(*) into v_map from public.migration_map where migration_id = p_run and owner_id = p_owner;
  delete from public.migration_runs where id = p_run and owner_id = p_owner;
  return jsonb_build_object('outcome', 'removed', 'memories', v_mem, 'todos', v_todo, 'links', v_links,
                            'recall_log_rows', v_recalls, 'map_rows', v_map);
end;
$$;

revoke execute on function public.migration_run_open(uuid, text, text, text, text) from public, anon, authenticated;
revoke execute on function public.migration_import_memory(uuid, uuid, text, text, text, timestamptz, text, text, text, text, real, real, text, text, timestamptz, text, boolean, integer, jsonb, jsonb, integer) from public, anon, authenticated;
revoke execute on function public.migration_import_todo(uuid, uuid, text, text, date, text, text, text, timestamptz, timestamptz) from public, anon, authenticated;
revoke execute on function public.migration_cleanup(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.migration_import_link(uuid, uuid, uuid, uuid, text, text, integer, integer) from public, anon, authenticated;
revoke execute on function public.migration_memory_fingerprint(public.memories) from public, anon, authenticated;
revoke execute on function public.migration_todo_fingerprint(public.todos) from public, anon, authenticated;
revoke execute on function public.memories_staged_targets() from public, anon, authenticated;
grant execute on function public.migration_run_open(uuid, text, text, text, text) to service_role;
grant execute on function public.migration_import_memory(uuid, uuid, text, text, text, timestamptz, text, text, text, text, real, real, text, text, timestamptz, text, boolean, integer, jsonb, jsonb, integer) to service_role;
grant execute on function public.migration_import_todo(uuid, uuid, text, text, date, text, text, text, timestamptz, timestamptz) to service_role;
grant execute on function public.migration_cleanup(uuid, uuid) to service_role;
grant execute on function public.migration_import_link(uuid, uuid, uuid, uuid, text, text, integer, integer) to service_role;
grant execute on function public.migration_memory_fingerprint(public.memories) to service_role;
grant execute on function public.migration_todo_fingerprint(public.todos) to service_role;
