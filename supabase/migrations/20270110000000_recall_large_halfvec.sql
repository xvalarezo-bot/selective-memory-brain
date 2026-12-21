-- Fast matching in the larger recall space: half-precision vectors and an
-- HNSW index.
--
-- Why: on Dec 21 2026 a sweep in the larger space on a cold instance ran past
-- the statement timeout ("match cues: canceling statement due to statement
-- timeout", 8.9 s), and recall went back to the 384-number vectors
-- (RECALL_EMBEDDER=off). The larger matcher scored every semantic cue of the
-- account exactly, and each 3,072-number vector is 12 KB kept out of line, so
-- every sweep read every vector. pgvector can index plain vectors only up to
-- 2,000 numbers, so an index on the column as it was wasn't possible.
--
-- What this changes:
-- * memory_cues.embedding_large becomes halfvec(3072): the same 3,072 numbers
--   at half precision (6 KB a cue). The stored vectors are converted in place;
--   nothing is sent to OpenAI again. Cosine scores move by about 0.001.
-- * An HNSW index on it (halfvec_cosine_ops; pgvector indexes halfvec up to
--   4,000 numbers).
-- * brain_match_cues_large finds the account's nearest semantic cues of
--   ACTIVE memories through that index (at least 200, 8 for each memory the
--   call may return; iterative index scan, so neither another account's cues
--   nor this account's archived ones crowd out its active ones) and keeps its
--   refusal (SMBRI) while an active cue lacks a larger vector. Only those
--   cues' vectors are read, and their distances are exact. If the index comes
--   back with fewer cues than the account's active memories have (up to that
--   number), the call scores those cues exactly instead, in a plan that
--   cannot use the approximate index.
-- * brain_match_cues_large_rows scores on meaning those nearest cues, and
--   also, exactly, every cue of an active memory that an exact cue hits, even
--   when it is outside the nearest ones: an exact match keeps its meaning
--   score. Any other cue gets no meaning score, as a cue without a vector had
--   before. Exact cues, the exact-cue half bonus, word weighting, the x0.8
--   identifier factor, the top 2 + floor rule and the final ranking are
--   unchanged.
-- * brain_cue_large_set saves half-precision vectors and refuses one that
--   rounds to all zeros.
--
-- What the server calls (brain_match_cues_large, brain_cue_large_set) keeps its
-- signature and grants, so the server is unchanged. Needs
-- 20270109000000_recall_large first, and pgvector 0.8 or later (iterative index
-- scans). On Supabase, `alter extension vector update;` brings it up to date.
-- Migration first, then turn the larger space back on. To undo:
-- supabase/rollback/20270110000000_recall_large_halfvec_down.sql.

do $$
declare
  v text := (select extversion from pg_extension where extname = 'vector');
begin
  if v is null or string_to_array(split_part(v, '-', 1), '.')::int[] < array[0, 8] then
    raise exception 'pgvector 0.8 or later is needed (found %); run: alter extension vector update;', coalesce(v, 'none');
  end if;
end;
$$;

alter table public.memory_cues
  alter column embedding_large type extensions.halfvec(3072)
  using embedding_large::extensions.halfvec(3072);
-- 6 KB a vector: still kept out of line, uncompressed. Only the candidates the
-- index returns are read from it.
alter table public.memory_cues alter column embedding_large set storage external;

create index memory_cues_large_hnsw_idx on public.memory_cues
  using hnsw (embedding_large extensions.halfvec_cosine_ops)
  where kind = 'semantic';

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
  -- Checked at the precision it is kept at: a vector so small that half
  -- precision rounds it to all zeros has no direction either.
  if exists (select 1 from jsonb_array_elements(p_rows) r
              where extensions.l2_norm((r->>'embedding')::extensions.halfvec(3072)) = 0) then
    raise exception 'a vector with no length (all zeros) is refused';
  end if;
  update public.memory_cues c
     set embedding_large = (r->>'embedding')::extensions.halfvec(3072), large_claimed_at = null
    from jsonb_array_elements(p_rows) r
   where c.owner_id = p_owner and c.id = (r->>'id')::uuid and c.kind = 'semantic'
     and c.cue_text = r->>'text' and c.embedding_large is null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke execute on function public.brain_cue_large_set(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.brain_cue_large_set(uuid, jsonb) to service_role;

-- How many of the account's nearest semantic cues are scored on meaning: at
-- least 200, and 8 for each memory the call may return. Kept in one place so
-- the matcher and its wrapper agree.
create or replace function public.brain_large_candidates(p_limit integer)
returns integer language sql immutable set search_path = '' as $$
  select greatest(200, 8 * greatest(1, least(coalesce(p_limit, 8), 50)));
$$;
revoke execute on function public.brain_large_candidates(integer) from public, anon, authenticated;

-- The matcher of 20270109000000, with one change: meaning scores only for the
-- nearest cues the wrapper found through the index (p_near_ids, p_near_dist).
drop function public.brain_match_cues_large_rows(uuid, extensions.vector, text, double precision, integer, uuid, text, integer);
create function public.brain_match_cues_large_rows(
  p_owner uuid,
  p_embedding extensions.vector,
  p_message_norm text,
  p_threshold double precision default 0.5,
  p_limit integer default 8,
  p_session uuid default null,
  p_message text default null,
  p_semantic_top integer default null,
  p_near_ids uuid[] default null,
  p_near_dist double precision[] default null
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
  ), near as materialized (
    -- The account's nearest semantic cues and their exact cosine distances,
    -- as brain_match_cues_large found them through the HNSW index.
    select n.id, n.dist from unnest(p_near_ids, p_near_dist) as n(id, dist)
  ), base as materialized (
    -- Every semantic cue, for exact cues and word counts. No vector is read.
    select c.id, c.memory_id, c.cue_text,
           (c.cue_norm <> '' and position(' ' || c.cue_norm || ' ' in ' ' || p_message_norm || ' ') > 0) as exact,
           case when c.cue_norm = '' then 0
                else array_length(string_to_array(c.cue_norm, ' '), 1) end as cue_words,
           n.dist as near_dist
    from memory_cues c
    left join near n on n.id = c.id
    where c.owner_id = p_owner and c.kind = 'semantic'
  ), hit as materialized (
    -- Active memories an exact cue hits. Their meaning score must not depend
    -- on whether one of their cues made the nearest list.
    select distinct b.memory_id
    from base b join memories m on m.id = b.memory_id
    where b.exact and m.owner_id = p_owner and m.status = 'active'
  ), scored as (
    -- A meaning score for the nearest cues, and an exact one for every cue of
    -- a hit memory outside them (only those vectors are read). Any other cue
    -- is too far to wake on meaning.
    select b.memory_id, b.cue_text, b.exact, b.cue_words,
           case when b.near_dist is not null then 1 - b.near_dist
                when p_embedding is not null and b.memory_id in (select h.memory_id from hit h) then (
                  select 1 - (c2.embedding_large <=> p_embedding::extensions.halfvec(3072))
                  from memory_cues c2
                  where c2.id = b.id and c2.owner_id = p_owner and c2.embedding_large is not null)
           end as similarity
    from base b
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

revoke execute on function public.brain_match_cues_large_rows(uuid, extensions.vector, text, double precision, integer, uuid, text, integer, uuid[], double precision[]) from public, anon, authenticated;

-- The wrapper of 20270109000000: the same refusal (SMBRI), then the nearest
-- cues through the index, then the matcher.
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
declare
  v_k integer := public.brain_large_candidates(p_limit);
  v_sort text := current_setting('enable_sort');
  v_seq text := current_setting('enable_seqscan');
  v_ids uuid[];
  v_dist double precision[];
  v_active uuid[];
begin
  if exists (
    select 1 from public.memory_cues c join public.memories m on m.id = c.memory_id
     where c.owner_id = p_owner and c.kind = 'semantic' and c.embedding_large is null
       and m.owner_id = p_owner and m.status = 'active'
  ) then
    raise exception 'recall_incomplete: some active cues have no larger vector yet' using errcode = 'SMBRI';
  end if;
  if p_embedding is not null then
    -- Only active memories may take a candidate place: archived ones never
    -- wake, so counting them would push active cues out of the list. The ids
    -- are a plain filter on the index scan, so the iterative scan keeps
    -- going past archived cues as it does past other accounts' (no vector is
    -- read for this).
    select coalesce(array_agg(m.id), '{}') into v_active
      from public.memories m where m.owner_id = p_owner and m.status = 'active';
    -- The account's v_k nearest semantic cues, through the HNSW index only:
    -- the index keeps scanning past other accounts' cues (iterative scan,
    -- pgvector 0.8) and looks at least v_k cues deep. A plan that sorts every
    -- cue of the account by distance, which reads every vector (what timed
    -- out on Dec 21), is ruled out for this one query, then the settings go
    -- back to what they were. All of it is local to this transaction.
    perform set_config('hnsw.iterative_scan', 'relaxed_order', true);
    perform set_config('hnsw.ef_search', least(1000, v_k)::text, true);
    perform set_config('enable_sort', 'off', true);
    perform set_config('enable_seqscan', 'off', true);
    select array_agg(n.id), array_agg(n.dist) into v_ids, v_dist
      from (select c.id, c.embedding_large <=> p_embedding::extensions.halfvec(3072) as dist
              from public.memory_cues c
             where c.owner_id = p_owner and c.kind = 'semantic'
               and c.memory_id = any (v_active)
             order by c.embedding_large <=> p_embedding::extensions.halfvec(3072)
             limit v_k) n;
    perform set_config('enable_sort', v_sort, true);
    perform set_config('enable_seqscan', v_seq, true);
    -- An approximate index can come back short: a filtered search on a small
    -- account, or vectors its graph links poorly. When it found fewer cues
    -- than the account's active memories have, this call scores those cues
    -- exactly instead, which reads every one of their vectors: cheap for a
    -- small account, slower for a large one, never wrong. (Counting reads no
    -- vector.) The distances are computed in a materialized step before any
    -- ordering, so no plan can answer this from the approximate index.
    if coalesce(array_length(v_ids, 1), 0) < v_k and coalesce(array_length(v_ids, 1), 0) < (
      select count(*) from public.memory_cues c
       where c.owner_id = p_owner and c.kind = 'semantic' and c.embedding_large is not null
         and c.memory_id = any (v_active)) then
      with d as materialized (
        select c.id, c.embedding_large <=> p_embedding::extensions.halfvec(3072) as dist
          from public.memory_cues c
         where c.owner_id = p_owner and c.kind = 'semantic' and c.embedding_large is not null
           and c.memory_id = any (v_active)
      ), top as (
        select d.id, d.dist from d order by d.dist, d.id limit v_k
      )
      select array_agg(top.id order by top.dist, top.id), array_agg(top.dist order by top.dist, top.id)
        into v_ids, v_dist
        from top;
    end if;
  end if;
  return query select * from public.brain_match_cues_large_rows(
    p_owner, p_embedding, p_message_norm, p_threshold, p_limit, p_session, p_message, p_semantic_top,
    coalesce(v_ids, '{}'), coalesce(v_dist, '{}'));
end;
$$;
revoke execute on function public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer) to service_role;
