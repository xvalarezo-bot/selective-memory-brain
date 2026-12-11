-- Sleep, decay, strengthening and archive history.
--
-- Memories that are used get stronger; memories that go unused for weeks
-- slowly weaken and, once very weak, are archived (never deleted: the owner can
-- restore them in the web app). Painful lessons (valence <= -0.5) never fall
-- below a floor, so a burned-hand lesson is not forgotten. Every change here
-- happens per account and through the server, like everything else.

-- -------------------------------------------------------------- memories
alter table public.memories
  add column valence        real not null default 0 check (valence between -1 and 1),
  add column claim_kind     text check (claim_kind in ('FACT', 'INFERENCE', 'DECISION', 'SPECULATION', 'TODO', 'ERROR')),
  add column origin_body    text check (origin_body is null or char_length(origin_body) <= 20000),
  add column evidence_count integer not null default 1 check (evidence_count >= 1),
  add column archive_reason text check (archive_reason in ('FORGOTTEN', 'RETIRED', 'SUPERSEDED', 'MERGED', 'REFUTED', 'DECAYED')),
  add column archived_at    timestamptz,
  add column superseded_by  uuid references public.memories(id) on delete set null;

-- Rows written before this change: their first body is their body now, and an
-- archived row was archived by hand.
update public.memories set origin_body = body where origin_body is null and body is not null;
update public.memories set archive_reason = 'FORGOTTEN', archived_at = updated_at
 where status = 'archived' and archive_reason is null;

create index memories_superseded_by_idx on public.memories (superseded_by) where superseded_by is not null;

-- Staged review. When the owner turns it on, what AI apps write waits as
-- 'staged': it never wakes until the owner approves it in the web app. The
-- memories it would replace stay active until then, and are listed here.
alter table public.memories drop constraint memories_status_check;
alter table public.memories add constraint memories_status_check check (status in ('active', 'archived', 'staged'));
alter table public.memories
  add column staged_supersedes uuid[] not null default '{}' check (cardinality(staged_supersedes) <= 20),
  add column staged_reason     text check (staged_reason in ('SUPERSEDED', 'MERGED'));
alter table public.brain_settings add column review_writes boolean not null default false;

-- ----------------------------------------------------------- maintenance
-- One row per account: when decay last ran.
create table public.brain_maintenance (
  owner_id      uuid primary key references auth.users(id) on delete cascade,
  last_decay_at timestamptz,
  updated_at    timestamptz not null default now()
);

-- One row per brain_sleep: what decay did, and whether the AI has since sent
-- its consolidation (merges and contradictions) for that cycle.
create table public.sleep_cycles (
  id              uuid primary key default gen_random_uuid(),
  owner_id        uuid not null references auth.users(id) on delete cascade,
  actor           text not null,
  started_at      timestamptz not null default now(),
  weeks_elapsed   real not null default 0,
  decayed         integer not null default 0,
  archived        integer not null default 0,
  consolidation   text not null default 'pending' check (consolidation in ('pending', 'done', 'skipped')),
  consolidated_at timestamptz,
  merged          integer not null default 0,
  refuted         integer not null default 0
);
create index sleep_cycles_owner_idx on public.sleep_cycles (owner_id, started_at desc);

alter table public.brain_maintenance enable row level security;
alter table public.sleep_cycles      enable row level security;
create policy "owner reads maintenance" on public.brain_maintenance for select to authenticated using (owner_id = (select auth.uid()));
create policy "owner reads sleep cycles" on public.sleep_cycles for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.brain_maintenance, public.sleep_cycles from anon;
revoke insert, update, delete, truncate, references, trigger
  on public.brain_maintenance, public.sleep_cycles from authenticated;

-- ------------------------------------------------------------------ decay
-- Weakens memories that have not fired for a week, by the real time since the
-- last decay (capped at 12 weeks, so a long pause never wipes a brain). A
-- memory recalled often decays more slowly. The first run only starts the
-- clock. Concurrent calls are safe: the maintenance row is locked, so the same
-- stretch of time is never decayed twice. p_min_hours skips the run when decay
-- ran more recently than that.
create or replace function public.brain_decay(p_owner uuid, p_now timestamptz, p_min_hours double precision default 0)
returns table (ran boolean, weeks_elapsed double precision, decayed integer, archived integer, last_decay_at timestamptz)
language plpgsql
set search_path = public
as $$
declare
  v_last     timestamptz;
  v_weeks    double precision := 0;
  v_decayed  integer := 0;
  v_archived integer := 0;
begin
  insert into brain_maintenance (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select m.last_decay_at into v_last from brain_maintenance m where m.owner_id = p_owner for update;
  if v_last is not null and p_now < v_last + make_interval(secs => p_min_hours * 3600) then
    return query select false, 0::double precision, 0, 0, v_last;
    return;
  end if;
  if v_last is not null and p_now > v_last then
    v_weeks := least(12, extract(epoch from (p_now - v_last)) / 604800.0);
  end if;

  if v_weeks > 0 then
    create temporary table if not exists pg_temp.decay_calc (id uuid primary key, next real) on commit drop;
    truncate pg_temp.decay_calc;
    insert into pg_temp.decay_calc (id, next)
    select m.id,
           case when m.valence <= -0.5
                then greatest(m.strength * power(0.98 + 0.02 * 0.9 * least(m.fire_count, 50) / 50.0, v_weeks), 0.4)
                else m.strength * power(0.98 + 0.02 * 0.9 * least(m.fire_count, 50) / 50.0, v_weeks) end
      from memories m
     where m.owner_id = p_owner and m.status = 'active'
       and coalesce(m.last_fired_at, m.created_at) <= p_now - interval '7 days';

    update memories m
       set status = 'archived', archive_reason = 'DECAYED', archived_at = p_now, strength = greatest(0, c.next)
      from pg_temp.decay_calc c
     where m.id = c.id and m.owner_id = p_owner and c.next < 0.1;
    get diagnostics v_archived = row_count;

    update memories m
       set strength = least(1, c.next)
      from pg_temp.decay_calc c
     where m.id = c.id and m.owner_id = p_owner and c.next >= 0.1 and c.next < m.strength;
    get diagnostics v_decayed = row_count;
  end if;

  update brain_maintenance m set last_decay_at = p_now, updated_at = now() where m.owner_id = p_owner;
  return query select true, v_weeks, v_decayed, v_archived, p_now;
end $$;
revoke execute on function public.brain_decay(uuid, timestamptz, double precision) from public, anon, authenticated;
grant execute on function public.brain_decay(uuid, timestamptz, double precision) to service_role;

-- --------------------------------------------------------- strengthening
-- Recall strengthens a memory with diminishing returns: each recall closes 15%
-- of the gap to full strength, so use keeps a memory strong without letting
-- one busy week pin it at the top forever.
create or replace function public.brain_touch_memories(p_owner uuid, p_ids uuid[])
returns void
language sql
set search_path = public
as $$
  update memories
     set fire_count = fire_count + 1,
         last_fired_at = now(),
         strength = least(1, strength + 0.15 * (1 - strength))
   where owner_id = p_owner and id = any(p_ids) and status = 'active';
$$;
revoke execute on function public.brain_touch_memories(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.brain_touch_memories(uuid, uuid[]) to service_role;
