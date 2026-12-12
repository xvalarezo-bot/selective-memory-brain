-- Project whiteboards.
--
-- A project is a board that says where a piece of work stands: its goal, an
-- ordered list of steps, the next step, blockers and decisions. Every change
-- is appended to the project's log with the actor and time, so an AI app that
-- switches in reads the board and carries on.
--
-- Projects are not memories. They live in their own tables, so nothing that
-- works on memories touches them: no cue wakes one, recall and sweep never
-- return one, and sleep, decay and consolidation never weaken, archive or
-- merge one. When a project closes, one summary memory is saved and the board
-- and its log are cleared; the closed project keeps its title and the id of
-- that memory.
--
-- This migration only adds tables and functions, so it is safe to apply before
-- the server that uses them is deployed: the running server never reads them.

create table public.projects (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid not null references auth.users(id) on delete cascade,
  title             text not null check (char_length(title) between 1 and 120),
  -- Cleared (null) when the project closes.
  goal              text check (goal is null or char_length(goal) between 1 and 1000),
  -- staged: opened by an AI app while the owner has review on; it is not on
  -- the board until the owner approves it in the web app.
  -- closing: a close has been claimed and its summary memory is being saved.
  -- The outcome and cues are kept here, so a close cut short (a crash, a
  -- deploy) is finished by the next close with the same summary.
  status            text not null default 'active' check (status in ('active', 'closing', 'closed', 'staged')),
  -- [{ "n": 1, "text": "...", "done": false, "done_by": null, "done_at": null }]
  steps             jsonb not null default '[]'::jsonb
                    check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) <= 50),
  next_step         text check (next_step is null or char_length(next_step) between 1 and 300),
  -- [{ "n": 1, "text": "...", "by": "...", "at": "..." }]
  blockers          jsonb not null default '[]'::jsonb
                    check (jsonb_typeof(blockers) = 'array' and jsonb_array_length(blockers) <= 20),
  -- [{ "text": "...", "by": "...", "at": "..." }]
  decisions         jsonb not null default '[]'::jsonb
                    check (jsonb_typeof(decisions) = 'array' and jsonb_array_length(decisions) <= 50),
  -- Numbers handed to new steps and blockers, so a number never changes meaning.
  last_step_n       integer not null default 0 check (last_step_n between 0 and 50),
  last_blocker_n    integer not null default 0 check (last_blocker_n >= 0),
  -- Bumped on every board change, so two apps changing it at once never
  -- overwrite each other's change.
  version           integer not null default 0,
  opened_by         text not null check (char_length(opened_by) between 1 and 64),
  closed_by         text check (closed_by is null or char_length(closed_by) between 1 and 64),
  outcome_memory_id uuid references public.memories(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  closed_at         timestamptz,
  closing_at        timestamptz,
  closing_outcome   text check (closing_outcome is null or char_length(closing_outcome) between 1 and 2000),
  closing_cues      jsonb check (closing_cues is null or jsonb_typeof(closing_cues) = 'array'),
  check ((status = 'closed') = (closed_at is not null)),
  check ((status = 'closing') = (closing_at is not null))
);
create index projects_owner_status_idx on public.projects (owner_id, status, updated_at desc);
create index projects_owner_closed_idx on public.projects (owner_id, closed_at desc) where status = 'closed';

create trigger projects_updated_at before update on public.projects
  for each row execute function public.touch_updated_at();

-- The append-only log of what changed on a board. Rows are deleted only when
-- the project closes (or the owner turns down a staged change).
create table public.project_log (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references public.projects(id) on delete cascade,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  actor       text not null check (char_length(actor) between 1 and 64),
  kind        text not null check (kind in
                ('opened', 'note', 'add_step', 'step_done', 'next_step', 'add_blocker', 'clear_blocker', 'decision')),
  text        text check (text is null or char_length(text) between 1 and 1000),
  -- The step or blocker number for step_done and clear_blocker.
  n           integer check (n is null or n >= 1),
  -- staged: sent by an AI app while the owner has review on; it changes the
  -- board only when the owner approves it.
  status      text not null default 'applied' check (status in ('applied', 'staged')),
  created_at  timestamptz not null default now(),
  applied_at  timestamptz,
  check ((status = 'applied') = (applied_at is not null))
);
create index project_log_project_idx on public.project_log (owner_id, project_id, status, applied_at);
create index project_log_staged_idx on public.project_log (owner_id, created_at) where status = 'staged';

