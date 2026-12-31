// Whatever apps say, and whatever the owner has decided meanwhile, the order the
// rest is decided in doesn't change what is left: the order of the saves does.
//
// Instead of stories picked by hand, sequences of saves are made up: every short
// one, and longer ones at random (from a fixed seed). Each is saved with the
// database's own functions, and then everything that waits is approved or
// rejected in every order. After every single decision the memories left active,
// their details and what still waits must be what the model below expects. The
// model is a plain replay of the saves: it knows nothing of the database's lists.
//
// APPROVE_ORDER_TIMES=20 makes 20 times as many of the longer ones, APPROVE_ORDER_SEED=1 others.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  | { do: "unseen"; at: number; body: string | null }                          // an app, while Review was off: active, never approved
  | { do: "yes" | "no"; at: number };                                          // decided before the rest is saved

// ---------------------------------------------------------------- the model
interface Row { at: number; state: "live" | "waiting" | "archived" | "deleted"; body: string | null; approved: boolean; to: Set<Row> }
const has = (s: string | null) => !!s && /\S/.test(s);
class Model {
  rows: Row[] = [];
  find(which: Which, at: number) { return which === "gone" ? this.rows.filter(r => r.at === at && r.state === "archived").at(-1) : this.rows.find(r => r.at === at && r.state === which); }
  /** All it replaces: by its own word, or because one of those would. */
  reach(from: Row, seen = new Set<Row>()) { for (const r of from.to) if (!seen.has(r)) { seen.add(r); this.reach(r, seen); } return seen; }
  add(at: number, state: "live" | "waiting", body: string | null, approved: boolean) {
    const row: Row = { at, state, body, approved, to: new Set<Row>() };
    // An update that waits is replaced by whatever replaces the memory it updates.
    if (state === "waiting") { const other = this.find("live", at); if (other) for (const r of this.rows) if (r.to.has(other)) r.to.add(row); }
    this.rows.push(row);
    return row;
  }
  step(s: Step) {
    if (!("body" in s)) { const row = this.find("waiting", s.at); if (row) this.decide(row, s.do === "yes"); return; }
    if (s.do !== "says") {
      const row = this.find("live", s.at);
      if (row) row.body = s.body ?? row.body; else this.add(s.at, "live", s.body, s.do === "own");
      return;
    }
    const named = s.names.map(([which, at]) => this.find(which, at)).filter(r => !!r);
    let row = this.find("waiting", s.at);
    if (row) row.body = s.body ?? row.body; else row = this.add(s.at, "waiting", s.body, false);
    for (const r of named) for (const t of [r, ...(r.state === "archived" ? [] : [this.find("live", r.at), this.find("waiting", r.at)])]) if (t && t !== row) row.to.add(t);
    // The last word: nothing it replaces now replaces it.
    for (const r of this.reach(row)) r.to.delete(row);
  }
  decide(row: Row, yes: boolean) {
    if (!yes) { row.state = "deleted"; return; }
    const live = this.find("live", row.at);
    for (const r of this.reach(row)) if (r !== live && (r.state === "live" || r.state === "waiting")) {
      const update = r.state === "live" && r.approved && has(r.body) ? this.find("waiting", r.at) : undefined;
      if (update && !this.reach(row).has(update) && !has(update.body)) update.body = r.body;
      r.state = "archived";
    }
    // The memory and its update are one from here on: what replaces the one, but not the other, doesn't replace it.
    if (live) {
      const kept = live.approved ? live : row, both = this.rows.filter(r => r !== row && this.reach(r).has(live) && this.reach(r).has(row));
      for (const r of this.rows) if (!both.includes(r)) r.to.delete(kept);
      for (const r of both.filter(r => !this.reach(r).has(kept))) r.to.add(kept);
    }
    if (live?.approved) { live.body = has(row.body) ? row.body : live.body; row.state = "deleted"; }
    else { if (live) live.state = "archived"; row.state = "live"; row.approved = true; }
  }
  /** What must be left once these were approved and those rejected, whichever came first: worked out from the two sets alone.
   *  Per summary, the details it may have. Two only where the same summary was made active after a
   *  correction of the one that waits: it stays, and approving the one that waits first puts its details in. */
  left(yes: Row[], no: Row[]) {
    const replaced = new Set(yes.flatMap(r => [...this.reach(r)]));
    const active: Record<string, (string | null)[]> = {};
    for (const at of new Set(this.rows.map(r => r.at))) {
      const live = this.find("live", at), row = this.find("waiting", at);
      const old = live?.approved ? live.body : null;
      if (row && yes.includes(row) && !replaced.has(row)) active[at] = [has(row.body) ? row.body : old];
      else if (live && !replaced.has(live)) active[at] = row && yes.includes(row) && (has(row.body) || !live.approved) ? [live.body, row.body] : [live.body];
    }
    const waiting = this.rows.filter(r => r.state === "waiting" && !yes.includes(r) && !no.includes(r) && !replaced.has(r)).map(r => r.at).sort();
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
create function pg_temp.decide(o uuid, n int, yes boolean) returns void language plpgsql as $$
declare m public.memories; r jsonb;
begin
  select * into m from public.memories w where w.owner_id = o and w.status = 'staged' and w.summary_norm = 'synthetic order ' || n;
  if not found then return; end if;
  if not yes then
    if not public.memory_erase(o, m.id, m.version, 'staged', true) then raise exception 'not rejected'; end if;
    return;
  end if;
  -- As the server does: every memory it lists, as it is now, and the active one with its summary.
  r := public.memory_approve(o, m.id, (select jsonb_agg(jsonb_build_object('id', x.id, 'version', x.version, 'status', x.status)) from public.memories x
      where x.owner_id = o and (x.id = m.id or x.id = any (m.staged_supersedes) or (x.status = 'active' and x.summary_norm = m.summary_norm))),
    m.summary_norm, exists (select 1 from public.memories x where x.owner_id = o and x.status = 'active' and x.summary_norm = m.summary_norm and not x.owner_approved), 12);
  if r->>'outcome' <> 'approved' then raise exception 'approve: %', r; end if;
end $$;
create function pg_temp.tree(o uuid, path text, todo int[], rejects boolean) returns text[] language plpgsql as $$
declare n int; yes boolean; sub text[]; out text[];
begin
  select array[path || '|' || coalesce(jsonb_object_agg(right(summary_norm, 1), to_jsonb(body)) filter (where status = 'active'), '{}') || '|'
    || coalesce(string_agg(right(summary_norm, 1), ',' order by summary_norm) filter (where status = 'staged'), '')] into out from public.memories where owner_id = o;
  foreach n in array todo loop foreach yes in array case when rejects then array[true, false] else array[true] end loop
    begin
      perform pg_temp.decide(o, n, yes);
      sub := pg_temp.tree(o, path || case when yes then ' +' else ' -' end || n, array_remove(todo, n), rejects);
      raise exception using errcode = 'ZZ999';
    exception when sqlstate 'ZZ999' then out := out || sub;
    end;
  end loop; end loop;
  return out;
end $$;
create function pg_temp.story(o uuid, steps jsonb, most int) returns text[] language plpgsql as $$
declare s jsonb; out text[]; w int[]; made uuid[] := '{}';
begin begin
  for s in select value from jsonb_array_elements(steps) loop
    case s->>'do'
    when 'says' then perform pg_temp.save(o, 'staged', (s->>'at')::int, s->>'body', false, coalesce((select array_agg(x.id order by e.ord) from jsonb_array_elements(s->'names') with ordinality e(v, ord)
      cross join lateral (select id from public.memories m where m.owner_id = o and m.summary_norm = 'synthetic order ' || (e.v->>1)
        and m.status = case e.v->>0 when 'live' then 'active' when 'waiting' then 'staged' else 'archived' end order by array_position(made, m.id) desc limit 1) x), '{}'));
    when 'own' then perform pg_temp.save(o, 'active', (s->>'at')::int, s->>'body', true, '{}');
    when 'unseen' then perform pg_temp.save(o, 'active', (s->>'at')::int, s->>'body', false, '{}');
    else perform pg_temp.decide(o, (s->>'at')::int, s->>'do' = 'yes');
    end case;
    made := made || array(select id from public.memories where owner_id = o and id <> all (made));
  end loop;
  select coalesce(array_agg(right(summary_norm, 1)::int order by summary_norm), '{}') into w from public.memories where owner_id = o and status = 'staged';
  out := pg_temp.tree(o, '', w, cardinality(w) <= most);
  raise exception using errcode = 'ZZ999';
exception when sqlstate 'ZZ999' then return out;
end; end $$;
`;

/** Runs each story on its own account, a few at a time, and returns for each the state after every decision in every order. */
async function inDatabase(stories: Step[][], rejectsUpTo: number): Promise<string[][]> {
  const out: string[][] = new Array(stories.length), hands = 4;
  await Promise.all(Array.from({ length: hands }, async (_, hand) => {
    const u = await signUp(), mine = stories.map((s, i) => [i, s] as const).filter(([i]) => i % hands === hand);
    const p = spawn("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"]);
    let said = "", wrong = "";
    p.stdout.setEncoding("utf8").on("data", d => said += d); p.stderr.setEncoding("utf8").on("data", d => wrong += d);
    p.stdin.end(`begin;\n${DRIVER}\n${mine.map(([, s]) => `select to_jsonb(pg_temp.story('${u.id}', '${JSON.stringify(s)}', ${rejectsUpTo}));`).join("\n")}\nrollback;\n`);
    const code = await new Promise(done => p.on("close", done));
    assert.equal(code, 0, wrong);
    const lines = said.trim().split("\n");
    assert.equal(lines.length, mine.length);
    mine.forEach(([i], k) => { out[i] = JSON.parse(lines[k]); });
  }));
  return out;
}
const tell = (s: Step) => s.do === "says" ? `${s.at}${s.body ? `:${s.body}` : ""}${s.names.length ? ` for ${s.names.map(([w, at]) => `${w} ${at}`).join(", ")}` : ""}` : `${s.do} ${s.at}${"body" in s && s.body ? `:${s.body}` : ""}`;

/** Compares them all with the model, and returns what differs and how much was compared. */
async function compare(stories: Step[][], rejectsUpTo: number) {
  const wrong: string[] = [];
  let orders = 0, decisions = 0;
  const got = await inDatabase(stories, rejectsUpTo);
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
    [{ do: "unseen", at: 0, body: "unseen" }, says(1, "30", ["live", 0]), says(0, null, ["waiting", 1])],
    // 2 replaces the update and, only by way of 1, the memory it updates. Once the two are one, 1 no longer replaces it and 2 still does.
    [says(0, "20"), says(2, "40", ["waiting", 0]), { do: "own", at: 0, body: "mine" }, says(1, "30", ["live", 0]), says(0, null, ["waiting", 1]), says(2, null, ["waiting", 1])],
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

/** Longer ones: re-saves, circles, branches, targets that are active, waiting or in the archive, a name added late, details or none, and decisions in between. */
function atRandom(n: number, seed: number, waits: number): Step[][] {
  let x = seed;
  const dice = (k: number) => { x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return ((x ^ (x >>> 13)) >>> 0) % k; };
  const out: Step[][] = [];
  while (out.length < n) {
    const m = new Model(), story: Step[] = [], length = 4 + dice(5);
    while (story.length < length) {
      const at = dice(4), roll = dice(20), body = dice(5) < 2 ? null : `d${story.length}`, live = m.find("live", at);
      let s: Step;
      if (roll < 2) { if (live && !live.approved) continue; s = { do: "own", at, body }; }
      else if (roll < 3) { if (live) continue; s = { do: "unseen", at, body }; }
      else if (roll < 6) { if (!m.find("waiting", at)) continue; s = { do: roll < 5 ? "yes" : "no", at }; }
      else {
        const can = m.rows.filter(r => r.state !== "deleted" && r !== m.find("waiting", at)), names: [Which, number][] = [];
        for (let k = can.length ? [0, 1, 1, 1, 2, 3][dice(6)] : 0; k > 0; k--) {
          const r = can[dice(can.length)], name: [Which, number] = [r.state === "archived" ? "gone" : r.state as Which, r.at];
          if (!names.some(o => o.join() === name.join())) names.push(name);
        }
        s = { do: "says", at, body, names };
      }
      m.step(s); story.push(s);
    }
    const w = m.rows.filter(r => r.state === "waiting").length;
    if (w >= 2 && w <= waits && m.rows.some(r => r.state === "waiting" && r.to.size)) out.push(story);
  }
  return out;
}
const times = Number(process.env.APPROVE_ORDER_TIMES ?? 1);
test("longer sequences at random, with everything mixed, end as saved in every order", async t => {
  check(t, await compare(atRandom(1500 * times, Number(process.env.APPROVE_ORDER_SEED ?? 20270130), 4), 3));
});

test("and the same through an app and the Review page", async t => {
  const stories = atRandom(60 * times, 5, 4), wrong: string[] = [];
  let decisions = 0;
  const run = async (story: Step[], i: number) => {
    const u = await signUp(), m = new Model(), ids = new Map<Row, string>(), name = (at: number) => `Synthetic order ${"zyxw"[at]}`;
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
      const at = (r: any) => "zyxw".indexOf(r.summary.at(-1)), rows = data ?? [], want = m.left(yes, no);
      const active = Object.fromEntries(rows.filter(r => r.status === "active").map(r => [at(r), r.body])), waiting = rows.filter(r => r.status === "staged").map(at).sort();
      if (Object.keys(active).sort().join() !== Object.keys(want.active).sort().join() || Object.entries(active).some(([k, body]) => !want.active[k].includes(body)) || waiting.join() !== want.waiting.join())
        wrong.push(`${story.map(tell).join(" / ")} =>${path}: ${JSON.stringify(active)} [${waiting}], not ${JSON.stringify(want.active)} [${want.waiting}]`);
    };
    await review(true);
    for (const s of story) {
      if (!("body" in s)) await decide(m.find("waiting", s.at)!, s.do === "yes");
      else if (s.do === "own") {
        const r = await web(h, u, "/memories", { body: { summary: name(s.at), body: s.body ?? undefined, cues: [`cue ${s.at}`], seen: m.find("live", s.at) ? await seen(u.id, name(s.at)) : undefined } });
        assert.ok(r.status < 300, JSON.stringify(r.body));
      }
      else {
        if (s.do === "unseen") await review(false);
        const supersedes = s.do === "says" ? s.names.map(([which, at]) => m.find(which, at)).filter(r => !!r).map(r => ids.get(r)!) : [];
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
