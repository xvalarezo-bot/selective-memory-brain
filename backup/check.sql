-- Run by backup/restore.sh inside the restore's transaction, after the rows
-- load with triggers and foreign-key checks off. Checks every foreign key in
-- the public and auth schemas and stops the restore (so it all rolls back) if
-- any row points at a row that isn't there. Prints constraint names only.
-- Its last line records that the check passed; restore.sh commits only then.
do $check$
declare
  c record;
  cond text;
  bad bigint;
  broken text[] := '{}';
begin
  for c in
    select con.conname, con.conrelid::regclass as child, con.confrelid::regclass as parent,
           (select array_agg(quote_ident(a.attname) order by k.n)
              from unnest(con.conkey) with ordinality k(attnum, n)
              join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum) as ccols,
           (select array_agg(quote_ident(a.attname) order by k.n)
              from unnest(con.confkey) with ordinality k(attnum, n)
              join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.attnum) as pcols
    from pg_constraint con
    join pg_class cl on cl.oid = con.conrelid
    join pg_namespace ns on ns.oid = cl.relnamespace
    where con.contype = 'f' and ns.nspname in ('public', 'auth')
  loop
    -- MATCH SIMPLE: a key with any null part points at nothing and is fine.
    select string_agg(format('c.%s is not null', col), ' and ') into cond from unnest(c.ccols) col;
    execute format(
      'select count(*) from %s c where %s and not exists (select 1 from %s p where (%s) = (%s))',
      c.child, cond, c.parent,
      (select string_agg('p.' || col, ', ') from unnest(c.pcols) col),
      (select string_agg('c.' || col, ', ') from unnest(c.ccols) col)) into bad;
    if bad > 0 then broken := broken || format('%s (%s rows)', c.conname, bad); end if;
  end loop;
  if array_length(broken, 1) > 0 then
    raise exception 'Restore stopped, nothing was saved: rows point at missing rows: %', array_to_string(broken, ', ');
  end if;
end
$check$;
-- Reached only if the check above raised nothing (psql stops at the first error).
select set_config('smb.restore_checked', :'restore_nonce', true);
