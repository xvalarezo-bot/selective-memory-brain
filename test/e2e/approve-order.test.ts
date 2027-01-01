// Whatever apps say, and whatever the owner has done meanwhile, the order the
// rest is decided in doesn't change what is left: the order of the saves does.
//
// Instead of stories picked by hand, sequences are made up: every short one, and
// longer ones at random (from a fixed seed), with saves, decisions, restores,
// edits and deletes mixed. Each is done with the database's own functions, and
// then everything that waits is approved or rejected in every order. After every
// single decision the memories left active, their details and what still waits
// must be what the model below expects. And after every single step (in SQL, see
// `whole` and `decide`):
//   * each list is whole: it holds all that the waiting ones in it hold, and no
//     two that wait replace each other;
//   * approving archives exactly what the page counted;
//   * a decision changed nothing in a memory it didn't list, but for ids taken
//     from the list of one that waits; and no save, restore, edit or delete
//     changed what another memory says.
//
// What the owner or an app can also do, and isn't here, because no list and no
// match by summary depends on it: a memory's kind, importance and cues, links,
// Pause, deciding a selection at once (it takes none that has a list or a match).
// Accepting a share and importing a file add an active memory, like `own` and
// `unseen`; undoing a share deletes it, like `drop`.
//
// APPROVE_ORDER_TIMES=20 makes 20 times as many of the longer ones, APPROVE_ORDER_SEED=1 others.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, type Harness } from "./harness.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

/** A memory is one of a few summaries ("0", "1"…). It can be there twice: active, and as an update that waits. `gone` is the last one archived. */
type Which = "live" | "waiting" | "gone";
type Step =
  | { do: "says"; at: number; body: string | null; names: [Which, number][] }  // an app, with Review on
  | { do: "own"; at: number; body: string | null }                             // the owner types it
  | { do: "unseen"; at: number; body: string | null; names: number[] }         // an app, while Review was off: active, never approved, and in place of active ones
  | { do: "edit"; at: number; body: string | null; which: "live" | "waiting" } // the owner edits its details, or clears them
  | { do: "rename"; at: number; to: number; which: Which }                     // the owner gives it another summary, which can be another memory's
  | { do: "yes" | "no"; at: number }                                           // decided before the rest is saved
  | { do: "back" | "away" | "drop" | "forget"; at: number };                   // the owner restores the last one archived; archives or deletes the active one; deletes the archived one

// ---------------------------------------------------------------- the model
interface Row { at: number; state: "live" | "waiting" | "archived" | "deleted"; body: string | null; approved: boolean; over: Set<Row>; by?: Row }
const has = (s: string | null) => !!s && /\S/.test(s);
class Model {
  rows: Row[] = [];
  find(which: Which, at: number) { return which === "gone" ? this.rows.filter(r => r.at === at && r.state === "archived").at(-1) : this.rows.find(r => r.at === at && r.state === which); }
  add(at: number, state: "live" | "waiting", body: string | null, approved: boolean) {
    const row: Row = { at, state, body, approved, over: new Set<Row>() };
    // An update that waits is replaced by whatever replaces the memory it updates.
    if (state === "waiting") { const other = this.find("live", at); if (other) for (const r of this.rows) if (r.over.has(other)) r.over.add(row); }
    this.rows.push(row);
    return row;
  }
  /** One that replaces another replaces all that one does. */
  settle() { for (let more = true; more;) { more = false; for (const a of this.rows) for (const b of [...a.over]) for (const c of b.over) if (c !== a && !a.over.has(c)) { a.over.add(c); more = true; } } }
  leaves(row: Row, state: "live" | "archived" | "deleted", by?: Row) {
    row.state = state; row.over = new Set(); row.by = by;
    if (state === "deleted") for (const r of this.rows) if (r.by === row) r.by = undefined;
  }
  step(s: Step) {
    const live = this.find("live", s.at), waits = this.find("waiting", s.at);
    if (s.do === "rename") { if (this.may(s)) this.find(s.which, s.at)!.at = s.to; return; }
    if (!("body" in s)) {
      if (s.do === "yes" || s.do === "no") { if (waits) this.decide(waits, s.do === "yes"); }
      else if (s.do === "back") { const row = this.find("gone", s.at); if (row && !live) { this.leaves(row, "live"); if (waits) for (const r of this.rows) if (r.over.has(waits)) r.over.add(row); } }
      else if (s.do === "forget") { const row = this.find("gone", s.at); if (row) this.leaves(row, "deleted"); }
      else if (live) this.leaves(live, s.do === "away" ? "archived" : "deleted");
      return;
    }
    if (s.do === "edit") { const row = this.find(s.which, s.at); if (row) row.body = s.body; return; }
    if (s.do !== "says") {
      const over = s.do === "unseen" ? s.names.map(at => this.find("live", at)) : [];
      // An app never rewrites what the owner approved.
      if (live && !(live.approved && s.do === "unseen")) live.body = s.body ?? live.body;
      const row = live ?? this.add(s.at, "live", s.body, s.do === "own");
      for (const r of over) if (r && r !== row) this.leaves(r, "archived", row);
      return;
    }
    const named = s.names.map(([which, at]) => this.find(which, at)).filter(r => !!r);
    const row = waits ?? this.add(s.at, "waiting", s.body, false);
    row.body = s.body ?? row.body;
    // What it names, with the other one of the same summary. It has the last word over them, and over all they replace.
    for (const r of named) for (const t of [r, ...(r.state === "archived" ? [] : [this.find("live", r.at), this.find("waiting", r.at)])]) if (t && t !== row) row.over.add(t);
    for (const r of [...row.over]) for (const t of [r, ...r.over]) t.over.delete(row);
    this.settle();
  }
  /** A summary belongs to one memory. An active one and an update to it that waits come about only by saving, and restoring: never by an edit. */
  may(s: Step & { do: "rename" }) {
    if (s.at === s.to || !this.find(s.which, s.at)) return false;
    return s.which === "gone" || !this.find("live", s.to) && !this.find("waiting", s.to);
  }
  decide(row: Row, yes: boolean) {
    if (!yes) { this.leaves(row, "deleted"); return; }
    const live = this.find("live", row.at);
    // The memory and its update are one from here on: what replaces the one, but not the other, doesn't replace it.
    const kept = live?.approved ? live : row;
    if (live) { for (const r of this.rows) if (r !== row && !(r.over.has(live) && r.over.has(row))) r.over.delete(kept); }
    for (const r of [...row.over]) if (r !== live && (r.state === "live" || r.state === "waiting")) this.leaves(r, "archived", kept);
    if (live?.approved) { live.body = has(row.body) ? row.body : live.body; this.leaves(row, "deleted"); }
    else { if (live) this.leaves(live, "archived", row); this.leaves(row, "live"); row.approved = true; }
  }
  /** What must be left once these were approved and those rejected, whichever came first: worked out from the two sets alone.
   *  Per summary, the details it may have. Two in two cases, and never another memory:
   *  - an update without details keeps those of the memory it updates, if that one is still there when it is approved;
   *  - a summary made active after an app's correction of the one that waits stays, and approving that one first puts its details in. */
  left(yes: Row[], no: Row[]) {
    const by = (r: Row, but?: Row) => yes.some(y => y !== but && y.over.has(r));
    const active: Record<string, (string | null)[]> = {};
    for (const at of new Set(this.rows.map(r => r.at))) {
      const live = this.find("live", at), row = this.find("waiting", at), said = !!row && yes.includes(row);
      const into = live?.approved && row && !has(row.body) ? live.body : row?.body ?? null;
      if (said && !by(row)) active[at] = live && by(live, row) ? [into, row.body] : [into];
      else if (live && !by(live)) active[at] = said ? [live.body, into] : [live.body];
    }
    const waiting = this.rows.filter(r => r.state === "waiting" && !yes.includes(r) && !no.includes(r) && !by(r)).map(r => r.at).sort();
    return { active, waiting };
  }
}

