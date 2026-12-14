// The graph's link lookup at real scale, against a stand-in for the database
// that records every request. All ids are synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AMONG_MAX_IDS, Links } from "../../src/links.js";
import { batches, IDS_PER_REQUEST, mapLimit } from "../../src/batches.js";

const OWNER = "00000000-0000-4000-8000-0000000000aa";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

interface Row { id: string; owner_id: string; from_id: string; to_id: string; type: string; status: string; created_at: string; note: null; created_by: string; approved_at: null }

/** A fake supabase client: enough of the query builder for Links.among, and a log of each request. */
function fakeDb(rows: Row[]) {
  const requests: { inSize: number; addressBytes: number; range: [number, number] | null }[] = [];
  let open = 0, maxOpen = 0;
  const from = (_table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let inSize = 0, address = 0, range: [number, number] | null = null;
    const q: any = {
      select: () => q,
      eq: (col: keyof Row, v: string) => { filters.push(r => r[col] === v); address += col.length + v.length + 5; return q; },
      in: (col: keyof Row, vs: string[]) => {
        const set = new Set(vs); inSize += vs.length;
        address += col.length + 6 + vs.reduce((s, v) => s + v.length + 1, 0);   // col=in.(a,b,…)
        filters.push(r => set.has(r[col] as string)); return q;
      },
      order: () => q,
      range: (a: number, b: number) => { range = [a, b]; return q; },
      limit: () => q,
      then: (ok: (v: unknown) => void, bad: (e: unknown) => void) => {
        open++; maxOpen = Math.max(maxOpen, open);
        requests.push({ inSize, addressBytes: address, range });
        setTimeout(() => {
          open--;
          const hit = rows.filter(r => filters.every(f => f(r)))
            .sort((x, y) => (x.created_at < y.created_at ? -1 : x.created_at > y.created_at ? 1 : x.id < y.id ? -1 : 1));
          const page = range ? hit.slice(range[0], range[1] + 1) : hit;
          Promise.resolve({ data: page, error: null }).then(ok, bad);
        }, 1);
      },
    };
    return q;
  };
  return { db: { from } as any, requests, maxOpen: () => maxOpen };
}

const links = (db: any) => new Links(db, OWNER, { settings: async () => ({ paused: false }) } as any, { maxPerAccount: 0 });
const row = (n: number, a: number, b: number, extra: Partial<Row> = {}): Row => ({
  id: id(100000 + n), owner_id: OWNER, from_id: id(a), to_id: id(b), type: "related", status: "active",
  created_at: `2026-12-13T00:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000000+00:00`,
  note: null, created_by: "web", approved_at: null, ...extra,
});

test("500 ids: no request names more than 50, every link with both ends shown comes back once", async () => {
  const shown = Array.from({ length: 500 }, (_, i) => id(i + 1));
  const rows: Row[] = [];
  let n = 0;
  for (let i = 1; i <= 500; i += 3) rows.push(row(n++, i, ((i * 7) % 500) + 1));        // both ends shown
  for (let i = 1; i <= 500; i += 11) rows.push(row(n++, i, 900 + i));                   // far end not shown
  rows.push(row(n++, 1, 2, { status: "staged" }));                                      // waiting for review
  rows.push(row(n++, 3, 4, { owner_id: "00000000-0000-4000-8000-0000000000bb" }));     // someone else's
  const f = fakeDb(rows);
  const got = await links(f.db).among([...shown, ...shown.slice(0, 50), "not-an-id"]);
  const want = rows.filter(r => r.owner_id === OWNER && r.status === "active" && shown.includes(r.to_id));
  assert.deepEqual(got.map(l => l.id).sort(), want.map(r => r.id).sort());
  assert.equal(new Set(got.map(l => l.id)).size, got.length, "no link twice");
  assert.equal(f.requests.length, 10, "500 ids in batches of 50");
  assert.ok(f.requests.every(r => r.inSize <= IDS_PER_REQUEST), "no request names more than 50 ids");
  assert.ok(f.requests.every(r => r.addressBytes < 2500), `each address stays short (longest ${Math.max(...f.requests.map(r => r.addressBytes))} bytes)`);
  assert.ok(f.maxOpen() <= 4, "a few requests at a time");
  // Oldest first, as before.
  for (let i = 1; i < got.length; i++) assert.ok(got[i - 1].created_at <= got[i].created_at);
});

test("the old single request would have named every id twice", () => {
  // 200 ids in one from_id=in.(…)&to_id=in.(…) address: about 15 KB, past
  // what the gateway takes. Kept as arithmetic so the reason stays written down.
  const bytes = 2 * 200 * (36 + 1);
  assert.ok(bytes > 14000);
  assert.ok(IDS_PER_REQUEST * 37 < 2000);
});

test("a batch with more links than one page holds is read page by page", async () => {
  const rows: Row[] = [];
  let n = 0;
  for (let a = 1; a <= 50; a++) for (let k = 0; k < 25; k++) rows.push(row(n++, a, 51 + ((a + k) % 50)));
  const f = fakeDb(rows);
  const ids = Array.from({ length: 100 }, (_, i) => id(i + 1));
  const got = await links(f.db).among(ids);
  assert.equal(got.length, 1250);
  assert.ok(f.requests.some(r => r.range?.[0] === 1000), "the second page was read");
});

test("1000 and more ids are taken, up to the cap, and fewer than two need no request", async () => {
  const f = fakeDb([row(0, 1, 1000)]);
  const got = await links(f.db).among(Array.from({ length: 1000 }, (_, i) => id(i + 1)));
  assert.equal(got.length, 1);
  assert.equal(f.requests.length, 20);
  const g = fakeDb([]);
  await links(g.db).among(Array.from({ length: AMONG_MAX_IDS + 300 }, (_, i) => id(i + 1)));
  assert.equal(g.requests.length, AMONG_MAX_IDS / IDS_PER_REQUEST);
  const none = fakeDb([]);
  assert.deepEqual(await links(none.db).among([id(1)]), []);
  assert.deepEqual(await links(none.db).among("nope" as any), []);
  assert.equal(none.requests.length, 0);
});

test("a failed batch fails the whole lookup with its reason", async () => {
  const db = { from: () => { const q: any = { select: () => q, eq: () => q, in: () => q, order: () => q, range: () => q,
    then: (ok: any) => ok({ data: null, error: { message: "boom" } }) }; return q; } };
  await assert.rejects(links(db).among([id(1), id(2)]), /read links: boom/);
});

test("batches and mapLimit keep order and bound how many run at once", async () => {
  assert.deepEqual(batches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(batches([], 50), []);
  assert.throws(() => batches([1], 0));
  let open = 0, most = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (v, i) => {
    open++; most = Math.max(most, open);
    await new Promise(r => setTimeout(r, v));
    open--;
    return v * 10 + i;
  });
  assert.deepEqual(out, [50, 11, 42, 23, 34]);
  assert.equal(most, 2);
});

test("a database error keeps its cause and hint in the log line", async () => {
  const { dbErrorText } = await import("../../src/batches.js");
  assert.equal(dbErrorText({ message: "TypeError: fetch failed", details: "TypeError: fetch failed\n\nCaused by: SocketError: other side closed (UND_ERR_SOCKET)\n at x", hint: "" }),
    "TypeError: fetch failed (caused by SocketError: other side closed (UND_ERR_SOCKET))");
  assert.equal(dbErrorText({ message: "boom", details: null, hint: "use an RPC" }), "boom hint: use an RPC");
  assert.equal(dbErrorText({ message: "plain" }), "plain");
});
