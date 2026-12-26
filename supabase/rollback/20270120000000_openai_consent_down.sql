-- Undoes supabase/migrations/20270120000000_openai_consent.sql: every record
-- of who agreed to OpenAI goes, and larger vectors are saved for any account
-- again, as before.
--
-- Not a migration: `supabase db push` never runs this folder. First turn
-- OpenAI recall off in Admin (or RECALL_EMBEDDER=off) and keep it off for as
-- long as the server is one from before this migration: that server asks
-- nobody and would send every account's text. The server that came with the
-- migration stays on the built-in model without these tables.
--
-- After running it, mark the migration as not applied so a later
-- `supabase db push` can apply it again (everyone is then asked again):
--   npx supabase migration repair --status reverted 20270120000000
begin;
drop function if exists public.brain_cue_large_set(uuid, jsonb, text);
create or replace function public.brain_cue_large_set(p_owner uuid, p_rows jsonb)
returns integer
language plpgsql
security invoker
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
drop function if exists public.openai_consent_check(uuid, text);
drop function if exists public.openai_consent_look(uuid);
drop function if exists public.openai_consent_agree(uuid, uuid, text, text, text);
drop function if exists public.openai_consent_refuse(uuid, uuid, text, text, text, bigint);
drop function if exists public.openai_consent_carry_over(uuid, text);
drop function if exists public.openai_consent_clear(uuid, integer);
drop view if exists public.openai_consent_now;
drop table if exists public.openai_consent;
drop table if exists public.openai_consent_nos;
drop table if exists public.openai_consent_log;
commit;
