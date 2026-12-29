-- A request that writes cues checks, in the same transaction, everything the
-- server checked before it sent it.
--
-- Why: the server sends such a request again when pgvector's index cleanup bug
-- made it fail (src/db.ts). Four of them relied on something read by an earlier
-- request, so a second try could save what no longer holds: adding cues went
-- by an old answer on Pause, Review, the memory being active and its number of
-- cues; an import on the memory being there without them; a friend's memory
-- accepted by an app on Pause and Review; a reminder on Pause, on its memory
-- being active, on its time and on the text to show. The same could happen,
-- more rarely, without a second try.
--
-- * memory_cues_add (new) adds hand-picked cues to active memories.
-- * reminders_fire (new) spends due reminders and says what to show for them
--   and beside them.
-- * import_cues_add and share_accept keep their name, arguments and grants, so
--   the server before this one goes on working, and gets the checks too.
--
-- Nothing stored is changed. Migration first, then the server: the new server
-- calls the two new functions. To undo:
-- supabase/rollback/20270126000000_cue_checks_down.sql.

-- Adds hand-picked cues to active memories, all of them or none. p_rows holds
-- { memory_id, cue_text, cue_norm, embedding }. From an app (p_app) it is
-- refused while the owner has review on. A cue the memory has by now is left
-- out; one more than p_max hand-picked cues refuses the whole request. A row
-- with no embedding is one the server saw there: if it is gone, nothing is
-- added and the server plans again.
create function public.memory_cues_add(p_owner uuid, p_rows jsonb, p_max integer, p_app boolean)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  v_ids uuid[];
  v_id uuid;
  v_added integer;
  v_touched integer;
begin
  -- The settings first, then the memories: the order every memory write takes
  -- its locks in. A pause or a Review switch that comes now waits for this.
  if public.import_paused_locked(p_owner) then return jsonb_build_object('outcome', 'paused'); end if;
  if p_app is distinct from false and (select coalesce(review_writes, true) from public.brain_settings where owner_id = p_owner) then
    return jsonb_build_object('outcome', 'review');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  -- Archiving and deleting don't all take that lock, so the rows are locked too.
  select coalesce(array_agg(id), '{}') into v_ids from (
    select id from public.memories
     where owner_id = p_owner and status = 'active' and id in (select (r->>'memory_id')::uuid from jsonb_array_elements(p_rows) r)
     order by id for no key update) m;
  select (r->>'memory_id')::uuid into v_id from jsonb_array_elements(p_rows) r where (r->>'memory_id')::uuid <> all (v_ids) limit 1;
  if v_id is not null then return jsonb_build_object('outcome', 'gone', 'id', v_id); end if;

  if exists (select 1 from jsonb_array_elements(p_rows) r where r->>'embedding' is null
              and not exists (select 1 from public.memory_cues h where h.owner_id = p_owner and h.memory_id = (r->>'memory_id')::uuid
                                and h.kind = 'semantic' and h.cue_norm = r->>'cue_norm')) then
    return jsonb_build_object('outcome', 'retry');
  end if;
  with fresh as (
    select distinct on ((r->>'memory_id')::uuid, r->>'cue_norm')
           (r->>'memory_id')::uuid as memory_id, r->>'cue_text' as cue_text, r->>'cue_norm' as cue_norm, r->>'embedding' as embedding
      from jsonb_array_elements(p_rows) r
     where not exists (select 1 from public.memory_cues h where h.owner_id = p_owner and h.memory_id = (r->>'memory_id')::uuid
                         and h.kind = 'semantic' and h.cue_norm = r->>'cue_norm')
  ), over as (
    select f.memory_id from fresh f group by f.memory_id
    having count(*) + (select count(*) from public.memory_cues h where h.owner_id = p_owner and h.memory_id = f.memory_id
                         and h.kind = 'semantic' and not h.auto) > p_max
  ), ins as (
    insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding)
    select memory_id, p_owner, 'semantic', false, cue_text, cue_norm, embedding::extensions.vector from fresh
     where not exists (select 1 from over)
    returning memory_id
  )
  select (select memory_id from over order by memory_id limit 1), (select count(*) from ins), (select count(distinct memory_id) from ins)
    into v_id, v_added, v_touched;
  if v_id is not null then return jsonb_build_object('outcome', 'full', 'id', v_id); end if;
  return jsonb_build_object('outcome', 'saved', 'added', v_added, 'memories', v_touched);
end;
$$;
revoke execute on function public.memory_cues_add(uuid, jsonb, integer, boolean) from public, anon, authenticated;
grant execute on function public.memory_cues_add(uuid, jsonb, integer, boolean) to service_role;

