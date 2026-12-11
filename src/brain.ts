// The brain: memories, cues, wake, sweep and recall for ONE account.
//
// Every method runs against the service-role client, so every query here
// filters by this.ownerId itself. Never add a query without that filter.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Embedder } from "./embeddings.js";
import { toPgVector } from "./embeddings.js";
import { clampUnit, effectiveStrength, humanGap, normalizeText } from "./text.js";

export type MemoryType = "episodic" | "semantic" | "procedural";

export interface MemoryInput {
  summary: string;
  body?: string | null;
  type?: MemoryType;
  cues: string[];
  salience?: number;
  remind_at?: string | null;     // ISO time: also fire once, after this time
  remind_until?: string | null;  // optional end of that reminder window
}

export interface Memory {
  id: string;
  actor: string;
  type: MemoryType;
  summary: string;
  body: string | null;
  salience: number;
  strength: number;
  fire_count: number;
  status: "active" | "archived";
  created_at: string;
  updated_at: string;
  last_fired_at: string | null;
  cues?: { id: string; kind: "semantic" | "temporal"; cue_text: string; auto: boolean; fires_after: string | null; fires_until: string | null; fired_at: string | null }[];
}

export interface RecallHit {
  id: string;
  summary: string;
  type: MemoryType;
  actor: string;
  matched_cue: string;
  match: "exact" | "semantic";
  similarity: number | null;
  score: number;
}

export interface Reminder { id: string; summary: string; cue: string }

export interface BrainOptions {
  semanticThreshold: number;
  sweepLimit: number;
  maxMemories?: number; // 0 or undefined = no limit (a hook for plan limits)
}

export interface BrainSettings { paused: boolean; onboarded: boolean }

export interface WakeResult {
  /** null while memory is paused: no session is recorded. */
  session_id: string | null;
  now: string;
  last_session: { at: string; actor: string; gap_seconds: number } | null;
  /** null while memory is paused. */
  memory_count: number | null;
  standing_rules: { id: string; summary: string }[];
  reminders: Reminder[];
  paused: boolean;
}

export class BrainError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = "BrainError"; }
}

const MEMORY_COLUMNS = "id, actor, type, summary, body, salience, strength, fire_count, status, created_at, updated_at, last_fired_at";
const MAX_CUES = 12;
const CUE_COLUMNS = "id, kind, cue_text, auto, fires_after, fires_until, fired_at";

/** PostgREST returns at most max_rows (1000 by default) rows per request, and
 *  cuts the rest off silently. Read every page so nothing is lost. The query
 *  must have a stable order. */
export const PAGE_SIZE = 1000;
export async function pageAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  context: string,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    fail(context, error);
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) return all;
  }
}

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

