-- Whether an account finished or skipped the short tour, so it shows once per
-- account: not again on a reload before the introduction is finished, and not
-- in another browser. It says nothing about the introduction itself
-- (brain_settings.onboarded).
--
-- Apply it with 20270121000000, before the server that reads it. The server
-- before that one never does. To undo: roll the server back first, then
-- supabase/rollback/20270122000000_tour_done_down.sql.

alter table public.brain_settings add column tour_done boolean not null default false;
