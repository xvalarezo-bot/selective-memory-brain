-- A paid plan, a smaller limit for free accounts, and the first 10 accounts,
-- which stay free for good (src/billing.ts, docs/DEPLOY.md "Charging for a plan").
--
-- No account is limited or asked to pay when this is applied, nor by the server
-- that goes with it until BILLING=on. The one thing that starts here is the
-- list of the first 10 accounts: it takes in those that exist, in the order
-- they signed up, and then each new one until it is full.
--
-- What Stripe says is the truth; billing_accounts is a copy of it. The server
-- never goes by what an event holds: an event only makes it read the customer
-- from Stripe again. Two reads at once can end in the wrong order, so each
-- takes a number first (billing_ask), and a copy is saved only if no read that
-- started later was saved already (billing_save). An event sent again, late or
-- out of order therefore changes nothing that is newer.
--
-- It also changes two functions, so that an account over its cap can still
-- replace a memory (memory_write_batch) and merge several into one
-- (consolidate_merge). Everything else in them is as it was.
--
-- Apply it before the server that goes with it. The server before that one
-- never uses the tables. To undo: supabase/rollback/20270202000000_billing_down.sql.

create table public.billing_accounts (
  owner_id        uuid primary key references auth.users(id) on delete cascade,
  customer_id     text unique check (customer_id ~ '^cus_[A-Za-z0-9]{1,200}$'),
  -- The copy of what Stripe said at the last read.
  status          text not null default 'none' check (char_length(status) between 1 and 40),
  live            boolean not null default false,   -- there is a subscription that hasn't ended
  paid            boolean not null default false,   -- it is paid for now
  money_back      boolean not null default false,   -- the last payment was refunded in full, or is disputed
  amount          bigint check (amount >= 0),
  currency        text check (currency ~ '^[a-z]{3}$'),
  every           text check (every in ('day', 'week', 'month', 'year')),
  every_count     integer check (every_count >= 1),
  period_end      timestamptz,
  ends_at         timestamptz,                      -- set once it is cancelled and runs out then
  asked           bigint not null default 0,
  saved           bigint not null default 0,
  checked_at      timestamptz,
  -- The payment page last opened for this account, and who is opening one now.
  checkout_id     text check (checkout_id ~ '^cs_[A-Za-z0-9_]+$' and char_length(checkout_id) <= 500),
  claim           uuid,
  claimed_at      timestamptz,
  check (not paid or live)
);
-- The first 10 accounts. A place is given once and never again: when its
-- account is deleted the row stays, without the account, so nobody moves up.
create table public.billing_places (
  n         integer primary key check (n between 1 and 10),
  owner_id  uuid unique references auth.users(id) on delete set null,
  given_at  timestamptz not null default now()
);

alter table public.billing_accounts enable row level security;
alter table public.billing_places enable row level security;
revoke all on public.billing_accounts, public.billing_places from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.billing_accounts to service_role;
grant select on public.billing_places to service_role;

-- An account takes its place when its email is confirmed, so sign-ups that
-- nobody confirms use none up. One at a time: two that confirm at the same
-- moment get two places, and only one of them can get the last.
create function public.billing_place_take() returns trigger
-- Definer: Supabase Auth's own role changes the account, and it has no rights on this table.
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.email_confirmed_at is null or exists (select 1 from public.billing_places where n = 10) then return null; end if;
  begin
    perform pg_advisory_xact_lock(hashtextextended('billing_places', 0));
    insert into public.billing_places (n, owner_id)
      select p.taken + 1, new.id from (select count(*)::integer as taken from public.billing_places) p
       where p.taken < 10 and not exists (select 1 from public.billing_places where owner_id = new.id);
  exception when others then
    -- A sign-up never fails for this. The account is one without a place.
    raise warning 'no place for an account among the first 10 (%)', sqlstate;
  end;
  return null;
end $$;
revoke execute on function public.billing_place_take() from public, anon, authenticated;

-- Waits at most 5 seconds for sign-ups under way, because others wait behind
-- it meanwhile. If it gives up, nothing changed: run it again.
set local lock_timeout = '5s';
create trigger billing_place_take after insert or update of email_confirmed_at on auth.users
  for each row execute function public.billing_place_take();
