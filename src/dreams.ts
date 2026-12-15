// Dreams: guesses about which memories belong together, for the owner to judge.
//
// A dream pass notices pairs of active memories that are close in meaning (by
// the embeddings recall already keeps, with no model call and no new cost)
// but share no cue and have no link. Each becomes a proposal in the owner's
// Review inbox, labelled as a guess. A proposal is not a link and not a
// memory: sweep, recall, search and the graph never see it, and it
// strengthens nothing. Only the owner, in the web app, can approve one; then
// it becomes an ordinary related link. Proposals always wait for the owner,
// whether or not they review what apps write.
//
// Like the brain, every query here runs with the service role and filters by
// this.ownerId itself; the database functions take the same owner id.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BrainError, isUuid, pageAll, type Brain } from "./brain.js";
import { LINKS_PER_MEMORY, type LinkRow } from "./neighbors.js";
import type { DreamConfig } from "./config.js";

export type DreamKind = "related" | "duplicate";

export interface DreamProposal {
  id: string;
  a_id: string;
  b_id: string;
  kind: DreamKind;
  score: number;
  reason: string;
  status: "pending" | "approved" | "rejected";
  created_by: string;
  created_at: string;
  decided_at: string | null;
  link_id: string | null;
}

/** A proposal as the Review inbox shows it: both memories, marked when archived. */
export interface DreamView extends DreamProposal {
  bulk_eligible: boolean;
  a: { id: string; summary: string; status: string };
  b: { id: string; summary: string; status: string };
}

export type DreamOutcome = "staged" | "nothing_new" | "inbox_full" | "too_few";

export interface DreamPass {
  outcome: DreamOutcome;
  /** Memories the pass compared. */
  scanned: number;
  /** Proposals this pass staged. */
  created: number;
  /** Proposals that were already waiting before this pass. */
  already_pending: number;
  /** Proposals waiting now. */
  pending: number;
  proposals: DreamProposal[];
}

const COLUMNS = "id, a_id, b_id, kind, score, reason, status, created_by, created_at, decided_at, link_id";

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

