// An ids-only bridge from live memory ids to the old brain's source ids, for
// eval questions whose expected memory is named by its live id. The local copy
// gets new memory ids when the Phase 2 files are imported, so a live id is
// found there by way of its source id: live id -> source id (live
// migration_map) -> local memory (local migration_map).
//
// The bridge holds ids only: two fields per row, memory_id (a uuid) and
// source_id (a short token with no spaces). Anything else is refused, so a file
// carrying memory text cannot be passed in by mistake.
//
// Accepted forms:
//   JSON: [{ "memory_id": "...", "source_id": "..." }, ...]  (or { "items": [...] })
//   CSV:  a header line "memory_id,source_id", then one row per pair, as the
//         Supabase SQL editor downloads it (values may be double-quoted).

export interface BridgeRow { memory_id: string; source_id: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE = /^[\x21-\x7e]{1,200}$/;

function checkRow(memory: unknown, source: unknown, n: number): BridgeRow {
  if (typeof memory !== "string" || !UUID.test(memory)) throw new Error(`bridge row ${n}: memory_id must be a uuid`);
  if (typeof source !== "string" || !SOURCE.test(source)) throw new Error(`bridge row ${n}: source_id must be 1-200 printable characters with no spaces`);
  return { memory_id: memory.toLowerCase(), source_id: source };
}

export function parseBridge(text: string, name: string): BridgeRow[] {
  const rows: BridgeRow[] = [];
  if (/\.csv$/i.test(name)) {
    const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter(l => l.trim() !== "");
    const cells = (l: string) => l.split(",").map(c => c.trim().replace(/^"(.*)"$/, "$1"));
    const head = lines.length ? cells(lines[0]) : [];
    if (head.length !== 2 || head[0] !== "memory_id" || head[1] !== "source_id") {
      throw new Error("bridge CSV: the header must be exactly memory_id,source_id");
    }
    lines.slice(1).forEach((l, i) => {
      const c = cells(l);
      if (c.length !== 2) throw new Error(`bridge row ${i + 1}: expected 2 columns`);
      rows.push(checkRow(c[0], c[1], i + 1));
    });
  } else {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : (parsed as { items?: unknown })?.items;
    if (!Array.isArray(list)) throw new Error("bridge JSON: expected an array of { memory_id, source_id }");
    list.forEach((r, i) => {
      if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error(`bridge row ${i + 1}: expected an object`);
      const keys = Object.keys(r).sort();
      if (keys.length !== 2 || keys[0] !== "memory_id" || keys[1] !== "source_id") {
        throw new Error(`bridge row ${i + 1}: only memory_id and source_id are allowed`);
      }
      const o = r as Record<string, unknown>;
      rows.push(checkRow(o.memory_id, o.source_id, i + 1));
    });
  }
  if (!rows.length) throw new Error("bridge: no rows");
  return rows;
}

export interface CoverageItem { category: string; expected?: { smb_memory_id?: string | null; xv_memory_id?: string | null } | null }
export interface Coverage {
  questions: number;
  need_expected: number;
  with_live_id: number;
  live_id_in_bridge: number;
  with_xv_id: number;
  no_bridge_or_xv_id: number;
  bridge_rows: number;
}

// Counts only: how many questions the bridge (or an xv id on the question) can
// carry to the local copy. Whether the local copy holds those source ids is
// checked in SQL, against its own migration_map.
export function coverage(items: CoverageItem[], bridge: BridgeRow[]): Coverage {
  const live = new Set(bridge.map(r => r.memory_id));
  const need = items.filter(i => i.category !== "off_topic");
  const liveId = (i: CoverageItem) => i.expected?.smb_memory_id?.toLowerCase() ?? null;
  return {
    questions: items.length,
    need_expected: need.length,
    with_live_id: need.filter(i => liveId(i)).length,
    live_id_in_bridge: need.filter(i => { const id = liveId(i); return id !== null && live.has(id); }).length,
    with_xv_id: need.filter(i => i.expected?.xv_memory_id).length,
    no_bridge_or_xv_id: need.filter(i => { const id = liveId(i); return !(id !== null && live.has(id)) && !i.expected?.xv_memory_id; }).length,
    bridge_rows: bridge.length,
  };
}

// Only the rows a question set needs, so the SQL carries no more ids than it uses.
export function bridgeRowsFor(items: CoverageItem[], bridge: BridgeRow[]): BridgeRow[] {
  const want = new Set(items.map(i => i.expected?.smb_memory_id?.toLowerCase()).filter((x): x is string => !!x));
  return bridge.filter(r => want.has(r.memory_id));
}