// ---------------------------------------------------------------- the same in the database
// Every decision is undone after everything that can follow it was tried too.
const DRIVER = `
create function pg_temp.save(o uuid, status text, n int, body text, approved boolean, names uuid[]) returns void language plpgsql as $$
declare t uuid; r jsonb;
begin
  select id into t from public.memories m where m.owner_id = o and m.status = save.status and m.summary_norm = 'synthetic order ' || n;
  r := public.memory_write_batch(o, 0, 'synthetic', jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('target', t)) || jsonb_build_object(
    'op', case when t is null then 'insert' else 'merge' end, 'status', status, 'summary', 'synthetic order ' || n, 'summary_norm', 'synthetic order ' || n,
    'body', body, 'type', 'semantic', 'approved', approved, 'salience', 0.5, 'strength', 0.5, 'valence', null, 'claim_kind', null, 'staging', status = 'staged',
    'supersedes', names, 'staged_reason', case when status = 'staged' and cardinality(names) > 0 then 'SUPERSEDED' end, 'cues', '[]'::jsonb)));
  if r->>'outcome' <> 'saved' then raise exception 'save: %', r; end if;
end $$;
-- What is wrong with the lists as they stand, if anything.
create function pg_temp.whole(o uuid, path text) returns void language plpgsql as $$
declare bad text;
begin
  with w as (select id, summary_norm as s, staged_supersedes as l from public.memories where owner_id = o and status = 'staged')
  select string_agg(b, '; ') into bad from (
    select v.s || ' replaces itself' as b from w v where v.id = any (v.l)
    union all select v.s || ' and ' || n.s || ' replace each other' from w v join w n on n.id = any (v.l) and v.id = any (n.l) and v.s <= n.s
    union all select v.s || ' lacks some of what ' || n.s || ' replaces' from w v join w n on n.id = any (v.l)
      where exists (select 1 from unnest(n.l) x join public.memories m on m.id = x where x <> v.id and x <> all (v.l))) x;
  if bad is not null then raise exception 'after %: %', path, bad; end if;
end $$;
create function pg_temp.seen(o uuid, w uuid) returns jsonb language sql as $$
  -- As the server gives it: every memory it lists, as it is now, and the active one with its summary.
  select jsonb_agg(jsonb_build_object('id', x.id, 'version', x.version, 'status', x.status)) from public.memories x, public.memories m
   where m.id = w and x.owner_id = o and (x.id = m.id or x.id = any (m.staged_supersedes) or (x.status = 'active' and x.summary_norm = m.summary_norm)) $$;
create function pg_temp.yes(o uuid, w uuid, page jsonb, path text) returns text language plpgsql as $$
declare r jsonb; m public.memories; was jsonb; counted int; took int; bad text;
begin
  select * into m from public.memories where id = w;
  select jsonb_object_agg(id, to_jsonb(x)) into was from public.memories x where x.owner_id = o;
  select count(*) into counted from public.memories x where x.id = any (m.staged_supersedes) and x.status <> 'archived' and not (x.status = 'active' and x.summary_norm = m.summary_norm);
  r := public.memory_approve(o, w, page, (select summary_norm from public.memories where id = w),
    exists (select 1 from public.memories x where x.owner_id = o and x.status = 'active' and x.summary_norm = m.summary_norm and not x.owner_approved), 12);
  select count(*) filter (where x.status = 'archived' and was->x.id::text->>'status' <> 'archived' and x.summary_norm <> m.summary_norm),
         string_agg(x.summary_norm || ' (' || x.status || ')', ', ') filter (where case
           when r->>'outcome' <> 'approved' then to_jsonb(x) <> was->x.id::text
           when page @> jsonb_build_array(jsonb_build_object('id', x.id)) then false
           -- Another that waits may lose an id from its list, and gets a new version for that alone.
           else to_jsonb(x) - '{staged_supersedes,version,updated_at}'::text[] <> (was->x.id::text) - '{staged_supersedes,version,updated_at}'::text[]
             or not (was->x.id::text->'staged_supersedes' @> to_jsonb(x.staged_supersedes))
             or ((was->x.id::text->>'version')::int <> x.version) <> (was->x.id::text->'staged_supersedes' <> to_jsonb(x.staged_supersedes)) end)
    into took, bad from public.memories x where x.owner_id = o;
  if bad is not null then raise exception 'after % (%): not on the page, and changed: %', path, r->>'outcome', bad; end if;
  if r->>'outcome' = 'approved' and took <> counted then raise exception 'after %: % counted, % archived', path, counted, took; end if;
  perform pg_temp.whole(o, path);
  return r->>'outcome';
end $$;
create function pg_temp.decide(o uuid, n int, yes boolean, path text) returns void language plpgsql as $$
declare m public.memories; r text;
begin
  select * into m from public.memories w where w.owner_id = o and w.status = 'staged' and w.summary_norm = 'synthetic order ' || n;
  if not found then return; end if;
  if yes then
    r := pg_temp.yes(o, m.id, pg_temp.seen(o, m.id), path);
    if r <> 'approved' then raise exception 'approve, after %: %', path, r; end if;
  else
    delete from public.memories where owner_id = o and id = m.id and status = 'staged' and version = m.version;
    perform pg_temp.whole(o, path);
  end if;
end $$;
create function pg_temp.tree(o uuid, path text, todo int[], rejects boolean) returns text[] language plpgsql as $$
declare n int; yes boolean; sub text[]; out text[];
begin
  select array[path || '|' || coalesce(jsonb_object_agg(right(summary_norm, 1), to_jsonb(body)) filter (where status = 'active'), '{}') || '|'
    || coalesce(string_agg(right(summary_norm, 1), ',' order by summary_norm) filter (where status = 'staged'), '')] into out from public.memories where owner_id = o;
  foreach n in array todo loop foreach yes in array case when rejects then array[true, false] else array[true] end loop
    begin
      perform pg_temp.decide(o, n, yes, path || case when yes then ' +' else ' -' end || n);
      sub := pg_temp.tree(o, path || case when yes then ' +' else ' -' end || n, array_remove(todo, n), rejects);
      raise exception using errcode = 'ZZ999';
    exception when sqlstate 'ZZ999' then out := out || sub;
    end;
  end loop; end loop;
  return out;
end $$;
create function pg_temp.steps(o uuid, steps jsonb, made uuid[] default '{}') returns uuid[] language plpgsql as $$
declare s jsonb; path text := ''; k int; live uuid; w uuid; x uuid; mine uuid; was jsonb; bad text;
begin
  for s in select value from jsonb_array_elements(steps) loop
    k := (s->>'at')::int; path := path || ' ' || (s->>'do') || ' ' || k;
    live := null; w := null; x := null; mine := null;
    select id into live from public.memories m where m.owner_id = o and m.status = 'active' and m.summary_norm = 'synthetic order ' || k;
    select id into w from public.memories m where m.owner_id = o and m.status = 'staged' and m.summary_norm = 'synthetic order ' || k;
    select id into x from public.memories m where m.owner_id = o and m.status = 'archived' and m.summary_norm = 'synthetic order ' || k order by array_position(made, m.id) desc limit 1;
    select coalesce(jsonb_object_agg(id, to_jsonb(m)), '{}') into was from public.memories m where m.owner_id = o;
    case s->>'do'
    when 'says' then perform pg_temp.save(o, 'staged', k, s->>'body', false, coalesce((select array_agg(x.id order by e.ord) from jsonb_array_elements(s->'names') with ordinality e(v, ord)
      cross join lateral (select id from public.memories m where m.owner_id = o and m.summary_norm = 'synthetic order ' || (e.v->>1)
        and m.status = case e.v->>0 when 'live' then 'active' when 'waiting' then 'staged' else 'archived' end order by array_position(made, m.id) desc limit 1) x), '{}'));
    when 'own' then perform pg_temp.save(o, 'active', k, s->>'body', true, '{}');
    when 'unseen' then perform pg_temp.save(o, 'active', k, s->>'body', false, array(select m.id from public.memories m
      where m.owner_id = o and m.status = 'active' and m.summary_norm in (select 'synthetic order ' || n from jsonb_array_elements_text(s->'names') n)));
    when 'edit' then
      mine := case s->>'which' when 'live' then live else w end;
      if mine is not null then perform public.memory_edit(o, mine, null, null, jsonb_build_object('body', s->'body'), null, null); end if;
    when 'rename' then
      mine := case s->>'which' when 'live' then live when 'waiting' then w else x end;
      begin
        if mine is not null then perform public.memory_edit(o, mine, null, null, jsonb_build_object('summary', 'synthetic order ' || (s->>'to'), 'summary_norm', 'synthetic order ' || (s->>'to')), null, null); end if;
      exception when unique_violation then null;
      end;
    when 'away' then if live is not null then perform public.memory_edit(o, live, null, null, jsonb_build_object('status', 'archived', 'archive_reason', 'FORGOTTEN', 'archived_at', now()), null, null); end if;
    when 'drop' then delete from public.memories where id = live;
    when 'forget' then delete from public.memories where id = x;
    when 'back' then
      if x is not null and live is null and public.memory_restore_capped(o, x, 0, null) <> 'restored' then raise exception 'not restored'; end if;
    else perform pg_temp.decide(o, k, s->>'do' = 'yes', path);
    end case;
    made := made || array(select id from public.memories where owner_id = o and id <> all (made));
    perform pg_temp.whole(o, path);
    -- What the others say stays as it was. The lists of those that wait can change, and nothing else of them does.
    -- One in the archive no longer names a memory that was deleted.
    if s->>'do' not in ('yes', 'no') then
      select string_agg(m.summary_norm || ' (' || m.status || ')', ', ') into bad from public.memories m where m.owner_id = o and was ? m.id::text
        and m.id is distinct from (case when s->>'do' in ('edit', 'rename') then mine when s->>'do' = 'says' then w when s->>'do' in ('back', 'forget') then x else live end)
        and not (s->>'do' = 'unseen' and m.status = 'archived' and was->m.id::text->>'status' = 'active' and (s->'names') @> to_jsonb(right(m.summary_norm, 1)::int))
        and to_jsonb(m) - '{staged_supersedes,version,updated_at,superseded_by}'::text[] <> (was->m.id::text) - '{staged_supersedes,version,updated_at,superseded_by}'::text[];
      if bad is not null then raise exception 'after %: changed another: %', path, bad; end if;
      -- And a page that shows one of them stays good unless its list really changed.
      select string_agg(m.summary_norm, ', ') into bad from public.memories m where m.owner_id = o and was ? m.id::text and m.status = 'staged'
        and m.id is distinct from w and m.version <> (was->m.id::text->>'version')::int
        and to_jsonb(m.staged_supersedes) @> (was->m.id::text->'staged_supersedes') and to_jsonb(m.staged_supersedes) <@ (was->m.id::text->'staged_supersedes');
      if bad is not null then raise exception 'after %: a new version for nothing: %', path, bad; end if;
    end if;
  end loop;
  return made;
end $$;
create function pg_temp.story(o uuid, steps jsonb, most int) returns text[] language plpgsql as $$
declare out text[]; w int[];
begin begin
  perform pg_temp.steps(o, steps);
  select coalesce(array_agg(right(summary_norm, 1)::int order by summary_norm), '{}') into w from public.memories where owner_id = o and status = 'staged';
  out := pg_temp.tree(o, '', w, cardinality(w) <= most);
  raise exception using errcode = 'ZZ999';
exception when sqlstate 'ZZ999' then return out;
end; end $$;
-- Each one that waits approved from the page as it was before the last step.
create function pg_temp.stale(o uuid, steps jsonb) returns text[] language plpgsql as $$
declare out text[] := '{}'; pages jsonb; p jsonb; r text; made uuid[];
begin begin
  made := pg_temp.steps(o, steps - -1);
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'n', right(summary_norm, 1), 'seen', pg_temp.seen(o, id)) order by summary_norm), '[]') into pages from public.memories where owner_id = o and status = 'staged';
  perform pg_temp.steps(o, jsonb_build_array(steps->-1), made);
  for p in select value from jsonb_array_elements(pages) loop
    begin
      r := pg_temp.yes(o, (p->>'id')::uuid, p->'seen', 'a stale page for ' || (p->>'n'));
      out := out || (r || '|' || (pg_temp.tree(o, ' +' || (p->>'n'), '{}', false))[1]);
      raise exception using errcode = 'ZZ998';
    exception when sqlstate 'ZZ998' then null;
    end;
  end loop;
  raise exception using errcode = 'ZZ999';
exception when sqlstate 'ZZ999' then return out;
end; end $$;
`;

