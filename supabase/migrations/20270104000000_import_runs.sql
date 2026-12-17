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
-- never save it twice at once. Its receipt and the ids it saved are recorded
-- in one step. Saving a piece again after a lost answer finds its memories
-- already here (the import skips a memory that is already here, without
-- evidence), and a piece with a receipt answers with that receipt. A piece
-- number can't be reused with different content.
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
  primary key (run_id, piece)
);
create index import_run_pieces_owner_idx on public.import_run_pieces (owner_id);

alter table public.import_runs enable row level security;
alter table public.import_run_pieces enable row level security;
create policy "owner reads import runs" on public.import_runs for select to authenticated using (owner_id = (select auth.uid()));
create policy "owner reads import run pieces" on public.import_run_pieces for select to authenticated using (owner_id = (select auth.uid()));
revoke insert, update, delete on public.import_runs, public.import_run_pieces from anon, authenticated;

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
  update public.import_run_pieces set result = p_result, committed_at = now(), claim = null, claimed_at = null
   where run_id = p_run and piece = p_piece;
  select count(*) into v_done from public.import_run_pieces where run_id = p_run and committed_at is not null;
  update public.import_runs set id_map = id_map || coalesce(p_ids, '{}'::jsonb), updated_at = now(),
    expires_at = now() + interval '7 days', status = case when v_done >= v_run.pieces_total then 'done' else status end
   where id = p_run;
  return jsonb_build_object('outcome', 'committed', 'run_done', v_done >= v_run.pieces_total);
end;
$$;

revoke execute on function public.import_piece_claim(uuid, uuid, integer, text, integer) from public, anon, authenticated;
grant execute on function public.import_piece_claim(uuid, uuid, integer, text, integer) to service_role;
revoke execute on function public.import_piece_finish(uuid, uuid, integer, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.import_piece_finish(uuid, uuid, integer, uuid, jsonb, jsonb) to service_role;
