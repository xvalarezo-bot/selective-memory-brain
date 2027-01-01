// The write path: Brain.write, its input checks, the write plan and the
// numbering of distinct summaries. Moved out of brain.ts unchanged (split
// PR 7): Brain keeps write as a one-line delegate, so every caller (the MCP
// tools, the web app, restore, consolidation) goes through it as before.
//
// Every query here filters by this.ownerId itself, as in brain.ts.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Embedder } from "./embeddings.js";
import { toPgVector } from "./embeddings.js";
import type { BrainOptions } from "./brain.js";
import { clampUnit, cueProblem, normalizeText, oneLine } from "./text.js";
import { CLAIM_KINDS, clampSigned, type UnmergedStep } from "./maintenance.js";
import {
  BrainError, MAX_CUES, MemoryChanged, ReauthRequired, cleanCues, fail, isUuid, lineFull, pausedError,
  type BrainSettings, type MemoryInput, type MemoryType, type SavedMemory, type Seen,
} from "./brain-core.js";
import { ChunkStored, ClaimLost, type ChunkReceipt } from "./brain-restore.js";

export interface WriteOptions {
  /** Written by an AI app (not by the owner in the web app or an import): held
   *  for review when the owner has review_writes on. */
  fromApp?: boolean;
  /** Why the memories in supersedes go, once a staged memory is approved. */
  stagedReason?: "SUPERSEDED" | "MERGED";
  /** Overrides who approved what this call writes. By default the owner's own
   *  writes are owner-approved and an app's are not; an import says false and
   *  restores the file's own flag afterwards. */
  ownerApproved?: boolean;
  /** Merge only into a memory with the same summary AND the same body: that
   *  is the same save made again (after a crash, or a retry), so it is handed
   *  back as it is, with no new evidence. A memory with the same summary but
   *  other text is never touched; this one is saved beside it. Closing
   *  summaries use it, so a project or meeting with a similar name can't
   *  overwrite an earlier one's outcome. */
  distinct?: boolean;
  /** The owner's own save from the web app: the memories, by version, whose
   *  details they looked at and mean to replace. One that would lose details
   *  they haven't seen is refused, and what the save lands on is checked again
   *  as it is saved (memory_write_seen). */
  seen?: Seen[];
  /** A chunk of a restore piece: the write and its receipt are saved in one
   *  transaction (import_chunk_write), and only while the piece's claim holds.
   *  `map` turns what each written memory became into the chunk's receipt. */
  chunk?: ChunkReceipt;
  /** A consolidation's merge: the merged memory, the folding of its sources
   *  and the cycle's record of the step are saved in one transaction
   *  (consolidate_merge), once for each place in the plan. If that place is
   *  already recorded, or one of the sources can no longer be merged, nothing
   *  is saved and write returns []. */
  merge?: MergeReceipt;
  /** The caller goes on to act as if what it saves is active (an app closing
   *  a meeting or a project deletes the turns, or clears the board, right
   *  after). An app's write that would wait for review instead, because the
   *  owner has Review on or switched it on while the cues were embedded, is
   *  refused with ReviewCameOn and nothing of it is saved. */
  refuseIfStaged?: boolean;
  /** The supersedes of each memory apply only if it ends up staged: saved
   *  active, it replaces nothing and the caller deals with its sources itself.
   *  Consolidation uses it: a staged merge carries its sources for approval
   *  to fold; an active one is folded at once by consolidate. Decided per
   *  attempt, from the settings the save checks, so Review switched either way
   *  while the write is saving never leaves a merge with the wrong targets. */
  supersedesOnlyIfStaged?: boolean;
}

/** One merge of a consolidation as the sleep cycle records it. `sources` are
 *  the memories it really took in, or for a staged one those that approving
 *  it folds; a step an earlier server recorded has none listed. */
export interface MergeStep { id: string; summary: string; staged: boolean; done: boolean; sources?: string[] }

/** Which merge a write is, and where its step goes. */
export interface MergeReceipt {
  cycle: string; index: number; sources: string[];
  /** Called with the step as it is recorded, by this write or an earlier one. */
  recorded: (step: MergeStep) => void;
  /** Called instead when the merge can no longer be made from all of its
   *  sources: nothing was saved, and the cycle records it as not made. */
  missed: (step: UnmergedStep) => void;
}