-- The trigger holds new sign-ups until this is in, so none falls in between.
insert into public.billing_places (n, owner_id)
  select row_number() over (order by created_at, id), id from auth.users
   where email_confirmed_at is not null order by created_at, id limit 10;
set local lock_timeout = default;

-- What applies to one account, in one read.
create function public.billing_plan(p_owner uuid)
returns jsonb language sql stable security invoker set search_path = public, pg_temp as $$
  select jsonb_build_object('kept_free', exists (select 1 from public.billing_places where owner_id = p_owner), 'customer', b.customer_id, 'status', coalesce(b.status, 'none'),
    'live', coalesce(b.live, false), 'paid', coalesce(b.paid, false), 'money_back', coalesce(b.money_back, false),
    'amount', b.amount, 'currency', b.currency, 'every', b.every, 'every_count', b.every_count,
    'period_end', b.period_end, 'ends_at', b.ends_at)
  from (select 1) one left join public.billing_accounts b on b.owner_id = p_owner;
$$;

-- Ties a Stripe customer to an account, once. Answers the customer the account
-- has, which is the one it had if it had one, or null if there is no account.
create function public.billing_customer(p_owner uuid, p_customer text)
returns text language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v text;
begin
  insert into public.billing_accounts (owner_id, customer_id) values (p_owner, p_customer)
    on conflict (owner_id) do update set customer_id = coalesce(billing_accounts.customer_id, excluded.customer_id)
    returning customer_id into v;
  return v;
exception when foreign_key_violation then return null;
end;
$$;

-- Takes a number for a read from Stripe that is about to start.
create function public.billing_ask(p_owner uuid)
returns bigint language sql security invoker set search_path = public, pg_temp as $$
  update public.billing_accounts set asked = asked + 1 where owner_id = p_owner returning asked;
$$;

-- Saves what that read said. False when a read that started later was saved
-- already, or the account has another customer by now.
create function public.billing_save(p_owner uuid, p_customer text, p_ticket bigint, p jsonb)
returns boolean language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  update public.billing_accounts set
    status = p->>'status', live = (p->>'live')::boolean, paid = (p->>'paid')::boolean, money_back = (p->>'money_back')::boolean,
    amount = (p->>'amount')::bigint, currency = p->>'currency', every = p->>'every', every_count = (p->>'every_count')::integer,
    period_end = (p->>'period_end')::timestamptz, ends_at = (p->>'ends_at')::timestamptz,
    saved = p_ticket, checked_at = clock_timestamp()
  where owner_id = p_owner and customer_id = p_customer and saved < p_ticket and p_ticket <= asked;
  return found;
end;
$$;

-- One payment page at a time: whoever holds the claim closes the page opened
-- before and opens the next. A claim nobody finished is free after two minutes.
-- {"claimed": true, "checkout": the page opened before, if any}
create function public.billing_claim(p_owner uuid, p_claim uuid)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_checkout text;
begin
  update public.billing_accounts set claim = p_claim, claimed_at = clock_timestamp()
   where owner_id = p_owner and (claim is null or claimed_at < clock_timestamp() - interval '2 minutes')
   returning checkout_id into v_checkout;
  return jsonb_build_object('claimed', found, 'checkout', v_checkout);
end;
$$;

-- Gives the claim back, with the page that was opened (null: none was). False
-- when the claim is someone else's by now: that page must be closed, unseen.
create function public.billing_claim_done(p_owner uuid, p_claim uuid, p_checkout text)
returns boolean language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  update public.billing_accounts set claim = null, claimed_at = null, checkout_id = coalesce(p_checkout, checkout_id)
   where owner_id = p_owner and claim = p_claim;
  return found;
end;
$$;