-- Same rule as every other table: the owner may read their own rows, nobody
-- else can read anything, and only the server (service role) changes rows.
alter table public.projects enable row level security;
create policy "owner reads projects" on public.projects for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.projects from anon;
revoke insert, update, delete, truncate, references, trigger on public.projects from authenticated;

alter table public.project_log enable row level security;
create policy "owner reads project log" on public.project_log for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.project_log from anon;
revoke insert, update, delete, truncate, references, trigger on public.project_log from authenticated;

-- One board change and its log entry, in one transaction, so the board never
-- changes without its log entry and a change is never applied twice.
--
-- p_fields holds the board fields the server worked out (steps, next_step,
-- blockers, decisions, last_step_n, last_blocker_n); missing keys are left as
-- they are. The board is saved only if its version is still p_version: when
-- another change landed first this returns null and nothing is written, and
-- the server applies the change again to the new board.
--
-- With p_log_id, it applies a change an app sent while review was on: that
-- staged log row is marked applied in the same transaction. If it is no
-- longer waiting (approved or turned down meanwhile), nothing is written.
create or replace function public.project_apply(
  p_owner uuid, p_id uuid, p_version integer, p_fields jsonb,
  p_actor text, p_kind text, p_text text, p_n integer, p_log_id uuid default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_log project_log;
begin
  update projects set
    steps          = coalesce(p_fields -> 'steps', steps),
    blockers       = coalesce(p_fields -> 'blockers', blockers),
    decisions      = coalesce(p_fields -> 'decisions', decisions),
    next_step      = case when p_fields ? 'next_step' then p_fields ->> 'next_step' else next_step end,
    last_step_n    = coalesce((p_fields ->> 'last_step_n')::integer, last_step_n),
    last_blocker_n = coalesce((p_fields ->> 'last_blocker_n')::integer, last_blocker_n),
    version        = version + 1
  where owner_id = p_owner and id = p_id and status = 'active' and version = p_version;
  if not found then
    return null;
  end if;

  if p_log_id is null then
    insert into project_log (project_id, owner_id, actor, kind, text, n, status, applied_at)
    values (p_id, p_owner, p_actor, p_kind, p_text, p_n, 'applied', now())
    returning * into v_log;
  else
    update project_log set status = 'applied', applied_at = now()
     where id = p_log_id and owner_id = p_owner and project_id = p_id and status = 'staged'
    returning * into v_log;
    if not found then
      raise exception 'no change waiting for review with that id' using errcode = 'P0002';
    end if;
  end if;
  return to_jsonb(v_log);
end $$;
revoke execute on function public.project_apply(uuid, uuid, integer, jsonb, text, text, text, integer, uuid) from public, anon, authenticated;
grant execute on function public.project_apply(uuid, uuid, integer, jsonb, text, text, text, integer, uuid) to service_role;

-- The last step of a close, in one transaction: record the summary memory,
-- clear the board and delete the log. Only a project that is closing is
-- finished; returns false when there was none.
create or replace function public.project_finish_close(p_owner uuid, p_id uuid, p_memory uuid)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  update projects set
    status = 'closed', closed_at = now(), outcome_memory_id = p_memory,
    goal = null, steps = '[]'::jsonb, next_step = null, blockers = '[]'::jsonb, decisions = '[]'::jsonb,
    closing_at = null, closing_outcome = null, closing_cues = null, version = version + 1
  where owner_id = p_owner and id = p_id and status = 'closing';
  if not found then
    return false;
  end if;
  delete from project_log where owner_id = p_owner and project_id = p_id;
  return true;
end $$;
revoke execute on function public.project_finish_close(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.project_finish_close(uuid, uuid, uuid) to service_role;