export class Dreams {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private brain: Pick<Brain, "settings">,
    private cfg: DreamConfig,
    /** Links one account may hold, passed on to the link an approval makes. */
    private maxLinks: number,
  ) {}

  private async assertNotPaused(what: string) {
    if ((await this.brain.settings()).paused)
      throw new BrainError(`memory is paused by its owner, so ${what}. They can resume it in the web app.`, 423);
  }

  /** One bounded pass. Stages proposals only; links, merges and recalls nothing. */
  async pass(actor: string): Promise<DreamPass> {
    await this.assertNotPaused("no dream pass ran");
    const { data, error } = await this.db.rpc("brain_dream_pass", {
      p_owner: this.ownerId, p_actor: actor.slice(0, 64) || "unknown",
      p_threshold: this.cfg.threshold, p_dup_threshold: this.cfg.duplicateThreshold,
      p_max_scan: this.cfg.maxScan, p_max_new: this.cfg.maxNew, p_max_pending: this.cfg.maxPending,
      p_min_memories: this.cfg.minMemories,
    });
    fail("dream pass", error);
    const r = data as DreamPass;
    return { ...r, proposals: (r.proposals ?? []).map(p => ({ ...p, score: Number(p.score) })) };
  }

  async pendingCount(): Promise<number> {
    const { count, error } = await this.db.from("dream_proposals").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "pending");
    fail("count dreams", error);
    return count ?? 0;
  }

  /** Proposals waiting for the owner, closest first, with both memories. */
  async pending(limit = 100): Promise<DreamView[]> {
    const { data, error } = await this.db.from("dream_proposals").select(COLUMNS)
      .eq("owner_id", this.ownerId).eq("status", "pending")
      .order("score", { ascending: false }).order("created_at").order("id").limit(Math.min(Math.max(limit, 1), 200));
    fail("list dreams", error);
    const rows = (data ?? []) as DreamProposal[];
    const ids = [...new Set(rows.flatMap(p => [p.a_id, p.b_id]))];
    const mems = new Map<string, { id: string; summary: string; status: string }>();
    if (ids.length) {
      const { data: ms, error: mErr } = await this.db.from("memories").select("id, summary, status")
        .eq("owner_id", this.ownerId).in("id", ids);
      fail("read dreamt memories", mErr);
      for (const m of ms ?? []) mems.set(m.id, m as any);
    }
    // Check even staged links outside the Review page or current filter.
    // review_bulk repeats this check under lock before any writes.
    const staged = rows.length ? await pageAll<{ from_id: string; to_id: string }>((from, to) =>
      this.db.from("memory_links").select("from_id, to_id")
        .eq("owner_id", this.ownerId).eq("status", "staged").eq("type", "related")
        .in("from_id", [...new Set(rows.map(p => p.a_id))]).order("id").range(from, to),
      "check staged dream links") : [];
    const conflicts = new Set(staged.map(l => l.from_id + ":" + l.to_id));
    const out: DreamView[] = [];
    for (const p of rows) {
      const a = mems.get(p.a_id), b = mems.get(p.b_id);
      if (a && b) out.push({
        ...p, score: Number(p.score), a, b,
        bulk_eligible: (p.kind === "related" || p.kind === "duplicate") && !conflicts.has(p.a_id + ":" + p.b_id),
      });
    }
    return out;
  }

  /** The owner approves a proposal: it becomes one related link, through the
   *  same rules and caps as any link. Approving it again returns that link. */
  async approve(id: string, actor = "web"): Promise<{ proposal: DreamProposal; link: LinkRow; existed: boolean }> {
    await this.assertNotPaused("the dream was not approved");
    const gone = "no dream with that id waiting for review (if one of its memories was deleted, the dream went with it)";
    if (!isUuid(String(id))) throw new BrainError(gone, 404);
    const { data, error } = await this.db.rpc("dream_approve", {
      p_owner: this.ownerId, p_id: id, p_actor: actor.slice(0, 64) || "web",
      p_max_per_memory: LINKS_PER_MEMORY, p_max_per_account: this.maxLinks,
    });
    fail("approve dream", error);
    const r = data as { outcome: string; proposal?: DreamProposal; link?: LinkRow };
    switch (r.outcome) {
      case "approved": return { proposal: r.proposal!, link: r.link!, existed: false };
      case "already":
        if (!r.link) throw new BrainError("this dream was approved, but the link it made has since been removed", 409);
        return { proposal: r.proposal!, link: r.link, existed: true };
      case "rejected": throw new BrainError("this dream was rejected, so it can't be approved", 409);
      case "not_found": throw new BrainError(gone, 404);
      case "staged_memory": throw new BrainError("one of those memories waits for review; approve it first", 409);
      case "memory_cap": throw new BrainError(`a memory holds at most ${LINKS_PER_MEMORY} links; remove some first`, 403);
      case "account_cap": throw new BrainError(`this brain holds at most ${this.maxLinks} links; remove some first`, 403);
      default: throw new Error(`approve dream: unexpected outcome ${r.outcome}`);
    }
  }

  /** The owner turns a proposal down. The pair is never proposed again. */
  async reject(id: string): Promise<boolean> {
    if (!isUuid(String(id))) return false;
    const { data, error } = await this.db.from("dream_proposals")
      .update({ status: "rejected", decided_at: new Date().toISOString() })
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "pending").select("id");
    fail("reject dream", error);
    return !!data?.length;
  }

  // ------------------------------------------------------------ formatting
  static formatPass(r: DreamPass, cfg: Pick<DreamConfig, "minMemories" | "maxPending">): string {
    const waiting = `${r.pending} dream${r.pending === 1 ? "" : "s"} now wait${r.pending === 1 ? "s" : ""} for the owner's review in the web app.`;
    const head = (() => {
      switch (r.outcome) {
        case "too_few": return `not enough memories yet: a dream pass needs at least ${cfg.minMemories} active memories and found ${r.scanned}. Nothing was staged.`;
        case "inbox_full": return `nothing staged: ${r.already_pending} dreams already wait for review (at most ${cfg.maxPending}). The owner can approve or reject them in the web app.`;
        case "nothing_new": return `compared ${r.scanned} memories and found nothing new to propose. ${r.already_pending} already pending.`;
        default: return `compared ${r.scanned} memories and staged ${r.created} new dream${r.created === 1 ? "" : "s"} (${r.already_pending} already pending).`;
      }
    })();
    // Apps learn only counts: what a dream proposes is for the owner to see.
    const lines = [head];
    lines.push("Dreams are guesses, not facts: nothing was linked, merged or changed. " + (r.outcome === "too_few" ? "" : waiting));
    return lines.join("\n").trim();
  }
}
