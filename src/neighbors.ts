// What a link is, and how a woken memory brings its linked neighbors along.
// Kept apart from links.ts so the brain can use it without importing the
// links module (which imports the brain).

import type { SupabaseClient } from "@supabase/supabase-js";
import { safeLine } from "./text.js";

export const LINK_TYPES = ["related", "supports", "contradicts", "caused", "part_of", "replaced_by"] as const;
export type LinkType = (typeof LINK_TYPES)[number];
/** These read the same both ways, so they are stored once, smaller id first. */
export const SYMMETRIC_LINK_TYPES: ReadonlySet<LinkType> = new Set<LinkType>(["related", "supports", "contradicts"]);

/** Links one memory may have, in both directions, counting those waiting for review. */
export const LINKS_PER_MEMORY = 50;

/** With include_linked, each woken memory brings at most this many neighbors… */
export const LINKED_PER_MEMORY = 3;
/** …and one recall brings at most this many in all. */
export const LINKED_TOTAL = 10;

export interface LinkRow {
  id: string;
  from_id: string;
  to_id: string;
  type: LinkType;
  note: string | null;
  status: "active" | "staged";
  created_by: string;
  created_at: string;
  approved_at: string | null;
}
export const LINK_COLUMNS = "id, from_id, to_id, type, note, status, created_by, created_at, approved_at";

/** Seen from one memory: out = it is the link's from end, in = the to end,
 *  both = the link reads the same both ways. */
export type Direction = "out" | "in" | "both";

export function directionFrom(link: Pick<LinkRow, "from_id" | "type">, memoryId: string): Direction {
  if (SYMMETRIC_LINK_TYPES.has(link.type)) return "both";
  return link.from_id === memoryId ? "out" : "in";
}

const VERB: Record<LinkType, string> = {
  related: "is related to", supports: "supports", contradicts: "contradicts",
  caused: "caused", part_of: "is part of", replaced_by: "was replaced by",
};

/** The link as a sentence, from the side of `self`: "this caused [x]",
 *  "[x] caused this", or "contradicts [x]" for a link that reads both ways. */
export function describeLink(type: LinkType, direction: Direction, other: string, self = "this"): string {
  if (direction === "both") return `${self} ${VERB[type]} ${other}`;
  return direction === "out" ? `${self} ${VERB[type]} ${other}` : `${other} ${VERB[type]} ${self}`;
}

export interface LinkedNeighbor {
  /** The neighbor memory. */
  id: string;
  summary: string;
  type: "episodic" | "semantic" | "procedural";
  /** The woken memory that brought it. */
  via: string;
  link_id: string;
  link_type: LinkType;
  /** Seen from the neighbor. */
  direction: Direction;
  note: string | null;
}

/**
 * Every active neighbor one link away from these memories, in order: the
 * sources in the order given, each source's links oldest first. A neighbor
 * reached from two sources is listed once, from the first. Links waiting for
 * review never count; neighbors that are archived or waiting for review are
 * left out (they don't wake). Bounded: at most 500 links are read.
 */
export async function linkedNeighbors(db: SupabaseClient, ownerId: string, sourceIds: string[]): Promise<LinkedNeighbor[]> {
  const sources = [...new Set(sourceIds)].filter(Boolean);
  if (!sources.length) return [];
  const list = sources.join(",");
  const { data, error } = await db.from("memory_links").select(LINK_COLUMNS)
    .eq("owner_id", ownerId).eq("status", "active")
    .or(`from_id.in.(${list}),to_id.in.(${list})`)
    .order("created_at", { ascending: true }).order("id", { ascending: true }).limit(500);
  if (error) throw new Error(`read linked memories: ${error.message}`);
  const links = (data ?? []) as LinkRow[];
  const otherIds = [...new Set(links.flatMap(l => [l.from_id, l.to_id]))].filter(id => !sources.includes(id));
  if (!otherIds.length) return [];
  const { data: mems, error: mErr } = await db.from("memories").select("id, summary, type")
    .eq("owner_id", ownerId).eq("status", "active").in("id", otherIds);
  if (mErr) throw new Error(`read linked memories: ${mErr.message}`);
  const byId = new Map((mems ?? []).map(m => [m.id as string, m as { id: string; summary: string; type: LinkedNeighbor["type"] }]));
  const out: LinkedNeighbor[] = [];
  const seen = new Set<string>();
  for (const s of sources) {
    for (const l of links) {
      if (l.from_id !== s && l.to_id !== s) continue;
      const other = l.from_id === s ? l.to_id : l.from_id;
      const m = byId.get(other);
      if (!m || seen.has(other)) continue;
      seen.add(other);
      out.push({ id: m.id, summary: m.summary, type: m.type, via: s, link_id: l.id, link_type: l.type, direction: directionFrom(l, other), note: l.note });
    }
  }
  return out;
}

/** Keep at most perMemory neighbors for each woken memory and total in all,
 *  in the order given, leaving out any in `skip`. */
export function capNeighbors(list: LinkedNeighbor[], skip: Set<string>, perMemory = LINKED_PER_MEMORY, total = LINKED_TOTAL): LinkedNeighbor[] {
  const per = new Map<string, number>();
  const out: LinkedNeighbor[] = [];
  for (const n of list) {
    if (out.length >= total) break;
    if (skip.has(n.id)) continue;
    const k = per.get(n.via) ?? 0;
    if (k >= perMemory) continue;
    per.set(n.via, k + 1);
    out.push(n);
  }
  return out;
}

export function formatNeighbors(list: LinkedNeighbor[]): string[] {
  if (!list.length) return [];
  const lines = ["linked neighbors (one hop: brought by a link to a memory above, not woken by a cue):"];
  for (const n of list) {
    lines.push(`- [${n.id}] ${safeLine(n.summary)} (${n.type}; link: ${describeLink(n.link_type, n.direction, `[${n.via}]`)}${n.note ? `; note: ${safeLine(n.note)}` : ""})`);
  }
  return lines;
}
