-- Recall in a larger meaning space: OpenAI text-embedding-3-large.
--
-- Measured offline on Dec 20 2026 (sealed SMB50 v2 and v3 sets plus 25
-- off-topic questions, pure best-cue cosine, aggregates only): 3-large ranked
-- the right memory in the top 5 for 45/50 (v2) and 35/50 (v3) against
-- MiniLM's 36 and 11. Of the wake rules tried, "top 2 + floor" carried over
-- between the two sets (floor 0.41 tuned on v2, 0.38 on v3); 0.40 was picked.
--
-- What this adds, and nothing here changes how recall works today:
-- * memory_cues.embedding_large: each semantic cue's 3,072 numbers, beside the
--   384 it has now. Empty until the server or `npm run reembed:large` fills it.
--   The 384-number vectors stay and keep being made for every cue, so dreams
--   are unchanged and recall can go back to them at any time.
-- * brain_match_cues_large: refuses (SMBRI) while an active cue still lacks a
--   larger vector; otherwise brain_match_cues_large_rows, the matcher of
--   20261231000000 on the larger
--   vectors, with one change to who may wake on meaning: only the
--   p_semantic_top memories with the best meaning scores (null: no cap). Exact
--   cues, the exact-cue half bonus, word weighting, the x0.8 identifier
--   factor and the final ranking are as they were.
-- * memory_cues.large_claimed_at: a cue is claimed before it is sent, so two
--   requests or instances never pay to embed it twice.
-- * brain_cue_large_set: saves larger vectors for cues that have none, and
--   refuses an all-zero vector.
-- * A trigger that empties a cue's larger vector if its text or its 384-number
--   vector changes, so the two never disagree.
-- * admin_embedding_daily: paid embedding usage (calls, input tokens,
--   failures by lane, provider and model), sent through admin_count with the
--   other admin counters. Numbers only.
--
-- brain_match_cues itself is not touched. The running server keeps calling it;
-- only a server started with RECALL_EMBEDDER=openai-large calls the new one.
-- Needs 20270108000000_admin_metrics (PR 77) first. Migration first, then
-- the server. To undo:
-- supabase/rollback/20270109000000_recall_large_down.sql.