// The step of the migration that works out the lists of what waits already, and
// the check to run before it.
const MIGRATION = readFileSync(new URL("../../supabase/migrations/20270130000000_approve_keeps_update.sql", import.meta.url), "utf8");
const FILL = MIGRATION.match(/^do \$\$[^]*?^\$\$;/gm)!.join("\n");
const CHECK = readFileSync(new URL("../../supabase/checks/20270130000000_before.sql", import.meta.url), "utf8");
/** What main leaves after the same saves: a waiting one holds the ids its app named, and nothing that follows from them. */
const BEFORE = `
create function pg_temp.before(o uuid, steps jsonb) returns void language plpgsql as $$
declare s jsonb; i int := 0; n text; names uuid[]; state text;
begin
  for s in select value from jsonb_array_elements(steps) loop
    i := i + 1; n := 'synthetic order ' || (s->>'at'); state := case when s->>'do' = 'own' then 'active' else 'staged' end;
    names := coalesce((select array_agg(x.id order by e.ord) from jsonb_array_elements(s->'names') with ordinality e(v, ord)
      join public.memories x on x.owner_id = o and x.summary_norm = 'synthetic order ' || (e.v->>1) and x.status = case e.v->>0 when 'live' then 'active' else 'staged' end), '{}');
    update public.memories m set body = coalesce(s->>'body', m.body), updated_at = now() + i * interval '1 second',
      staged_supersedes = m.staged_supersedes || array(select x from unnest(names) x where x <> all (m.staged_supersedes)) where m.owner_id = o and m.summary_norm = n and m.status = state;
    if not found then
      insert into public.memories (owner_id, actor, type, summary, summary_norm, body, salience, strength, status, owner_approved, staged_supersedes, created_at, updated_at)
        values (o, 'synthetic', 'semantic', n, n, s->>'body', 0.5, 0.5, state, state = 'active', names, now() + i * interval '1 second', now() + i * interval '1 second');
    end if;
  end loop;
end $$;
create function pg_temp.after(o uuid, most int) returns text[] language plpgsql as $$
declare w int[];
begin
  perform pg_temp.whole(o, 'the migration');
  select coalesce(array_agg(right(summary_norm, 1)::int order by summary_norm), '{}') into w from public.memories where owner_id = o and status = 'staged';
  return pg_temp.tree(o, '', w, cardinality(w) <= most);
end $$;`;
/** Saved on main, migrated together, and then decided in every order. Nothing is kept. */
async function migrated(stories: Step[][], rejectsUpTo: number): Promise<string[][]> {
  const o = (i: number) => `00000000-0000-4000-a000-${String(i).padStart(12, "0")}`;
  const said = execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"], { encoding: "utf8", maxBuffer: 1 << 28, input: `begin; set local client_min_messages = error;\n${DRIVER}\n${BEFORE}
set local session_replication_role = replica;
delete from public.memories;
insert into auth.users (id, email) values ${stories.map((_, i) => `('${o(i)}', 'order-${i}@example.test')`).join(", ")};
do $do$ begin ${stories.map((s, i) => `perform pg_temp.before('${o(i)}', '${JSON.stringify(s)}');`).join("\n")} end $do$;
set local session_replication_role = origin;
${FILL}
${stories.map((_, i) => `select to_jsonb(pg_temp.after('${o(i)}', ${rejectsUpTo}));`).join("\n")}
rollback;` });
  const lines = said.trim().split("\n");
  assert.equal(lines.length, stories.length);
  return lines.map(l => JSON.parse(l));
}

/** Runs each story on its own account, a few at a time, and returns for each the state after every decision in every order. */
async function inDatabase(stories: Step[][], rejectsUpTo: number | "stale"): Promise<string[][]> {
  const out: string[][] = new Array(stories.length), hands = 4;
  await Promise.all(Array.from({ length: hands }, async (_, hand) => {
    const u = await signUp(), mine = stories.map((s, i) => [i, s] as const).filter(([i]) => i % hands === hand);
    const p = spawn("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"]);
    let said = "", wrong = "";
    p.stdout.setEncoding("utf8").on("data", d => said += d); p.stderr.setEncoding("utf8").on("data", d => wrong += d);
    p.stdin.end(`begin;\n${DRIVER}\n${mine.map(([, s]) => `select to_jsonb(pg_temp.${rejectsUpTo === "stale" ? `stale('${u.id}', '${JSON.stringify(s)}')` : `story('${u.id}', '${JSON.stringify(s)}', ${rejectsUpTo})`});`).join("\n")}\nrollback;\n`);
    const code = await new Promise(done => p.on("close", done));
    assert.equal(code, 0, wrong);
    const lines = said.trim().split("\n");
    assert.equal(lines.length, mine.length);
    mine.forEach(([i], k) => { out[i] = JSON.parse(lines[k]); });
  }));
  return out;
}
const tell = (s: Step) => s.do === "says" ? `${s.at}${s.body ? `:${s.body}` : ""}${s.names.length ? ` for ${s.names.map(([w, at]) => `${w} ${at}`).join(", ")}` : ""}`
  : s.do === "rename" ? `${s.which} ${s.at} becomes ${s.to}` : `${s.do} ${"which" in s ? `${s.which} ` : ""}${s.at}${s.do === "unseen" && s.names.length ? ` for ${s.names}` : ""}${"body" in s && s.body ? `:${s.body}` : ""}`;

/** Compares them all with the model, and returns what differs and how much was compared. */
async function compare(stories: Step[][], rejectsUpTo: number, run: (stories: Step[][], rejectsUpTo: number) => Promise<string[][]> = inDatabase) {
  const wrong: string[] = [];
  let orders = 0, decisions = 0;
  const got = await run(stories, rejectsUpTo);
  stories.forEach((story, i) => {
    const m = new Model();
    for (const s of story) m.step(s);
    const most = Math.max(...got[i].map(l => l.split("|")[0].length));
    for (const line of got[i]) {
      const [path, active, waiting] = line.split("|"), steps = path.trim().split(" ").filter(Boolean);
      const pick = (sign: string) => steps.filter(s => s[0] === sign).map(s => m.find("waiting", Number(s[1]))!);
      const want = m.left(pick("+"), pick("-")), is = JSON.parse(active) as Record<string, string | null>;
      const same = Object.keys(is).sort().join() === Object.keys(want.active).sort().join() && Object.entries(is).every(([at, body]) => want.active[at].includes(body)) && waiting === want.waiting.join();
      if (!same) wrong.push(`${story.map(tell).join(" / ")} =>${path || " nothing decided"}: active ${active} waiting [${waiting}], not ${JSON.stringify(want.active)} [${want.waiting}]`);
      if (steps.length) decisions++;
      if (path.length === most) orders++;
    }
  });
  return { wrong, stories: stories.length, orders, decisions };
}
const check = (t: { diagnostic: (s: string) => void }, r: Awaited<ReturnType<typeof compare>>) => {
  t.diagnostic(`${r.stories} sequences of saves, ${r.orders} whole orders, ${r.decisions} decisions compared, ${r.wrong.length} wrong`);
  assert.deepEqual(r.wrong.slice(0, 10), [], `${r.wrong.length} of ${r.decisions}`);
};

/** Every sequence of up to `length` saves over three summaries, each naming nothing or one memory there is, with and without one active from
 *  before. With `decided`, one that waits was approved or rejected before the last save. */
function every(length: number, decided = false): Step[][] {
  const out: Step[][] = [];
  const more = (story: Step[], left: number) => {
    const m = new Model();
    for (const s of story) m.step(s);
    const waits = m.rows.filter(r => r.state === "waiting"), done = story.some(s => !("body" in s));
    if (waits.length > 1 && (!decided || done && "body" in story.at(-1)!)) out.push(story);
    if (!left) return;
    if (decided && !done && left === 1) { for (const { at } of waits) for (const say of ["yes", "no"] as const) more([...story, { do: say, at }], 1); return; }
    const there = new Set(m.rows.map(r => r.at)), next = [0, 1, 2].filter(at => there.has(at) || at === there.size);
    for (const at of next) {
      const names: [Which, number][][] = [[], ...m.rows.filter(r => r.at !== at && (r.state === "live" || r.state === "waiting")).map(r => [[r.state as Which, r.at]] as [Which, number][])];
      for (const n of names) if (n.length || !m.find("waiting", at)) more([...story, { do: "says", at, body: `d${story.length}`, names: n }], left - 1);
    }
  };
  more([], length);
  more([{ do: "own", at: 0, body: "mine" }], length);
  return out;
}
const says = (at: number, body: string | null, ...names: [Which, number][]): Step => ({ do: "says", at, body, names });
test("sequences picked by hand: Codex's two, and what deliberate breakages got past the others", async t => {
  check(t, await compare([
    [says(0, "20"), says(1, "30", ["waiting", 0]), says(2, "40", ["waiting", 1]), says(0, null, ["waiting", 2])],
    [{ do: "own", at: 3, body: "10" }, says(0, "20"), says(1, "30", ["waiting", 0]), says(0, null, ["live", 3])],
    // An update without details went back on a correction. It keeps the details the owner approved, and not ones they never did.
    [{ do: "own", at: 0, body: "mine" }, says(1, "30", ["live", 0]), says(0, null, ["waiting", 1])],
    [{ do: "unseen", at: 0, body: "unseen", names: [] }, says(1, "30", ["live", 0]), says(0, null, ["waiting", 1])],
    // 2 replaces the update and, only by way of 1, the memory it updates. Once the two are one, 1 no longer replaces it and 2 still does.
    [says(0, "20"), says(2, "40", ["waiting", 0]), { do: "own", at: 0, body: "mine" }, says(1, "30", ["live", 0]), says(0, null, ["waiting", 1]), says(2, null, ["waiting", 1])],
    // Codex on c8da78f: a line of six, the fifth approved, the first restored, and the sixth saved again.
    [...[0, 1, 2, 3, 4, 5].map(at => says(at, `${at + 1}0`, ...(at ? [["waiting", at - 1] as [Which, number]] : []))), says(6, "70"), { do: "yes", at: 4 }, { do: "back", at: 0 }, says(5, null, ["waiting", 6])],
    // One correction replaces the restored memory, another the update to it that waits.
    [says(0, "20"), says(1, "30", ["waiting", 0]), says(2, "40", ["waiting", 1]), { do: "yes", at: 1 }, says(0, "20 again"), says(3, "50", ["waiting", 0]), { do: "back", at: 0 }],
    // Codex on b27a6c6: a waiting one renamed to an active one, and to another that waits. And an active one to one that waits.
    [{ do: "own", at: 3, body: "10" }, says(0, "20"), says(1, "30", ["waiting", 0]), says(2, "40", ["live", 3]), { do: "rename", at: 0, to: 3, which: "waiting" }],
    [says(0, "10"), says(1, "20"), { do: "rename", at: 1, to: 0, which: "waiting" }],
    [{ do: "own", at: 3, body: "10" }, says(0, "20"), says(1, "30", ["waiting", 0]), says(2, "40", ["live", 3]), { do: "rename", at: 3, to: 0, which: "live" }],
    // Rejected, and then the one that replaced it is worked out again.
    [{ do: "own", at: 3, body: "10" }, says(0, "20", ["live", 3]), says(1, "30", ["waiting", 0]), { do: "no", at: 0 }, says(2, "40"), says(1, null, ["waiting", 2])],
  ], 3));
});
test("every sequence of up to four saves ends as saved, in every order of approving and rejecting", async t => {
  check(t, await compare(every(4), 3));
});
test("every sequence of up to three saves, one decided and one more save, too", async t => {
  check(t, await compare(every(4, true), 3));
});

/** Longer ones: re-saves, circles, branches, targets that are active, waiting or in the archive, a name added late, details or none, decisions in
 *  between, and what else the owner does. With `line`, they begin with a line of that many, each correcting the one before. */
function atRandom(n: number, seed: number, waits: number, line = 0): Step[][] {
  let x = seed;
  const dice = (k: number) => { x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return ((x ^ (x >>> 13)) >>> 0) % k; };
  const out: Step[][] = [], all = Math.max(4, line + 1);
  while (out.length < n) {
    const m = new Model(), story: Step[] = [], length = line + 4 + dice(5);
    const put = (s: Step) => { m.step(s); story.push(s); };
    for (let at = 0; at < line; at++) put({ do: "says", at, body: dice(4) ? `d${at}` : null, names: at ? [["waiting", at - 1]] : [] });
    while (story.length < length) {
      const at = dice(all), roll = dice(33), body = dice(5) < 2 ? null : `d${story.length}`, live = m.find("live", at), waiting = m.find("waiting", at);
      if (roll < 2) { if (!live || live.approved) put({ do: "own", at, body }); }
      else if (roll < 3) put({ do: "unseen", at, body, names: [...new Set(m.rows.filter(r => r.state === "live" && r.at !== at).map(r => r.at))].filter(() => !dice(3)) });
      else if (roll < (line ? 10 : 6)) { if (waiting) put({ do: dice(3) ? "yes" : "no", at }); }
      else if (roll < 13) { if (!live && m.find("gone", at)) put({ do: "back", at }); }
      else if (roll < 14) { if (live) put({ do: dice(2) ? "away" : "drop", at }); }
      else if (roll < 15) { const which = dice(3) ? "waiting" : "live"; if (m.find(which, at)) put({ do: "edit", at, body, which }); }
      else if (roll < 16) { if (m.find("gone", at)) put({ do: "forget", at }); }
      else if (roll < 22) { const which = (["waiting", "waiting", "live", "gone"] as const)[dice(4)], to = dice(all); if (to !== at && m.find(which, at)) put({ do: "rename", at, to, which }); }
      else {
        const can = m.rows.filter(r => r.state !== "deleted" && r !== waiting), names: [Which, number][] = [];
        for (let k = can.length ? [0, 1, 1, 1, 2, 3][dice(6)] : 0; k > 0; k--) {
          const r = can[dice(can.length)], name: [Which, number] = [r.state === "archived" ? "gone" : r.state as Which, r.at];
          if (!names.some(o => o.join() === name.join())) names.push(name);
        }
        put({ do: "says", at, body, names });
      }
    }
    const w = m.rows.filter(r => r.state === "waiting").length;
    if (w >= 2 && w <= waits && m.rows.some(r => r.state === "waiting" && r.over.size)) out.push(story);
  }
  return out;
}
const times = Number(process.env.APPROVE_ORDER_TIMES ?? 1), seed = Number(process.env.APPROVE_ORDER_SEED ?? 20270130);
test("longer sequences at random, with everything mixed, end as saved in every order", async t => {
  check(t, await compare(atRandom(1500 * times, seed, 4), 3));
});

test("lines of six and more, with some decided, restored, edited, deleted and saved again, end as saved in every order", async t => {
  check(t, await compare(atRandom(500 * times, seed + 1, 4, 6), 3));
});

test("a page from before the last step decides only what it showed", async t => {
  const stories = [...every(4), ...atRandom(1200 * times, seed + 2, 4), ...atRandom(600 * times, seed + 3, 9, 6)].filter(s => s.length > 1);
  const got = await inDatabase(stories, "stale"), wrong: string[] = [];
  let through = 0, refused = 0;
  stories.forEach((story, i) => {
    const count = (m: Model) => m.rows.filter(r => r.state === "waiting").sort((a, b) => a.at - b.at);
    /** What the page has on screen for one that waits: it, all it replaces and the active one with its summary. */
    const page = (m: Model, r: Row) => JSON.stringify([r, ...m.rows.filter(o => o !== r && o.state !== "deleted" && (r.over.has(o) || (o.state === "live" && o.at === r.at)))]
      .map(o => [m.rows.indexOf(o), o.at, o.state, o.body, o.approved, o.by && m.rows.indexOf(o.by), [...o.over].filter(x => x.state !== "deleted").map(x => m.rows.indexOf(x)).sort()]));
    const was = new Model(), now = new Model();
    for (const s of story.slice(0, -1)) was.step(s);
    for (const s of story) now.step(s);
    count(was).forEach((r, k) => {
      const mine = now.rows[was.rows.indexOf(r)], [outcome, , active, waiting] = got[i][k].split("|");
      const want = mine.state !== "waiting" ? "gone" : page(was, r) === page(now, mine) ? "approved" : "changed";
      const left = now.left(want === "approved" ? [mine] : [], []), is = JSON.parse(active) as Record<string, string | null>;
      const same = Object.keys(is).sort().join() === Object.keys(left.active).sort().join() && Object.entries(is).every(([at, body]) => left.active[at].includes(body)) && waiting === left.waiting.join();
      if (outcome !== want || !same) wrong.push(`${story.map(tell).join(" / ")} => a stale page for ${r.at}: ${outcome}, active ${active} waiting [${waiting}], not ${want}, ${JSON.stringify(left.active)} [${left.waiting}]`);
      if (outcome === "approved") through++; else refused++;
    });
  });
  t.diagnostic(`${stories.length} sequences, ${through} decisions gone through, ${refused} refused, ${wrong.length} wrong`);
  assert.deepEqual(wrong.slice(0, 10), [], `${wrong.length}`);
});

const LETTERS = "zyxwvut";
test("and the same through an app and the Review page", async t => {
  const stories = [...atRandom(45 * times, 5, 4), ...atRandom(25 * times, 6, 4, 6)], wrong: string[] = [];
  let decisions = 0;
  const run = async (story: Step[], i: number) => {
    const u = await signUp(), m = new Model(), ids = new Map<Row, string>(), name = (at: number) => `Synthetic order ${LETTERS[at]}`;
    const app = await mcp(h, (await personalToken(h, u, "write", "Synthetic")).token);
    const review = async (on: boolean) => assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { review_writes: on } })).status, 200);
    /** Pressed on the page as it is now. One that no longer waits isn't on it. */
    const decide = async (row: Row, yes: boolean) => {
      const id = ids.get(row)!, [list, more] = await Promise.all([web(h, u, "/memories?status=staged&limit=200"), web(h, u, "/memories/review-duplicates")]);
      const shown = (list.body.memories as any[]).find(w => w.id === id), me = { id, version: shown?.version, status: "staged" };
      if (!shown) return;
      const r = yes ? await web(h, u, `/memories/${id}/approve`, { body: { replace: more.body.duplicates.some((d: any) => d.staged_id === id), seen: [me, ...(more.body.touches[id] ?? [])] } })
        : await web(h, u, `/memories/${id}/reject`, { body: { seen: me } });
      assert.ok(r.status < 300, `${story.map(tell).join(" / ")}: ${r.status} ${JSON.stringify(r.body)}`);
    };
    const differs = async (path: string, yes: Row[], no: Row[]) => {
      const { data } = await admin().from("memories").select("summary, body, status").eq("owner_id", u.id).in("status", ["active", "staged"]).order("summary");
      const at = (r: any) => LETTERS.indexOf(r.summary.at(-1)), rows = data ?? [], want = m.left(yes, no);
      const active = Object.fromEntries(rows.filter(r => r.status === "active").map(r => [at(r), r.body])), waiting = rows.filter(r => r.status === "staged").map(at).sort();
      if (Object.keys(active).sort().join() !== Object.keys(want.active).sort().join() || Object.entries(active).some(([k, body]) => !want.active[k].includes(body)) || waiting.join() !== want.waiting.join())
        wrong.push(`${story.map(tell).join(" / ")} =>${path}: ${JSON.stringify(active)} [${waiting}], not ${JSON.stringify(want.active)} [${want.waiting}]`);
    };
    await review(true);
    for (const s of story) {
      const live = ids.get(m.find("live", s.at)!), gone = ids.get(m.find("gone", s.at)!);
      const patch = async (id: string, body: object, status = 200) => { const r = await web(h, u, `/memories/${id}`, { method: "PATCH", body }); assert.equal(r.status, status, `${story.map(tell).join(" / ")}: ${JSON.stringify(r.body)}`); };
      if (s.do === "rename") await patch(ids.get(m.find(s.which, s.at)!)!, { summary: name(s.to) }, m.may(s) ? 200 : 409);
      else if (!("body" in s)) {
        if (s.do === "forget") assert.equal((await web(h, u, `/memories/${gone}`, { method: "DELETE" })).status, 204);
        else if (s.do === "back") await patch(gone!, { status: "active" });
        else if (s.do === "away") await patch(live!, { status: "archived" });
        else if (s.do === "drop") assert.equal((await web(h, u, `/memories/${live}`, { method: "DELETE" })).status, 204);
        else await decide(m.find("waiting", s.at)!, s.do === "yes");
      }
      else if (s.do === "edit") await patch(ids.get(m.find(s.which, s.at)!)!, { body: s.body });
      else if (s.do === "own") {
        const r = await web(h, u, "/memories", { body: { summary: name(s.at), body: s.body ?? undefined, cues: [`cue ${s.at}`], seen: m.find("live", s.at) ? await seen(u.id, name(s.at)) : undefined } });
        assert.ok(r.status < 300, JSON.stringify(r.body));
      }
      else {
        if (s.do === "unseen") await review(false);
        const supersedes = s.do === "says" ? s.names.map(([which, at]) => m.find(which, at)).filter(r => !!r).map(r => ids.get(r)!) : s.names.map(at => ids.get(m.find("live", at)!)!);
        const r = await app.call("brain_write", { memories: [{ summary: name(s.at), body: s.body ?? undefined, cues: [`cue ${s.at}`], supersedes }] });
        assert.equal(idsIn(r.text).length > 0, true, r.text);
        if (s.do === "unseen") await review(true);
      }
      m.step(s);
      const { data } = await admin().from("memories").select("id, summary, status").eq("owner_id", u.id).in("status", ["active", "staged"]);
      for (const row of m.rows) if (row.state === "live" || row.state === "waiting") ids.set(row, data!.find(d => d.summary === name(row.at) && d.status === (row.state === "live" ? "active" : "staged"))!.id);
    }
    // One order of deciding for each, a different one every time.
    const waits = m.rows.filter(r => r.state === "waiting"), order = waits.map((r, k) => [Math.sin((i + 1) * (k + 2) * 7.3), r] as const).sort((a, b) => a[0] - b[0]).map(([, r]) => r), yes: Row[] = [], no: Row[] = [];
    let path = "";
    for (const [k, row] of order.entries()) {
      const ok = (i + k) % 4 !== 0;
      (ok ? yes : no).push(row); path += ` ${ok ? "+" : "-"}${row.at}`;
      await decide(row, ok); decisions++;
      await differs(path, yes, no);
    }
    await app.close();
  };
  for (let i = 0; i < stories.length; i += 10) await Promise.all(stories.slice(i, i + 10).map((s, k) => run(s, i + k)));
  t.diagnostic(`${stories.length} sequences, ${decisions} decisions compared, ${wrong.length} wrong`);
  assert.deepEqual(wrong, []);
});
/** The owner saves over an active memory only as they saw it. */
const seen = async (owner: string, summary: string) => (await admin().from("memories").select("id, version, status").eq("owner_id", owner).eq("status", "active").eq("summary", summary)).data;

// ---------------------------------------------------------------- what waited before the migration
interface Old { i: number; summary: number; status: "staged" | "active" | "archived"; names: number[]; at: number }
const oldId = (i: number) => `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`;
/** These planted as main wrote them, what the check says, and then the migration's step, or what it refuses with. Nothing is kept. */
function plant(rows: Old[], then = "") {
  const said = execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-F", ",", "-v", "ON_ERROR_STOP=1"], { encoding: "utf8", maxBuffer: 1 << 28, input: `begin; set local client_min_messages = error; set local session_replication_role = replica;
    delete from public.memories;
    insert into auth.users (id, email) values ('${oldId(0)}', 'waits@example.test');
    insert into public.memories (id, owner_id, actor, type, summary, summary_norm, salience, strength, status, owner_approved, created_at, updated_at, staged_supersedes) values
    ${rows.map(r => `('${oldId(r.i)}', '${oldId(0)}', 'x', 'semantic', 'Synthetic ${r.summary}', 'synthetic ${r.summary}', .5, .5, '${r.status}', ${r.status === "active"}, now(), now() + ${r.at} * interval '1 minute', '{${r.names.map(oldId).join(",")}}')`).join(",\n")};
    set local session_replication_role = origin;
    create function pg_temp.fill() returns text language plpgsql as $fill$ declare m text; d text; begin execute $run$${FILL}$run$; return ''; exception when raise_exception then
      get stacked diagnostics m = message_text, d = pg_exception_detail; return m || ' | ' || d; end $fill$;
    create temporary table was as select * from public.memories;
    ${CHECK}
    select count(*) from (select * from public.memories except select * from was) x;
    select pg_temp.fill();
    select count(*) from (select * from public.memories except select * from was) x;
    select json_object_agg(right(id::text, 12)::int, array(select right(x::text, 12)::int from unnest(staged_supersedes) x)) from public.memories;
    ${then} rollback;` }).replace(/\n$/, "").split("\n");
  const [over, largest] = said[0].split(",").map(Number);
  return { over, largest, read: Number(said[1]), refused: said[2], changed: Number(said[3]), lists: JSON.parse(said[4]) as Record<string, number[]>, rest: said.slice(5) };
}
/** All each waiting one replaces, by the rule, before two that replace each other are told apart. */
function reached(rows: Old[]) {
  const by = new Map(rows.map(r => [r.i, r]));
  const direct = (r: Old) => (r.status === "staged" ? r.names.filter(x => by.has(x)) : []).concat(r.status === "archived" ? [] : rows.filter(t => t !== r && t.summary === r.summary && t.status !== "archived").map(t => t.i));
  return new Map(rows.filter(r => r.status === "staged" && r.names.length).map(r => {
    const all = new Set<number>(), next = r.names.filter(x => by.has(x));
    for (let o = next.pop(); o !== undefined; o = next.pop()) if (!all.has(o)) { all.add(o); next.push(...direct(by.get(o)!)); }
    all.delete(r.i);
    return [r.i, all];
  }));
}

test("what waited before the migration ends as if it had been saved after it, in every order", async t => {
  // Main keeps the names of one that was saved twice together, and when it was saved last. So what named something first, and was
  // saved again with other names or none, can't be told apart from one that named them all at the end: those come next.
  const known = (s: Step[]) => s.every((x, i) => !("names" in x) || !x.names.length || !s.slice(i + 1).some(y => y.do === "says" && y.at === x.at));
  const stories = every(4), unknown = stories.filter(s => !known(s));
  check(t, await compare(stories.filter(known), 3, migrated));
  // The same is left in every order all the same (and `whole` has looked at the lists after each decision).
  const got = await migrated(unknown, 0);
  got.forEach((lines, i) => {
    const most = Math.max(...lines.map(l => l.split("|")[0].length)), ends = new Set(lines.filter(l => l.split("|")[0].length === most).map(l => Object.keys(JSON.parse(l.split("|")[1])).sort().join()));
    assert.equal(ends.size, 1, `${unknown[i].map(tell).join(" / ")}: ${[...ends].join(" or ")}`);
  });
  t.diagnostic(`${unknown.length} sequences where main doesn't keep which names came first: one end each`);
});

