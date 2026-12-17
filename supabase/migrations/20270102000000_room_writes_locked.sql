-- Meeting room writes take the room's row lock, so a post, a chair note, a
-- reopen and the end of a close can't cross each other.
--
-- 1. close_claim marks a close the chair started and is still saving. It is
--    separate from chair_approved_at, which is the chair's grant that lets
--    apps close: a chair's own close in flight grants apps nothing. Reopening
--    clears both, which cancels a close still in flight.
-- 2. room_add_turn adds a turn under the room's lock: the next number, the
--    room's state and its size are all checked in that one step. An app's
--    post needs the room open; the chair's note needs it live (open or closing).
-- 3. room_finish_close ends a close under the same lock, and only if nothing
--    changed since the closer read the transcript: still closing, still the
--    same claim or grant, and the same last turn. Then it marks the room
--    closed and clears its turns in the same step. Otherwise nothing changes.
-- 4. A chair's claim is exclusive: a second close can't take it over while
--    the first is still saving (close_claimed_at lets a claim left by a
--    crashed server be taken after a few minutes).
-- 5. room_drop_summary takes back a summary a close made but could not use,
--    only if no room points to it, under that room's lock.

alter table public.rooms add column if not exists close_claim uuid;
alter table public.rooms add column if not exists close_claimed_at timestamptz;

-- Answers (jsonb): {"outcome": "added", "seq": n} or {"outcome": x} where x is
--   missing  no such room for this owner
--   closed   the room is closed
--   closing  the room is closing and this writer needs it open
--   full     the room's turns would pass p_max_total characters
create or replace function public.room_add_turn(
  p_owner uuid, p_room uuid, p_actor text, p_post_type text, p_content text,
  p_prompt text, p_ready boolean, p_handoff text, p_allow_closing boolean, p_max_total integer
) returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_state text;
  v_seq integer;
  v_total bigint;
begin
  select state into v_state from public.rooms where owner_id = p_owner and id = p_room for update;
  if not found then return jsonb_build_object('outcome', 'missing'); end if;
  if v_state = 'closed' then return jsonb_build_object('outcome', 'closed'); end if;
  if v_state = 'closing' and not p_allow_closing then return jsonb_build_object('outcome', 'closing'); end if;
  select coalesce(max(seq), 0), coalesce(sum(char_length(content)), 0) into v_seq, v_total
    from public.room_turns where owner_id = p_owner and room_id = p_room;
  if p_max_total > 0 and v_total + char_length(p_content) > p_max_total then
    return jsonb_build_object('outcome', 'full');
  end if;
  insert into public.room_turns (room_id, owner_id, seq, actor, post_type, content, prompt, ready, handoff)
  values (p_room, p_owner, v_seq + 1, p_actor, p_post_type, p_content, p_prompt, p_ready, p_handoff);
  return jsonb_build_object('outcome', 'added', 'seq', v_seq + 1);
end;
$$;
revoke execute on function public.room_add_turn(uuid, uuid, text, text, text, text, boolean, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.room_add_turn(uuid, uuid, text, text, text, text, boolean, text, boolean, integer) to service_role;

-- p_claim: the chair's close claim, or null for an app closing on the chair's
-- grant p_approved_at. p_last_seq: the last turn the closer read (0 for none).
-- Answers: closed, or changed (nothing was changed).
create or replace function public.room_finish_close(
  p_owner uuid, p_room uuid, p_claim uuid, p_approved_at timestamptz, p_last_seq integer,
  p_closed_by text, p_memory uuid
) returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_room public.rooms%rowtype;
  v_last integer;
begin
  select * into v_room from public.rooms where owner_id = p_owner and id = p_room for update;
  if not found or v_room.state <> 'closing' then return 'changed'; end if;
  if p_claim is not null then
    if v_room.close_claim is distinct from p_claim then return 'changed'; end if;
  else
    if v_room.close_claim is not null or v_room.chair_approved_at is distinct from p_approved_at then return 'changed'; end if;
  end if;
  select coalesce(max(seq), 0) into v_last from public.room_turns where owner_id = p_owner and room_id = p_room;
  if v_last <> p_last_seq then return 'changed'; end if;
  update public.rooms set state = 'closed', closed_at = now(), closed_by = p_closed_by,
    summary_memory_id = p_memory, close_claim = null, close_claimed_at = null
    where owner_id = p_owner and id = p_room;
  delete from public.room_turns where owner_id = p_owner and room_id = p_room;
  return 'closed';
end;
$$;
revoke execute on function public.room_finish_close(uuid, uuid, uuid, timestamptz, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.room_finish_close(uuid, uuid, uuid, timestamptz, integer, text, uuid) to service_role;

-- A close that did not happen takes back the summary it made, unless a room
-- (this one, closed by another close that reused it, or any other) uses it.
-- Answers: dropped or kept.
create or replace function public.room_drop_summary(p_owner uuid, p_room uuid, p_memory uuid) returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  perform 1 from public.rooms where owner_id = p_owner and id = p_room for update;
  if exists (select 1 from public.rooms where owner_id = p_owner and summary_memory_id = p_memory) then
    return 'kept';
  end if;
  delete from public.memories where owner_id = p_owner and id = p_memory;
  return 'dropped';
end;
$$;
revoke execute on function public.room_drop_summary(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.room_drop_summary(uuid, uuid, uuid) to service_role;
