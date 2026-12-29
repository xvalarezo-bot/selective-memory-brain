-- Cues match with or without accents.
--
-- Why: exact matching kept accents, so a message with "reunion" missed a cue
-- "reunión", and "cumpleanos" missed "cumpleaños", in sweep and in recall
-- (scripts/eval/accents.ts has the numbers).
--
-- The rule, in both matchers (brain_match_cues, and brain_match_cues_large
-- through brain_match_cues_large_rows):
-- * Letters of the Latin alphabet match without their accents, both ways:
--   á = a, ü = u, ç = c. Only a-z with marks: Japanese が stays apart from か,
--   and Greek and Cyrillic stay as they are. So do ø, ł, ß and æ, which are
--   letters of their own and not a letter with a mark.
-- * ñ: an n in the message may stand for the ñ of a cue ("manana" wakes
--   "mañana"), because people type it on keyboards that have no ñ. A ñ in
--   the message is never an n, so "año" doesn't wake "ano".
-- * The spelling as typed comes first. When an active memory has the cue
--   exactly as typed, the same cue with other accents still wakes its
--   memories but gets no exact bonus: with papá and papa both saved, the one
--   not typed ranks on meaning alone, so it passes no true match because of
--   this. (Whole cues are compared: "mi papa" is another cue than "papá".)
-- * The rare words a message shares with a memory follow the same rule: a word
--   counts as typed if any active memory spells it that way, else without
--   accents.
-- * Nothing else changes: the floors, the sweep's top two, the word weights,
--   the x0.8 identifier conflict and what happens to text with no accents.
--
-- cue_norm and summary_norm are not touched, nor what fills them, so two
-- memories or cues that differ by an accent are still two (duplicate checks).
--
-- The folded form is kept in a column of its own, cue_fold, filled as a cue is
-- saved, and only for a cue that has an accent. An empty one means "not kept",
-- never "none": the matcher then works it out from cue_norm. So the cues saved
-- before this, and rows loaded with triggers off (backup/restore.sh), match
-- the same with nothing filled in, only a little slower (about 0.02 ms for
-- each cue with an accent).
--
-- That is why this is safe for the vector indexes. It adds one empty column
-- (no rewrite), a trigger and functions. No row is written, so no index is
-- rebuilt and none gets a new entry. A generated column would have rewritten
-- the table and rebuilt both HNSW indexes, and filling the old rows would have
-- added entries to them. If brain_fold ever changes, the kept forms have to be
-- cleared or filled again.
--
-- The server is unchanged and works before and after this. To undo:
-- supabase/rollback/20270127000000_accent_folding_down.sql.

-- A short wait, then an error, rather than making every sweep queue behind it.
set local lock_timeout = '5s';

alter table public.memory_cues add column cue_fold text;

-- Latin letters without their marks; ñ stays. Text is taken apart into letters
-- and marks (NFD), the marks after a-z go, and it is put together again.
create function public.brain_fold(p_text text)
returns text
language sql immutable parallel safe
set search_path = pg_catalog
as $$
  select normalize(regexp_replace(regexp_replace(normalize(p_text, NFD),
    '([A-MO-Za-mo-z])[\u0300-\u036F]+', '\1', 'g'),
    '([Nn])(?!\u0303(?![\u0300-\u036F]))[\u0300-\u036F]+', '\1', 'g'), NFC);
$$;
-- A cue's words for word weighting (lex_terms), without accents: with ñ, and
-- again with n for it.
create function public.brain_fold_terms(p_terms text[])
returns text[]
language sql immutable parallel safe
set search_path = pg_catalog
as $$
  select string_to_array(f, ' ') || case when position('ñ' in f) > 0 then string_to_array(replace(f, 'ñ', 'n'), ' ') end
  from (select public.brain_fold(array_to_string(p_terms, ' ')) as f) x;
$$;
revoke execute on function public.brain_fold(text) from public, anon, authenticated;
revoke execute on function public.brain_fold_terms(text[]) from public, anon, authenticated;
grant execute on function public.brain_fold(text) to service_role;
grant execute on function public.brain_fold_terms(text[]) to service_role;

create function public.memory_cues_keep_fold() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.cue_fold := case when new.cue_norm ~ '[\u00C0-\u024F\u1E00-\u1EFF\u0300-\u036F]' then public.brain_fold(new.cue_norm) end;
  return new;