-- Spends the reminders that are due at p_now, at most p_limit, and gives back
-- what to show for them, as it is in the same step: a reminder is never used
-- up while an older text of its memory is shown. None while memory is paused,
-- so they wait for the owner to resume it. One whose memory somebody is
-- changing at this moment waits too, and is shown with the next message; one
-- that another chat is spending at this moment is that chat's. Without
-- p_spend (a read-only app) they are given back and stay unspent, except those
-- its chat, p_session, has seen.
--
-- p_shown is what the server read before and shows beside them: { id, and what
-- must still hold: cue (woken by it), link (brought by it) or rule (a standing
-- rule the owner approved) }. What still stands comes back as it is now; the
-- rest is left out, so it is neither shown nor noted as seen. It is part of
-- this step so that no later request can fail between spending and showing.
create function public.reminders_fire(p_owner uuid, p_now timestamptz, p_limit integer, p_spend boolean, p_session uuid, p_shown jsonb)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_reminders jsonb;
  v_shown jsonb;
begin
  if public.import_paused_locked(p_owner) then return jsonb_build_object('paused', true); end if;
  with due as materialized (
    select c.id, c.memory_id, m.summary, c.cue_text, c.fires_after
      from public.memory_cues c
      join public.memories m on m.owner_id = c.owner_id and m.id = c.memory_id
     where c.owner_id = p_owner and c.kind = 'temporal' and c.fired_at is null
       and c.fires_after <= p_now and (c.fires_until is null or c.fires_until >= p_now)
       and m.status = 'active'
       and (p_session is null or not exists (select 1 from public.session_recalls r
                                              where r.owner_id = p_owner and r.session_id = p_session and r.memory_id = m.id))
     order by c.fires_after, c.id
     limit p_limit
     for no key update of c skip locked
     for share of m skip locked
  ), spent as (
    update public.memory_cues c set fired_at = p_now from due where p_spend and c.id = due.id
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', d.memory_id, 'summary', d.summary, 'cue', d.cue_text) order by d.fires_after, d.id), '[]')
    into v_reminders from due d;
  -- After the locks above: a memory that is in both has one text.
  select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'summary', m.summary, 'type', m.type)), '[]') into v_shown
    from jsonb_array_elements(p_shown) s
    join public.memories m on m.owner_id = p_owner and m.id = (s->>'id')::uuid and m.status = 'active'
   where (s->>'cue' is null or exists (select 1 from public.memory_cues c
                                        where c.owner_id = p_owner and c.memory_id = m.id and c.kind = 'semantic' and c.cue_text = s->>'cue'))
     and (s->>'link' is null or exists (select 1 from public.memory_links l where l.owner_id = p_owner and l.id = (s->>'link')::uuid and l.status = 'active'))
     and (s->>'rule' is null or (m.type = 'procedural' and m.owner_approved and m.salience >= 0.7));
  return jsonb_build_object('paused', false, 'reminders', v_reminders, 'shown', v_shown);
end;
$$;
revoke execute on function public.reminders_fire(uuid, timestamptz, integer, boolean, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.reminders_fire(uuid, timestamptz, integer, boolean, uuid, jsonb) to service_role;

-- As in 20270104000000, plus: a memory that was archived or deleted since the
-- server read it gets nothing, and what it has by now (the same file imported
-- in another tab, a cue an app added) isn't added twice.
create or replace function public.import_cues_add(p_owner uuid, p_rows jsonb)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
begin
  if public.import_paused_locked(p_owner) then return jsonb_build_object('outcome', 'paused'); end if;
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  perform 1 from public.memories
   where owner_id = p_owner and id in (select (r->>'memory_id')::uuid from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r)
   order by id for no key update;
  insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding, fires_after, fires_until, fired_at)
  select r.memory_id, p_owner, r.kind, coalesce(r.auto, false), r.cue_text, r.cue_norm, r.embedding, r.fires_after, r.fires_until, r.fired_at
    from jsonb_populate_recordset(null::public.memory_cues, coalesce(p_rows, '[]'::jsonb)) as r
    join public.memories m on m.owner_id = p_owner and m.id = r.memory_id and m.status = 'active'
   where not exists (select 1 from public.memory_cues h
                      where h.owner_id = p_owner and h.memory_id = r.memory_id and h.kind = r.kind
                        and case when r.kind = 'semantic' then h.cue_norm = r.cue_norm
                                 else h.fires_after = r.fires_after and h.fires_until is not distinct from r.fires_until end);
  return jsonb_build_object('outcome', 'saved');
end;
$$;

-- As in 20261220030000, plus Pause and Review as they stand now. An accept is
-- refused while memory is paused, and one from an app waits for the owner
-- while review is on, whatever the server read before.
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
  -- The settings before any other lock, as every memory write takes them.
  if public.import_paused_locked(p_owner) then return query select 'paused'::text, null::uuid; return; end if;
  -- p_announce says an app accepts it: with review on, the owner decides.
  if p_announce and (select coalesce(review_writes, true) from public.brain_settings where owner_id = p_owner) then p_stage := true; end if;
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
  -- The account's memory lock is taken before the duplicate check, so two
  -- shares with the same summary accepted at once give one copy and one
  -- "duplicate", never a unique-index error.
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  if exists (select 1 from public.memories where owner_id = p_owner and status = 'active' and summary_norm = p_summary_norm) then
    return query select 'duplicate'::text, null::uuid; return;
  end if;
  if p_max > 0 then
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
