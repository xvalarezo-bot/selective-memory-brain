// Memory links: a typed connection between two memories of one account,
// saying why they belong together.
//
// Links are not memories. They have their own table and no cues, and nothing
// that works on memories (sweep, recall, search, sleep, decay, consolidation,
// archive) reads or changes them. Recall only brings linked neighbors when an
// app asks for them with include_linked. Like the brain, every query here runs
// with the service role and filters by this.ownerId itself.

import { safeLine } from "./text.js";
import { batches, dbErrorText, IDS_PER_REQUEST, mapLimit, PARALLEL_REQUESTS } from "./batches.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BrainError, isUuid, type Brain } from "./brain.js";
import { neverApproved } from "./brain-core.js";
import {
  LINK_COLUMNS, LINK_TYPES, LINKS_PER_MEMORY, SYMMETRIC_LINK_TYPES, capNeighbors, describeLink, directionFrom,
  linkedNeighbors, type Direction, type LinkedNeighbor, type LinkRow, type LinkType,
} from "./neighbors.js";

export { LINK_TYPES, LINKS_PER_MEMORY, type LinkType } from "./neighbors.js";

export const LINK_NOTE_MAX = 300;

/** Memories the graph may ask about at once: the whole of a large account. */
export const AMONG_MAX_IDS = 5000;
/** Links the graph gets back at most. */
export const AMONG_MAX_LINKS = 10000;
/** Rows one read returns (Supabase's default cap is 1000). */
const AMONG_PAGE = 1000;

export interface LinkOptions {
  /** Links one account may hold, counting those waiting for review; 0 = no cap. */
  maxPerAccount: number;
}

export interface Link extends LinkRow {}

/** One link of a memory, seen from that memory. */
export interface LinkView {
  id: string;
  type: LinkType;
  direction: Direction;
  note: string | null;
  status: "active" | "staged";
  created_by: string;
  created_at: string;
  other: { id: string; summary: string; status: "active" | "archived" | "staged" };
}

export interface LinkListing {
  memory: { id: string; summary: string; status: string };
  links: LinkView[];
  /** True when the memory has more links than were returned. */
  more: boolean;
  /** Links of this memory added by apps, waiting for the owner's review. */
  staged: number;
}

export interface AddResult { link: Link; existed: boolean }

/** A staged link as the Review screen shows it: both memories' summaries. */
export interface StagedLink extends Link {
  from_summary: string;
  to_summary: string;
}

export function cleanNote(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (s.length > LINK_NOTE_MAX) throw new BrainError(`a link's note is at most ${LINK_NOTE_MAX} characters`);
  return s;
}

export function parseLinkType(v: unknown): LinkType {
  const s = String(v ?? "").trim().toLowerCase();
  if (!(LINK_TYPES as readonly string[]).includes(s))
    throw new BrainError(`type must be one of: ${LINK_TYPES.join(", ")}`);
  return s as LinkType;
}

/** How a link is stored: related, supports and contradicts once, smaller id first. */
export function storedEnds(from: string, to: string, type: LinkType): { from_id: string; to_id: string } {
  if (SYMMETRIC_LINK_TYPES.has(type) && to < from) return { from_id: to, to_id: from };
  return { from_id: from, to_id: to };
}

