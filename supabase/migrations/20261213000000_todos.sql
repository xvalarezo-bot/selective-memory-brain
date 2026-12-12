-- A small shared to-do list.
--
-- To-dos are not memories. They live in their own table, so nothing that
-- works on memories touches them: no cue wakes one, recall and sweep never
-- return one, sleep and decay never weaken, archive or merge one, and
-- completing one writes no memory. An open to-do stays open until its owner
-- (or an app they connected) completes it.
--
-- This migration only adds a table, so it is safe to apply before the server
-- that uses it is deployed: the running server never reads it.

create table public.todos (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null references auth.users(id) on delete cascade,
  text         text not null check (char_length(text) between 1 and 500),
  due_on       date,
  -- staged: added by an AI app while the owner has review on; it is not open
  -- until the owner approves it in the web app.
  status       text not null default 'open' check (status in ('open', 'done', 'staged')),
  added_by     text not null check (char_length(added_by) between 1 and 64),
  completed_by text check (completed_by is null or char_length(completed_by) between 1 and 64),
  created_at   timestamptz not null default now(),
  completed_at timestamptz,
  updated_at   timestamptz not null default now(),
  check ((status = 'done') = (completed_at is not null))
);
create index todos_owner_open_idx on public.todos (owner_id, status, due_on nulls last, created_at);
create index todos_owner_done_idx on public.todos (owner_id, completed_at desc) where status = 'done';

create trigger todos_updated_at before update on public.todos
  for each row execute function public.touch_updated_at();

-- Same rule as every other table: the owner may read their own rows, nobody
-- else can read anything, and only the server (service role) changes rows.
alter table public.todos enable row level security;
create policy "owner reads todos" on public.todos for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.todos from anon;
revoke insert, update, delete, truncate, references, trigger on public.todos from authenticated;
