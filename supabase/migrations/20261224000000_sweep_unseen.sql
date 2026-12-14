-- Fix-1: sweep in a long chat no longer runs dry.
--
-- Sweep asked the matcher for its top matches, then dropped the ones this
-- chat had already seen and kept the first few. Once the top matches had all
-- been seen, later matches never surfaced in that chat. The matcher now takes
-- the chat's session and leaves out what it has already seen before the
-- limit applies.
--
-- p_session is optional and last, so a server that does not pass it calls
-- the matcher exactly as before (migration first, then server, still works),
-- and recall, which never passes it, is unchanged. Ranking is unchanged.

drop function if exists public.brain_match_cues(uuid, extensions.vector, text, double precision, integer);

create function public.brain_match_cues(
  p_owner uuid,
  p_embedding extensions.vector(384),
  p_message_norm text,
  p_threshold double precision default 0.5,
  p_limit integer default 8,
  p_session uuid default null
)
returns table (
  memory_id uuid, summary text, type text, actor text, strength real, salience real,
  created_at timestamptz, last_fired_at timestamptz,
  cue_text text, exact boolean, similarity double precision,
  best_similarity double precision, activation double precision
)
language sql stable
set search_path = public, extensions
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
  ), best as (
    -- The cue shown as the reason: the longest exact hit, else the closest in meaning.
    select distinct on (s.memory_id) s.memory_id, s.cue_text, s.exact, s.similarity
    from scored s
    order by s.memory_id, s.exact desc, (case when s.exact then s.cue_words end) desc nulls last, s.similarity desc nulls last
  ), ranked as (
    select p.memory_id, b.cue_text, b.exact, b.similarity, p.best_similarity,
           case when p.any_exact then
                  1 - (1 - (0.5 + 0.5 * least(1.0, p.exact_words::double precision / msg.words)))
                      * (1 - greatest(0.0, least(1.0, coalesce(p.best_similarity, 0.0))))
                else p.best_similarity end as activation
    from per_memory p join best b on b.memory_id = p.memory_id cross join msg
    where (p.any_exact or p.best_similarity >= p_threshold)
      -- A memory this chat has already seen is left out before the limit, so
      -- later matches still surface once the top ones have all been shown.
      and (p_session is null or not exists (
        select 1 from session_recalls sr
        where sr.session_id = p_session and sr.memory_id = p.memory_id and sr.owner_id = p_owner))
  )
  select m.id, m.summary, m.type, m.actor, m.strength, m.salience, m.created_at, m.last_fired_at,
         r.cue_text, r.exact, r.similarity, r.best_similarity, r.activation
  from ranked r join memories m on m.id = r.memory_id
  where m.owner_id = p_owner and m.status = 'active'
  order by r.activation desc, r.memory_id
  limit greatest(1, least(p_limit, 50));
$$;

revoke execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid) from public, anon, authenticated;
grant execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid) to service_role;