test("the migration gives what waits already its whole list, and the check before it says the same", () => {
  let x = 7;
  const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647, sorted = (l: Iterable<number>) => [...l].sort((a, b) => a - b);
  let plain = 0, circles = 0;
  for (let n = 0; n < 24; n++) {
    const summaries = [25, 40, 50, 50][n % 4], taken = new Set<number>(), rows: Old[] = [];
    for (let i = 1; i <= 50; i++) {
      const summary = i % summaries; let status: Old["status"] = rnd() < 0.6 ? "staged" : rnd() < 0.5 ? "active" : "archived";
      if (status === "active" && taken.has(summary)) status = "staged";
      if (status === "active") taken.add(summary);
      // Mostly earlier ones, now and then a later one, itself or one that is gone (51 to 53).
      const names = status === "staged" ? [...new Set(Array.from({ length: Math.floor(rnd() * 4) }, () => rnd() < [0, 0.02, 0.15][n % 3] ? 1 + Math.floor(rnd() * 53) : Math.max(1, i - 1 - Math.floor(rnd() * 8))))] : [];
      rows.push({ i, summary, status, names, at: rnd() < 0.2 ? Math.floor(rnd() * 50) + 0.5 + i / 1000 : i });
    }
    const got = plant(rows), want = reached(rows);
    assert.deepEqual([got.refused, got.read, got.over, got.largest], ["", 0, 0, Math.max(0, ...[...want.values()].map(l => l.size))], String(n));
    const turns = new Set([...want].filter(([i, l]) => [...l].some(o => want.get(o)?.has(i))).map(([i]) => i));
    for (const [i, all] of want) {
      const is = got.lists[i], what = `${n}: ${JSON.stringify(rows[i - 1])}`;
      if (!turns.has(i) && ![...all].some(o => turns.has(o))) { assert.deepEqual(sorted(is), sorted(all), what); plain++; continue; }
      // Some of these replace each other. One of them has the last word, and every list is still whole.
      circles++;
      assert.ok(is.every(o => all.has(o)), what);
      for (const o of is) { assert.ok(!got.lists[o].includes(i), what); for (const x of got.lists[o]) assert.ok(x === i || is.includes(x), what); }
    }
  }
  assert.ok(plain > 400 && circles > 50, `${plain} plain, ${circles} with circles`);
});

