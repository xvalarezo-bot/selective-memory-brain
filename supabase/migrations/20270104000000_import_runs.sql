-- Restoring a large export in pieces, with the progress kept on the server.
--
-- The web app splits an export into pieces bounded by size and by work
-- (memories, cues, links) and sends them one after another. One import run
-- per account and file (its SHA-256 fingerprint) keeps how far the restore
-- got, so a page refreshed, a dropped connection or a fresh sign-in picks up
-- where it stopped. The run keeps no copy of the backup: only each piece's
-- fingerprint and receipt (counts), and the map from the file's memory ids to
-- the ids they were saved as, which links in later pieces need.
--
-- A piece is claimed before it is saved, so two retries of the same piece
-- never save it twice at once. A piece is saved in chunks of up to 50
-- memories, and each chunk's memories and its receipt (which memory each of
-- the chunk's memories became, and whether it was new) are saved in one
-- transaction by import_chunk_write. Sending a piece again after a lost answer
-- or an interruption reads the receipts of the chunks already saved and saves
-- only the rest, so the counts and the evidence are the same as one clean
-- run. A links piece saves its links, its rejected dreams and its receipt in
-- one transaction too (import_links_write), so a retry after an interruption
-- counts the same. A piece with a receipt answers with that receipt. A piece number can't
-- be reused with different content. A piece whose save failed keeps a short
-- code for why (never the file's content), so the app can say what to do.
-- Every restore write (memory chunks, links, cues and reminders) locks the
-- owner's settings row and checks paused in its own transaction, so once a
-- pause is confirmed nothing more is saved, and a write that took the row
-- first finishes before the pause does.
--
-- Runs lapse a week after their last piece and are removed with the account.

create table public.import_runs (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid not null references auth.users(id) on delete cascade,
  fingerprint       text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  pieces_total      integer not null check (pieces_total between 1 and 2000),
  memory_pieces     integer not null check (memory_pieces between 1 and pieces_total),
  memories_declared integer not null check (memories_declared >= 0),
  id_map            jsonb not null default '{}'::jsonb,
  status            text not null default 'running' check (status in ('running', 'done')),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  expires_at        timestamptz not null default now() + interval '7 days'
);
create unique index import_runs_owner_file_idx on public.import_runs (owner_id, fingerprint);
create index import_runs_expires_idx on public.import_runs (expires_at);

create table public.import_run_pieces (
  run_id       uuid not null references public.import_runs(id) on delete cascade,
  owner_id     uuid not null references auth.users(id) on delete cascade,
  piece        integer not null check (piece >= 0),
  piece_hash   text not null check (piece_hash ~ '^[0-9a-f]{64}$'),
  claim        uuid,
  claimed_at   timestamptz,
  result       jsonb,
  committed_at timestamptz,
  last_error   text check (last_error in ('cap_full', 'paused', 'conflict', 'failed')),
  last_error_at timestamptz,
  primary key (run_id, piece)
);
create index import_run_pieces_owner_idx on public.import_run_pieces (owner_id);

-- The receipt of one saved chunk of a piece: for each of its memories, in
-- order, {"id": …} for one already here (not written, no evidence) or
-- {"op": n, "repeat": bool} for the n-th entry of results, which is what
-- memory_write_batch answered for the write.
create table public.import_run_chunks (
  run_id   uuid not null,
  owner_id uuid not null references auth.users(id) on delete cascade,
  piece    integer not null,
  chunk    integer not null check (chunk >= 0),
  map      jsonb not null,
  results  jsonb not null,
  saved_at timestamptz not null default now(),
  primary key (run_id, piece, chunk),
  foreign key (run_id, piece) references public.import_run_pieces(run_id, piece) on delete cascade
);
create index import_run_chunks_owner_idx on public.import_run_chunks (owner_id);

alter table public.import_runs enable row level security;
alter table public.import_run_pieces enable row level security;
alter table public.import_run_chunks enable row level security;
create policy "owner reads import runs" on public.import_runs for select to authenticated using (owner_id = (select auth.uid()));
create policy "owner reads import run pieces" on public.import_run_pieces for select to authenticated using (owner_id = (select auth.uid()));
revoke insert, update, delete on public.import_runs, public.import_run_pieces from anon, authenticated;
revoke all on public.import_run_chunks from anon, authenticated;

-- Claim a piece before saving it. Answers (jsonb, "state"):
--   missing   no live run with that id for this owner
--   range     no such piece in the run
--   early     a links piece before every memory piece is saved
--   mismatch  this piece number was sent before with other content
--   done      already saved: "result" is its receipt
--   busy      another request is saving it right now
--   claimed   yours to save: "claim" is the token to finish with
create or replace function public.import_piece_claim(
  p_owner uuid, p_run uuid, p_piece integer, p_hash text, p_lapse_seconds integer
) returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_run public.import_runs%rowtype;
  v_piece public.import_run_pieces%rowtype;
  v_done integer;
  v_had boolean;
  v_claim uuid := gen_random_uuid();
begin
  select * into v_run from public.import_runs where owner_id = p_owner and id = p_run for update;
  if not found or v_run.expires_at < now() then return jsonb_build_object('state', 'missing'); end if;
  if p_piece < 0 or p_piece >= v_run.pieces_total then return jsonb_build_object('state', 'range'); end if;
  select * into v_piece from public.import_run_pieces where run_id = p_run and piece = p_piece for update;
  v_had := found;
  if v_had then
    if v_piece.piece_hash <> p_hash then return jsonb_build_object('state', 'mismatch'); end if;
    if v_piece.committed_at is not null then return jsonb_build_object('state', 'done', 'result', v_piece.result); end if;
  end if;
  if p_piece >= v_run.memory_pieces then
    select count(*) into v_done from public.import_run_pieces
     where run_id = p_run and piece < v_run.memory_pieces and committed_at is not null;
    if v_done < v_run.memory_pieces then return jsonb_build_object('state', 'early'); end if;
  end if;
  if v_had then
    if v_piece.claim is not null and v_piece.claimed_at > now() - make_interval(secs => p_lapse_seconds) then
      return jsonb_build_object('state', 'busy');
    end if;
    update public.import_run_pieces set claim = v_claim, claimed_at = now() where run_id = p_run and piece = p_piece;
  else
    insert into public.import_run_pieces (run_id, owner_id, piece, piece_hash, claim, claimed_at)
    values (p_run, p_owner, p_piece, p_hash, v_claim, now());
  end if;
  update public.import_runs set updated_at = now(), expires_at = now() + interval '7 days' where id = p_run;
  return jsonb_build_object('state', 'claimed', 'claim', v_claim);
end;
$$;

-- Record a saved piece: its receipt and the ids it saved, in one step.
-- Answers (jsonb): {"outcome": "committed" | "done" | "lost", "run_done": bool}.
-- done: it was already recorded (its first receipt stands). lost: the claim
-- lapsed and another request holds it now.
create or replace function public.import_piece_finish(
  p_owner uuid, p_run uuid, p_piece integer, p_claim uuid, p_result jsonb, p_ids jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_run public.import_runs%rowtype;
  v_piece public.import_run_pieces%rowtype;
  v_done integer;
begin
  select * into v_run from public.import_runs where owner_id = p_owner and id = p_run for update;
  if not found then return jsonb_build_object('outcome', 'lost', 'run_done', false); end if;
  select * into v_piece from public.import_run_pieces where run_id = p_run and piece = p_piece for update;
  if not found then return jsonb_build_object('outcome', 'lost', 'run_done', false); end if;
  if v_piece.committed_at is not null then
    return jsonb_build_object('outcome', 'done', 'run_done', v_run.status = 'done');
  end if;
  if v_piece.claim is distinct from p_claim then return jsonb_build_object('outcome', 'lost', 'run_done', false); end if;
  update public.import_run_pieces set result = p_result, committed_at = now(), claim = null, claimed_at = null,
    last_error = null, last_error_at = null
   where run_id = p_run and piece = p_piece;
  select count(*) into v_done from public.import_run_pieces where run_id = p_run and committed_at is not null;
  update public.import_runs set id_map = id_map || coalesce(p_ids, '{}'::jsonb), updated_at = now(),
    expires_at = now() + interval '7 days', status = case when v_done >= v_run.pieces_total then 'done' else status end
   where id = p_run;
  return jsonb_build_object('outcome', 'committed', 'run_done', v_done >= v_run.pieces_total);
end;
$$;

-- Whether the owner has memory paused, with their settings row locked for
-- share until the caller's transaction ends. The row is made (with the
-- defaults an account without one already has) when missing, so there is
-- always a row to lock: a pause that comes while a restore write holds the
-- lock waits for it to commit, and a pause committed first is seen here.
create or replace function public.import_paused_locked(p_owner uuid) returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_paused boolean;
begin
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused into v_paused from public.brain_settings where owner_id = p_owner for share;
  return coalesce(v_paused, false);
end;
$$;

revoke execute on function public.import_paused_locked(uuid) from public, anon, authenticated;
grant execute on function public.import_paused_locked(uuid) to service_role;

-- Add cues and reminders an import brings to memories already saved (rows
-- as memory_cues columns; owner_id is always p_owner). Like the other
-- restore writes, nothing is added while memory is paused: answers
-- {"outcome": "paused"} then, otherwise {"outcome": "saved"}.
create or replace function public.import_cues_add(p_owner uuid, p_rows jsonb) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
begin
  if public.import_paused_locked(p_owner) then return jsonb_build_object('outcome', 'paused'); end if;
  insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding, fires_after, fires_until, fired_at)
  select r.memory_id, p_owner, r.kind, coalesce(r.auto, false), r.cue_text, r.cue_norm, r.embedding, r.fires_after, r.fires_until, r.fired_at
    from jsonb_populate_recordset(null::public.memory_cues, coalesce(p_rows, '[]'::jsonb)) as r;
  return jsonb_build_object('outcome', 'saved');