-- The customer was deleted at Stripe, with every subscription it had.
create function public.billing_forget(p_owner uuid, p_customer text)
returns boolean language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  update public.billing_accounts set customer_id = null, status = 'none', live = false, paid = false, money_back = false,
    amount = null, currency = null, every = null, every_count = null, period_end = null, ends_at = null,
    checkout_id = null, saved = asked
   where owner_id = p_owner and customer_id = p_customer;
  return found;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['billing_plan(uuid)', 'billing_customer(uuid, text)',
    'billing_ask(uuid)', 'billing_save(uuid, text, bigint, jsonb)', 'billing_claim(uuid, uuid)', 'billing_claim_done(uuid, uuid, text)',
    'billing_forget(uuid, text)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- As in 20270130000000_approve_keeps_update, but for the cap: only a write
-- that leaves more memories than it found needs room.
create or replace function public.memory_write_batch(
  p_owner uuid, p_max integer, p_actor text, p_ops jsonb, p_app_review boolean default null
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_op jsonb;
  v_i integer := 0;
  v_ids uuid[] := '{}';
  v_results jsonb := '[]';
  v_id uuid;
  v_t public.memories%rowtype;
  v_keep boolean;
  v_approved boolean;
  v_super uuid[];
  v_archived uuid[];
  v_inserts integer := 0;
  v_gone integer := 0;
  v_n integer;
  v_paused boolean;
  v_review boolean;
begin
  -- Pause and Review as they stand now, with the settings row locked for
  -- share to the end of the transaction, as import_paused_locked does for
  -- restore: a pause or a Review switch that comes while this write saves
  -- waits for it, and one committed first is seen here. The row is made
  -- (with the defaults an account without one already has) when missing.
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused, review_writes into v_paused, v_review from public.brain_settings where owner_id = p_owner for share;
  -- Nothing is saved while memory is paused.
  if coalesce(v_paused, false) then return jsonb_build_object('outcome', 'paused'); end if;
  -- An app's write was planned for the Review setting the server read before
  -- embedding. If the owner switched it since, the plan is stale: plan again,
  -- so a write planned as active waits for review now (and nothing it
  -- replaces is archived), and one planned as staged no longer waits.
  if p_app_review is not null and coalesce(v_review, true) is distinct from p_app_review then
    return jsonb_build_object('outcome', 'retry');
  end if;

  -- The lock every memory writer takes, held to the end of the transaction.
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  begin
    for v_op in select value from jsonb_array_elements(p_ops) loop
      v_approved := coalesce((v_op->>'approved')::boolean, false);
      v_super := coalesce(array(select jsonb_array_elements_text(coalesce(v_op->'supersedes', '[]')))::uuid[], '{}');
      if v_op->>'op' = 'insert' then
        -- The plan was made before this lock. A memory with this summary that
        -- another save made since (a pending review item has no unique index
        -- to catch it) means the plan is stale: plan again, so this one merges
        -- into it (or, for a distinct save with other text, takes the next number).
        if exists (select 1 from public.memories where owner_id = p_owner and status = v_op->>'status'
                     and summary_norm = v_op->>'summary_norm') then
          raise exception 'memory_write_batch: retry' using errcode = 'P0001';
        end if;
        insert into public.memories (owner_id, actor, owner_approved, type, summary, summary_norm, body, origin_body,
                                     salience, strength, valence, claim_kind, status, staged_supersedes, staged_reason)
        values (p_owner, p_actor, v_approved, v_op->>'type', v_op->>'summary', v_op->>'summary_norm',
                v_op->>'body', v_op->>'body', (v_op->>'salience')::real, (v_op->>'strength')::real,
                coalesce((v_op->>'valence')::real, 0), v_op->>'claim_kind', v_op->>'status',
                case when (v_op->>'staging')::boolean then v_super else '{}' end,
                v_op->>'staged_reason')
        returning id into v_id;
        v_inserts := v_inserts + 1;
      elsif v_op->>'op' = 'merge' then
        if v_op ? 'ref' and v_op->>'ref' is not null then
          v_id := v_ids[(v_op->>'ref')::integer + 1];
        else
          v_id := (v_op->>'target')::uuid;
        end if;
        select * into v_t from public.memories
         where owner_id = p_owner and id = v_id and status = v_op->>'status' and summary_norm = v_op->>'summary_norm'
         for update;
        if not found then raise exception 'memory_write_batch: retry' using errcode = 'P0001'; end if;
        -- An app saying it again never rewrites what the owner approved: not
        -- its text, its importance, its feeling or its kind. It adds evidence.
        v_keep := v_t.owner_approved and not v_approved;
        update public.memories set
          body = case when v_keep then v_t.body else coalesce(v_op->>'body', v_t.body) end,
          owner_approved = v_t.owner_approved or v_approved,
          salience = case when v_keep then v_t.salience else greatest((v_op->>'salience')::real, v_t.salience) end,
          strength = least(1, v_t.strength + 0.1 * (1 - v_t.strength)),
          evidence_count = v_t.evidence_count + 1,
          valence = case when v_keep then v_t.valence else coalesce((v_op->>'valence')::real, v_t.valence) end,
          claim_kind = case when v_keep then v_t.claim_kind else coalesce(v_op->>'claim_kind', v_t.claim_kind) end,
          staged_reason = case when (v_op->>'staging')::boolean and cardinality(v_super) > 0
            then v_op->>'staged_reason' else v_t.staged_reason end
        where owner_id = p_owner and id = v_id;
        if (v_op->>'staging')::boolean then perform public.memory_staged_said(p_owner, v_id, v_super); end if;
      else
        raise exception 'memory_write_batch: unknown op %', v_op->>'op';
      end if;
      v_ids := v_ids || v_id;

      -- Cues: a semantic cue the memory already has is not added twice.
      insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding, fires_after, fires_until)
      select v_id, p_owner, c->>'kind', coalesce((c->>'auto')::boolean, false), c->>'cue_text', coalesce(c->>'cue_norm', ''),
             (c->>'embedding')::extensions.vector, (c->>'fires_after')::timestamptz, (c->>'fires_until')::timestamptz
        from jsonb_array_elements(coalesce(v_op->'cues', '[]')) c
       where c->>'kind' <> 'semantic'
          or not exists (select 1 from public.memory_cues h
                          where h.owner_id = p_owner and h.memory_id = v_id and h.kind = 'semantic'
                            and h.cue_norm = c->>'cue_norm');

      -- An active write replaces the memories it supersedes now.
      v_archived := '{}';
      if not (v_op->>'staging')::boolean and cardinality(v_super) > 0 then
        with a as (
          update public.memories set status = 'archived', archive_reason = 'SUPERSEDED', archived_at = now(), superseded_by = v_id
           where owner_id = p_owner and status = 'active' and id = any(v_super) and id <> v_id
          returning id)
        select coalesce(array_agg(id), '{}') into v_archived from a;
        v_gone := v_gone + cardinality(v_archived);
      end if;

      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'id', v_id, 'merged', v_op->>'op' = 'merge', 'superseded', to_jsonb(v_archived)));
      v_i := v_i + 1;
    end loop;

    -- The cap is checked on what the write leaves behind, and only a write that
    -- leaves more memories than it found can be refused for it: an account over
    -- its cap can still replace one memory with another.
    if p_max > 0 and v_inserts > v_gone then
      select count(*) into v_n from public.memories where owner_id = p_owner and status in ('active', 'staged');
      if v_n > p_max then raise exception 'memory_write_batch: full' using errcode = 'P0001'; end if;
    end if;
  exception
    when unique_violation then
      return jsonb_build_object('outcome', 'retry');
    when raise_exception then
      if sqlerrm = 'memory_write_batch: full' then return jsonb_build_object('outcome', 'full'); end if;
      if sqlerrm = 'memory_write_batch: retry' then return jsonb_build_object('outcome', 'retry'); end if;
      raise;
  end;
  return jsonb_build_object('outcome', 'saved', 'results', v_results);
