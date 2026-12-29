-- Undoes 20270126000000_cue_checks.sql. Put the server before it back first:
-- the new one calls memory_cues_add and reminders_fire. Nothing stored changes.
begin;
drop function public.memory_cues_add(uuid, jsonb, integer, boolean);
drop function public.reminders_fire(uuid, timestamptz, integer, boolean, uuid, jsonb);
create or replace function public.import_cues_add(p_owner uuid, p_rows jsonb) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
begin
  if public.import_paused_locked(p_owner) then return jsonb_build_object('outcome', 'paused'); end if;
  insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding, fires_after, fires_until, fired_at)
  select r.memory_id, p_owner, r.kind, coalesce(r.auto, false), r.cue_text, r.cue_norm, r.embedding, r.fires_after, r.fires_until, r.fired_at
    from jsonb_populate_recordset(null::public.memory_cues, coalesce(p_rows, '[]'::jsonb)) as r;
  return jsonb_build_object('outcome', 'saved');
end;
$$;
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
delete from supabase_migrations.schema_migrations where version = '20270126000000';
commit;