export class Brain {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private embedder: Embedder,
    private opts: BrainOptions,
  ) {}

  // ------------------------------------------------------------- settings
  async settings(): Promise<BrainSettings> {
    const { data, error } = await this.db.from("brain_settings").select("paused, onboarded")
      .eq("owner_id", this.ownerId).maybeSingle();
    fail("read settings", error);
    return { paused: !!data?.paused, onboarded: !!data?.onboarded };
  }

  async updateSettings(patch: Partial<BrainSettings>): Promise<BrainSettings> {
    const current = await this.settings();
    const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => typeof v === "boolean")) };
    const { error } = await this.db.from("brain_settings").upsert({
      owner_id: this.ownerId, paused: next.paused, onboarded: next.onboarded, updated_at: new Date().toISOString(),
    }, { onConflict: "owner_id" });
    fail("save settings", error);
    return next;
  }

  private async assertNotPaused() {
    if ((await this.settings()).paused)
      throw new BrainError("memory is paused by its owner, so nothing was saved. They can resume it in the web app.", 423);
  }

  /** For AI apps: while paused, nothing is recalled or changed. The owner can
   *  still use the web app. */
  async assertAwake() {
    if ((await this.settings()).paused)
      throw new BrainError("memory is paused by its owner: nothing can be recalled or saved until they resume it in the web app.", 423);
  }

  // ------------------------------------------------------------- wake
  async wake(actor: string, now = new Date(), opts: { readOnly?: boolean } = {}): Promise<WakeResult> {
    // While paused, an app learns only that memory is paused: no count, no
    // last session, no rules or reminders, and no session is recorded.
    if ((await this.settings()).paused)
      return { session_id: null, now: now.toISOString(), last_session: null, memory_count: null,
        standing_rules: [], reminders: [], paused: true };
    const { data: prev, error: prevErr } = await this.db.from("brain_sessions")
      .select("started_at, actor").eq("owner_id", this.ownerId)
      .order("started_at", { ascending: false }).limit(1);
    fail("read last session", prevErr);
    const { data: session, error } = await this.db.from("brain_sessions")
      .insert({ owner_id: this.ownerId, actor, started_at: now.toISOString() })
      .select("id").single();
    fail("start session", error);

    const { count, error: countErr } = await this.db.from("memories")
      .select("id", { count: "exact", head: true }).eq("owner_id", this.ownerId).eq("status", "active");
    fail("count memories", countErr);

    const { data: rules, error: rulesErr } = await this.db.from("memories")
      .select("id, summary").eq("owner_id", this.ownerId).eq("status", "active").eq("type", "procedural")
      .gte("salience", 0.7).order("salience", { ascending: false }).limit(8);
    fail("read standing rules", rulesErr);

    const reminders = await this.dueReminders(now, !opts.readOnly);
    if (opts.readOnly && reminders.length) {
      // Not spent by a read-only app, but not repeated in this chat either.
      const { error: recErr } = await this.db.from("session_recalls").upsert(
        reminders.map(r => ({ session_id: session!.id, memory_id: r.id, owner_id: this.ownerId })),
        { onConflict: "session_id,memory_id", ignoreDuplicates: true });
      fail("note session recalls", recErr);
    }
    const last = prev?.[0];
    return {
      session_id: session!.id as string,
      now: now.toISOString(),
      last_session: last ? {
        at: last.started_at as string,
        actor: last.actor as string,
        gap_seconds: Math.max(0, (now.getTime() - new Date(last.started_at).getTime()) / 1000),
      } : null,
      memory_count: count ?? 0,
      standing_rules: (rules ?? []) as { id: string; summary: string }[],
      reminders,
      paused: false,
    };
  }

  static formatWake(w: WakeResult, roomLine: string | null): string {
    if (w.paused)
      return [`now: ${w.now}`,
        "memory is PAUSED by its owner: nothing will be recalled or saved until they resume it in the web app."].join("\n");
    const lines = [`now: ${w.now}`, `session_id: ${w.session_id}`];
    lines.push(w.last_session
      ? `last session: ${humanGap(w.last_session.gap_seconds)} ago (${w.last_session.actor})`
      : "last session: none, this is the first");
    lines.push(`memories: ${w.memory_count} active`);
    if (w.standing_rules.length) {
      lines.push("standing rules:");
      for (const r of w.standing_rules) lines.push(`- [${r.id}] ${r.summary}`);
    }
    if (w.reminders.length) {
      lines.push("reminders due:");
      for (const r of w.reminders) lines.push(`- [${r.id}] ${r.summary}`);
    }
    if (roomLine) lines.push(roomLine);
    lines.push("Pass session_id to brain_sweep with each user message.");
    return lines.join("\n");
  }

  // ------------------------------------------------------------- write
  async write(actor: string, inputs: MemoryInput[]): Promise<{ id: string; summary: string; merged: boolean }[]> {
    if (!inputs.length) throw new BrainError("memories must hold at least one memory");
    if (inputs.length > 100) throw new BrainError("write at most 100 memories per call");
    await this.assertNotPaused();
    if (this.opts.maxMemories) {
      const { count, error: cErr } = await this.db.from("memories").select("id", { count: "exact", head: true })
        .eq("owner_id", this.ownerId).eq("status", "active");
      fail("count memories", cErr);
      if ((count ?? 0) + inputs.length > this.opts.maxMemories)
        throw new BrainError(`this brain holds at most ${this.opts.maxMemories} active memories; archive some first`, 403);
    }
    const results: { id: string; summary: string; merged: boolean }[] = [];
    for (const raw of inputs) {
      const summary = (raw.summary ?? "").trim();
      if (!summary) throw new BrainError("every memory needs a summary");
      if (summary.length > 500) throw new BrainError("summary is longer than 500 characters; put detail in body");
      const body = raw.body?.trim() || null;
      if (body && body.length > 20000) throw new BrainError("body is longer than 20000 characters");
      const type: MemoryType = raw.type ?? "semantic";
      if (!["episodic", "semantic", "procedural"].includes(type)) throw new BrainError(`unknown type ${type}`);
      const cueTexts = dedupe((raw.cues ?? []).map(c => String(c).trim()).filter(Boolean));
      if (!cueTexts.length) throw new BrainError(`memory "${summary.slice(0, 60)}" needs at least one cue`);
      if (cueTexts.length > MAX_CUES) throw new BrainError(`at most ${MAX_CUES} cues per memory`);
      if (cueTexts.some(c => c.length > 200)) throw new BrainError("each cue must be 200 characters or fewer");
      const remindAt = parseTime(raw.remind_at, "remind_at");
      const remindUntil = parseTime(raw.remind_until, "remind_until");
      if (remindUntil && !remindAt) throw new BrainError("remind_until needs remind_at");
      const salience = clampUnit(raw.salience, 0.5);
      const summaryNorm = normalizeText(summary);

      // Same summary as an active memory: merge into it instead of duplicating.
      const { data: existing, error: exErr } = await this.db.from("memories")
        .select("id, body, salience").eq("owner_id", this.ownerId).eq("status", "active")
        .eq("summary_norm", summaryNorm).limit(1);
      fail("look for duplicate", exErr);

      let id: string;
      let merged = false;
      if (existing?.length) {
        id = existing[0].id;
        merged = true;
        const { error: upErr } = await this.db.from("memories").update({
          body: body ?? existing[0].body,
          salience: Math.max(salience, Number(existing[0].salience)),
        }).eq("owner_id", this.ownerId).eq("id", id);
        fail("merge memory", upErr);
      } else {
        const { data, error: insErr } = await this.db.from("memories").insert({
          owner_id: this.ownerId, actor, type, summary, summary_norm: summaryNorm, body,
          salience, strength: 0.4 + 0.4 * salience,
        }).select("id").single();
        fail("save memory", insErr);
        id = data!.id;
      }

      // Only add cues this memory does not have yet.
      const { data: haveRows, error: haveErr } = await this.db.from("memory_cues")
        .select("cue_norm").eq("owner_id", this.ownerId).eq("memory_id", id).eq("kind", "semantic");
      fail("read cues", haveErr);
      const have = new Set((haveRows ?? []).map(r => r.cue_norm as string));
      // The summary itself is always a cue too, so recall works by meaning
      // even when the hand-picked cues miss the words a future chat uses.
      const fresh: { text: string; auto: boolean }[] = [];
      if (!have.has(summaryNorm)) { fresh.push({ text: summary.slice(0, 200), auto: true }); have.add(summaryNorm); }
      for (const c of cueTexts) if (!have.has(normalizeText(c))) fresh.push({ text: c, auto: false });
      const vectors = await this.embedder.embedMany(fresh.map(f => f.text));
      const rows: Record<string, unknown>[] = fresh.map((cue, i) => ({
        memory_id: id, owner_id: this.ownerId, kind: "semantic", auto: cue.auto,
        cue_text: cue.text, cue_norm: normalizeText(cue.text), embedding: toPgVector(vectors[i]),
      }));
      if (remindAt) rows.push({
        memory_id: id, owner_id: this.ownerId, kind: "temporal", cue_text: `reminder at ${remindAt}`,
        cue_norm: "", fires_after: remindAt, fires_until: remindUntil, auto: false, embedding: null,
      });
      if (rows.length) {
        const { error: cueErr } = await this.db.from("memory_cues").insert(rows);
        if (cueErr && !merged) {
          await this.db.from("memories").delete().eq("owner_id", this.ownerId).eq("id", id);
        }
        fail("save cues", cueErr);
      }
      results.push({ id, summary, merged });
    }
    return results;
  }

  // ------------------------------------------------------------- sweep
  /** Passive recall for one user message. Wakes only memories whose cues the
   *  message touches; returns nothing when nothing matches. */
  async sweep(message: string, sessionId: string | null, now = new Date(), opts: { dryRun?: boolean; readOnly?: boolean } = {}) {
    if (!opts.dryRun && (await this.settings()).paused)
      return { now: now.toISOString(), hits: [] as RecallHit[], reminders: [] as Reminder[], embedding_error: null as string | null, paused: true };
    const text = (message ?? "").slice(0, 8000);
    let embedding: number[] | null = null;
    let embeddingError: string | null = null;
    try {
      [embedding] = await this.embedder.embedMany([text]);
    } catch (err) {
      embeddingError = err instanceof Error ? err.message : String(err);
    }
    const { data, error } = await this.db.rpc("brain_match_cues", {
      p_owner: this.ownerId,
      p_embedding: embedding ? toPgVector(embedding) : null,
      p_message_norm: normalizeText(text),
      p_threshold: this.opts.semanticThreshold,
      p_limit: this.opts.sweepLimit * 3,
    });
    fail("match cues", error);

    let hits: RecallHit[] = (data ?? []).map((r: any) => {
      const activation = r.exact ? 1 : Number(r.similarity);
      const lastActive = new Date(r.last_fired_at ?? r.created_at);
      const eff = effectiveStrength(Number(r.strength), lastActive, now);
      return {
        id: r.memory_id, summary: r.summary, type: r.type, actor: r.actor,
        matched_cue: r.cue_text, match: r.exact ? "exact" : "semantic",
        similarity: r.similarity === null ? null : Number(Number(r.similarity).toFixed(3)),
        score: activation * (0.85 + 0.15 * eff) + 0.05 * Number(r.salience),
      } as RecallHit;
    });
    hits.sort((a, b) => (a.match === b.match ? b.score - a.score : a.match === "exact" ? -1 : 1));

    // Inside one session, do not surface the same memory twice.
    let validSession: string | null = null;
    if (sessionId && isUuid(sessionId)) {
      const { data: s } = await this.db.from("brain_sessions").select("id")
        .eq("owner_id", this.ownerId).eq("id", sessionId).maybeSingle();
      validSession = s?.id ?? null;
    }
    if (validSession && hits.length) {
      const { data: seen, error: seenErr } = await this.db.from("session_recalls").select("memory_id")
        .eq("owner_id", this.ownerId).eq("session_id", validSession).in("memory_id", hits.map(h => h.id));
      fail("read session recalls", seenErr);
      const seenIds = new Set((seen ?? []).map(r => r.memory_id as string));
      hits = hits.filter(h => !seenIds.has(h.id));
    }
    hits = hits.slice(0, this.opts.sweepLimit);

    // A read-only connection leaves memories and reminders as they are: it does
    // not strengthen what it recalls or use up a reminder. It still notes what
    // this chat has seen, so the same thing isn't repeated on every message.
    let reminders: Reminder[] = opts.dryRun ? [] : await this.dueReminders(now, !opts.readOnly);
    if (opts.readOnly && validSession && reminders.length) {
      const { data: seenR, error: seenRErr } = await this.db.from("session_recalls").select("memory_id")
        .eq("owner_id", this.ownerId).eq("session_id", validSession).in("memory_id", reminders.map(r => r.id));
      fail("read session recalls", seenRErr);
      const seenIds = new Set((seenR ?? []).map(r => r.memory_id as string));
      reminders = reminders.filter(r => !seenIds.has(r.id));
    }
    const noted = [...hits.map(h => h.id), ...(opts.readOnly ? reminders.map(r => r.id) : [])];
    if (hits.length && !opts.dryRun && !opts.readOnly) {
      const { error: touchErr } = await this.db.rpc("brain_touch_memories", { p_owner: this.ownerId, p_ids: hits.map(h => h.id) });
      fail("strengthen memories", touchErr);
    }
    if (noted.length && !opts.dryRun) {
      const ids = [...new Set(noted)];
      if (validSession) {
        const { error: recErr } = await this.db.from("session_recalls").upsert(
          ids.map(id => ({ session_id: validSession, memory_id: id, owner_id: this.ownerId })),
          { onConflict: "session_id,memory_id", ignoreDuplicates: true });
        fail("note session recalls", recErr);
      }
    }
    return { now: now.toISOString(), hits, reminders, embedding_error: embeddingError, paused: false };
  }

  static formatSweep(s: Awaited<ReturnType<Brain["sweep"]>>, roomLine: string | null): string {
    const lines = [`now: ${s.now}`];
    if (s.paused) { lines.push("(memory is paused by its owner)"); return lines.join("\n"); }
    if (s.hits.length) {
      lines.push("recalled:");
      for (const h of s.hits) {
        const how = h.match === "exact" ? "exact cue" : `semantic ${h.similarity}`;
        lines.push(`- [${h.id}] ${h.summary} (${h.type}; cue "${h.matched_cue}", ${how})`);
      }
      lines.push("Use brain_recall with an id for the full memory.");
    }
    if (s.reminders.length) {
      lines.push("reminders due:");
      for (const r of s.reminders) lines.push(`- [${r.id}] ${r.summary}`);
    }
    if (!s.hits.length && !s.reminders.length) lines.push("(nothing woke)");
    if (s.embedding_error) lines.push("(meaning-based recall unavailable right now; exact cues still work)");
    if (roomLine) lines.push(roomLine);
    return lines.join("\n");
  }

  /** Temporal cues whose window has opened fire once and are then spent. */
  private async dueReminders(now: Date, claim = true): Promise<Reminder[]> {
    const iso = now.toISOString();
    const { data, error } = await this.db.from("memory_cues")
      .select("id, memory_id, cue_text, fires_until, memories!inner(summary, status)")
      .eq("owner_id", this.ownerId).eq("kind", "temporal").is("fired_at", null)
      .lte("fires_after", iso).eq("memories.status", "active").limit(20);
    fail("read reminders", error);
    const due = (data ?? []).filter((r: any) => !r.fires_until || r.fires_until >= iso);
    if (!due.length) return [];
    if (!claim) return due.map((r: any) => ({ id: r.memory_id, summary: r.memories.summary, cue: r.cue_text }));
    const { data: claimed, error: upErr } = await this.db.from("memory_cues").update({ fired_at: iso })
      .eq("owner_id", this.ownerId).in("id", due.map((r: any) => r.id)).is("fired_at", null).select("id");
    fail("mark reminders fired", upErr);
    const claimedIds = new Set((claimed ?? []).map(r => r.id as string));
    return due.filter((r: any) => claimedIds.has(r.id)).map((r: any) => ({
      id: r.memory_id, summary: r.memories.summary, cue: r.cue_text,
    }));
  }

  // ------------------------------------------------------------- recall
  async get(id: string): Promise<Memory | null> {
    if (!isUuid(id)) return null;
    const { data, error } = await this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, memory_cues(${CUE_COLUMNS})`)
      .eq("owner_id", this.ownerId).eq("id", id).maybeSingle();
    fail("read memory", error);
    if (!data) return null;
    const { memory_cues, ...rest } = data as any;
    return { ...rest, cues: memory_cues ?? [] } as Memory;
  }

  /** Deliberate search: exact words in summaries or cues, plus meaning. */
  async search(query: string, limit = 10): Promise<RecallHit[]> {
    const q = query.trim().slice(0, 500);
    if (!q) return [];
    const byId = new Map<string, RecallHit>();
    const [vec] = await this.embedder.embedMany([q]).catch(() => [null as unknown as number[]]);
    const { data, error } = await this.db.rpc("brain_match_cues", {
      p_owner: this.ownerId, p_embedding: vec ? toPgVector(vec) : null,
      p_message_norm: normalizeText(q), p_threshold: Math.max(0.2, this.opts.semanticThreshold - 0.15), p_limit: limit,
    });
    fail("search cues", error);
    for (const r of (data ?? []) as any[]) byId.set(r.memory_id, {
      id: r.memory_id, summary: r.summary, type: r.type, actor: r.actor, matched_cue: r.cue_text,
      match: r.exact ? "exact" : "semantic",
      similarity: r.similarity === null ? null : Number(Number(r.similarity).toFixed(3)),
      score: r.exact ? 1 : Number(r.similarity),
    });
    const words = normalizeText(q).split(" ").filter(w => w.length > 2).slice(0, 6);
    if (words.length) {
      const pattern = `%${words.join("%")}%`;
      const { data: textRows, error: textErr } = await this.db.from("memories")
        .select("id, summary, type, actor").eq("owner_id", this.ownerId).eq("status", "active")
        .ilike("summary_norm", pattern).limit(limit);
      fail("search summaries", textErr);
      for (const r of textRows ?? []) if (!byId.has(r.id)) byId.set(r.id, {
        id: r.id, summary: r.summary, type: r.type, actor: r.actor, matched_cue: "(summary text)",
        match: "exact", similarity: null, score: 0.9,
      });
    }
    return [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async list(opts: { status?: "active" | "archived"; query?: string; limit?: number; offset?: number } = {}) {
    let q = this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, memory_cues(${CUE_COLUMNS})`, { count: "exact" })
      .eq("owner_id", this.ownerId).eq("status", opts.status ?? "active");
    const words = normalizeText(opts.query ?? "").split(" ").filter(Boolean).slice(0, 6);
    if (words.length) q = q.ilike("summary_norm", `%${words.join("%")}%`);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const { data, error, count } = await q.order("created_at", { ascending: false }).range(offset, offset + limit - 1);
    fail("list memories", error);
    return {
      total: count ?? 0,
      memories: (data ?? []).map((d: any) => { const { memory_cues, ...rest } = d; return { ...rest, cues: memory_cues ?? [] }; }) as Memory[],
    };
  }

  async update(id: string, patch: { summary?: string; body?: string | null; type?: MemoryType; salience?: number; cues?: string[]; status?: "active" | "archived" }) {
    const current = await this.get(id);
    if (!current) throw new BrainError("memory not found", 404);
    const row: Record<string, unknown> = {};
    let newSummary: string | null = null;
    if (patch.summary !== undefined) {
      const s = patch.summary.trim();
      if (!s || s.length > 500) throw new BrainError("summary must be 1 to 500 characters");
      row.summary = s; row.summary_norm = normalizeText(s);
      if (s !== current.summary) newSummary = s;
    }
    if (patch.body !== undefined) row.body = patch.body?.trim() || null;
    if (patch.type !== undefined) {
      if (!["episodic", "semantic", "procedural"].includes(patch.type)) throw new BrainError("unknown type");
      row.type = patch.type;
    }
    if (patch.salience !== undefined) row.salience = clampUnit(patch.salience, current.salience);
    if (patch.status !== undefined) {
      if (patch.status !== "active" && patch.status !== "archived") throw new BrainError("unknown status");
      row.status = patch.status;
    }
    if (Object.keys(row).length) {
      const { error } = await this.db.from("memories").update(row).eq("owner_id", this.ownerId).eq("id", id);
      if (error?.code === "23505") throw new BrainError("another active memory already has this summary", 409);
      fail("update memory", error);
    }
    if (patch.cues) {
      const cues = dedupe(patch.cues.map(c => String(c).trim()).filter(Boolean));
      if (!cues.length || cues.length > MAX_CUES) throw new BrainError(`a memory needs 1 to ${MAX_CUES} cues`);
      if (cues.some(c => c.length > 200)) throw new BrainError("each cue must be 200 characters or fewer");
      const vectors = await this.embedder.embedMany(cues);
      const { error: delErr } = await this.db.from("memory_cues").delete()
        .eq("owner_id", this.ownerId).eq("memory_id", id).eq("kind", "semantic").eq("auto", false);
      fail("replace cues", delErr);
      const { error: insErr } = await this.db.from("memory_cues").insert(cues.map((c, i) => ({
        memory_id: id, owner_id: this.ownerId, kind: "semantic", cue_text: c, cue_norm: normalizeText(c),
        embedding: toPgVector(vectors[i]),
      })));
      fail("save cues", insErr);
    }
    if (newSummary) {
      const [vec] = await this.embedder.embedMany([newSummary.slice(0, 200)]);
      const { error: delErr } = await this.db.from("memory_cues").delete()
        .eq("owner_id", this.ownerId).eq("memory_id", id).eq("auto", true);
      fail("replace summary cue", delErr);
      const { error: insErr } = await this.db.from("memory_cues").insert({
        memory_id: id, owner_id: this.ownerId, kind: "semantic", auto: true, cue_text: newSummary.slice(0, 200),
        cue_norm: normalizeText(newSummary.slice(0, 200)), embedding: toPgVector(vec),
      });
      fail("save summary cue", insErr);
    }
    return (await this.get(id))!;
  }

  async archive(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.from("memories").update({ status: "archived" })
      .eq("owner_id", this.ownerId).eq("id", id).select("id");
    fail("archive memory", error);
    return (data ?? []).length > 0;
  }

  async remove(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.from("memories").delete()
      .eq("owner_id", this.ownerId).eq("id", id).select("id");
    fail("delete memory", error);
    return (data ?? []).length > 0;
  }

  /** Bring back memories from a file made by exportAll (or a hand-written list). */
  async importMemories(data: unknown): Promise<{ imported: number; merged: number; skipped: number }> {
    const list: any[] = Array.isArray(data) ? data : Array.isArray((data as any)?.memories) ? (data as any).memories : [];
    if (!list.length) throw new BrainError("the file holds no memories");
    if (list.length > 5000) throw new BrainError("import at most 5000 memories at a time");
    const inputs: MemoryInput[] = [];
    let skipped = 0;
    for (const m of list) {
      const summary = typeof m?.summary === "string" ? m.summary.trim() : "";
      const cueSource: any[] = Array.isArray(m?.cues) ? m.cues : Array.isArray(m?.memory_cues) ? m.memory_cues : [];
      const cues = cueSource
        .filter(c => typeof c === "string" || (c?.kind !== "temporal" && !c?.auto))
        .map(c => (typeof c === "string" ? c : c?.cue_text)).filter((c): c is string => typeof c === "string" && !!c.trim());
      if (!summary || summary.length > 500 || (m?.status && m.status !== "active")) { skipped++; continue; }
      inputs.push({
        summary, body: typeof m.body === "string" ? m.body : null,
        type: ["episodic", "semantic", "procedural"].includes(m.type) ? m.type : "semantic",
        cues: cues.length ? cues.slice(0, MAX_CUES) : [summary.slice(0, 200)],
        salience: typeof m.salience === "number" ? m.salience : 0.5,
      });
    }
    let imported = 0, merged = 0;
    for (let i = 0; i < inputs.length; i += 50) {
      for (const r of await this.write("import", inputs.slice(i, i + 50))) r.merged ? merged++ : imported++;
    }
    return { imported, merged, skipped };
  }

  async exportAll() {
    const memories = await pageAll<Record<string, unknown>>((from, to) => this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, memory_cues(kind, cue_text, auto, fires_after, fires_until, fired_at)`)
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export memories");
    return { exported_at: new Date().toISOString(), format: "selective-memory-brain/v2", count: memories.length, memories };
  }

  static formatMemory(m: Memory): string {
    const lines = [
      `[${m.id}] ${m.summary}`,
      `type: ${m.type} | written by: ${m.actor} | status: ${m.status} | strength: ${m.strength.toFixed(2)} | recalled ${m.fire_count} times`,
      `created: ${m.created_at}${m.last_fired_at ? ` | last recalled: ${m.last_fired_at}` : ""}`,
    ];
    const sem = (m.cues ?? []).filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text);
    if (sem.length) lines.push(`cues: ${sem.join(" | ")}`);
    for (const c of (m.cues ?? []).filter(c => c.kind === "temporal"))
      lines.push(`reminder: after ${c.fires_after}${c.fires_until ? ` until ${c.fires_until}` : ""}${c.fired_at ? " (already fired)" : ""}`);
    if (m.body) lines.push("", m.body);
    return lines.join("\n");
  }
}

export function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const i of items) { const k = normalizeText(i); if (k && !seen.has(k)) { seen.add(k); out.push(i); } }
  return out;
}

function parseTime(v: string | null | undefined, name: string): string | null {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new BrainError(`${name} must be an ISO date-time such as 2027-01-31T09:00:00Z`);
  return d.toISOString();
}