end;
$$;

-- As in 20270116000000_resume_impossible_merge, but for the cap: a merge that
-- is saved active always fits.
create or replace function public.consolidate_merge(
  p_owner uuid, p_max integer, p_actor text, p_ops jsonb, p_app_review boolean,
  p_cycle uuid, p_index integer, p_sources uuid[], p_whole boolean default false
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_paused boolean;
  v_progress jsonb;
  v_step jsonb;
  v_unmerged jsonb;
  v_active uuid[];
  v_locked uuid[];
  v_saved jsonb;
  v_id uuid;
  v_folded uuid[];
begin
  -- The settings first, then the cycle, then the memories: the order
  -- memory_refute and memory_write_batch take their locks in.
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused into v_paused from public.brain_settings where owner_id = p_owner for share;
  if coalesce(v_paused, false) then return jsonb_build_object('outcome', 'paused'); end if;

  select progress into v_progress from public.sleep_cycles
   where owner_id = p_owner and id = p_cycle and consolidation = 'processing'
   for update;
  if not found then return jsonb_build_object('outcome', 'lost'); end if;

  v_step := v_progress->'merges'->(p_index::text);
  if coalesce((v_step->>'done')::boolean, false) then
    return jsonb_build_object('outcome', 'recorded', 'step', v_step);
  end if;
  v_unmerged := v_progress->'unmerged'->(p_index::text);
  if v_unmerged is not null then
    if not p_whole then return jsonb_build_object('outcome', 'lost'); end if;
    return jsonb_build_object('outcome', 'missed', 'unmerged', v_unmerged);
  end if;

  -- The account's memory lock, held to the end of this transaction.
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));

  if v_step is null then
    if p_whole then
      -- The rows stay locked to the end, so no source can go in between.
      with m as (
        select id, claim_kind from public.memories
         where owner_id = p_owner and status = 'active' and id = any(p_sources)
         order by id for update)
      select coalesce(array_agg(id), '{}'), coalesce(array_agg(id) filter (where claim_kind in ('DECISION', 'ERROR')), '{}')
        into v_active, v_locked from m;
      if cardinality(v_locked) > 0 or not p_sources <@ v_active then
        v_unmerged := jsonb_build_object(
          'gone', to_jsonb(array(select x from unnest(p_sources) with ordinality u(x, o) where x <> all(v_active) order by o)),
          'locked', to_jsonb(array(select x from unnest(p_sources) with ordinality u(x, o) where x = any(v_locked) order by o)));
        update public.sleep_cycles
           set progress = jsonb_set(coalesce(progress, '{}'::jsonb), '{unmerged}',
                                    coalesce(progress->'unmerged', '{}'::jsonb) || jsonb_build_object(p_index::text, v_unmerged))
         where owner_id = p_owner and id = p_cycle;
        return jsonb_build_object('outcome', 'missed', 'unmerged', v_unmerged);
      end if;
      -- The server read a source as missing, and the owner has restored it since.
      if p_ops is null then return jsonb_build_object('outcome', 'retry'); end if;
    end if;
    if p_ops is null or jsonb_array_length(p_ops) <> 1 then
      raise exception 'consolidate_merge: a merge is one memory';
    end if;
    -- Checks Pause again and Review against the plan.
    -- A merge that is saved active folds its sources below, in this same
    -- transaction, so it never leaves more memories than there were: the cap
    -- doesn't stop a full account from tidying up. One that waits for review
    -- folds nothing yet, so it needs room.
    v_saved := public.memory_write_batch(p_owner,
      case when p_whole and cardinality(p_sources) > 0 and not coalesce((p_ops->0->>'staging')::boolean, false) then 0 else p_max end,
      p_actor, p_ops, p_app_review);
    if v_saved->>'outcome' <> 'saved' then return v_saved; end if;
    v_step := jsonb_build_object('id', v_saved->'results'->0->'id', 'summary', p_ops->0->'summary',
                                 'staged', coalesce((p_ops->0->>'staging')::boolean, false));
  end if;

  v_id := (v_step->>'id')::uuid;
  if (v_step->>'staged')::boolean then
    v_folded := p_sources;
  else
    v_folded := public.consolidate_fold(p_owner, v_id, p_sources);
  end if;
  v_step := v_step || jsonb_build_object('done', true, 'sources',
    to_jsonb(array(select x from unnest(p_sources) with ordinality u(x, o) where x = v_id or x = any(v_folded) order by o)));

  update public.sleep_cycles
     set progress = jsonb_set(coalesce(progress, '{}'::jsonb), '{merges}',
                              coalesce(progress->'merges', '{}'::jsonb) || jsonb_build_object(p_index::text, v_step))
   where owner_id = p_owner and id = p_cycle;
  if v_saved is null then return jsonb_build_object('outcome', 'recorded', 'step', v_step); end if;
  return v_saved || jsonb_build_object('step', v_step);
end;
$$;
