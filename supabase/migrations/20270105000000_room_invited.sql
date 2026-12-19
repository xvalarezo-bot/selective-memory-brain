-- Batch E: the apps the chair asked to take part in a meeting, by the names
-- they post under. Null means anyone who posts takes part, as before. While
-- a room has names here, it is ready to close only once each of them has
-- posted a TURN that says "Ready: yes".
alter table public.rooms add column if not exists invited text[]
  check (invited is null or cardinality(invited) between 1 and 8);