test("where a waiting memory would need more than 200, the migration changes nothing and says what to do; the check says so first", () => {
  const waits = (i: number, names: number[], at = i): Old => ({ i, summary: i, status: "staged", names, at }), live = (i: number): Old => ({ i, summary: i, status: "active", names: [], at: i });
  const upTo = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k);
  const shapes: Record<string, (n: number) => Old[]> = {
    "a straight line": n => upTo(1, n + 1).map(i => waits(i, i > 1 ? [i - 1] : [])),
    "a line whose names were saved after it": n => upTo(1, n + 1).map(i => waits(i, i > 1 ? [i - 1] : [], -i)),
    // Each replaces all the others, until the last one has the last word.
    "a ring": n => upTo(1, n + 1).map(i => waits(i, [i > 1 ? i - 1 : n + 1])),
    // One over ten that replace twenty active ones each, or what is left of them: Codex's case, at n = 210.
    "a branching one": n => [...upTo(1, n - 10).map(live), ...upTo(0, 10).map(k => waits(1001 + k, upTo(1, n - 10).filter(i => i % 10 === k))), waits(1011, upTo(1001, 10))],
    // The same over ten, but half of what those replace only by way of the summary: an active one, and the update to it that waits.
    "updates": n => { const pairs = Math.floor((n - 10) / 2), alone = n % 2 ? [500] : [];
      return [...upTo(1, pairs).flatMap(i => [live(i), { ...waits(1000 + i, []), summary: i }]), ...alone.map(live),
        ...upTo(0, 10).map(k => waits(2001 + k, upTo(1, pairs).concat(alone).filter(i => i % 10 === k))), waits(2011, upTo(2001, 10))]; },
  };
  for (const [shape, rows] of Object.entries(shapes)) for (const n of shape === "a ring" ? [200, 201] : [199, 200, 201, 210]) {
    const all = rows(n), by = reached(all), sizes = [...by.values()].map(l => l.size), over = sizes.filter(s => s > 200).length, got = plant(all), what = `${shape}, ${n}`;
    assert.equal(Math.max(...sizes), n, what);
    assert.deepEqual([got.over, got.largest, got.read], [over, Math.min(201, Math.max(...sizes)), 0], what);
    if (over) {
      assert.equal(got.refused, `Nothing was changed. Waiting memories that would each replace more than 200 others: ${over}. Accounts: 1. Their owners approve or reject some of what waits in Review first. Then run this migration again. | Account ids: ${oldId(0)}`, what);
      assert.doesNotMatch(got.refused, /synthetic/i);
      assert.equal(got.changed, 0, what);
    } else {
      assert.equal(got.refused, "", what);
      if (shape === "a ring") assert.deepEqual(got.lists[n + 1].length, n, what);
      else for (const [i, l] of by) assert.deepEqual([...got.lists[i]].sort((a, b) => a - b), [...l].sort((a, b) => a - b), `${what}: ${i}`);
    }
  }
});