/** The sleep cycle a consolidation step belongs to was finished meanwhile. */
export function cycleLost() {
  return new BrainError("that sleep cycle is no longer being consolidated; run brain_sleep for a new one", 409);
}

/** An app's write that the caller needs active would wait for the owner's
 *  review: nothing was saved. Callers say why in their own words. */
export class ReviewCameOn extends BrainError {
  constructor() {
    super("the owner has review on, so this would wait for their approval; nothing was saved. Tell the user; they can finish it in the web app.", 409);
  }
}

/** What the write path needs from Brain: the account's settings. */
export interface WriteHost {
  settings: () => Promise<BrainSettings>;
}

export class BrainWrite {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private embedder: Embedder,
    private opts: BrainOptions,
    private host: WriteHost,
  ) {}

  private settings() { return this.host.settings(); }

  async write(actor: string, inputs: MemoryInput[], opts: WriteOptions = {}): Promise<SavedMemory[]> {
    if (!inputs.length) throw new BrainError("memories must hold at least one memory");
    if (inputs.length > 100) throw new BrainError("write at most 100 memories per call");
    let settings = await this.settings();
    if (settings.paused)
      throw pausedError();
    // The owner's own writes are approved; an app's wait for the owner before
    // a procedural one can become a standing rule.
    const ownerWrite = opts.ownerApproved ?? !opts.fromApp;
    const items = inputs.map(raw => BrainWrite.checkInput(raw));
    // The whole write is saved in one transaction under the account's memory
    // lock, or not at all. Only memories it adds count against the cap: a
    // repeat that merges needs no new slot. If a competing save changed what
    // the plan rests on, the write is planned again from what is there now.
    // The save checks Pause and Review again under its own lock: if the owner
    // switched Review while the cues were embedded, it answers retry, and the
    // write is planned again with the settings as they are now.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) {
        settings = await this.settings();
        if (settings.paused) throw pausedError();
      }
      // With review on, what an AI app writes waits as staged: it can't wake, it
      // changes no active memory, and the memories it replaces stay until approval.
      const reviewStaging = !!opts.fromApp && settings.review_writes;
      if (reviewStaging && opts.refuseIfStaged) throw new ReviewCameOn();
      const plan = await this.planWrite(items, { reviewStaging, ownerWrite, distinct: !!opts.distinct, stagedReason: opts.stagedReason,
        supersedesOnlyIfStaged: !!opts.supersedesOnlyIfStaged, seen: opts.seen });
      let saved: { id: string; merged: boolean; superseded: string[] }[] = [];
      // A repeat of an earlier memory of this same write merged into it.
      const isRepeat = (r: (typeof plan.results)[number]) =>
        !!plan.ops[r.op!] && r.fixed === undefined && plan.results.findIndex(x => x.op === r.op) !== plan.results.indexOf(r);
      if (plan.ops.length) {
        const base = { p_owner: this.ownerId, p_max: this.opts.maxMemories ?? 0, p_actor: actor, p_ops: plan.ops };
        const c = opts.chunk, m = opts.merge;
        const { data, error } = c
          ? await this.db.rpc("import_chunk_write", { ...base, p_run: c.run, p_piece: c.piece, p_chunk: c.chunk, p_claim: c.claim,
              p_map: c.map(plan.results.map(r => r.op === undefined ? { id: r.fixed!.id } : { op: r.op, repeat: isRepeat(r) })) })
          : await this.db.rpc(m ? "consolidate_merge" : opts.seen ? "memory_write_seen" : "memory_write_batch", { ...base, p_app_review: opts.fromApp ? settings.review_writes : null,
              ...(opts.seen ? { p_seen: plan.touched } : {}),
              ...(m ? { p_cycle: m.cycle, p_index: m.index, p_sources: m.sources, p_whole: true } : {}) });
        lineFull(error);
        fail("save memories", error);
        const outcome = (data as { outcome?: string } | null)?.outcome;
        if (outcome === "lost") throw m ? cycleLost() : new ClaimLost();
        if (outcome === "paused") throw pausedError();
        if (outcome === "stored") throw new ChunkStored();
        if (m && (outcome === "saved" || outcome === "recorded")) m.recorded((data as { step: MergeStep }).step);
        if (m && outcome === "recorded") return [];
        if (m && outcome === "missed") { m.missed((data as { unmerged: UnmergedStep }).unmerged); return []; }
        if (outcome === "retry") continue;
        if (outcome === "full")
          throw new BrainError(`this brain holds at most ${this.opts.maxMemories} active memories, so nothing in this write was saved; archive some first`, 403);
        if (outcome !== "saved") throw new BrainError("saving memories returned an unexpected answer", 502);
        saved = (data as { results: typeof saved }).results;
      }
      return plan.results.map(r => {
        if (r.op === undefined) return r.fixed!;
        const s = saved[r.op];
        const held = r.heldBeside ?? (r.heldBesideRef !== undefined ? saved[r.heldBesideRef].id : undefined);
        const repeat = isRepeat(r);
        return { id: s.id, summary: r.summary, merged: s.merged || repeat, superseded: repeat ? [] : s.superseded ?? [], staged: r.staged,
          ...(held ? { held_beside: held } : {}) };
      });
    }
    throw new BrainError("other saves kept changing these memories, so nothing was saved; try again", 409);
  }

  /** One memory of a write, checked before anything is read or saved. It
   *  depends on the input alone, so consolidate asks it about every merge
   *  before a plan starts. */
  static checkInput(raw: MemoryInput) {
    // One line: a newline in a summary could pass for a heading of the
    // server's own output in every other app's sweep.
    const summary = oneLine(raw.summary);
    if (!summary) throw new BrainError("every memory needs a summary");
    if (cueProblem(summary)) throw new BrainError(`memory "${summary.slice(0, 60)}": the summary is always a cue too, and it is only common words; say what the memory is about`);
    if (summary.length > 500) throw new BrainError("summary is longer than 500 characters; put detail in body");
    const body = raw.body?.trim() || null;
    if (body && body.length > 20000) throw new BrainError("body is longer than 20000 characters");
    const type: MemoryType = raw.type ?? "semantic";
    if (!["episodic", "semantic", "procedural"].includes(type)) throw new BrainError(`unknown type ${type}`);
    const cueTexts = cleanCues(raw.cues ?? []);
    if (!cueTexts.length) throw new BrainError(`memory "${summary.slice(0, 60)}" needs at least one cue`);
    if (cueTexts.length > MAX_CUES) throw new BrainError(`at most ${MAX_CUES} cues per memory`);
    if (cueTexts.some(c => c.length > 200)) throw new BrainError("each cue must be 200 characters or fewer");
    const remindAt = parseTime(raw.remind_at, "remind_at");
    const remindUntil = parseTime(raw.remind_until, "remind_until");
    if (remindUntil && !remindAt) throw new BrainError("remind_until needs remind_at");
    const salience = clampUnit(raw.salience, 0.5);
    const valence = raw.valence === undefined || raw.valence === null ? null : clampSigned(raw.valence);
    const claimKind = raw.claim_kind ?? null;
    if (claimKind !== null && !CLAIM_KINDS.includes(claimKind)) throw new BrainError(`claim_kind must be one of ${CLAIM_KINDS.join(", ")}`);
    const supersedes = [...new Set((raw.supersedes ?? []).map(v => String(v).trim()).filter(Boolean))];
    if (supersedes.length > 20) throw new BrainError("a memory can supersede at most 20 others");
    if (supersedes.some(v => !isUuid(v))) throw new BrainError("supersedes takes memory ids");
    return { summary, body, type, cueTexts, remindAt, remindUntil, salience, valence, claimKind, supersedes };
  }

  /** Works out what a write does, memory by memory, as the old one-at-a-time
   *  loop did: a later memory of the same write sees the earlier ones. Reads
   *  only; memory_write_batch saves the plan. */
  private async planWrite(items: ReturnType<typeof BrainWrite.checkInput>[],
    o: { reviewStaging: boolean; ownerWrite: boolean; distinct: boolean; stagedReason?: "SUPERSEDED" | "MERGED"; supersedesOnlyIfStaged?: boolean; seen?: Seen[] }) {
    const touched: { id: string; version: number }[] = [];
    type Planned = { status: "active" | "staged"; norm: string; body: string | null; approved: boolean; cues: Set<string> };
    type Row = { id: string; body: string | null; owner_approved: boolean; ref?: number; type?: string; salience?: number; version?: number };
    const ops: Record<string, unknown>[] = [];
    const planned: Planned[] = []; // one per insert op, by op index (merges leave a hole)
    const archivedHere = new Set<string>();
    const results: { op?: number; fixed?: SavedMemory; summary: string; staged: boolean; heldBeside?: string; heldBesideRef?: number }[] = [];
    const fresh: { op: Record<string, unknown>; text: string; auto: boolean }[] = [];

    // Read once: the plan rests on this read alone, and the save checks its
    // version, so a change that comes after it is planned for again.
    const findSame = async (status: "active" | "staged", norm: string, body: string | null): Promise<Row | null> => {
      // An earlier memory of this write that will be saved under this summary.
      for (let k = 0; k < planned.length; k++) {
        const p = planned[k];
        if (p && p.status === status && p.norm === norm && (!o.distinct || p.body === body))
          return { id: "", body: p.body, owner_approved: p.approved, ref: k };
      }
      const { data, error } = await this.db.from("memories")
        .select("id, body, owner_approved, type, salience, version").eq("owner_id", this.ownerId)
        .eq("status", status).eq("summary_norm", norm).limit(o.distinct ? 50 : 1);
      fail("look for duplicate", error);
      // A distinct save is the same as another only when its body is the same too.
      const row = (data ?? []).find(r => !archivedHere.has(r.id as string) && (!o.distinct || (r.body ?? null) === body));
      return row ? { id: row.id as string, body: row.body ?? null, owner_approved: !!row.owner_approved, type: row.type, salience: Number(row.salience), version: row.version } : null;
    };

    for (const it of items) {
      let summary = it.summary;
      // A distinct save never merges into other text, and an active summary
      // is unique, so one that another memory already uses gets a number:
      // "… (2)", "… (3)". The same save made again lands on the same number.
      if (o.distinct) summary = await this.distinctSummary(summary, it.body,
        planned.filter(Boolean).map(p => ({ norm: p.norm, body: p.body })));
      const norm = normalizeText(summary);
      let staging = o.reviewStaging;
      let approved = o.ownerWrite;
      let existing = await findSame(staging ? "staged" : "active", norm, it.body);
      // The owner writing the same summary as an app's memory they never
      // approved must not approve that memory's unseen text and importance.
      // Theirs waits in Review beside it, where they choose.
      let heldBeside: string | undefined;
      let heldBesideRef: number | undefined;
      if (o.ownerWrite && !staging && existing && !existing.owner_approved) {
        if (existing.ref === undefined) heldBeside = existing.id; else heldBesideRef = existing.ref;
        staging = true;
        approved = false;
        existing = await findSame("staged", norm, it.body);
      }
      let landsOnRule = false;
      const confirmRule = o.ownerWrite && !staging ? this.opts.confirmRule : undefined;
      if ((o.seen || confirmRule) && existing?.id) {
        const on = existing;
        landsOnRule = on.type === "procedural";
        // Saying it again adds to it. A save made on another version of it is refused, whatever it holds
        // now: details taken out on purpose stay out. So is one that would replace details the owner may
        // not have seen, or make a rule more important, which can start it opening every new chat unseen.
        const seen = o.seen?.find(s => s.id === on.id);
        if (o.seen && seen?.version !== on.version
          && (seen || (it.body && on.body && on.body !== it.body) || (landsOnRule && it.salience > on.salience!)))
          throw new MemoryChanged(on.id, "memory_exists");
        touched.push({ id: on.id, version: on.version! });
      }
      // What the owner writes is approved, so a procedural memory is a standing
      // rule at once, and saying a rule again can change its text: both need a
      // recent sign-in (BrainOptions.confirmRule).
      if (confirmRule && (it.type === "procedural" || landsOnRule) && !(await confirmRule())) throw new ReauthRequired();
      // The same save made again: it is already here, exactly as it was saved.
      if (o.distinct && existing) {
        if (existing.ref === undefined)
          results.push({ fixed: { id: existing.id, summary, merged: true, superseded: [], staged: staging, ...(heldBeside ? { held_beside: heldBeside } : {}) }, summary, staged: staging });
        else results.push({ op: existing.ref, summary, staged: staging, heldBeside, heldBesideRef });
        continue;
      }
      // Only add cues the memory does not have yet. The summary itself is
      // always a cue too, so recall works by meaning even when the
      // hand-picked cues miss the words a future chat uses.
      let have: Set<string>;
      if (existing?.ref !== undefined) have = planned[existing.ref].cues;
      else if (existing) {
        const { data: haveRows, error: haveErr } = await this.db.from("memory_cues")
          .select("cue_norm").eq("owner_id", this.ownerId).eq("memory_id", existing.id).eq("kind", "semantic");
        fail("read cues", haveErr);
        have = new Set((haveRows ?? []).map(r => r.cue_norm as string));
      } else have = new Set();
      // What this memory replaces, as this attempt saves it (see supersedesOnlyIfStaged).
      const supersedes = o.supersedesOnlyIfStaged && !staging ? [] : it.supersedes;
      const op: Record<string, unknown> = {
        summary, summary_norm: norm, body: it.body, type: it.type, approved, salience: it.salience,
        strength: 0.4 + 0.4 * it.salience, valence: it.valence, claim_kind: it.claimKind,
        staging, supersedes,
        staged_reason: staging && supersedes.length ? o.stagedReason ?? "SUPERSEDED" : null,
        cues: [] as Record<string, unknown>[],
      };
      if (!have.has(norm)) { fresh.push({ op, text: summary.slice(0, 200), auto: true }); have.add(norm); }
      for (const c of it.cueTexts) {
        const n = normalizeText(c);
        if (!have.has(n)) { fresh.push({ op, text: c, auto: false }); have.add(n); }
      }
      if (it.remindAt) (op.cues as Record<string, unknown>[]).push({
        kind: "temporal", cue_text: `reminder at ${it.remindAt}`, cue_norm: "",
        fires_after: it.remindAt, fires_until: it.remindUntil, auto: false, embedding: null,
      });
      const index = ops.length;
      if (existing) Object.assign(op, { op: "merge", status: staging ? "staged" : "active",
        ...(existing.ref !== undefined ? { ref: existing.ref } : { target: existing.id }) });
      else {
        Object.assign(op, { op: "insert", status: staging ? "staged" : "active" });
        planned[index] = { status: staging ? "staged" : "active", norm, body: it.body, approved, cues: have };
      }
      ops.push(op);
      if (!staging) for (const s of supersedes) archivedHere.add(s);
      // A memory held beside one this write adds gets that one's id once saved.
      results.push({ op: index, summary, staged: staging, heldBeside, heldBesideRef });
    }

    // Cues are embedded before anything is saved, all in one call, so a
    // failing embedder leaves nothing saved.
    const vectors = fresh.length ? await this.embedder.embedMany(fresh.map(f => f.text)) : [];
    if (vectors.length !== fresh.length) throw new BrainError("embedding returned the wrong number of vectors", 502);
    fresh.forEach((f, i) => (f.op.cues as Record<string, unknown>[]).unshift({
      kind: "semantic", auto: f.auto, cue_text: f.text, cue_norm: normalizeText(f.text), embedding: toPgVector(vectors[i]),
    }));
    return { ops, results, touched };
  }

  /** The summary a distinct save uses: the first of "summary", "summary (2)",
   *  "summary (3)"… that no active or staged memory uses, or that one already
   *  holding exactly this body (the same save made again). */
  private async distinctSummary(summary: string, body: string | null,
    inWrite: { norm: string; body: string | null }[] = []): Promise<string> {
    for (let k = 1; k <= 100; k++) {
      const tag = k === 1 ? "" : ` (${k})`;
      const candidate = k === 1 ? summary : `${summary.slice(0, 500 - tag.length).trimEnd()}${tag}`;
      const norm = normalizeText(candidate);
      const { data, error } = await this.db.from("memories").select("body").eq("owner_id", this.ownerId)
        .in("status", ["active", "staged"]).eq("summary_norm", norm).limit(50);
      fail("look for duplicate", error);
      // Earlier memories of the same write count as already here.
      const rows = [...(data ?? []), ...inWrite.filter(p => p.norm === norm)];
      if (!rows.length || rows.some(r => (r.body ?? null) === body)) return candidate;
    }
    throw new BrainError("too many memories already have this summary; give it a more specific one", 409);
  }
}

function parseTime(v: string | null | undefined, name: string): string | null {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new BrainError(`${name} must be an ISO date-time such as 2027-01-31T09:00:00Z`);
  return d.toISOString();
}
