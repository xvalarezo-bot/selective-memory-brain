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
-- * brain_match_cues_large: the matcher of 20261231000000 on the larger
--   vectors, with one change to who may wake on meaning: only the
--   p_semantic_top memories with the best meaning scores (null: no cap). Exact
--   cues, the exact-cue half bonus, word weighting, the x0.8 identifier
--   factor and the final ranking are as they were.
-- * brain_cue_large_set: saves larger vectors for cues that have none.
-- * A trigger that empties a cue's larger vector if its text or its 384-number
--   vector changes, so the two never disagree.
-- * embedding_usage: the token counter (counts only, by day, model, purpose).
--
-- brain_match_cues itself is not touched. The running server keeps calling it;
-- only a server started with RECALL_EMBEDDER=openai-large calls the new one.
-- Migration first, then the server. To undo:
-- supabase/rollback/20270108000000_recall_large_down.sql.

alter table public.memory_cues add column embedding_large extensions.vector(3072);
-- 12 KB a vector: kept out of line uncompressed (floats don't compress), so no
-- time is spent trying.
alter table public.memory_cues alter column embedding_large set storage external;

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
-- reads differently is skipped. Returns how many were saved.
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
  update public.memory_cues c
     set embedding_large = (r->>'embedding')::extensions.vector(3072)
    from jsonb_array_elements(p_rows) r
   where c.owner_id = p_owner and c.id = (r->>'id')::uuid and c.kind = 'semantic'
     and c.cue_text = r->>'text' and c.embedding_large is null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke execute on function public.brain_cue_large_set(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.brain_cue_large_set(uuid, jsonb) to service_role;

-- The token counter: what paid embedding calls used, added up by day (UTC),
-- model and purpose. Counts only; no text, no account.
create table public.embedding_usage (
  day        date not null,
  model      text not null check (char_length(model) between 1 and 100),
  purpose    text not null check (purpose in ('query', 'backfill', 'reembed')),
  calls      bigint not null default 0 check (calls >= 0),
  errors     bigint not null default 0 check (errors >= 0),
  inputs     bigint not null default 0 check (inputs >= 0),
  tokens     bigint not null default 0 check (tokens >= 0),
  updated_at timestamptz not null default now(),
  primary key (day, model, purpose)
);
alter table public.embedding_usage enable row level security;
revoke all on table public.embedding_usage from public, anon, authenticated;

create or replace function public.embedding_usage_add(
  p_day date, p_model text, p_purpose text,
  p_calls bigint, p_errors bigint, p_inputs bigint, p_tokens bigint
) returns void
language sql
set search_path = public, pg_temp
as $$
  insert into public.embedding_usage as u (day, model, purpose, calls, errors, inputs, tokens)
  values (p_day, p_model, p_purpose, greatest(p_calls, 0), greatest(p_errors, 0), greatest(p_inputs, 0), greatest(p_tokens, 0))
  on conflict (day, model, purpose) do update
    set calls = u.calls + excluded.calls, errors = u.errors + excluded.errors,
        inputs = u.inputs + excluded.inputs, tokens = u.tokens + excluded.tokens, updated_at = now();
$$;
revoke execute on function public.embedding_usage_add(date, text, text, bigint, bigint, bigint, bigint) from public, anon, authenticated;
grant execute on function public.embedding_usage_add(date, text, text, bigint, bigint, bigint, bigint) to service_role;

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

revoke execute on function public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer) to service_role;
