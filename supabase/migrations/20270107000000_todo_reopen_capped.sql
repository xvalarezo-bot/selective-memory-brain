-- Reopening a completed to-do counts toward the open cap, like adding one.
-- Count and reopen under the same per-account lock as todo_add_capped, so two
-- reopens at once (or a reopen beside an add) can't both pass the count.
-- Returns 'reopened', 'full' (at the cap, nothing changed) or 'unchanged'
-- (the to-do wasn't done any more: reopened or deleted somewhere else).
create or replace function public.todo_reopen_capped(
  p_owner uuid, p_max integer, p_id uuid
) returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_n integer;
begin
  if p_max > 0 then
    perform pg_advisory_xact_lock(hashtextextended('todos:' || p_owner::text, 0));
    if not exists (select 1 from public.todos where owner_id = p_owner and id = p_id and status = 'done') then
      return 'unchanged';
    end if;
    select count(*) into v_n from public.todos where owner_id = p_owner and status in ('open', 'staged');
    if v_n >= p_max then return 'full'; end if;
  end if;
  update public.todos set status = 'open', completed_at = null, completed_by = null
   where owner_id = p_owner and id = p_id and status = 'done';
  if found then return 'reopened'; end if;
  return 'unchanged';
end;
$$;
revoke execute on function public.todo_reopen_capped(uuid, integer, uuid) from public, anon, authenticated;
grant execute on function public.todo_reopen_capped(uuid, integer, uuid) to service_role;
