// The read-only reports for ONE account: status, timeline, deep and cue
// audit. Moved out of brain.ts unchanged (split PR 5); Brain keeps them as
// one-line delegates. They only read: nothing here strengthens, changes or
// archives a memory.
//
// Like the brain, every query here runs with the service-role client and
// filters by this.ownerId itself. Never add a query without that filter.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Brain } from "./brain.js";
import { fail, neverApproved, pageAll } from "./brain-core.js";
import { cueHistogram, gradeDecay, type CueAudit, type DeepMemory, type StatusReport } from "./maintenance.js";

/** What the reports need from the brain they report on. */
export interface ReportsHost {
  settings: Brain["settings"];
  stagedCount: Brain["stagedCount"];
  dreamsPending: Brain["dreamsPending"];
  get: Brain["get"];
}

export class BrainReports {
  constructor(private db: SupabaseClient, readonly ownerId: string, private host: ReportsHost) {}

  private settings() { return this.host.settings(); }
  private stagedCount() { return this.host.stagedCount(); }
  private dreamsPending() { return this.host.dreamsPending(); }
  private get(id: string) { return this.host.get(id); }

  async status(now = new Date()): Promise<StatusReport> {
    const settings = await this.settings();
    const empty = { now: now.toISOString(), memories: { active: 0, archived: 0, staged: 0, archived_by_reason: {} },
      strength: { strong: 0, steady: 0, fading: 0 }, decay: gradeDecay(null, now),
      sleep: { last_cycle_at: null, pending_consolidation: 0, last_cycle: null },
      cues: { without_cues: 0, weak_cues: 0, histogram: cueHistogram([]) }, review_writes: settings.review_writes,
      reminders_waiting: 0, dreams_pending: 0, last_session: null, paused: true } as StatusReport;
    if (settings.paused) return empty;
    const strengths = await pageAll<{ strength: number }>((from, to) => this.db.from("memories").select("strength")
      .eq("owner_id", this.ownerId).eq("status", "active").order("id").range(from, to), "read strengths");
    const archived = await pageAll<{ archive_reason: string | null }>((from, to) => this.db.from("memories").select("archive_reason")
      .eq("owner_id", this.ownerId).eq("status", "archived").order("id").range(from, to), "read archive reasons");
    const byReason: Record<string, number> = {};
    for (const a of archived) { const k = a.archive_reason ?? "FORGOTTEN"; byReason[k] = (byReason[k] ?? 0) + 1; }
    const { data: maint, error: mErr } = await this.db.from("brain_maintenance").select("last_decay_at")
      .eq("owner_id", this.ownerId).maybeSingle();
    fail("read maintenance", mErr);
    const { data: cycles, error: cErr } = await this.db.from("sleep_cycles")
      .select("id, actor, started_at, weeks_elapsed, decayed, consolidation, consolidated_at, merged, refuted")
      .eq("owner_id", this.ownerId).order("started_at", { ascending: false }).limit(1);
    fail("read sleep cycles", cErr);
    const { count: pending, error: pErr } = await this.db.from("sleep_cycles").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).in("consolidation", ["pending", "processing"]);
    fail("count pending cycles", pErr);
    // Waiting: not fired, not past the end of its window, on an active memory.
    const { count: reminders, error: rErr } = await this.db.from("memory_cues").select("id, memories!inner(status)", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("kind", "temporal").is("fired_at", null).eq("memories.status", "active")
      .or(`fires_until.is.null,fires_until.gte.${now.toISOString()}`);
    fail("count reminders", rErr);
    const { data: sessions, error: sErr } = await this.db.from("brain_sessions").select("started_at, actor")
      .eq("owner_id", this.ownerId).order("started_at", { ascending: false }).limit(1);
    fail("read last session", sErr);
    const audit = await this.cueAudit(0);
    const staged = await this.stagedCount();
    const dreams = await this.dreamsPending();
    const last = cycles?.[0] as any;
    return {
      now: now.toISOString(),
      memories: { active: strengths.length, archived: archived.length, staged, archived_by_reason: byReason },
      strength: {
        strong: strengths.filter(r => Number(r.strength) >= 0.7).length,
        steady: strengths.filter(r => Number(r.strength) >= 0.3 && Number(r.strength) < 0.7).length,
        fading: strengths.filter(r => Number(r.strength) < 0.3).length,
      },
      decay: gradeDecay((maint?.last_decay_at as string | null) ?? null, now),
      sleep: {
        last_cycle_at: (last?.started_at as string | undefined) ?? null, pending_consolidation: pending ?? 0,
        last_cycle: last ? {
          id: last.id, actor: last.actor, started_at: last.started_at, weeks_elapsed: Number(last.weeks_elapsed),
          decayed: last.decayed, consolidation: last.consolidation,
          consolidated_at: last.consolidated_at, merged: last.merged, refuted: last.refuted,
        } : null,
      },
      cues: { without_cues: audit.without_cues_total, weak_cues: audit.weak_cues_total, histogram: audit.histogram },
      review_writes: settings.review_writes,
      reminders_waiting: reminders ?? 0,
      dreams_pending: dreams,
      last_session: sessions?.[0] ? { at: sessions[0].started_at as string, actor: sessions[0].actor as string } : null,
      paused: false,
    };
  }

