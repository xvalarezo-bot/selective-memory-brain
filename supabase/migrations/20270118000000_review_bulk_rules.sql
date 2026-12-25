-- Approving a procedural memory makes it a standing rule, which every app gets
-- at the start of a chat, so the server asks for a recent sign-in first. It
-- looks at what is selected before it calls the database, and a memory could
-- become procedural between the two. This looks again with the memories
-- locked, in the same transaction that approves them, and refuses the whole
-- selection if one would become a rule nobody confirmed (p_rules false).
--
-- review_bulk is unchanged and still does the work. It stays callable for the
-- server that is running while this is applied.
create or replace function public.review_bulk_rules(
  p_owner uuid, p_action text, p_items jsonb, p_max_per_memory integer, p_max_links integer, p_rules boolean
) returns integer
language plpgsql security invoker
set search_path = public, pg_temp
as $$
begin
  if p_action = 'approve' and p_rules is not true then
    -- review_bulk's own first lock, taken here first so two selections never wait on each other.
    perform pg_advisory_xact_lock(hashtextextended('review:' || p_owner::text, 0));
    perform 1 from public.memories
      where owner_id = p_owner and status = 'staged'
        and id in (select (i->>'id')::uuid from jsonb_array_elements(p_items) i where i->>'kind' = 'memory')
      order by id for update;
    if exists (select 1 from public.memories
      where owner_id = p_owner and status = 'staged' and type = 'procedural'
        and id in (select (i->>'id')::uuid from jsonb_array_elements(p_items) i where i->>'kind' = 'memory')) then
      raise exception 'a standing rule needs a recent sign-in' using errcode = 'PT403';
    end if;
  end if;
  return public.review_bulk(p_owner, p_action, p_items, p_max_per_memory, p_max_links);
end;
$$;
revoke execute on function public.review_bulk_rules(uuid, text, jsonb, integer, integer, boolean) from public, anon, authenticated;
grant execute on function public.review_bulk_rules(uuid, text, jsonb, integer, integer, boolean) to service_role;
