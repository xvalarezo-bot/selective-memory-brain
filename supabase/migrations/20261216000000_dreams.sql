-- Dreams: guesses about which memories belong together, for the owner to judge.
--
-- A dream pass compares active memories by the meaning of their summaries
-- (the embeddings recall already keeps) and notices pairs that are close in
-- meaning but share no cue and have no link. Each such pair becomes a
-- proposal: a guess, never a fact. A proposal is not a link and not a memory.
-- Nothing reads this table except the owner's Review inbox and the counts in
-- status and wake, so a proposal is invisible to sweep, recall, search and the
-- graph and strengthens nothing. Only when the owner approves it in the web
-- app does it become a real link (type related), made by memory_link_add.
--
-- A rejected proposal stays as a row so that pair is never proposed again.
-- Deleting a memory deletes its proposals; archiving keeps them.
--
-- This migration only adds a table and functions, so it is safe to apply
-- before the server that uses them is deployed: the running server never
-- reads them.

create table public.dream_proposals (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  -- The two memories, smaller id first, so a pair has one row.
  a_id        uuid not null,
  b_id        uuid not null,
  -- related: close in meaning. duplicate: so close it may say the same thing.
  -- Approving either makes a related link; nothing is merged or archived.
  kind        text not null check (kind in ('related', 'duplicate')),
  score       real not null check (score between -1 and 1),
  reason      text not null check (char_length(reason) between 1 and 200),
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  -- The app (or "web") that ran the pass that staged this proposal.
  created_by  text not null check (char_length(created_by) between 1 and 64),
  created_at  timestamptz not null default now(),
  decided_at  timestamptz,
  link_id     uuid references public.memory_links(id) on delete set null,
  foreign key (owner_id, a_id) references public.memories (owner_id, id) on delete cascade,
  foreign key (owner_id, b_id) references public.memories (owner_id, id) on delete cascade,
  check (a_id < b_id)
);
create unique index dream_proposals_pair_idx on public.dream_proposals (owner_id, a_id, b_id);
create index dream_proposals_b_idx on public.dream_proposals (owner_id, b_id);
create index dream_proposals_pending_idx on public.dream_proposals (owner_id, created_at) where status = 'pending';

-- Same rule as every other table: the owner may read their own rows, nobody
-- else can read anything, and only the server (service role) changes rows.
alter table public.dream_proposals enable row level security;
create policy "owner reads dream proposals" on public.dream_proposals for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.dream_proposals from anon;
revoke insert, update, delete, truncate, references, trigger on public.dream_proposals from authenticated;