end;
$$;

revoke execute on function public.import_cues_add(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.import_cues_add(uuid, jsonb) to service_role;

-- Save one chunk of a claimed piece and its receipt in one transaction, so
-- an interruption leaves both or neither. p_ops goes to memory_write_batch as
-- it is (empty when every memory of the chunk is already here). Answers what
-- memory_write_batch answers ({"outcome": "saved" | "full" | "retry", …});
-- {"outcome": "lost"} when the claim lapsed and another request holds the
-- piece; {"outcome": "stored"} when this chunk's receipt is already saved;
-- {"outcome": "paused"} with nothing saved while memory is paused.
create or replace function public.import_chunk_write(
  p_owner uuid, p_max integer, p_actor text, p_ops jsonb,
  p_run uuid, p_piece integer, p_chunk integer, p_claim uuid, p_map jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_piece public.import_run_pieces%rowtype;
  v_out jsonb;
begin
  select * into v_piece from public.import_run_pieces
   where owner_id = p_owner and run_id = p_run and piece = p_piece for update;
  if not found or v_piece.committed_at is not null or v_piece.claim is distinct from p_claim then
    return jsonb_build_object('outcome', 'lost');
  end if;
  if exists (select 1 from public.import_run_chunks where run_id = p_run and piece = p_piece and chunk = p_chunk) then
    return jsonb_build_object('outcome', 'stored');
  end if;
  -- Nothing is saved while memory is paused, and a pause waits for this.
  if public.import_paused_locked(p_owner) then return jsonb_build_object('outcome', 'paused'); end if;
  if jsonb_array_length(coalesce(p_ops, '[]'::jsonb)) > 0 then
    v_out := public.memory_write_batch(p_owner, p_max, p_actor, p_ops);
    if v_out->>'outcome' is distinct from 'saved' then return v_out; end if;
  else
    v_out := jsonb_build_object('outcome', 'saved', 'results', '[]'::jsonb);
  end if;
  insert into public.import_run_chunks (run_id, owner_id, piece, chunk, map, results)
  values (p_run, p_owner, p_piece, p_chunk, p_map, coalesce(v_out->'results', '[]'::jsonb));
  return v_out;
end;
$$;

revoke execute on function public.import_chunk_write(uuid, integer, text, jsonb, uuid, integer, integer, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.import_chunk_write(uuid, integer, text, jsonb, uuid, integer, integer, uuid, jsonb) to service_role;
-- Save a links piece and its receipt in one transaction: its links (through
-- memory_link_add, as one at a time would), its rejected dreams, and the
-- piece's receipt. An interruption leaves all or none, so a retry counts the
-- links it saves itself, not ones an earlier try left. Links and dreams whose
-- memories were deleted since are skipped. p_links: [{from, to, type, note}],
-- ids already mapped to this account's; p_dreams: [{a_id, b_id, kind, score}],
-- a_id < b_id; p_skipped: the file's links already left out on the server.
-- Answers import_piece_finish's answer with the piece's "result", or outcome
-- "paused" with nothing saved while memory is paused.
create or replace function public.import_links_write(
  p_owner uuid, p_run uuid, p_piece integer, p_claim uuid, p_links jsonb, p_dreams jsonb,
  p_skipped integer, p_max_per_memory integer, p_max_per_account integer
) returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_piece public.import_run_pieces%rowtype;
  v_link jsonb;
  v_out jsonb;
  v_links integer := 0;
  v_skipped integer := coalesce(p_skipped, 0);
  v_dreams integer := 0;
  v_result jsonb;
begin
  -- The run first, then the piece: the order import_piece_claim and
  -- import_piece_finish take them in.
  perform 1 from public.import_runs where owner_id = p_owner and id = p_run for update;
  if not found then return jsonb_build_object('outcome', 'lost', 'run_done', false); end if;
  select * into v_piece from public.import_run_pieces where run_id = p_run and piece = p_piece for update;
  if not found then return jsonb_build_object('outcome', 'lost', 'run_done', false); end if;
  if v_piece.committed_at is not null then return jsonb_build_object('outcome', 'done', 'run_done', false); end if;
  if v_piece.claim is distinct from p_claim then return jsonb_build_object('outcome', 'lost', 'run_done', false); end if;
  -- Nothing is saved while memory is paused, and a pause waits for this.
  if public.import_paused_locked(p_owner) then
    return jsonb_build_object('outcome', 'paused', 'run_done', false);
  end if;
  for v_link in select * from jsonb_array_elements(coalesce(p_links, '[]'::jsonb)) loop
    v_out := public.memory_link_add(p_owner, (v_link->>'from')::uuid, (v_link->>'to')::uuid, v_link->>'type',
      v_link->>'note', 'import', false, p_max_per_memory, p_max_per_account);
    if v_out->>'outcome' = 'created' then v_links := v_links + 1; else v_skipped := v_skipped + 1; end if;
  end loop;
  insert into public.dream_proposals (owner_id, a_id, b_id, kind, score, reason, status, created_by, decided_at)
  select p_owner, d.a_id, d.b_id, d.kind, d.score, 'rejected before an import', 'rejected', 'import', now()
    from jsonb_to_recordset(coalesce(p_dreams, '[]'::jsonb)) as d(a_id uuid, b_id uuid, kind text, score real)
   where (select count(*) from public.memories m where m.owner_id = p_owner and m.id in (d.a_id, d.b_id)) = 2
  on conflict (owner_id, a_id, b_id) do nothing;
  get diagnostics v_dreams = row_count;
  v_result := jsonb_build_object('links', v_links, 'links_skipped', v_skipped, 'dream_rejections', v_dreams);
  return public.import_piece_finish(p_owner, p_run, p_piece, p_claim, v_result, '{}'::jsonb)
    || jsonb_build_object('result', v_result);
end;
$$;

-- Start a restore run, replacing the account's run for the same file when
-- p_replace names it (a run started over or restored again). The old run goes
-- and the new one is made in one transaction, so a failure leaves the old run
-- and its receipts as they were. Starts of the same file are taken one at a
-- time: one that finds a run other than the one it expected to replace (or
-- any run, when it expected none) answers with that run, so starts made at
-- the same moment end on the same new run. Answers {"id", "created"}.
create or replace function public.import_run_start(
  p_owner uuid, p_fingerprint text, p_pieces integer, p_memory_pieces integer, p_memories integer, p_replace uuid
) returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_current uuid;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('import_run:' || p_owner::text || ':' || p_fingerprint, 0));
  select id into v_current from public.import_runs where owner_id = p_owner and fingerprint = p_fingerprint for update;
  if v_current is not null and v_current is distinct from p_replace then
    return jsonb_build_object('id', v_current, 'created', false);
  end if;
  if v_current is not null then
    delete from public.import_runs where owner_id = p_owner and id = v_current;
  end if;
  insert into public.import_runs (owner_id, fingerprint, pieces_total, memory_pieces, memories_declared)
  values (p_owner, p_fingerprint, p_pieces, p_memory_pieces, p_memories)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'created', true);
end;
$$;

revoke execute on function public.import_run_start(uuid, text, integer, integer, integer, uuid) from public, anon, authenticated;
grant execute on function public.import_run_start(uuid, text, integer, integer, integer, uuid) to service_role;

revoke execute on function public.import_links_write(uuid, uuid, integer, uuid, jsonb, jsonb, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.import_links_write(uuid, uuid, integer, uuid, jsonb, jsonb, integer, integer, integer) to service_role;
revoke execute on function public.import_piece_claim(uuid, uuid, integer, text, integer) from public, anon, authenticated;
grant execute on function public.import_piece_claim(uuid, uuid, integer, text, integer) to service_role;
revoke execute on function public.import_piece_finish(uuid, uuid, integer, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.import_piece_finish(uuid, uuid, integer, uuid, jsonb, jsonb) to service_role;