alter table public.memory_cues add column embedding_large extensions.vector(3072);
-- 12 KB a vector: kept out of line uncompressed (floats don't compress), so no
-- time is spent trying.
alter table public.memory_cues alter column embedding_large set storage external;
-- When a request or the re-embed claimed this cue for embedding, so two
-- requests or server instances never pay to embed it twice. A claim older than
-- two minutes has lapsed (src/recall-fill.ts).
alter table public.memory_cues add column large_claimed_at timestamptz;

-- Finds the cues still waiting for a larger vector without reading the rest.
create index memory_cues_large_missing_idx on public.memory_cues (owner_id, id)
  where kind = 'semantic' and embedding_large is null;

create or replace function public.memory_cues_clear_large() returns trigger
language plpgsql set search_path = public, extensions, pg_temp as $$
begin
  -- Compared as text: it needs no equality operator for vectors.
  if new.cue_text is distinct from old.cue_text or new.embedding::text is distinct from old.embedding::text then
    new.embedding_large := null;
  end if;
  return new;
end;
$$;
revoke execute on function public.memory_cues_clear_large() from public, anon, authenticated;

create trigger memory_cues_clear_large
  before update of cue_text, embedding on public.memory_cues
  for each row execute function public.memory_cues_clear_large();

-- Saves larger vectors for an owner's semantic cues that have none yet. A row
-- whose cue is gone, belongs to someone else, already has a vector or now
-- reads differently is skipped. A vector of the wrong size or with no length
-- (all zeros) refuses the whole call. Returns how many were saved.
create or replace function public.brain_cue_large_set(p_owner uuid, p_rows jsonb)
returns integer
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  v_n integer;
begin
  if p_owner is null or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'an owner and a list of cues are required';
  end if;
  if jsonb_array_length(p_rows) > 200 then
    raise exception 'at most 200 cues at a time';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rows) r
              where extensions.vector_norm((r->>'embedding')::extensions.vector(3072)) = 0) then
    raise exception 'a vector with no length (all zeros) is refused';
  end if;
  update public.memory_cues c
     set embedding_large = (r->>'embedding')::extensions.vector(3072), large_claimed_at = null
    from jsonb_array_elements(p_rows) r
   where c.owner_id = p_owner and c.id = (r->>'id')::uuid and c.kind = 'semantic'
     and c.cue_text = r->>'text' and c.embedding_large is null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke execute on function public.brain_cue_large_set(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.brain_cue_large_set(uuid, jsonb) to service_role;

-- Usage of paid embedding calls, counted with the admin counters of
-- 20270108000000_admin_metrics (no counter of its own): one row per UTC day,
-- server process, lane, provider and model, holding cumulative totals. Fixed
-- labels from the server and numbers only: no text, account, key or error.
create table public.admin_embedding_daily (
  day          date not null,
  writer       uuid not null, -- random at process startup, unrelated to accounts
  lane         text not null check (lane in ('sweep', 'recall', 'write', 'backfill')),
  provider     text not null check (provider ~ '^[a-z0-9][a-z0-9.:@-]{0,99}$'),
  model        text not null check (model ~ '^[a-z0-9][a-z0-9.:@-]{0,99}$'),
  calls        bigint not null check (calls > 0),
  input_tokens bigint not null check (input_tokens >= 0),
  failures     bigint not null check (failures >= 0),
  check (failures <= calls),
  primary key (day, writer, lane, provider, model)
);
alter table public.admin_embedding_daily enable row level security;
revoke all on public.admin_embedding_daily from public, anon, authenticated;
grant select, insert, update, delete on public.admin_embedding_daily to service_role;

-- admin_count takes the embedding totals in the same batch, so one flush
-- stays one call. Without p_embeddings it does exactly what it did; a server
-- that still sends two arguments keeps working.
drop function public.admin_count(uuid, jsonb);
create function public.admin_count(p_writer uuid, p_rows jsonb, p_embeddings jsonb default null)
returns void language sql security invoker set search_path = '' as $$
  insert into public.admin_daily as d (day, writer, operation, calls, refused, failures, elapsed_ms)
  select day, p_writer, operation, calls, refused, failures, elapsed_ms
  from jsonb_to_recordset(p_rows) as r(
    day date, operation text, calls bigint, refused bigint, failures bigint, elapsed_ms bigint
  )
  on conflict (day, writer, operation) do update set
    calls = excluded.calls, refused = excluded.refused, failures = excluded.failures,
    elapsed_ms = excluded.elapsed_ms
  where d.calls < excluded.calls;

  insert into public.admin_embedding_daily as e (day, writer, lane, provider, model, calls, input_tokens, failures)
  select day, p_writer, lane, provider, model, calls, input_tokens, failures
  from jsonb_to_recordset(coalesce(p_embeddings, '[]'::jsonb)) as r(
    day date, lane text, provider text, model text, calls bigint, input_tokens bigint, failures bigint
  )
  on conflict (day, writer, lane, provider, model) do update set
    calls = excluded.calls, input_tokens = excluded.input_tokens, failures = excluded.failures
  where e.calls < excluded.calls;

  -- Retain today and the preceding 29 UTC dates, as before.
  delete from public.admin_daily where day < (now() at time zone 'UTC')::date - 29;
  delete from public.admin_embedding_daily where day < (now() at time zone 'UTC')::date - 29;
$$;
revoke execute on function public.admin_count(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.admin_count(uuid, jsonb, jsonb) to service_role;

create or replace function public.brain_match_cues_large_rows(
  p_owner uuid,
  p_embedding extensions.vector,
  p_message_norm text,
  p_threshold double precision default 0.5,
  p_limit integer default 8,
  p_session uuid default null,
  p_message text default null,
  p_semantic_top integer default null
)
returns table (
  memory_id uuid, summary text, type text, actor text, strength real, salience real,
  created_at timestamptz, last_fired_at timestamptz,
  cue_text text, exact boolean, similarity double precision,
  best_similarity double precision, lexical double precision, activation double precision
)
language sql stable
set search_path = public, extensions
-- The word statistics make the planner's estimate high enough to switch on JIT
-- compilation, which costs more than the whole query at real account sizes
-- (about 15 ms at 1k memories).
set jit = off
as $$
  with msg as (
    select greatest(1, coalesce(array_length(string_to_array(nullif(p_message_norm, ''), ' '), 1), 0)) as words
  ), scored as (
    select c.memory_id, c.cue_text,
           (c.cue_norm <> '' and position(' ' || c.cue_norm || ' ' in ' ' || p_message_norm || ' ') > 0) as exact,
           case when c.cue_norm = '' then 0
                else array_length(string_to_array(c.cue_norm, ' '), 1) end as cue_words,
           case when c.embedding_large is null or p_embedding is null then null
                else 1 - (c.embedding_large <=> p_embedding) end as similarity
    from memory_cues c
    where c.owner_id = p_owner and c.kind = 'semantic'
  ), per_memory as (
    select s.memory_id,
           bool_or(s.exact) as any_exact,
           max(s.cue_words) filter (where s.exact) as exact_words,
           max(s.similarity) as best_similarity
    from scored s
    group by s.memory_id
  ), sem_top as materialized (
    -- The memories with the best meaning scores, among all active ones, before
    -- this chat's seen memories are left out: the rule the benchmark measured
    -- ranks every memory for each message.
    select p.memory_id
    from per_memory p join memories m on m.id = p.memory_id
    where m.owner_id = p_owner and m.status = 'active' and p.best_similarity is not null
    order by p.best_similarity desc, p.memory_id
    limit greatest(coalesce(p_semantic_top, 0), 0)
  ), cand as (
    -- Who may wake is decided here, before words are counted: any exact cue
    -- hit, or meaning at or above the floor from one of the top memories.
    select p.*
    from per_memory p join memories m on m.id = p.memory_id
    where m.owner_id = p_owner and m.status = 'active'
      and (p.any_exact or (p.best_similarity >= p_threshold
           and (p_semantic_top is null or p.memory_id in (select memory_id from sem_top))))
      -- A memory this chat has already seen is left out before the limit, so
      -- later matches still surface once the top ones have all been shown.
      and (p_session is null or not exists (
        select 1 from session_recalls sr
        where sr.session_id = p_session and sr.memory_id = p.memory_id and sr.owner_id = p_owner))
  ), active as materialized (
    select id from memories where owner_id = p_owner and status = 'active'
  ), corpus as (
    select count(*)::double precision as n from active
  ), q as materialized (
    select coalesce(public.brain_lex_terms(p_message), '{}') as terms
  ), q_df as materialized (
    -- How many of this owner's active memories carry each message term: one
    -- index scan for cues holding any of the terms, then a count per term.
    select t.term, count(distinct c.memory_id)::double precision as df
    from memory_cues c
    join active a on a.id = c.memory_id
    cross join lateral unnest(c.lex_terms) as t(term)
    where c.owner_id = p_owner and c.kind = 'semantic'
      and c.lex_terms && (select terms from q)
      and t.term = any ((select terms from q)::text[])
    group by t.term
  ), q_idf as materialized (
    select d.term, d.df, ln((k.n - d.df + 0.5) / (d.df + 0.5) + 1) as idf, d.df <= 0.1 * k.n as distinctive
    from q_df d cross join corpus k
  ), cand_terms as (
    select distinct c.memory_id, t.term
    from memory_cues c cross join lateral unnest(c.lex_terms) as t(term)
    where c.owner_id = p_owner and c.kind = 'semantic' and c.memory_id in (select memory_id from cand)
  ), lex as materialized (
    select ct.memory_id, sum(qi.idf) as s
    from cand_terms ct join q_idf qi on qi.term = ct.term and qi.distinctive
    group by ct.memory_id
  ), fam as (
    -- Identifier kinds the message names, with the identifiers it names.
    select split_part(term, ':', 1) as family, term from q_df where position(':' in term) > 0
  ), conflict as materialized (
    select x.memory_id
    from (
      select ct.memory_id, f.family, bool_or(ct.term in (select term from fam)) as named
      from cand_terms ct join (select distinct family from fam) f
        on position(':' in ct.term) > 0 and split_part(ct.term, ':', 1) = f.family
      group by ct.memory_id, f.family
    ) x
    where not x.named
    group by x.memory_id
  ), best as materialized (
    select distinct on (s.memory_id) s.memory_id, s.cue_text, s.exact, s.similarity
    from scored s
    where s.memory_id in (select memory_id from cand)
    order by s.memory_id, s.exact desc, (case when s.exact then s.cue_words end) desc nulls last, s.similarity desc nulls last
  ), ranked as (
    select c.memory_id, b.cue_text, b.exact, b.similarity, c.best_similarity, w.lexical,
           (case when c.any_exact then
                   1 - (1 - (0.25 + 0.25 * least(1.0, c.exact_words::double precision / msg.words))) * (1 - w.sem)
                 else w.sem end)
           * (case when x.memory_id is null then 1.0 else 0.8 end) as activation
    from cand c
    join best b on b.memory_id = c.memory_id
    cross join msg
    left join lex l on l.memory_id = c.memory_id
    left join conflict x on x.memory_id = c.memory_id
    cross join lateral (
      select coalesce(l.s / (l.s + 5), 0.0) as lexical,
             1 - (1 - greatest(0.0, least(1.0, coalesce(c.best_similarity, 0.0))))
               * (1 - 0.5 * coalesce(l.s / (l.s + 5), 0.0)) as sem
    ) w
  )
  select m.id, m.summary, m.type, m.actor, m.strength, m.salience, m.created_at, m.last_fired_at,
         r.cue_text, r.exact, r.similarity, r.best_similarity, r.lexical, r.activation
  from ranked r join memories m on m.id = r.memory_id
  where m.owner_id = p_owner and m.status = 'active'
  order by r.activation desc, r.memory_id
  limit greatest(1, least(p_limit, 50));
$$;

revoke execute on function public.brain_match_cues_large_rows(uuid, extensions.vector, text, double precision, integer, uuid, text, integer) from public, anon, authenticated;

-- What the server calls. It refuses (SQLSTATE SMBRI) while any of the owner's
-- active memories has a semantic cue without a larger vector, so the server
-- matches that message on the 384-number vectors instead and nothing is
-- missed: a memory made or restored while a backfill ran is seen here, in the
-- same snapshot the match reads (a STABLE function takes no new snapshot).
create or replace function public.brain_match_cues_large(
  p_owner uuid,
  p_embedding extensions.vector,
  p_message_norm text,
  p_threshold double precision default 0.5,
  p_limit integer default 8,
  p_session uuid default null,
  p_message text default null,
  p_semantic_top integer default null
)
returns table (
  memory_id uuid, summary text, type text, actor text, strength real, salience real,
  created_at timestamptz, last_fired_at timestamptz,
  cue_text text, exact boolean, similarity double precision,
  best_similarity double precision, lexical double precision, activation double precision
)
language plpgsql stable
set search_path = public, extensions
set jit = off
as $$
begin
  if exists (
    select 1 from public.memory_cues c join public.memories m on m.id = c.memory_id
     where c.owner_id = p_owner and c.kind = 'semantic' and c.embedding_large is null
       and m.owner_id = p_owner and m.status = 'active'
  ) then
    raise exception 'recall_incomplete: some active cues have no larger vector yet' using errcode = 'SMBRI';
  end if;
  return query select * from public.brain_match_cues_large_rows(
    p_owner, p_embedding, p_message_norm, p_threshold, p_limit, p_session, p_message, p_semantic_top);
end;
$$;
revoke execute on function public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer) to service_role;
