-- Recall ranking: a short cue that happens to appear in a long message no
-- longer outranks everything else.
--
-- Before, every exact phrase hit scored 1 and sorted ahead of every meaning
-- match, so when a message contained a short common phrase (a project name,
-- "pr 32") every memory carrying that cue tied at the top and filled the
-- result list, pushing out the memory the message was really about.
--
-- Now each memory gets one activation in [0, 1]:
--   * best_similarity: the highest meaning similarity of any of its cues;
--   * an exact hit counts by how much of the message its longest matching cue
--     covers: 0.5 + 0.5 * (cue words / message words), so a cue that is the
--     whole message still scores 1;
--   * with both, the two are combined as independent evidence:
--     1 - (1 - exact part) * (1 - best_similarity).
-- A memory still wakes on any exact hit (the threshold applies to meaning
-- only), and a message that is exactly one of a memory's cues still gives it
-- activation 1. Rows come back best first, and callers rank by activation.

drop function if exists public.brain_match_cues(uuid, extensions.vector, text, double precision, integer);

create function public.brain_match_cues(
  p_owner uuid,
  p_embedding extensions.vector(384),
  p_message_norm text,
  p_threshold double precision default 0.5,
  p_limit integer default 8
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
    where p.any_exact or p.best_similarity >= p_threshold
  )
  select m.id, m.summary, m.type, m.actor, m.strength, m.salience, m.created_at, m.last_fired_at,
         r.cue_text, r.exact, r.similarity, r.best_similarity, r.activation
  from ranked r join memories m on m.id = r.memory_id
  where m.owner_id = p_owner and m.status = 'active'
  order by r.activation desc, r.memory_id
  limit greatest(1, least(p_limit, 50));
$$;

revoke execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer) from public, anon, authenticated;
grant execute on function public.brain_match_cues(uuid, extensions.vector, text, double precision, integer) to service_role;