end;
$$;
revoke execute on function public.memory_cues_keep_fold() from public, anon, authenticated;
create trigger memory_cues_keep_fold before insert or update of cue_norm, cue_fold on public.memory_cues
  for each row execute function public.memory_cues_keep_fold();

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
    select greatest(1, coalesce(array_length(string_to_array(nullif(p_message_norm, ''), ' '), 1), 0)) as words,
           ' ' || p_message_norm || ' ' as typed, ' ' || public.brain_fold(p_message_norm) || ' ' as folded
  ), base as materialized (
    select c.id, c.memory_id, c.cue_text, c.cue_norm, k.fold,
           k.fold <> '' and (position(' ' || k.fold || ' ' in msg.folded) > 0
             or (position('ñ' in k.fold) > 0 and position(' ' || replace(k.fold, 'ñ', 'n') || ' ' in msg.folded) > 0)) as exact,
           case when c.cue_norm = '' then 0
                else array_length(string_to_array(c.cue_norm, ' '), 1) end as cue_words,
           case when c.embedding is null or p_embedding is null then null
                else 1 - (c.embedding <=> p_embedding) end as similarity
    from memory_cues c cross join msg
    cross join lateral (select coalesce(c.cue_fold, case when octet_length(c.cue_norm) <> char_length(c.cue_norm) and c.cue_norm ~ '[\u00C0-\u024F\u1E00-\u1EFF\u0300-\u036F]'
                                           then public.brain_fold(c.cue_norm) else c.cue_norm end) as fold offset 0) k -- worked out once a cue
    where c.owner_id = p_owner and c.kind = 'semantic'
  ), active as materialized (
    select id from memories where owner_id = p_owner and status = 'active'
  ), corpus as (
    select count(*)::double precision as n from active
  ), hits as materialized (
    -- Cues whose words are in the message, spelled that way or not.
    select b.id, b.memory_id, replace(b.fold, 'ñ', 'n') as word,
           position(' ' || b.cue_norm || ' ' in msg.typed) > 0 as spelled
    from base b cross join msg
    where b.exact
  ), typed_words as (
    select distinct h.word from hits h join active a on a.id = h.memory_id where h.spelled
  ), earned as materialized (
    -- The exact bonus: the cue as typed, or, when nobody's cue is spelled as
    -- typed, the same word with other accents.
    select h.id, h.spelled from hits h
    where h.spelled or h.word not in (select word from typed_words)
  ), scored as (
    select b.*, e.id is not null as earned, coalesce(e.spelled, false) as spelled
    from base b left join earned e on e.id = b.id
  ), per_memory as (
    select s.memory_id,
           bool_or(s.exact) as any_exact,
           max(s.cue_words) filter (where s.earned) as exact_words,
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
  ), q as materialized (
    -- The message's terms, as typed and without accents.
    select t.term, case when t.term ~ '[\u00C0-\u024F\u1E00-\u1EFF\u0300-\u036F]' then public.brain_fold(t.term) else t.term end as plain
    from unnest(public.brain_lex_terms(p_message)) as t(term)
  ), q_all as materialized (
    select array(select term from q union select plain from q) as terms
  ), found as materialized (
    -- Reuse the same owner-scoped matches for term frequencies and recall.
    -- A term in several cues of one memory counts only once.
    select distinct c.memory_id, t.term
    from memory_cues c
    join active a on a.id = c.memory_id
    cross join lateral unnest(c.lex_terms) as t(term)
    where c.owner_id = p_owner and c.kind = 'semantic'
      and c.lex_terms && (select terms from q_all)
      and t.term in (select term from q union all select plain from q)
  ), other as materialized (
    -- What to look for instead of the terms no active memory spells as typed.
    select distinct plain from q where term not in (select term from found)
  ), term_matches as materialized (
    select memory_id, term from found
    where term in (select term from q) or term in (select plain from other)
    union
    -- And in cues with accents: read only the few that hold such a word.
    select c.memory_id, t.term
    from base b
    join active a on a.id = b.memory_id
    join memory_cues c on c.id = b.id
    cross join lateral unnest(public.brain_fold_terms(c.lex_terms)) as t(term)
    where (b.fold <> b.cue_norm or position('ñ' in b.fold) > 0)
      and exists (select 1 from unnest(string_to_array(b.fold || ' ' || replace(b.fold, 'ñ', 'n'), ' ')) as w(word)
                   where w.word in (select plain from other))
      and t.term in (select plain from other)
  ), q_df as (
    -- How many of this owner's active memories carry each message term.
    select term, count(*)::double precision as df from term_matches group by term
  ), q_idf as materialized (
    select d.term, d.df, ln((k.n - d.df + 0.5) / (d.df + 0.5) + 1) as idf, d.df <= 0.1 * k.n as distinctive
    from q_df d cross join corpus k
  ), cand_terms as (
    select c.memory_id, t.term
    from memory_cues c cross join lateral unnest(c.lex_terms) as t(term)
    where c.owner_id = p_owner and c.kind = 'semantic' and c.memory_id in (select memory_id from cand)
    union
    select c.memory_id, t.term
    from base b join memory_cues c on c.id = b.id
    cross join lateral unnest(public.brain_fold_terms(c.lex_terms)) as t(term)
    where b.memory_id in (select memory_id from cand) and (b.fold <> b.cue_norm or position('ñ' in b.fold) > 0)
  ), lex as materialized (
    select ct.memory_id, sum(qi.idf) as s
    from (select * from term_matches where memory_id in (select memory_id from cand)) ct join q_idf qi on qi.term = ct.term and qi.distinctive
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
    order by s.memory_id, s.exact desc, s.spelled desc, s.earned desc, (case when s.exact then s.cue_words end) desc nulls last, s.similarity desc nulls last
  ), ranked as (
    select c.memory_id, b.cue_text, b.exact, b.similarity, c.best_similarity, w.lexical,
           (case when c.exact_words is not null then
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

create or replace function public.brain_match_cues_large_rows(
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
    select greatest(1, coalesce(array_length(string_to_array(nullif(p_message_norm, ''), ' '), 1), 0)) as words,
           ' ' || p_message_norm || ' ' as typed, ' ' || public.brain_fold(p_message_norm) || ' ' as folded
  ), near as materialized (
    -- The account's nearest semantic cues and their exact cosine distances,
    -- as brain_match_cues_large found them through the HNSW index.
    select n.id, n.dist from unnest(p_near_ids, p_near_dist) as n(id, dist)
  ), base as materialized (
    -- Every semantic cue, for exact cues and word counts. No vector is read.
    select c.id, c.memory_id, c.cue_text, c.cue_norm, k.fold,
           k.fold <> '' and (position(' ' || k.fold || ' ' in msg.folded) > 0
             or (position('ñ' in k.fold) > 0 and position(' ' || replace(k.fold, 'ñ', 'n') || ' ' in msg.folded) > 0)) as exact,
           case when c.cue_norm = '' then 0
                else array_length(string_to_array(c.cue_norm, ' '), 1) end as cue_words,
           n.dist as near_dist
    from memory_cues c cross join msg
    cross join lateral (select coalesce(c.cue_fold, case when octet_length(c.cue_norm) <> char_length(c.cue_norm) and c.cue_norm ~ '[\u00C0-\u024F\u1E00-\u1EFF\u0300-\u036F]'
                                           then public.brain_fold(c.cue_norm) else c.cue_norm end) as fold offset 0) k -- worked out once a cue
    left join near n on n.id = c.id
    where c.owner_id = p_owner and c.kind = 'semantic'
  ), active as materialized (
    select id from memories where owner_id = p_owner and status = 'active'
  ), corpus as (
    select count(*)::double precision as n from active
  ), hits as materialized (
    -- Cues whose words are in the message, spelled that way or not.
    select b.id, b.memory_id, replace(b.fold, 'ñ', 'n') as word,
           position(' ' || b.cue_norm || ' ' in msg.typed) > 0 as spelled
    from base b cross join msg
    where b.exact
  ), typed_words as (
    select distinct h.word from hits h join active a on a.id = h.memory_id where h.spelled
  ), earned as materialized (
    -- The exact bonus: the cue as typed, or, when nobody's cue is spelled as
    -- typed, the same word with other accents.
    select h.id, h.spelled from hits h
    where h.spelled or h.word not in (select word from typed_words)
  ), q as materialized (
    -- The message's terms, as typed and without accents.
    select t.term, case when t.term ~ '[\u00C0-\u024F\u1E00-\u1EFF\u0300-\u036F]' then public.brain_fold(t.term) else t.term end as plain
    from unnest(public.brain_lex_terms(p_message)) as t(term)
  ), q_all as materialized (
    select array(select term from q union select plain from q) as terms
  ), found as materialized (
    -- Reuse the same owner-scoped matches for term frequencies and recall.
    -- A term in several cues of one memory counts only once.
    select distinct c.memory_id, t.term
    from memory_cues c
    join active a on a.id = c.memory_id
    cross join lateral unnest(c.lex_terms) as t(term)
    where c.owner_id = p_owner and c.kind = 'semantic'
      and c.lex_terms && (select terms from q_all)
      and t.term in (select term from q union all select plain from q)
  ), other as materialized (
    -- What to look for instead of the terms no active memory spells as typed.
    select distinct plain from q where term not in (select term from found)
  ), term_matches as materialized (
    select memory_id, term from found
    where term in (select term from q) or term in (select plain from other)
    union
    -- And in cues with accents: read only the few that hold such a word.
    select c.memory_id, t.term
    from base b
    join active a on a.id = b.memory_id
    join memory_cues c on c.id = b.id
    cross join lateral unnest(public.brain_fold_terms(c.lex_terms)) as t(term)
    where (b.fold <> b.cue_norm or position('ñ' in b.fold) > 0)
      and exists (select 1 from unnest(string_to_array(b.fold || ' ' || replace(b.fold, 'ñ', 'n'), ' ')) as w(word)
                   where w.word in (select plain from other))
      and t.term in (select plain from other)
  ), q_df as (
    select term, count(*)::double precision as df from term_matches group by term
  ), q_idf as materialized (
    select d.term, d.df, ln((k.n - d.df + 0.5) / (d.df + 0.5) + 1) as idf, d.df <= 0.1 * k.n as distinctive
    from q_df d cross join corpus k
  ), hit as materialized (
    -- Exact hits always need their best similarity. Deliberate recall can
    -- also promote a memory by a rare word even when no entire cue matches.
    -- Score all cues of that memory, then apply the usual floor in cand.
    select b.memory_id
    from base b join active a on a.id = b.memory_id
    where b.exact
    union
    select t.memory_id
    from term_matches t join q_idf qi on qi.term = t.term
    where p_semantic_top is null and qi.distinctive
  ), scored as (
    select b.memory_id, b.cue_text, b.exact, b.cue_words,
           e.id is not null as earned, coalesce(e.spelled, false) as spelled,
           case when b.near_dist is not null then 1 - b.near_dist
                when p_embedding is not null and b.memory_id in (select h.memory_id from hit h) then (
                  select 1 - (c2.embedding_large <=> p_embedding::extensions.halfvec(3072))
                  from memory_cues c2
                  where c2.id = b.id and c2.owner_id = p_owner and c2.embedding_large is not null)
           end as similarity
    from base b left join earned e on e.id = b.id
  ), per_memory as (
    select s.memory_id,
           bool_or(s.exact) as any_exact,
           max(s.cue_words) filter (where s.earned) as exact_words,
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
    -- Word matches alone never bypass the floor or the sweep's top set.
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
  ), cand_terms as (
    select c.memory_id, t.term
    from memory_cues c cross join lateral unnest(c.lex_terms) as t(term)
    where c.owner_id = p_owner and c.kind = 'semantic' and c.memory_id in (select memory_id from cand)
    union
    select c.memory_id, t.term
    from base b join memory_cues c on c.id = b.id
    cross join lateral unnest(public.brain_fold_terms(c.lex_terms)) as t(term)
    where b.memory_id in (select memory_id from cand) and (b.fold <> b.cue_norm or position('ñ' in b.fold) > 0)
  ), lex as materialized (
    select ct.memory_id, sum(qi.idf) as s
    from (select * from term_matches where memory_id in (select memory_id from cand)) ct join q_idf qi on qi.term = ct.term and qi.distinctive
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
    order by s.memory_id, s.exact desc, s.spelled desc, s.earned desc, (case when s.exact then s.cue_words end) desc nulls last, s.similarity desc nulls last
  ), ranked as (
    select c.memory_id, b.cue_text, b.exact, b.similarity, c.best_similarity, w.lexical,
           (case when c.exact_words is not null then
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
