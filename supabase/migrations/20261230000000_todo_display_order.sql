-- Web display preference only. Uses the existing settings row's owner-only
-- read policy and service-only writes. No task or due date is updated.
alter table public.brain_settings
  add column todo_display_order uuid[] not null default '{}'
  check (cardinality(todo_display_order) <= 200);
