-- Recall ranking: the exact-cue bonus counts half as much.
--
-- Measured on a fresh local copy of the live account (PR 47, rank-why eval,
-- ids and counts only): when a cue appears word for word in a message, the
-- exact part 0.5 + 0.5 * cover lifted wrong memories above the right one more
-- than any other part of the score. At half strength, guardrail top 1 rose
-- from 73 to 78 of 111 with no question lost at top 1 or top 5, and
-- off-topic waking stayed at 7 of 52.
--
-- The exact part is now 0.25 + 0.25 * least(1, cue words / message words),
-- combined with meaning as before: 1 - (1 - exact part) * (1 - sem). A message
-- that is exactly one cue now gives 1 - 0.5 * (1 - sem) instead of 1.
--
-- Nothing else changes:
-- * who may wake: any exact cue hit, or meaning similarity >= the threshold;
-- * word weighting and the x0.8 identifier conflict factor;
-- * the signature, so the running server keeps calling it unchanged.
-- This is a create or replace of the matcher from 20261228000000; no server
-- change is needed. Migration first, then nothing else to deploy.

create or replace function public.brain_match_cues(
  p_owner uuid,
  p_embedding extensions.vector(384),
  p_message_norm text,
  p_threshold double precision default 0.5,
  p_limit integer default 8,
  p_session uuid default null,
  p_message text default null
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
           case when c.embedding is null or p_embedding is null then null
                else 1 - (c.embedding <=> p_embedding) end as similarity
    from memory_cues c
    where c.owner_id = p_owner and c.kind = 'semantic'
  ), per_memory as (
    select s.memory_id,
           bool_or(s.exact) as any_exact,
           max(s.cue_words) filter (where s.exact) as exact_words,
           max(s.similarity) as best_similarity
    from scored s
    group by s.memory_id
  ), cand as (
    -- Who may wake is decided here, before words are counted.
    select p.*
    from per_memory p join memories m on m.id = p.memory_id
    where m.owner_id = p_owner and m.status = 'active'
      and (p.any_exact or p.best_similarity >= p_threshold)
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

revoke execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid, text) from public, anon, authenticated;
grant execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid, text) to service_role;