-- One bounded dream pass for one account, all or nothing, under a per-account
-- lock so two passes at once apply once. It looks at the p_max_scan active
-- memories most recently recalled or made, takes each one's summary
-- embedding, and lists pairs whose cosine similarity is at least p_threshold.
-- It skips a pair that is linked (any type, either way, approved or waiting),
-- that shares a cue, or that already has a proposal (waiting, approved or
-- rejected). It stages at most p_max_new, closest first, and none once
-- p_max_pending already wait. Returns {outcome, scanned, created, pending,
-- proposals}: outcome is staged, nothing_new, inbox_full or too_few.
create or replace function public.brain_dream_pass(
  p_owner uuid, p_actor text, p_threshold real, p_dup_threshold real,
  p_max_scan integer, p_max_new integer, p_max_pending integer, p_min_memories integer
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_scanned integer;
  v_pending integer;
  v_room integer;
  v_created jsonb;
  v_n integer;
  v_ids uuid[];
  v_vecs extensions.vector[];
begin
  perform pg_advisory_xact_lock(hashtextextended('dreams:' || p_owner::text, 0));

  -- One meaning per memory: its summary cue (made from the summary when the
  -- memory was written), or a cue that reads the same as the summary.
  select coalesce(array_agg(m.id), '{}'), coalesce(array_agg(e.embedding), '{}')
    into v_ids, v_vecs
    from (
      select id, summary_norm from public.memories
       where owner_id = p_owner and status = 'active'
       order by coalesce(last_fired_at, created_at) desc, id
       limit p_max_scan
    ) m
    cross join lateral (
      select c.embedding from public.memory_cues c
       where c.owner_id = p_owner and c.memory_id = m.id and c.kind = 'semantic' and c.embedding is not null
         and (c.auto or c.cue_norm = m.summary_norm)
       order by c.auto desc, c.created_at desc limit 1
    ) e;
  v_scanned := cardinality(v_ids);

  select count(*) into v_pending from public.dream_proposals where owner_id = p_owner and status = 'pending';

  if v_scanned < p_min_memories then
    return jsonb_build_object('outcome', 'too_few', 'scanned', v_scanned, 'created', 0, 'already_pending', v_pending, 'pending', v_pending, 'proposals', '[]'::jsonb);
  end if;
  v_room := least(p_max_new, greatest(p_max_pending - v_pending, 0));
  if v_room <= 0 then
    return jsonb_build_object('outcome', 'inbox_full', 'scanned', v_scanned, 'created', 0, 'already_pending', v_pending, 'pending', v_pending, 'proposals', '[]'::jsonb);
  end if;

  with scan as materialized (
    select * from unnest(v_ids, v_vecs) as s(id, embedding)
  ), pairs as (
    select a.id as a_id, b.id as b_id, (1 - (a.embedding <=> b.embedding))::real as score
      from scan a join scan b on a.id < b.id
     where 1 - (a.embedding <=> b.embedding) >= p_threshold
  ), fresh as (
    select p.* from pairs p
     where not exists (select 1 from public.memory_links l where l.owner_id = p_owner
                         and ((l.from_id = p.a_id and l.to_id = p.b_id) or (l.from_id = p.b_id and l.to_id = p.a_id)))
       and not exists (select 1 from public.dream_proposals d where d.owner_id = p_owner and d.a_id = p.a_id and d.b_id = p.b_id)
       and not exists (select 1 from public.memory_cues ca join public.memory_cues cb
                         on cb.owner_id = p_owner and cb.memory_id = p.b_id and cb.kind = 'semantic' and cb.cue_norm = ca.cue_norm
                        where ca.owner_id = p_owner and ca.memory_id = p.a_id and ca.kind = 'semantic' and ca.cue_norm <> '')
     order by p.score desc, p.a_id, p.b_id
     limit v_room
  ), ins as (
    insert into public.dream_proposals (owner_id, a_id, b_id, kind, score, reason, created_by)
    select p_owner, f.a_id, f.b_id,
           case when f.score >= p_dup_threshold then 'duplicate' else 'related' end, f.score,
           case when f.score >= p_dup_threshold then 'so close in meaning they may say the same thing; no link yet'
                else 'close in meaning, no link yet' end,
           p_actor
      from fresh f
    on conflict (owner_id, a_id, b_id) do nothing
    returning *
  )
  select coalesce(jsonb_agg(to_jsonb(ins) order by ins.score desc), '[]'::jsonb), count(*) into v_created, v_n from ins;

  return jsonb_build_object('outcome', case when v_n > 0 then 'staged' else 'nothing_new' end,
    'scanned', v_scanned, 'created', v_n, 'already_pending', v_pending, 'pending', v_pending + v_n, 'proposals', v_created);
end;
$$;
revoke execute on function public.brain_dream_pass(uuid, text, real, real, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.brain_dream_pass(uuid, text, real, real, integer, integer, integer, integer) to service_role;

-- The owner approves one proposal: it becomes a related link through
-- memory_link_add (same caps, same idempotency), all or nothing. Approving it
-- again returns the same link. Returns {outcome, proposal, link}: outcome is
-- approved, already, rejected, not_found, staged_memory, memory_cap or
-- account_cap. A proposal whose memory was deleted is gone, so not_found.
create or replace function public.dream_approve(
  p_owner uuid, p_id uuid, p_actor text, p_max_per_memory integer, p_max_per_account integer
) returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_p public.dream_proposals;
  v_r jsonb;
  v_note text;
begin
  perform pg_advisory_xact_lock(hashtextextended('dreams:' || p_owner::text, 0));
  select * into v_p from public.dream_proposals where owner_id = p_owner and id = p_id for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if v_p.status = 'approved' then
    return jsonb_build_object('outcome', 'already', 'proposal', to_jsonb(v_p),
      'link', (select to_jsonb(l) from public.memory_links l where l.id = v_p.link_id));
  end if;
  if v_p.status = 'rejected' then return jsonb_build_object('outcome', 'rejected', 'proposal', to_jsonb(v_p)); end if;

  v_note := 'suggested by a dream (similarity ' || to_char(v_p.score, 'FM0.00') || '), approved by the owner';
  v_r := public.memory_link_add(p_owner, v_p.a_id, v_p.b_id, 'related', v_note, p_actor, false, p_max_per_memory, p_max_per_account);
  if v_r->>'outcome' not in ('created', 'existing', 'approved') then
    return jsonb_build_object('outcome', v_r->>'outcome', 'proposal', to_jsonb(v_p));
  end if;
  update public.dream_proposals set status = 'approved', decided_at = now(), link_id = (v_r->'link'->>'id')::uuid
   where id = v_p.id returning * into v_p;
  return jsonb_build_object('outcome', 'approved', 'proposal', to_jsonb(v_p), 'link', v_r->'link');
end;
$$;
revoke execute on function public.dream_approve(uuid, uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.dream_approve(uuid, uuid, text, integer, integer) to service_role;