function fail(context: string, error: { message: string; details?: string | null; hint?: string | null } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${dbErrorText(error)}`);
}

export class Links {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private brain: Pick<Brain, "settings">,
    private opts: LinkOptions,
  ) {}

  private async assertNotPaused(what: string) {
    if ((await this.brain.settings()).paused)
      throw new BrainError(`memory is paused by its owner, so ${what}. They can resume it in the web app.`, 423);
  }

  /** Link two memories of this account. Adding the same link again returns
   *  the one already there. From an AI app while the owner has review on, a
   *  new link waits as staged and is not on the graph or in recall until the
   *  owner approves it. */
  async add(actor: string, input: { from: unknown; to: unknown; type: unknown; note?: unknown }, opts: { fromApp?: boolean } = {}): Promise<AddResult> {
    const settings = await this.brain.settings();
    if (settings.paused)
      throw new BrainError("memory is paused by its owner, so the link was not added. They can resume it in the web app.", 423);
    const from = String(input.from ?? "").trim(), to = String(input.to ?? "").trim();
    const type = parseLinkType(input.type);
    const note = cleanNote(input.note);
    if (!isUuid(from) || !isUuid(to)) throw new BrainError("no memory with that id", 404);
    if (from === to) throw new BrainError("a memory can't be linked to itself");
    const ends = storedEnds(from, to, type);
    const staged = !!opts.fromApp && settings.review_writes;
    const { data, error } = await this.db.rpc("memory_link_add", {
      p_owner: this.ownerId, p_from: ends.from_id, p_to: ends.to_id, p_type: type, p_note: note,
      p_actor: actor.slice(0, 64) || "unknown", p_staged: staged,
      p_max_per_memory: LINKS_PER_MEMORY, p_max_per_account: this.opts.maxPerAccount,
    });
    fail("add link", error);
    const r = data as { outcome: string; link?: Link };
    switch (r.outcome) {
      case "created": return { link: r.link!, existed: false };
      case "existing": case "approved": return { link: r.link!, existed: true };
      case "not_found": throw new BrainError("no memory with that id", 404);
      case "staged_memory": throw new BrainError("one of those memories waits for the owner's review; it can be linked once approved", 409);
      case "memory_cap": throw new BrainError(`a memory holds at most ${LINKS_PER_MEMORY} links; remove some first`, 403);
      case "account_cap": throw new BrainError(`this brain holds at most ${this.opts.maxPerAccount} links; remove some first`, 403);
      default: throw new Error(`add link: unexpected outcome ${r.outcome}`);
    }
  }

  /** One memory's links in both directions, oldest first, bounded. Apps see
   *  only approved links; the owner (includeStaged) sees those waiting too.
   *  A linked memory that is archived is shown and marked, not hidden. */
  async list(memoryId: string, opts: { limit?: number; includeStaged?: boolean } = {}): Promise<LinkListing> {
    const limit = Math.min(Math.max(opts.limit ?? LINKS_PER_MEMORY, 1), 200);
    if (!isUuid(String(memoryId))) throw new BrainError("no memory with that id", 404);
    const { data: mem, error: mErr } = await this.db.from("memories").select("id, summary, status, staged_reason")
      .eq("owner_id", this.ownerId).eq("id", memoryId).maybeSingle();
    fail("read memory", mErr);
    // A memory the owner never approved has not entered recall, so apps can't see it.
    if (!mem || (neverApproved(mem) && !opts.includeStaged)) throw new BrainError("no memory with that id", 404);
    let q = this.db.from("memory_links").select(LINK_COLUMNS)
      .eq("owner_id", this.ownerId).or(`from_id.eq.${memoryId},to_id.eq.${memoryId}`);
    if (!opts.includeStaged) q = q.eq("status", "active");
    const { data, error } = await q.order("created_at", { ascending: true }).order("id", { ascending: true }).limit(limit + 1);
    fail("list links", error);
    const rows = (data ?? []) as Link[];
    const shown = rows.slice(0, limit);
    const otherIds = [...new Set(shown.map(l => (l.from_id === memoryId ? l.to_id : l.from_id)))];
    const others = new Map<string, { id: string; summary: string; status: LinkView["other"]["status"] }>();
    if (otherIds.length) {
      const { data: ms, error: oErr } = await this.db.from("memories").select("id, summary, status, staged_reason")
        .eq("owner_id", this.ownerId).in("id", otherIds);
      fail("read linked memories", oErr);
      for (const m of ms ?? []) if (opts.includeStaged || !neverApproved(m)) others.set(m.id, { id: m.id, summary: m.summary, status: m.status });
    }
    const links: LinkView[] = [];
    for (const l of shown) {
      const otherId = l.from_id === memoryId ? l.to_id : l.from_id;
      const o = others.get(otherId);
      if (!o) continue;
      links.push({
        id: l.id, type: l.type, direction: directionFrom(l, memoryId), note: l.note, status: l.status,
        created_by: l.created_by, created_at: l.created_at, other: o,
      });
    }
    let staged = 0;
    if (!opts.includeStaged) {
      const { count, error: sErr } = await this.db.from("memory_links").select("id", { count: "exact", head: true })
        .eq("owner_id", this.ownerId).eq("status", "staged").or(`from_id.eq.${memoryId},to_id.eq.${memoryId}`);
      fail("count staged links", sErr);
      staged = count ?? 0;
    } else staged = links.filter(l => l.status === "staged").length;
    return { memory: { id: mem.id, summary: mem.summary, status: mem.status }, links, more: rows.length > limit, staged };
  }

  /** Remove a link. Removing one that is already gone (or never was this
   *  account's) changes nothing and says so. */
  async remove(id: string): Promise<{ removed: boolean; link: Link | null }> {
    await this.assertNotPaused("nothing was removed");
    if (!isUuid(String(id))) return { removed: false, link: null };
    const { data, error } = await this.db.from("memory_links").delete()
      .eq("owner_id", this.ownerId).eq("id", id).select(LINK_COLUMNS);
    fail("remove link", error);
    const link = ((data ?? [])[0] as Link | undefined) ?? null;
    return { removed: !!link, link };
  }

  /** Active links between any two of these memories: the graph's edges.
   *
   *  The ids are read in batches of IDS_PER_REQUEST by their from end, and a
   *  link is kept when its to end is shown too. Naming every id twice in one
   *  request (the old way) made the address too long for the gateway once the
   *  graph showed a couple of hundred memories. */
  async among(ids: string[]): Promise<Link[]> {
    const clean = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(isUuid))].slice(0, AMONG_MAX_IDS);
    if (clean.length < 2) return [];
    const shown = new Set(clean);
    const found = new Map<string, Link>();
    await mapLimit(batches(clean, IDS_PER_REQUEST), PARALLEL_REQUESTS, async part => {
      for (let from = 0; ; from += AMONG_PAGE) {
        const { data, error } = await this.db.from("memory_links").select(LINK_COLUMNS)
          .eq("owner_id", this.ownerId).eq("status", "active").in("from_id", part)
          .order("created_at", { ascending: true }).order("id", { ascending: true }).range(from, from + AMONG_PAGE - 1);
        fail("read links", error);
        const rows = (data ?? []) as Link[];
        for (const l of rows) if (shown.has(l.to_id)) found.set(l.id, l);
        if (rows.length < AMONG_PAGE) break;
      }
    });
    return [...found.values()]
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, AMONG_MAX_LINKS);
  }

  /** The active memories one hop from these, bounded, leaving out the
   *  memories themselves. Reads only: nothing is strengthened. */
  async neighbors(ids: string[], perMemory: number, total: number): Promise<LinkedNeighbor[]> {
    return capNeighbors(await linkedNeighbors(this.db, this.ownerId, ids), new Set(ids), perMemory, total);
  }

  // ---------------------------------------------------- review (web app only)
  async staged(): Promise<StagedLink[]> {
    const { data, error } = await this.db.from("memory_links").select(LINK_COLUMNS)
      .eq("owner_id", this.ownerId).eq("status", "staged").order("created_at", { ascending: true }).order("id").limit(200);
    fail("list staged links", error);
    const rows = (data ?? []) as Link[];
    const ids = [...new Set(rows.flatMap(l => [l.from_id, l.to_id]))];
    const sums = new Map<string, string>();
    if (ids.length) {
      const { data: ms, error: mErr } = await this.db.from("memories").select("id, summary").eq("owner_id", this.ownerId).in("id", ids);
      fail("read linked memories", mErr);
      for (const m of ms ?? []) sums.set(m.id, m.summary);
    }
    return rows.map(l => ({ ...l, from_summary: sums.get(l.from_id) ?? "", to_summary: sums.get(l.to_id) ?? "" }));
  }

  async stagedCount(): Promise<number> {
    const { count, error } = await this.db.from("memory_links").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "staged");
    fail("count staged links", error);
    return count ?? 0;
  }

  /** The owner lets a link an app added onto the graph and into recall. If
   *  one of its memories was deleted meanwhile, the link went with it, and
   *  approving it is refused. */
  async approve(id: string): Promise<Link> {
    await this.assertNotPaused("the link was not approved");
    const gone = "no link waiting for review with that id (if one of its memories was deleted, the link was removed with it)";
    if (!isUuid(String(id))) throw new BrainError(gone, 404);
    const { data, error } = await this.db.from("memory_links").update({ status: "active", approved_at: new Date().toISOString() })
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select(LINK_COLUMNS);
    fail("approve link", error);
    if (!data?.length) throw new BrainError(gone, 404);
    return data[0] as Link;
  }

  /** The owner turns down a link an app added. It never counted, so it is deleted. */
  async reject(id: string): Promise<boolean> {
    if (!isUuid(String(id))) return false;
    const { data, error } = await this.db.from("memory_links").delete()
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select("id");
    fail("reject link", error);
    return !!data?.length;
  }

  // ------------------------------------------------------------ formatting
  static formatAdded(r: AddResult, from: string): string {
    const l = r.link;
    const other = l.from_id === from ? l.to_id : l.from_id;
    const sentence = describeLink(l.type, directionFrom(l, from), `[${other}]`, `[${from}]`);
    const note = l.note ? ` (note: ${safeLine(l.note)})` : "";
    if (l.status === "staged")
      return `${r.existed ? "already waiting for review" : "staged for review"}: link [${l.id}] ${sentence}${note}\nThe owner reviews what apps add: this link waits in the web app and is not on the graph or in recall until they approve it.`;
    return `${r.existed ? "already linked, nothing changed" : "linked"}: link [${l.id}] ${sentence}${note}`;
  }

  static formatListing(l: LinkListing): string {
    const lines = [`links of [${l.memory.id}] ${safeLine(l.memory.summary)}:`];
    if (!l.links.length) lines.push("(no links)");
    for (const v of l.links) {
      const other = `[${v.other.id}] "${safeLine(v.other.summary)}"`;
      const marks = [v.other.status === "archived" ? "the linked memory is archived" : null, v.status === "staged" ? "waiting for review" : null].filter(Boolean);
      lines.push(`- link [${v.id}] ${v.type}: ${describeLink(v.type, v.direction, other)}` +
        `${marks.length ? ` (${marks.join("; ")})` : ""}${v.note ? `; note: ${safeLine(v.note)}` : ""}; added by ${safeLine(v.created_by)}`);
    }
    if (l.more) lines.push("(more links in the web app)");
    if (l.staged) lines.push(`${l.staged} link${l.staged === 1 ? "" : "s"} added by apps wait${l.staged === 1 ? "s" : ""} for the owner's review in the web app`);
    return lines.join("\n");
  }

  static formatRemoved(r: { removed: boolean; link: Link | null }, id: string): string {
    return r.removed ? `removed link [${id}]` : `no link [${id}]: it was already removed, or never existed; nothing changed`;
  }
}