test("a full branching list from before the migration leaves the same one active, whichever is approved first", () => {
  // Ten corrections of 19 active ones each, and one correction of those ten: 200.
  const rows: Old[] = [...Array.from({ length: 190 }, (_, k) => ({ i: k + 1, summary: k + 1, status: "active" as const, names: [], at: 0 })),
    ...Array.from({ length: 10 }, (_, k) => ({ i: 1001 + k, summary: 1001 + k, status: "staged" as const, names: Array.from({ length: 19 }, (_, j) => k * 19 + j + 1), at: k + 1 })),
    { i: 1011, summary: 1011, status: "staged", names: Array.from({ length: 10 }, (_, k) => 1001 + k), at: 11 }];
  const orders = [[1011], [1010, 1011], [1001, 1005, 1011], [1003, 1011, 1004], [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011]];
  const got = plant(rows, `create function pg_temp.seen(o uuid, w uuid) returns jsonb language sql as $s$ select jsonb_agg(jsonb_build_object('id', x.id, 'version', x.version, 'status', x.status)) from public.memories x, public.memories m
      where m.id = w and x.owner_id = o and (x.id = m.id or x.id = any (m.staged_supersedes)) $s$;
    create function pg_temp.approve(l uuid[]) returns text language plpgsql as $a$ declare w uuid; out text; begin
      foreach w in array l loop if exists (select 1 from public.memories where id = w and status = 'staged') then
        perform public.memory_approve('${oldId(0)}', w, pg_temp.seen('${oldId(0)}', w), (select summary_norm from public.memories where id = w), false, 12); end if; end loop;
      select string_agg(right(id::text, 4), ' ' order by id) filter (where status = 'active') || '/' || count(*) filter (where status = 'staged') into out from public.memories; return out; end $a$;
    ${orders.map(o => `savepoint s; select pg_temp.approve('{${o.map(oldId).join(",")}}'); rollback to s;`).join("\n")}`);
  assert.deepEqual([got.refused, got.rest], ["", orders.map(() => "1011/0")]);
});
