-- Nobody outside the database may call public.rls_auto_enable().
--
-- rls_auto_enable() is Supabase's own helper, not ours: a SECURITY DEFINER
-- event-trigger function that the ensure_rls event trigger runs after
-- CREATE TABLE to switch row level security on for new tables in public.
-- Supabase's security advisor flags it because the anon and authenticated
-- roles can execute it through /rest/v1/rpc/rls_auto_enable.
--
-- This takes EXECUTE away from public, anon and authenticated. The function
-- and its event trigger stay as they are: an event trigger runs its function
-- whatever the privileges of the role doing the DDL, so new tables still get
-- row level security. service_role and the owner keep what they had.
--
-- The function exists only on projects where Supabase installed it, not on a
-- fresh local Supabase, so the revoke runs only when it is there. If the
-- revoke leaves anon or authenticated still able to execute it (for example
-- because another role granted it and this one cannot take that back), the
-- migration stops with an error and changes nothing, so it never passes
-- silently.
--
-- No server change goes with it; safe to apply at any time.
do $$
declare
  v_role text;
begin
  if to_regprocedure('public.rls_auto_enable()') is null then
    raise notice 'public.rls_auto_enable() is not installed here; nothing to revoke';
    return;
  end if;

  revoke execute on function public.rls_auto_enable() from public, anon, authenticated;

  foreach v_role in array array['anon', 'authenticated'] loop
    if has_function_privilege(v_role, 'public.rls_auto_enable()', 'execute') then
      raise exception 'could not revoke execute on public.rls_auto_enable() from %; check who granted it', v_role;
    end if;
  end loop;
end $$;
