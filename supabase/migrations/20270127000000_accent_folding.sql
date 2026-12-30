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
-- * Another spelling never skips the floor. A cue spelled as typed wakes its
--   memory whatever its meaning, as before. The same cue with other accents
--   counts as a match only if its own similarity to the message reaches the
--   floor (p_threshold), so without a vector it doesn't count at all.
-- * The spelling as typed comes first. When an active memory has a cue with the
--   word as typed, the same word with other accents is no match: its memories
--   can still wake on meaning, as before, but stay behind (mi papa / papá). And
--   ignoring accents never lifts a memory over any that has a cue spelled as
--   typed: those score as before (unless the message names another session or
--   PR than theirs, see below), the others are held below them
--   (brain_stay_behind). Five copies of papá can't push papa out.
-- * The rare words a message shares with a memory follow the same rule: a word
--   counts as typed if any active memory spells it that way, else without
--   accents. They never wake anything by themselves. An identifier too:
--   "sesion 4" conflicts with a cue "sesión 3".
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
-- the same with nothing filled in, only a little slower (about 0.01 ms for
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
-- A score held below another one, in the same order as before (with none to
-- stay behind, the score as it is). The server ranks a
-- sweep by score * (0.85 to 1, for strength) + (0 to 0.05, for salience), so
-- this far below, no strength or salience can turn the two around (src/brain.ts).
create function public.brain_stay_behind(p_score double precision, p_ahead double precision)
returns double precision
language sql immutable parallel safe
set search_path = pg_catalog
as $$
  select least(p_score, 0.85 * p_ahead - 0.06 - 0.01 * (1 - p_score));
$$;
revoke execute on function public.brain_fold(text) from public, anon, authenticated;
revoke execute on function public.brain_fold_terms(text[]) from public, anon, authenticated;
revoke execute on function public.brain_stay_behind(double precision, double precision) from public, anon, authenticated;
grant execute on function public.brain_fold(text) to service_role;
grant execute on function public.brain_fold_terms(text[]) to service_role;
grant execute on function public.brain_stay_behind(double precision, double precision) to service_role;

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
           ' ' || p_message_norm || ' ' as typed, f.t as folded, replace(f.t, 'ñ', 'n') as sound,
           string_to_array(p_message_norm, ' ') as typed_words
    from (select ' ' || public.brain_fold(p_message_norm) || ' ' as t) f
  ), base as materialized (
    select c.id, c.memory_id, c.cue_text, c.cue_norm, k.fold,
           k.fold <> '' and position(' ' || replace(k.fold, 'ñ', 'n') || ' ' in msg.sound) > 0 as alike,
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
    -- Cues whose words are in the message in some spelling. spelled: as typed.
    -- folded: without accents, and an n in the message may stand for a ñ. The
    -- rest (a cue "ano" on "año") match nothing and are here to be kept behind.
    select b.id, b.memory_id, s.spelled,
           not s.spelled and (position(' ' || b.fold || ' ' in msg.folded) > 0
             or position(' ' || replace(b.fold, 'ñ', 'n') || ' ' in msg.folded) > 0) as folded,
           string_to_array(replace(b.fold, 'ñ', 'n'), ' ') as words,
           -- The words of it that the message spells another way.
           coalesce(nullif(array(
             select replace(w.plain, 'ñ', 'n')
             from unnest(string_to_array(b.cue_norm, ' '), string_to_array(b.fold, ' ')) as w(own, plain)
             where w.own <> all (msg.typed_words)), '{}'), string_to_array(replace(b.fold, 'ñ', 'n'), ' ')) as respelled
    from base b cross join msg
    cross join lateral (select position(' ' || b.cue_norm || ' ' in msg.typed) > 0 as spelled) s
    where b.alike
  ), typed_words as materialized (
    -- The words of the cues that active memories spell as typed.
    select array(select distinct w.word from hits h join active a on a.id = h.memory_id
                 cross join lateral unnest(h.words) as w(word) where h.spelled) as words
  ), scored as (
    select b.*, h.spelled is true as spelled, (h.spelled or (h.folded and b.similarity >= p_threshold and not h.respelled && (select words from typed_words))) is true as exact
    from base b left join hits h on h.id = b.id
  ), per_memory as (
    select s.memory_id,
           bool_or(s.exact) as any_exact,
           max(s.cue_words) filter (where s.exact) as exact_words,
           max(s.cue_words) filter (where s.spelled) as typed_words,
           max(s.similarity) as best_similarity
    from scored s
    group by s.memory_id
  ), cand as (
    -- Who may wake is decided here, before words are counted.
    select p.*, p.best_similarity >= p_threshold as on_meaning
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
      and (plain = term or plain not in (select term from q))
  ), term_matches as materialized (
    select memory_id, term, term in (select term from q) as spelled from found
    where term in (select term from q) or term in (select plain from other)
    union
    -- And in cues with accents: read only the few that hold such a word.
    select c.memory_id, t.term, false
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
    -- The rare words shared as typed, and with those shared only without accents.
    select t.memory_id, sum(qi.idf) filter (where t.spelled) as s, sum(qi.idf) as s_folded
    from term_matches t join q_idf qi on qi.term = t.term and qi.distinctive
    where t.memory_id in (select memory_id from cand)
    group by t.memory_id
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
  ), scores as (
    -- Each memory's score as typed, which is all a memory with a cue spelled
    -- as typed gets, and its score with accents ignored. on_meaning: it would be
    -- here without ignoring them, so it keeps the place it has as typed.
    select c.memory_id, c.best_similarity, c.on_meaning, c.typed_words is not null as is_typed,
           w.spelled as lexical, w.folded as lexical_folded,
           (case when c.typed_words is not null then
                   1 - (1 - (0.25 + 0.25 * least(1.0, c.typed_words::double precision / msg.words))) * (1 - w.sem)
                 else w.sem end) * w.fit as score,
           (case when c.exact_words is not null then
                   1 - (1 - (0.25 + 0.25 * least(1.0, c.exact_words::double precision / msg.words))) * (1 - w.sem_folded)
                 else w.sem_folded end) * w.fit as score_folded
    from cand c
    cross join msg
    left join lex l on l.memory_id = c.memory_id
    left join conflict x on x.memory_id = c.memory_id
    cross join lateral (
      select coalesce(l.s / (l.s + 5), 0.0) as spelled, coalesce(l.s_folded / (l.s_folded + 5), 0.0) as folded,
             1 - greatest(0.0, least(1.0, coalesce(c.best_similarity, 0.0))) as far,
             case when x.memory_id is null then 1.0 else 0.8 end as fit
    ) v
    cross join lateral (
      select v.spelled, v.folded, v.fit, 1 - v.far * (1 - 0.5 * v.spelled) as sem, 1 - v.far * (1 - 0.5 * v.folded) as sem_folded
    ) w
  ), behind as (
    -- The lowest place that each memory with another spelling must stay under:
    -- that of the memories whose cue has the same word as typed.
    select h.memory_id, min(s.score) as score
    from hits h join hits t on t.spelled and t.words && h.respelled
    join scores s on s.memory_id = t.memory_id and s.is_typed
    where not h.spelled
    group by h.memory_id
  ), ranked as (
    select s.memory_id, b.cue_text, b.exact, b.similarity, s.best_similarity,
           case when s.is_typed then s.lexical else s.lexical_folded end as lexical,
           case when s.is_typed then s.score
                else public.brain_stay_behind(greatest(case when s.on_meaning then s.score end, public.brain_stay_behind(s.score_folded, a.score)), o.score) end as activation
    from scores s
    join best b on b.memory_id = s.memory_id
    cross join (select min(score) as score from scores where is_typed) a
    left join behind o on o.memory_id = s.memory_id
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
           ' ' || p_message_norm || ' ' as typed, f.t as folded, replace(f.t, 'ñ', 'n') as sound,
           string_to_array(p_message_norm, ' ') as typed_words
    from (select ' ' || public.brain_fold(p_message_norm) || ' ' as t) f
  ), near as materialized (
    -- The account's nearest semantic cues and their exact cosine distances,
    -- as brain_match_cues_large found them through the HNSW index.
    select n.id, n.dist from unnest(p_near_ids, p_near_dist) as n(id, dist)
  ), base as materialized (
    -- Every semantic cue, for exact cues and word counts. No vector is read.
    select c.id, c.memory_id, c.cue_text, c.cue_norm, k.fold,
           k.fold <> '' and position(' ' || replace(k.fold, 'ñ', 'n') || ' ' in msg.sound) > 0 as alike,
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
    -- Cues whose words are in the message in some spelling. spelled: as typed.
    -- folded: without accents, and an n in the message may stand for a ñ. The
    -- rest (a cue "ano" on "año") match nothing and are here to be kept behind.
    select b.id, b.memory_id, s.spelled,
           not s.spelled and (position(' ' || b.fold || ' ' in msg.folded) > 0
             or position(' ' || replace(b.fold, 'ñ', 'n') || ' ' in msg.folded) > 0) as folded,
           string_to_array(replace(b.fold, 'ñ', 'n'), ' ') as words,
           -- The words of it that the message spells another way.
           coalesce(nullif(array(
             select replace(w.plain, 'ñ', 'n')
             from unnest(string_to_array(b.cue_norm, ' '), string_to_array(b.fold, ' ')) as w(own, plain)
             where w.own <> all (msg.typed_words)), '{}'), string_to_array(replace(b.fold, 'ñ', 'n'), ' ')) as respelled
    from base b cross join msg
    cross join lateral (select position(' ' || b.cue_norm || ' ' in msg.typed) > 0 as spelled) s
    where b.alike
  ), typed_words as materialized (
    -- The words of the cues that active memories spell as typed.
    select array(select distinct w.word from hits h join active a on a.id = h.memory_id
                 cross join lateral unnest(h.words) as w(word) where h.spelled) as words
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
      and (plain = term or plain not in (select term from q))
  ), term_matches as materialized (
    select memory_id, term, term in (select term from q) as spelled from found
    where term in (select term from q) or term in (select plain from other)
    union
    -- And in cues with accents: read only the few that hold such a word.
    select c.memory_id, t.term, false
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
    from hits b join active a on a.id = b.memory_id
    where b.spelled or b.folded
    union
    select t.memory_id
    from term_matches t join q_idf qi on qi.term = t.term
    where p_semantic_top is null and qi.distinctive
  ), scored as (
    select b.memory_id, b.cue_text, b.cue_words, h.spelled is true as spelled, s.similarity,
           (h.spelled or (h.folded and s.similarity >= p_threshold and not h.respelled && (select words from typed_words))) is true as exact
    from base b left join hits h on h.id = b.id
    cross join lateral (
      select case when b.near_dist is not null then 1 - b.near_dist
                when p_embedding is not null and b.memory_id in (select h.memory_id from hit h) then (
                  select 1 - (c2.embedding_large <=> p_embedding::extensions.halfvec(3072))
                  from memory_cues c2
                  where c2.id = b.id and c2.owner_id = p_owner and c2.embedding_large is not null)
           end as similarity
    ) s
  ), per_memory as (
    select s.memory_id,
           bool_or(s.exact) as any_exact,
           max(s.cue_words) filter (where s.exact) as exact_words,
           max(s.cue_words) filter (where s.spelled) as typed_words,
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
    select p.*, o.n as on_meaning
    from per_memory p join memories m on m.id = p.memory_id
    cross join lateral (select p.best_similarity >= p_threshold
      and (p_semantic_top is null or p.memory_id in (select memory_id from sem_top)) as n) o
    where m.owner_id = p_owner and m.status = 'active'
      and (p.any_exact or o.n)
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
    -- The rare words shared as typed, and with those shared only without accents.
    select t.memory_id, sum(qi.idf) filter (where t.spelled) as s, sum(qi.idf) as s_folded
    from term_matches t join q_idf qi on qi.term = t.term and qi.distinctive
    where t.memory_id in (select memory_id from cand)
    group by t.memory_id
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
  ), scores as (
    -- Each memory's score as typed, which is all a memory with a cue spelled
    -- as typed gets, and its score with accents ignored. on_meaning: it would be
    -- here without ignoring them, so it keeps the place it has as typed.
    select c.memory_id, c.best_similarity, c.on_meaning, c.typed_words is not null as is_typed,
           w.spelled as lexical, w.folded as lexical_folded,
           (case when c.typed_words is not null then
                   1 - (1 - (0.25 + 0.25 * least(1.0, c.typed_words::double precision / msg.words))) * (1 - w.sem)
                 else w.sem end) * w.fit as score,
           (case when c.exact_words is not null then
                   1 - (1 - (0.25 + 0.25 * least(1.0, c.exact_words::double precision / msg.words))) * (1 - w.sem_folded)
                 else w.sem_folded end) * w.fit as score_folded
    from cand c
    cross join msg
    left join lex l on l.memory_id = c.memory_id
    left join conflict x on x.memory_id = c.memory_id
    cross join lateral (
      select coalesce(l.s / (l.s + 5), 0.0) as spelled, coalesce(l.s_folded / (l.s_folded + 5), 0.0) as folded,
             1 - greatest(0.0, least(1.0, coalesce(c.best_similarity, 0.0))) as far,
             case when x.memory_id is null then 1.0 else 0.8 end as fit
    ) v
    cross join lateral (
      select v.spelled, v.folded, v.fit, 1 - v.far * (1 - 0.5 * v.spelled) as sem, 1 - v.far * (1 - 0.5 * v.folded) as sem_folded
    ) w
  ), behind as (
    -- The lowest place that each memory with another spelling must stay under:
    -- that of the memories whose cue has the same word as typed.
    select h.memory_id, min(s.score) as score
    from hits h join hits t on t.spelled and t.words && h.respelled
    join scores s on s.memory_id = t.memory_id and s.is_typed
    where not h.spelled
    group by h.memory_id
  ), ranked as (
    select s.memory_id, b.cue_text, b.exact, b.similarity, s.best_similarity,
           case when s.is_typed then s.lexical else s.lexical_folded end as lexical,
           case when s.is_typed then s.score
                else public.brain_stay_behind(greatest(case when s.on_meaning then s.score end, public.brain_stay_behind(s.score_folded, a.score)), o.score) end as activation
    from scores s
    join best b on b.memory_id = s.memory_id
    cross join (select min(score) as score from scores where is_typed) a
    left join behind o on o.memory_id = s.memory_id
  )
  select m.id, m.summary, m.type, m.actor, m.strength, m.salience, m.created_at, m.last_fired_at,
         r.cue_text, r.exact, r.similarity, r.best_similarity, r.lexical, r.activation
  from ranked r join memories m on m.id = r.memory_id
  where m.owner_id = p_owner and m.status = 'active'
  order by r.activation desc, r.memory_id
  limit greatest(1, least(p_limit, 50));
$$;