  /** Active memories made within windowDays either side of a date, oldest first. */
  async timeline(around: Date, windowDays: number, limit = 100) {
    const lo = new Date(around.getTime() - windowDays * 864e5).toISOString();
    const hi = new Date(around.getTime() + windowDays * 864e5).toISOString();
    const { data, error, count } = await this.db.from("memories").select("id, created_at, type, summary", { count: "exact" })
      .eq("owner_id", this.ownerId).eq("status", "active").gte("created_at", lo).lte("created_at", hi)
      .order("created_at", { ascending: true }).order("id", { ascending: true }).limit(limit + 1);
    fail("read timeline", error);
    const rows = (data ?? []) as { id: string; created_at: string; type: string; summary: string }[];
    // total: every active memory made in the window, not only the ones listed.
    return { rows: rows.slice(0, limit), more: rows.length > limit, total: count ?? rows.length };
  }

  /** One memory with everything about it: its first version, what replaced it
   *  and what it replaced. Reading it does not strengthen it. An app is given
   *  no word the owner never approved (neverApproved). */
  async deep(id: string, opts: { forApp?: boolean } = {}): Promise<DeepMemory | null> {
    const m = await this.get(id);
    if (!m || (opts.forApp && neverApproved(m))) return null;
    const { data: extra, error } = await this.db.from("memories").select("origin_body")
      .eq("owner_id", this.ownerId).eq("id", id).single();
    fail("read first version", error);
    let supersededBy: DeepMemory["superseded_by"] = null;
    if (m.superseded_by) {
      const { data: s } = await this.db.from("memories").select("id, summary")
        .eq("owner_id", this.ownerId).eq("id", m.superseded_by).maybeSingle();
      if (s) supersededBy = { id: s.id, summary: s.summary };
    }
    let before = this.db.from("memories").select("id, summary, archive_reason").eq("owner_id", this.ownerId).eq("superseded_by", id);
    // Left out before they are counted to 50, or they could hide the ones an app may read. As neverApproved.
    if (opts.forApp) before = before.neq("status", "staged").or("status.neq.archived,staged_reason.is.null");
    const { data: replaces, error: rErr } = await before.order("created_at").order("id").limit(50);
    fail("read replaced memories", rErr);
    return {
      id: m.id, summary: m.summary, type: m.type, status: m.status, actor: m.actor, body: m.body,
      origin_body: (extra?.origin_body as string | null) ?? null,
      strength: Number(m.strength), salience: Number(m.salience), valence: Number(m.valence), fire_count: m.fire_count,
      evidence_count: m.evidence_count, claim_kind: m.claim_kind, archive_reason: m.archive_reason, archived_at: m.archived_at,
      created_at: m.created_at, last_fired_at: m.last_fired_at,
      cues: (m.cues ?? []).filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text),
      superseded_by: supersededBy,
      replaces: (replaces ?? []).map(r => ({ id: r.id, summary: r.summary, reason: r.archive_reason })),
    };
  }

  /** How well cued the active memories are. */
  async cueAudit(listLimit = 50): Promise<CueAudit> {
    const memories = await pageAll<{ id: string; summary: string; type: string }>((from, to) => this.db.from("memories")
      .select("id, summary, type").eq("owner_id", this.ownerId).eq("status", "active")
      .order("created_at", { ascending: false }).order("id").range(from, to), "read memories for cue audit");
    const cues = await pageAll<{ memory_id: string }>((from, to) => this.db.from("memory_cues").select("memory_id")
      .eq("owner_id", this.ownerId).eq("kind", "semantic").eq("auto", false).order("id").range(from, to), "read cues for audit");
    const counts = new Map<string, number>();
    for (const c of cues) counts.set(c.memory_id, (counts.get(c.memory_id) ?? 0) + 1);
    const without = memories.filter(m => !counts.get(m.id));
    const weak = memories.filter(m => counts.get(m.id) === 1);
    return {
      active: memories.length,
      histogram: cueHistogram(memories.map(m => counts.get(m.id) ?? 0)),
      without_cues: without.slice(0, listLimit),
      without_cues_total: without.length,
      weak_cues: weak.slice(0, listLimit),
      weak_cues_total: weak.length,
    };
  }
}
