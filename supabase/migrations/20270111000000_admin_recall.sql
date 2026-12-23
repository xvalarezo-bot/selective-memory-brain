-- The latest change is the service setting. No row means use the server's
-- configured default. Keep the actor UUID here, never in aggregate telemetry.
create table public.admin_recall_changes (
  revision bigint primary key,
  enabled boolean not null,
  changed_by uuid not null,
  changed_at timestamptz not null default clock_timestamp()
);
alter table public.admin_recall_changes enable row level security;
revoke all on public.admin_recall_changes from public, anon, authenticated, service_role;
grant select on public.admin_recall_changes to service_role;

-- Serialize flips across instances without blocking ordinary reads. Retries
-- setting the same value are no-ops. Only the server can supply the actor.
create function public.admin_set_recall(p_enabled boolean, p_actor uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  last_change public.admin_recall_changes%rowtype;
begin
  lock table public.admin_recall_changes in share row exclusive mode;
  select * into last_change from public.admin_recall_changes order by revision desc limit 1;
  if coalesce(last_change.enabled, true) is distinct from p_enabled then
    insert into public.admin_recall_changes (revision, enabled, changed_by)
      values (coalesce(last_change.revision, 0) + 1, p_enabled, p_actor);
  end if;
end;
$$;
revoke execute on function public.admin_set_recall(boolean, uuid) from public, anon, authenticated;
grant execute on function public.admin_set_recall(boolean, uuid) to service_role;
