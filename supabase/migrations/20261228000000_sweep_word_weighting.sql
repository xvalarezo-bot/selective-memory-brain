-- Recall: weigh the rare words a message shares with a memory.
--
-- The local embedding model sees "PR 9 third review" and "PR 31 review" as
-- nearly the same thing. People name exact things (PR numbers, phases,
-- commits, versions, dates, project terms), so recall now also counts the
-- distinctive words a message shares with a memory's cues.
--
-- * Each cue keeps its terms (lex_terms), made by brain_lex_terms(): words,
--   their parts (selective-memory -> selective, memory), a word followed by a
--   number as one identifier (pr 9, PR #9, pr9 -> pr:9), and the first seven
--   characters of anything that looks like a commit (hex:8f16096).
-- * Word statistics are per account: how rare a term is comes only from the
--   owner's own active memories, so nobody else's memories touch the ranking.
-- * Only distinctive terms count: in at most 10% of the owner's memories.
--   idf = ln((N - df + 0.5) / (df + 0.5) + 1); S = the idf of the message's
--   distinctive terms that a memory has; word score = S / (S + 5).
-- * Meaning and words combine as independent evidence:
--   1 - (1 - similarity) * (1 - 0.5 * word score). The exact-hit weighting
--   from 20261222000000 then applies on top, unchanged.
-- * Identifier conflict: when the message names an identifier of a kind (a
--   PR number, a phase, a commit) and a memory carries identifiers of that
--   kind but none of the message's, its activation is multiplied by 0.8.
-- * Words only re-rank. Which memories can wake is unchanged (an exact cue
--   hit, or meaning similarity at or above the threshold), so a message that
--   woke nothing still wakes nothing.
--
-- This replaces the matcher from 20261224000000_sweep_unseen and keeps what it
-- added: p_session leaves out what this chat has already seen before the
-- limit. There is now one matcher, taking both p_session and p_message. Both
-- are optional, so the server running before this migration (which passes
-- p_session but not p_message) keeps working: migration first, then server.

create extension if not exists btree_gin with schema extensions;

create or replace function public.brain_lex_terms(p_text text)
returns text[]
language plpgsql immutable parallel safe
set search_path = pg_catalog
as $$
declare
  s text := lower(normalize(coalesce(p_text, ''), NFKC));
  w text;
  part text;
  m text[];
  terms text[] := '{}';
  flat text[] := '{}';
  i integer;
begin
  for w in select (regexp_matches(s, '[[:alnum:]]+(?:[._/-][[:alnum:]]+)*', 'g'))[1] loop
    terms := terms || w;
    foreach part in array regexp_split_to_array(w, '[._/-]') loop
      continue when part = '';
      terms := terms || part;
      flat := flat || part;
      m := regexp_match(part, '^([a-z]+)([0-9]+)$');
      if m is not null then
        terms := terms || array[m[1], m[2], m[1] || ':' || m[2]];
      end if;
      if part ~ '^[0-9a-f]{7,40}$' and part ~ '[0-9]' and part ~ '[a-f]' then
        terms := terms || ('hex:' || left(part, 7));
      end if;
    end loop;
  end loop;
  for i in 1 .. coalesce(array_length(flat, 1), 0) - 1 loop
    if flat[i] ~ '^[[:alpha:]]+$' and flat[i + 1] ~ '^[0-9]+$' then
      terms := terms || (flat[i] || ':' || flat[i + 1]);
    end if;
  end loop;
  return array(select distinct t from unnest(terms) as t where t <> '' order by t);
end;
$$;

revoke execute on function public.brain_lex_terms(text) from public, anon, authenticated;
grant execute on function public.brain_lex_terms(text) to service_role;

alter table public.memory_cues
  add column lex_terms text[] generated always as (public.brain_lex_terms(cue_text)) stored;

create index memory_cues_owner_terms_idx on public.memory_cues
  using gin (owner_id, lex_terms) where kind = 'semantic';

drop function if exists public.brain_match_cues(uuid, extensions.vector, text, double precision, integer);
drop function if exists public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid);

create function public.brain_match_cues(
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
                   1 - (1 - (0.5 + 0.5 * least(1.0, c.exact_words::double precision / msg.words))) * (1 - w.sem)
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
