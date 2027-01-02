// Import, restore in pieces and export for ONE account. Moved out of
// brain.ts unchanged (split PR 4): Brain keeps importMemories,
// startImportRun, importRunStatus, importPiece and exportAll as one-line
// delegates, and brain.ts re-exports the limits and types it exported before.
//
// Like the brain, every query here runs with the service-role client and
// filters by this.ownerId itself. Never add a query without that filter.

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Embedder } from "./embeddings.js";
import { toPgVector } from "./embeddings.js";
import type { Brain, BrainOptions } from "./brain.js";
import { BrainError, MAX_CUES, MEMORY_COLUMNS, dedupe, fail, isUuid, pageAll, pausedError, type MemoryInput } from "./brain-core.js";
import { cueProblem, normalizeText, oneLine } from "./text.js";
import { LINK_TYPES, LINKS_PER_MEMORY, SYMMETRIC_LINK_TYPES } from "./neighbors.js";
import { DEFAULT_MAX_MEMORIES } from "./config.js";

const LINK_TYPE_SET: ReadonlySet<string> = new Set(LINK_TYPES);
const SYMMETRIC: ReadonlySet<string> = SYMMETRIC_LINK_TYPES;

/** Where one chunk of a restore piece is saved, and how its receipt reads. */
export interface ChunkReceipt {
  run: string; piece: number; chunk: number; claim: string;
  map: (written: ChunkEntry[]) => ChunkEntry[];
}
/** One memory of a chunk's receipt: one already here (`id`), or the `op`-th
 *  result of the chunk's write (`repeat`: an earlier memory of the same write). */
export type ChunkEntry = { id: string } | { op: number; repeat: boolean };

/** The piece's claim lapsed and another request holds it now. */
export class ClaimLost extends Error {}
/** This chunk's receipt was saved already, by a try this one didn't see: the
 *  piece is sent again, and that try reads the receipt. */
export class ChunkStored extends Error { constructor() { super("part of this piece was saved by another try; send it again"); } }

/** What restore needs from the brain it works for. */
export interface RestoreHost {
  write: Brain["write"];
  assertNotPaused: () => Promise<void>;
}

export class BrainRestore {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private embedder: Embedder,
    private opts: BrainOptions,
    private host: RestoreHost,
  ) {}

  private write(...args: Parameters<Brain["write"]>) { return this.host.write(...args); }
  private assertNotPaused() { return this.host.assertNotPaused(); }

  /** Add an import's cues and reminders to memories already saved. Refused
   *  (423), with nothing added, while memory is paused: a pause waits for an
   *  add under way, so none lands after the owner sees memory paused. */
  private async addImportedCues(rows: Record<string, unknown>[], what: string) {
    const { data, error } = await this.db.rpc("import_cues_add", { p_owner: this.ownerId, p_rows: rows });
    fail(what, error);
    const outcome = (data as { outcome?: string } | null)?.outcome;
    if (outcome === "paused") throw pausedError();
    if (outcome !== "saved") throw new BrainError(`${what} returned an unexpected answer`, 502);
  }

  /** Bring back memories from a file made by exportAll (or a hand-written list). */
  async importMemories(data: unknown, opts: { maxLinks?: number } = {}): Promise<{ imported: number; merged: number; skipped: number; links: number; links_skipped: number; dream_rejections: number }> {
    const list: any[] = Array.isArray(data) ? data : Array.isArray((data as any)?.memories) ? (data as any).memories : [];
    if (!list.length) throw new BrainError("the file holds no memories");
    // The limit counts the memories that would be imported: an export also
    // holds archived ones, which are skipped. It matches the largest brain
    // the app allows, so the app always takes back its own export.
    const limit = this.importLimit();
    if (list.length > 10 * limit) throw new BrainError(`import at most ${limit} memories at a time`);
    const importable = list.filter(m => !m?.status || m.status === "active").length;
    if (importable > limit) throw new BrainError(`import at most ${limit} memories at a time`);
    // Links and rejected dreams are checked here too, before anything is
    // saved: a file over a limit is refused whole, never cut short in silence.
    checkImportLists(data);
    const parsed = this.parseImport(list);
    const { imported, merged, newId } = await this.saveImport(parsed, (done, total, why) =>
      `the import stopped after ${done} of ${total} memories (${why}). The ones saved stay; importing the same file again finishes it without saving any twice.`);
    const { links, links_skipped } = await this.importLinks(data, newId, opts.maxLinks ?? 0);
    const dream_rejections = await this.importDreamRejections(data, newId);
    return { imported, merged, skipped: parsed.skipped, links, links_skipped, dream_rejections };
  }

  /** The most memories one import (or one restore in pieces) may bring in. */
  private importLimit() { return Math.max(DEFAULT_MAX_MEMORIES, this.opts.maxMemories ?? 0); }

  /** Read and check a file's memories. Everything is checked before anything
   *  is saved, so a bad memory late in the file leaves nothing half imported. */
  private parseImport(list: any[]): ParsedImport {
    const out: ParsedImport = { inputs: [], reminders: [], allCues: [], oldIds: [], skipped: 0 };
    for (const m of list) {
      const summary = typeof m?.summary === "string" ? oneLine(m.summary) : "";
      const cueSource: any[] = Array.isArray(m?.cues) ? m.cues : Array.isArray(m?.memory_cues) ? m.memory_cues : [];
      const cues = cueSource
        .filter(c => typeof c === "string" || (c?.kind !== "temporal" && !c?.auto))
        .map(c => (typeof c === "string" ? c : c?.cue_text)).filter((c): c is string => typeof c === "string" && !!c.trim());
      if (!summary || summary.length > 500 || (m?.status && m.status !== "active")) { out.skipped++; continue; }
      const label = `memory "${summary.slice(0, 60)}" in the file: `;
      if (cueProblem(summary)) throw new BrainError(`${label}the summary is only common words, and the summary is always a cue too`);
      const every = dedupe(cues.map(c => oneLine(c)).filter(Boolean));
      if (every.length > MAX_IMPORTED_CUES)
        throw new BrainError(`${label}it has ${every.length} cues; import at most ${MAX_IMPORTED_CUES} per memory`);
      const kept = every.slice(0, MAX_CUES);
      for (const c of every) {
        const problem = cueProblem(c);
        if (problem) throw new BrainError(label + problem);
        if (c.length > 200) throw new BrainError(`${label}each cue must be 200 characters or fewer`);
      }
      // Stored trimmed, as a write stores it, so a retry compares like with like.
      const body = typeof m.body === "string" ? m.body.trim() || null : null;
      if (body && body.length > 20000) throw new BrainError(`${label}the body is longer than 20000 characters`);
      const due = fileReminders(cueSource);
      if (due.length > MAX_IMPORTED_REMINDERS)
        throw new BrainError(`${label}it has ${due.length} reminders; import at most ${MAX_IMPORTED_REMINDERS} per memory`);
      out.inputs.push({
        summary, body,
        type: ["episodic", "semantic", "procedural"].includes(m.type) ? m.type : "semantic",
        cues: kept.length ? kept : [summary.slice(0, 200)],
        salience: typeof m.salience === "number" ? m.salience : 0.5,
      });
      out.oldIds.push(typeof m?.id === "string" ? m.id : null);
      out.reminders.push(due);
      out.allCues.push(every);
    }
    return out;
  }

  /** Save checked memories with their cues and reminders. Gives how many were
   *  new and how many were already here, and the map from each memory's id in
   *  the file to the id it has here. `stopped` words the error when a save
   *  fails part way (how many are here, of how many, and why). */
  private async saveImport(p: ParsedImport, stopped: (done: number, total: number, why: string) => string,
    receipt?: { run: string; piece: number; claim: string }) {
    const { inputs, allCues, oldIds } = p;
    // While memory is paused nothing of a file is saved: not even the cues
    // a memory already here would get, before any write could refuse.
    await this.assertNotPaused();
    let imported = 0, merged = 0;
    // The file's ids mean nothing here: each memory gets a new id, or the id
    // of the memory it merged into. Links are restored through that map.
    const newId = new Map<string, string>();
    /** The memory each input was saved as, by its place in inputs. */
    const savedAs: string[] = [];
    /** The inputs a failed chunk was writing, to count what it saved. */
    let writing: MemoryInput[] = [];
    try {
      for (let i = 0; i < inputs.length; i += 50) {
        const chunk = inputs.slice(i, i + 50);
        const at = receipt && { ...receipt, chunk: i / 50 };
        // A chunk of a restore piece saved by an earlier try: its receipt says
        // what each memory became, so it counts as it did then, and nothing
        // is written again. Only cues it may not have reached are added.
        if (at && await this.applyChunkReceipt(at, i, chunk, allCues, savedAs, n => { imported += n.imported; merged += n.merged; })) continue;
        // A memory already here with the same summary and the same text was
        // saved by an earlier run of this file that stopped part way: it is
        // not written again, so running the file again adds no evidence. Nor
        // is one the owner approved with other text: an import never rewrites
        // what the owner approved, so saying it again would only add evidence,
        // and again on every retry. Any of the file's cues it lacks are added.
        const same = await this.sameMemories(chunk);
        const fresh: number[] = [];
        const matched: { id: string; input: MemoryInput }[] = [];
        chunk.forEach((m, k) => {
          const id = same.get(importKey(m.summary, m.body ?? null));
          if (id) { merged++; savedAs[i + k] = id; matched.push({ id, input: { ...m, cues: allCues[i + k] } }); } else fresh.push(k);
        });
        await this.addMissingCues(matched);
        if (!fresh.length) {
          // Nothing to write, but the receipt is kept all the same, so a later
          // try reads what this chunk counted instead of working it out again.
          if (at) await this.saveEmptyChunk(at, chunk.map((m, k) => ({ id: savedAs[i + k] })));
          continue;
        }
        // A file's owner_approved is ignored: anyone can write that flag into a
        // file, and it would make a procedural memory a standing rule at wake.
        // The owner approves imported memories again in the web app.
        writing = fresh.map(k => chunk[k]);
        const saved = await this.write("import", writing, { ownerApproved: false, ...(at ? { chunk: { ...at,
          map: written => chunk.map((_, k) => { const j = fresh.indexOf(k); return j < 0 ? { id: savedAs[i + k] } : written[j]; }) } } : {}) });
        writing = [];
        saved.forEach((r, j) => {
          r.merged ? merged++ : imported++;
          savedAs[i + fresh[j]] = r.id;
        });
        // A write takes at most MAX_CUES cues: the rest of a memory's cues go
        // in beside it, as a repeat would add them, without evidence.
        await this.addMissingCues(fresh.filter(k => allCues[i + k].length > MAX_CUES)
          .map(k => ({ id: savedAs[i + k], input: { ...chunk[k], cues: allCues[i + k] } })));
      }
    } catch (e) {
      if (e instanceof ClaimLost) throw e;
      // What the failed chunk had saved before it stopped is counted too, so
      // the message says how many of the file's memories are here now.
      let partial = 0;
      if (writing.length) partial = await this.sameMemories(writing).then(m => m.size, () => 0);
      const done = imported + merged + partial;
      const why = e instanceof Error ? e.message : String(e);
      throw new BrainError(stopped(done, inputs.length, why), e instanceof BrainError ? e.status : 502);
    }
    savedAs.forEach((id, k) => { const old = oldIds[k]; if (old && id) newId.set(old, id); });
    await this.importReminders(savedAs, p.reminders);
    return { imported, merged, newId };
  }

  /** Count a chunk from the receipt an earlier try of its piece saved, and
   *  add any of the file's cues its memories lack. False when there is none. */
  private async applyChunkReceipt(at: { run: string; piece: number; chunk: number }, i: number, chunk: MemoryInput[],
    allCues: string[][], savedAs: string[], count: (n: { imported: number; merged: number }) => void): Promise<boolean> {
    const { data, error } = await this.db.from("import_run_chunks").select("map, results")
      .eq("owner_id", this.ownerId).eq("run_id", at.run).eq("piece", at.piece).eq("chunk", at.chunk).maybeSingle();
    fail("read restore receipt", error);
    if (!data) return false;
    const map = data.map as ChunkEntry[], results = data.results as { id: string; merged: boolean }[];
    if (!Array.isArray(map) || map.length !== chunk.length) throw new BrainError("this piece's saved receipt doesn't match it; start the restore again from the file", 409);
    const n = { imported: 0, merged: 0 };
    map.forEach((e, k) => {
      if ("id" in e) { savedAs[i + k] = e.id; n.merged++; return; }
      const r = results[e.op];
      savedAs[i + k] = r.id;
      r.merged || e.repeat ? n.merged++ : n.imported++;
    });
    count(n);
    // A memory this chunk saved may have been deleted since, by its owner,
    // to make room. It stays deleted: no cue, reminder or link goes to it.
    const ids = [...new Set(savedAs.slice(i, i + chunk.length))];
    const { data: here, error: lookError } = await this.db.from("memories").select("id")
      .eq("owner_id", this.ownerId).in("id", ids);
    fail("read restored memories", lookError);
    const kept = new Set((here ?? []).map(r => r.id as string));
    for (let k = i; k < i + chunk.length; k++) if (!kept.has(savedAs[k])) savedAs[k] = "";
    await this.addMissingCues(chunk.flatMap((m, k) => savedAs[i + k] ? [{ id: savedAs[i + k], input: { ...m, cues: allCues[i + k] } }] : []));
    return true;
  }

  /** Keep the receipt of a chunk whose memories were all here already. */
  private async saveEmptyChunk(at: { run: string; piece: number; chunk: number; claim: string }, map: ChunkEntry[]) {
    const { data, error } = await this.db.rpc("import_chunk_write", {
      p_owner: this.ownerId, p_max: 0, p_actor: "import", p_ops: [],   // adds no memory
      p_run: at.run, p_piece: at.piece, p_chunk: at.chunk, p_claim: at.claim, p_map: map,
    });
    fail("save restore receipt", error);
    const outcome = (data as { outcome?: string } | null)?.outcome;
    if (outcome === "lost") throw new ClaimLost();
    if (outcome === "paused") throw pausedError();
    if (outcome === "stored") throw new ChunkStored();
    if (outcome !== "saved") throw new BrainError("saving a restore receipt returned an unexpected answer", 502);
  }

  /** Start restoring a large file in pieces, or pick up the run already
   *  under way for this account and file (by its SHA-256 fingerprint), from
   *  another tab, a reload or a fresh sign-in. `mayStart` is asked only when a
   *  new run would be made: it answers 0, or the seconds to wait. */
  async startImportRun(p: { fingerprint?: unknown; pieces?: unknown; memory_pieces?: unknown; memories?: unknown; again?: unknown },
    mayStart: () => number | Promise<number> = () => 0): Promise<ImportRunStatus> {
    const fingerprint = typeof p.fingerprint === "string" ? p.fingerprint.toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new BrainError("fingerprint must be the file's SHA-256, in hex");
    const whole = (v: unknown, lo: number, hi: number, what: string) => {
      if (!Number.isSafeInteger(v) || (v as number) < lo || (v as number) > hi) throw new BrainError(`${what} must be a whole number from ${lo} to ${hi}`);
      return v as number;
    };
    const pieces = whole(p.pieces, 1, MAX_RESTORE_PIECES, "pieces");
    const memoryPieces = whole(p.memory_pieces, 1, pieces, "memory_pieces");
    const limit = this.importLimit();
    const memories = whole(p.memories, 0, limit, "memories");
    // A run nobody came back to lapses; lapsed runs of any account go here.
    const { error: gone } = await this.db.from("import_runs").delete().lt("expires_at", new Date().toISOString());
    fail("remove lapsed restores", gone);
    const find = async () => {
      const { data, error } = await this.db.from("import_runs").select("id, status, pieces_total, memory_pieces, memories_declared")
        .eq("owner_id", this.ownerId).eq("fingerprint", fingerprint).maybeSingle();
      fail("read restore", error);
      return data;
    };
    const had = await find();
    // A finished run answers as finished, so a reload never saves the file
    // twice. Restoring the same file again on purpose (`again`) starts a new
    // run, which brings back memories deleted since.
    const again = p.again === true && had?.status === "done";
    if (had && !again && had.pieces_total === pieces && had.memory_pieces === memoryPieces && had.memories_declared === memories)
      return this.importRunStatus(had.id as string);
    // The same file split another way (an older app): the pieces don't line
    // up, so the run starts over. So does a finished run restored again. What it saved stays, and is found again
    // without evidence when its pieces come again.
    // A start the hourly limit refuses changes nothing: the old run, and the
    // receipt of what it saved, stay until a new run may start.
    const wait = await mayStart();
    if (wait) throw new BrainError(`too many imports this hour; try again in ${wait} seconds`, 429);
    // The old run goes and the new one starts in one transaction: a start
    // that fails part way leaves the old run and its receipt as they were.
    // Two tabs starting at once get the same new run.
    const { data, error } = await this.db.rpc("import_run_start", {
      p_owner: this.ownerId, p_fingerprint: fingerprint, p_pieces: pieces, p_memory_pieces: memoryPieces,
      p_memories: memories, p_replace: had ? had.id : null,
    });
    fail("start restore", error);
    return this.importRunStatus((data as { id: string }).id);
  }

  /** Where a restore stands: which pieces are saved, and what they saved. */
  async importRunStatus(runId: string): Promise<ImportRunStatus> {
    if (!isUuid(runId)) throw new BrainError("no restore with that id", 404);
    const { data: run, error } = await this.db.from("import_runs")
      .select("id, status, pieces_total, memory_pieces, memories_declared, expires_at")
      .eq("owner_id", this.ownerId).eq("id", runId).maybeSingle();
    fail("read restore", error);
    if (!run || new Date(run.expires_at as string) < new Date()) throw new BrainError("no restore with that id; it may have lapsed, so start it again", 404);
    // A run has up to 2,000 pieces, more than one page of rows.
    const rows = await pageAll<{ piece: number; result: unknown; committed_at: string | null; claim: string | null; last_error: string | null }>((from, to) =>
      this.db.from("import_run_pieces").select("piece, result, committed_at, claim, last_error")
        .eq("owner_id", this.ownerId).eq("run_id", runId).order("piece").range(from, to), "read restore pieces");
    const pieces = rows.filter(r => r.committed_at !== null);
    const totals = { memories: 0, imported: 0, merged: 0, skipped: 0, links: 0, links_skipped: 0, dream_rejections: 0 };
    for (const r of pieces) for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += Number((r.result as any)?.[k] ?? 0);
    // A piece whose last try failed and that nobody is saving now.
    const failed = rows.filter(r => r.committed_at === null && r.claim === null && r.last_error)
      .map(r => this.restoreFailure(r.piece, r.last_error as RestoreErrorCode));
    return {
      id: run.id as string, status: run.status as "running" | "done",
      pieces: run.pieces_total as number, memory_pieces: run.memory_pieces as number, memories: run.memories_declared as number,
      done: pieces.map(r => r.piece), totals, expires_at: run.expires_at as string, failed,
    };
  }

  /** Why a piece's last try failed, in words the app can show: built here
   *  from the code alone. `final` failures need the owner to act first. */
  private restoreFailure(piece: number, code: RestoreErrorCode): RestoreFailure {
    const at = `piece ${piece + 1}`;
    if (code === "cap_full") return { piece, code, final: true, message:
      `this brain was full, so the restore stopped at ${at}. Archive some memories, then import the same file again to carry on.` };
    if (code === "paused") return { piece, code, final: true, message:
      `memory is paused, so the restore stopped at ${at}. Resume it on this page, then import the same file again to carry on.` };
    return { piece, code, final: false, message: `${at} could not be saved this time; it is tried again` };
  }

  /** Save one piece of a restore. Pieces 0 to memory_pieces-1 hold memories
   *  (`{ memories: [...] }`); the rest hold links and rejected dreams, and wait
   *  until every memory piece is saved, so each link finds both its memories.
   *  The same piece sent again answers with what it saved the first time. */
  async importPiece(runId: string, piece: number, body: unknown, opts: { maxLinks?: number } = {}): Promise<ImportPieceAnswer> {
    if (!isUuid(runId)) throw new BrainError("no restore with that id", 404);
    if (!Number.isSafeInteger(piece) || piece < 0) throw new BrainError("the piece number must be a whole number from 0");
    const text = JSON.stringify(body ?? null);
    if (Buffer.byteLength(text) > RESTORE_PIECE_BYTES) throw new BrainError(`a piece may be at most ${RESTORE_PIECE_BYTES} bytes`, 413);
    const hash = createHash("sha256").update(text).digest("hex");
    const { data: run, error } = await this.db.from("import_runs").select("memory_pieces, pieces_total")
      .eq("owner_id", this.ownerId).eq("id", runId).maybeSingle();
    fail("read restore", error);
    if (!run) throw new BrainError("no restore with that id; it may have lapsed, so start it again", 404);
    const memoryPiece = piece < (run.memory_pieces as number);
    // Checked in full before the piece is claimed, so a bad piece leaves no trace.
    let parsed: ParsedImport | null = null, listLength = 0;
    if (memoryPiece) {
      const list: any[] = Array.isArray((body as any)?.memories) ? (body as any).memories : [];
      if (!list.length) throw new BrainError("a memory piece holds { memories: [...] } with at least one memory");
      if (list.length > RESTORE_PIECE_MEMORIES) throw new BrainError(`a piece may hold at most ${RESTORE_PIECE_MEMORIES} memories`, 413);
      const cueCount = list.reduce((n, m) => n + (Array.isArray(m?.cues) ? m.cues.length : 0) + (Array.isArray(m?.memory_cues) ? m.memory_cues.length : 0), 0);
      if (cueCount > RESTORE_PIECE_CUES) throw new BrainError(`a piece may hold at most ${RESTORE_PIECE_CUES} cues and reminders`, 413);
      parsed = this.parseImport(list);
      listLength = list.length;
    } else {
      const b = body as any;
      if (b?.memories !== undefined) throw new BrainError("this piece holds links; memories go in the first pieces");
      for (const k of ["memory_links", "dream_proposals"]) {
        if (b?.[k] !== undefined && !Array.isArray(b[k])) throw new BrainError(`${k} must be a list`);
        if ((b?.[k]?.length ?? 0) > RESTORE_PIECE_LINKS) throw new BrainError(`a piece may hold at most ${RESTORE_PIECE_LINKS} ${k}`, 413);
      }
    }
    const { data: claimed, error: cErr } = await this.db.rpc("import_piece_claim", {
      p_owner: this.ownerId, p_run: runId, p_piece: piece, p_hash: hash, p_lapse_seconds: Math.ceil(RESTORE_CLAIM_LAPSE_MS / 1000),
    });
    fail("claim restore piece", cErr);
    const c = claimed as { state: string; claim?: string; result?: Record<string, number> };
    if (c.state === "missing") throw new BrainError("no restore with that id; it may have lapsed, so start it again", 404);
    if (c.state === "range") throw new BrainError(`this restore has pieces 0 to ${(run.pieces_total as number) - 1}`);
    if (c.state === "mismatch") throw new BrainError("this piece was sent before with other content; start the restore again from the file", 409);
    if (c.state === "early") throw new BrainError("links come after every memory piece is saved", 409);
    if (c.state === "busy") return { state: "working" };
    if (c.state === "done") return { state: "done", result: c.result ?? {} };
    const claim = c.claim!;
    try {
      // While memory is paused no piece saves anything, links and rejected
      // dreams included. The claim is let go, so the same piece finishes
      // once memory is resumed.
      await this.assertNotPaused();
      let result: Record<string, number>, ids: Record<string, string> = {};
      if (parsed) {
        const saved = await this.saveImport(parsed, (done, total, why) =>
          `piece ${piece + 1} stopped after ${done} of its ${total} memories (${why}). The ones saved stay; sending the piece again finishes it without saving any twice.`,
          { run: runId, piece, claim });
        ids = Object.fromEntries(saved.newId);
        result = { memories: listLength, imported: saved.imported, merged: saved.merged, skipped: parsed.skipped };
      } else {
        const { data: map, error: mErr } = await this.db.from("import_runs").select("id_map")
          .eq("owner_id", this.ownerId).eq("id", runId).single();
        fail("read restore", mErr);
        const newId = new Map(Object.entries((map!.id_map ?? {}) as Record<string, string>));
        // Links, rejected dreams and the piece's receipt are saved in one
        // step: an interruption leaves all of them or none, so a retry counts
        // only what it saves itself.
        const plan = this.planLinks(body, newId);
        const { data: fin, error: lErr } = await this.db.rpc("import_links_write", {
          p_owner: this.ownerId, p_run: runId, p_piece: piece, p_claim: claim, p_links: plan.links,
          p_dreams: this.planDreamRejections(body, newId), p_skipped: plan.skipped,
          p_max_per_memory: LINKS_PER_MEMORY, p_max_per_account: opts.maxLinks ?? 0,
        });
        fail("restore links", lErr);
        const outcome = (fin as any)?.outcome;
        // Paused between the check above and this write: nothing was saved.
        if (outcome === "paused") throw pausedError();
        if (outcome === "lost") return { state: "working" };
        if (outcome === "done") return this.importPiece(runId, piece, body, opts);
        return { state: "done", result: (fin as any).result as Record<string, number> };
      }
      const { data: fin, error: fErr } = await this.db.rpc("import_piece_finish", {
        p_owner: this.ownerId, p_run: runId, p_piece: piece, p_claim: claim, p_result: result, p_ids: ids,
      });
      fail("record restore piece", fErr);
      const outcome = (fin as any)?.outcome;
      if (outcome === "lost") return { state: "working" };
      if (outcome === "done") return this.importPiece(runId, piece, body, opts);
      return { state: "done", result };
    } catch (e) {
      // Another request holds the piece now: it answers for it.
      if (e instanceof ClaimLost) return { state: "working" };
      // Let a retry take the piece straight away; what was saved stays, with
      // its receipts. Why it stopped is kept as a short code, never the
      // file's content, so the app can say what to do when nobody waited for
      // this answer.
      await this.db.from("import_run_pieces").update({ claim: null, claimed_at: null, last_error: restoreErrorCode(e), last_error_at: new Date().toISOString() })
        .eq("owner_id", this.ownerId).eq("run_id", runId).eq("piece", piece).eq("claim", claim);
      throw e;
    }
  }

  /** Active memories here that an input matches, keyed by the input's
   *  importKey: the same summary and text, the same summary as a memory the
   *  owner approved (whose text an import never changes), or, for a file
   *  memory with no text, the same summary (a write would keep the text). */
  private async sameMemories(inputs: MemoryInput[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const norms = [...new Set(inputs.map(m => normalizeText(m.summary)))];
    const wanted = new Set(inputs.map(m => importKey(m.summary, m.body ?? null)));
    const approvedByNorm = new Map<string, string>();
    /** Any active memory by summary: a file memory with no text matches it,
     *  since a write keeps the text a memory has when it is said with none. */
    const anyByNorm = new Map<string, string>();
    // Groups small enough to keep the request's address short.
    for (let i = 0; i < norms.length;) {
      const group: string[] = [];
      let size = 0;
      while (i < norms.length && (group.length === 0 || size + norms[i].length < 3000)) { size += norms[i].length + 3; group.push(norms[i++]); }
      const { data, error } = await this.db.from("memories").select("id, summary_norm, body, owner_approved")
        .eq("owner_id", this.ownerId).eq("status", "active").in("summary_norm", group);
      fail("read memories", error);
      for (const r of data ?? []) {
        const key = r.summary_norm + "\u0000" + ((r.body as string | null)?.trim() ?? "");
        if (wanted.has(key) && !out.has(key)) out.set(key, r.id);
        if (r.owner_approved) approvedByNorm.set(r.summary_norm as string, r.id as string);
        if (!anyByNorm.has(r.summary_norm as string)) anyByNorm.set(r.summary_norm as string, r.id as string);
      }
    }
    for (const m of inputs) {
      const key = importKey(m.summary, m.body ?? null);
      const norm = normalizeText(oneLine(m.summary));
      const approved = approvedByNorm.get(norm);
      if (!out.has(key) && approved) out.set(key, approved);
      const any = m.body ? undefined : anyByNorm.get(norm);
      if (!out.has(key) && any) out.set(key, any);
    }
    return out;
  }

  /** Add the cues a file gives a memory that is already here and lacks them,
   *  without adding evidence: the memory itself was not said again. */
  private async addMissingCues(matched: { id: string; input: MemoryInput }[]) {
    if (!matched.length) return;
    const have = new Map<string, Set<string>>();
    const ids = [...new Set(matched.map(m => m.id))];
    for (let i = 0; i < ids.length; i += 100) {
      const rows = await pageAll<{ memory_id: string; cue_norm: string }>((from, to) => this.db.from("memory_cues")
        .select("memory_id, cue_norm").eq("owner_id", this.ownerId).eq("kind", "semantic").in("memory_id", ids.slice(i, i + 100))
        .order("id").range(from, to), "read cues");
      for (const r of rows) (have.get(r.memory_id) ?? have.set(r.memory_id, new Set()).get(r.memory_id)!).add(r.cue_norm);
    }
    const add: { memory_id: string; text: string }[] = [];
    for (const { id, input } of matched) {
      const seen = have.get(id) ?? have.set(id, new Set()).get(id)!;
      for (const c of input.cues ?? []) {
        const n = normalizeText(c);
        if (!n || seen.has(n)) continue;
        seen.add(n);
        add.push({ memory_id: id, text: c });
      }
    }
    if (!add.length) return;
    const vectors = await this.embedder.embedMany(add.map(a => a.text));
    if (vectors.length !== add.length) throw new BrainError("embedding returned the wrong number of vectors", 502);
    await this.addImportedCues(add.map((a, k) => ({
      memory_id: a.memory_id, kind: "semantic", auto: false,
      cue_text: a.text, cue_norm: normalizeText(a.text), embedding: toPgVector(vectors[k]),
    })), "save cues");
  }

  /** Restore each imported memory's reminders from the file, as they were:
   *  one that had already fired stays spent. A reminder the memory already
   *  has (same start and end) is not added twice, so a second run adds none. */
  private async importReminders(savedAs: string[], reminders: { fires_after: string; fires_until: string | null; fired_at: string | null }[][]) {
    const wanted = savedAs.map((id, k) => ({ id, list: reminders[k] ?? [] })).filter(x => x.id && x.list.length);
    if (!wanted.length) return;
    const ids = [...new Set(wanted.map(x => x.id))];
    const have = new Set<string>();
    for (let i = 0; i < ids.length; i += 100) {
      const rows = await pageAll<{ memory_id: string; fires_after: string | null; fires_until: string | null }>((from, to) => this.db.from("memory_cues")
        .select("memory_id, fires_after, fires_until").eq("owner_id", this.ownerId).eq("kind", "temporal")
        .in("memory_id", ids.slice(i, i + 100)).order("id").range(from, to), "read reminders");
      for (const c of rows) have.add(reminderKey(c.memory_id, c.fires_after, c.fires_until));
    }
    const rows: Record<string, unknown>[] = [];
    for (const { id, list } of wanted) for (const r of list) {
      const key = reminderKey(id, r.fires_after, r.fires_until);
      if (have.has(key)) continue;
      have.add(key);
      rows.push({
        memory_id: id, owner_id: this.ownerId, kind: "temporal", cue_text: `reminder at ${r.fires_after}`,
        cue_norm: "", fires_after: r.fires_after, fires_until: r.fires_until, fired_at: r.fired_at, auto: false, embedding: null,
      });
    }
    for (let i = 0; i < rows.length; i += 500) {
      await this.addImportedCues(rows.slice(i, i + 500), "restore reminders");
    }
  }

  /** Restore the file's links whose two memories were just imported, under
   *  their new ids, as the owner's own (approved) links. A link to a memory
   *  that was not imported (archived, or not in the file), one that would join
   *  a memory to itself after a merge, or one past a cap is skipped. */
  /** The file's links between memories it restored, in this account's ids,
   *  and how many it leaves out (not active, unknown memory or type). */
  private planLinks(data: unknown, newId: Map<string, string>) {
    const raw: any[] = Array.isArray((data as any)?.memory_links) ? (data as any).memory_links : [];
    const links: { from: string; to: string; type: string; note: string | null }[] = [];
    let skipped = 0;
    for (const l of raw) {
      if (l?.status && l.status !== "active") { skipped++; continue; }
      const from = newId.get(String(l?.from_id)), to = newId.get(String(l?.to_id));
      const type = String(l?.type ?? "");
      if (!from || !to || from === to || !LINK_TYPE_SET.has(type)) { skipped++; continue; }
      const note = typeof l?.note === "string" && l.note.trim() ? l.note.replace(/\s+/g, " ").trim().slice(0, 300) : null;
      const [a, b] = SYMMETRIC.has(type) && to < from ? [to, from] : [from, to];
      links.push({ from: a, to: b, type, note });
    }
    return { links, skipped };
  }

  private async importLinks(data: unknown, newId: Map<string, string>, maxLinks: number) {
    const plan = this.planLinks(data, newId);
    let links = 0, links_skipped = plan.skipped;
    for (const l of plan.links) {
      const { data: r, error } = await this.db.rpc("memory_link_add", {
        p_owner: this.ownerId, p_from: l.from, p_to: l.to, p_type: l.type, p_note: l.note, p_actor: "import", p_staged: false,
        p_max_per_memory: LINKS_PER_MEMORY, p_max_per_account: maxLinks,
      });
      fail("restore link", error);
      (r as any)?.outcome === "created" ? links++ : links_skipped++;
    }
    return { links, links_skipped };
  }

  /** Restore the file's rejected dreams between two imported memories, so a
   *  later dream pass does not propose a pair the owner already turned down.
   *  Waiting and approved proposals are not restored: a new pass finds the
   *  waiting ones again, and an approved one came back as its link. */
  private planDreamRejections(data: unknown, newId: Map<string, string>) {
    const raw: any[] = Array.isArray((data as any)?.dream_proposals) ? (data as any).dream_proposals : [];
    const rows: { a_id: string; b_id: string; kind: "duplicate" | "related"; score: number }[] = [];
    const seen = new Set<string>();
    for (const d of raw) {
      if (d?.status !== "rejected") continue;
      const x = newId.get(String(d?.a_id)), y = newId.get(String(d?.b_id));
      if (!x || !y || x === y) continue;
      const [a, b] = x < y ? [x, y] : [y, x];
      if (seen.has(a + b)) continue;
      seen.add(a + b);
      const score = Number(d?.score);
      rows.push({
        a_id: a, b_id: b, kind: d?.kind === "duplicate" ? "duplicate" : "related",
        score: Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : 0,
      });
    }
    return rows;
  }

  private async importDreamRejections(data: unknown, newId: Map<string, string>): Promise<number> {
    const decided_at = new Date().toISOString();
    const rows = this.planDreamRejections(data, newId).map(r => ({
      owner_id: this.ownerId, ...r, reason: "rejected before an import", status: "rejected", created_by: "import", decided_at,
    }));
    let n = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const { data: ins, error } = await this.db.from("dream_proposals")
        .upsert(rows.slice(i, i + 500), { onConflict: "owner_id,a_id,b_id", ignoreDuplicates: true }).select("id");
      fail("restore rejected dreams", error);
      n += ins?.length ?? 0;
    }
    return n;
  }

  async exportAll() {
    const memories = await pageAll<Record<string, unknown>>((from, to) => this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, memory_cues(kind, cue_text, auto, fires_after, fires_until, fired_at)`)
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export memories");
    // To-dos are not memories, but they are the owner's data too.
    const todos = await pageAll<Record<string, unknown>>((from, to) => this.db.from("todos")
      .select("id, text, due_on, status, added_by, completed_by, created_at, completed_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export to-dos");
    // Project boards and their logs too. Import does not restore them.
    const projects = await pageAll<Record<string, unknown>>((from, to) => this.db.from("projects")
      .select("id, title, goal, status, steps, next_step, blockers, decisions, opened_by, closed_by, outcome_memory_id, created_at, updated_at, closed_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export projects");
    const project_log = await pageAll<Record<string, unknown>>((from, to) => this.db.from("project_log")
      .select("id, project_id, actor, kind, text, n, status, created_at, applied_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export project log");
    // Links between memories. Import restores those whose two memories it brings back.
    const memory_links = await pageAll<Record<string, unknown>>((from, to) => this.db.from("memory_links")
      .select("id, from_id, to_id, type, note, status, created_by, created_at, approved_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export memory links");
    // Dream proposals: those waiting, approved and rejected. Import restores
    // only the rejections, so a pair the owner turned down stays turned down.
    const dream_proposals = await pageAll<Record<string, unknown>>((from, to) => this.db.from("dream_proposals")
      .select("id, a_id, b_id, kind, score, reason, status, created_by, created_at, decided_at, link_id")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export dream proposals");
    // Which memories a friend shared, and who. Import ignores this: a file
    // can claim anything, so "shared by" is never restored as if verified.
    // Read every page: the database hands back at most 1,000 rows a request,
    // whatever limit is asked for, so one request cut the history short.
    const prov = await pageAll<{ memory_id: string; sender_id: string | null; shared_at: string; accepted_at: string; changed_at: string | null }>(
      (from, to) => this.db.from("memory_provenance")
        .select("memory_id, sender_id, shared_at, accepted_at, changed_at").eq("owner_id", this.ownerId)
        .order("accepted_at", { ascending: true }).order("memory_id", { ascending: true }).range(from, to), "export provenance");
    const senders = [...new Set(prov.map(r => r.sender_id).filter(Boolean))] as string[];
    const names: { owner_id: string; username: string }[] = [];
    for (let i = 0; i < senders.length; i += 200) {
      const { data, error: nameErr } = await this.db.from("profiles").select("owner_id, username").in("owner_id", senders.slice(i, i + 200));
      fail("export provenance names", nameErr);
      names.push(...((data ?? []) as { owner_id: string; username: string }[]));
    }
    const handle = new Map(names.map(n => [n.owner_id, n.username]));
    const shared = prov.map(r => ({
      memory_id: r.memory_id, shared_by: r.sender_id && handle.get(r.sender_id) ? `@${handle.get(r.sender_id)}` : "deleted account",
      shared_at: r.shared_at, accepted_at: r.accepted_at, changed_since: !!r.changed_at,
    }));
    // Each time they accepted the beta disclaimer: which version, where and in which language.
    const disclaimer_acceptances = await pageAll<Record<string, unknown>>((from, to) => this.db.from("disclaimer_acceptances")
      .select("id, version, screen, lang, client_id, accepted_at")
      .eq("owner_id", this.ownerId).order("accepted_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export disclaimer acceptances");
    // Each time they accepted the Terms and the Privacy Policy. Import never reads it.
    const legal_acceptances = await pageAll<Record<string, unknown>>((from, to) => this.db.from("legal_acceptances")
      .select("id, terms_version, privacy_version, age_confirmed, screen, lang, ip, accepted_at")
      .eq("owner_id", this.ownerId).order("accepted_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export legal acceptances");
    // Every answer they gave about OpenAI. A record only: import never reads it, so a file can't agree for anyone.
    const openai_consent_log = await pageAll<Record<string, unknown>>((from, to) => this.db.from("openai_consent_log")
      .select("id, state, version, source, lang, decided_at")
      .eq("owner_id", this.ownerId).order("decided_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export answers about OpenAI");
    // The plan, as this server has it. Nobody can import one.
    const { data: bought, error: planErr } = await this.db.from("billing_accounts")
      .select("customer_id, status, paid, amount, currency, every, every_count, period_end, ends_at, checked_at").eq("owner_id", this.ownerId);
    fail("export plan", planErr);
    const { data: place, error: placeErr } = await this.db.from("billing_places").select("n, given_at").eq("owner_id", this.ownerId);
    fail("export plan", placeErr);
    const plan = [...(place ?? []).map(p => ({ free_for_good: true, place: p.n, since: p.given_at })), ...(bought ?? [])];
    // Meeting rooms and every turn in them. Import does not restore them.
    const rooms = await pageAll<Record<string, unknown>>((from, to) => this.db.from("rooms")
      .select("id, topic, state, opened_by, opened_at, chair_approved_at, closed_at, closed_by, summary_memory_id, invited")
      .eq("owner_id", this.ownerId).order("opened_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export rooms");
    const room_turns = await pageAll<Record<string, unknown>>((from, to) => this.db.from("room_turns")
      .select("id, room_id, seq, actor, post_type, content, prompt, ready, handoff, created_at")
      .eq("owner_id", this.ownerId).order("room_id", { ascending: true }).order("seq", { ascending: true })
      .range(from, to), "export room turns");
    // The account's settings and its username profile: at most one row each.
    // Import keeps the new account's own settings and never copies a username.
    const { data: settings, error: settingsErr } = await this.db.from("brain_settings")
      .select("paused, onboarded, tour_done, review_writes, updated_at").eq("owner_id", this.ownerId);
    fail("export settings", settingsErr);
    const { data: profile, error: profileErr } = await this.db.from("profiles")
      .select("username, username_changed_at, previous_username, previous_until, requests_qr_only, created_at, updated_at").eq("owner_id", this.ownerId);
    fail("export profile", profileErr);
    return {
      exported_at: new Date().toISOString(), format: "selective-memory-brain/v2", count: memories.length, memories, todos, projects, project_log,
      memory_links, dream_proposals, shared, disclaimer_acceptances, legal_acceptances, openai_consent_log, plan, rooms, room_turns, brain_settings: settings ?? [], profiles: profile ?? [],
    };
  }
}

/** A memory's reminders as an export holds them, checked: a start date that
 *  reads as a time, an end and a fired time only if they do too. */
function fileReminders(cues: any[]): { fires_after: string; fires_until: string | null; fired_at: string | null }[] {
  const when = (v: unknown): string | null => {
    if (typeof v !== "string" || v.length > 40) return null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  };
  const out: { fires_after: string; fires_until: string | null; fired_at: string | null }[] = [];
  for (const c of cues) {
    if (c?.kind !== "temporal") continue;
    const fires_after = when(c.fires_after);
    if (!fires_after) continue;
    let fires_until = when(c.fires_until);
    if (fires_until && fires_until < fires_after) fires_until = null;
    out.push({ fires_after, fires_until, fired_at: when(c.fired_at) });
  }
  return out;
}

function reminderKey(memoryId: string, after: string | null, until: string | null): string {
  const t = (v: string | null) => (v ? new Date(v).toISOString() : "");
  return `${memoryId}|${t(after)}|${t(until)}`;
}

/** The most reminders one memory may bring in an import. A file with more is
 *  refused before anything is saved, never cut short. */
const MAX_IMPORTED_REMINDERS = 1000;
/** Hand-picked cues one memory in an import file may hold. A single write
 *  takes MAX_CUES; a memory said again gathers more, and an export holds them
 *  all, so the import adds the rest the way a repeat would, without evidence. */
const MAX_IMPORTED_CUES = 500;

/** Links, and rejected dream proposals, one direct import may restore (each).
 *  An export also holds links that were removed and dreams still waiting or
 *  approved, which are not restored; up to ten times as many of those are let
 *  through, as for archived memories. A bigger file is restored in pieces. */
export const MAX_IMPORTED_LINKS = 20000;

/** Refuse a direct import whose links or dream proposals are not a list, or
 *  are more than it restores. It runs before anything is saved, so a refused
 *  file leaves no memory, link or dream behind. */
function checkImportLists(data: unknown) {
  const lists = [
    { key: "memory_links", what: "links", counts: (l: any) => !l?.status || l.status === "active" },
    { key: "dream_proposals", what: "rejected dream proposals", counts: (d: any) => d?.status === "rejected" },
  ] as const;
  if (Array.isArray(data)) return;
  for (const { key, what, counts } of lists) {
    const raw = (data as any)?.[key];
    if (raw == null) continue;
    if (!Array.isArray(raw)) throw new BrainError(`${key} must be a list`);
    const restored = raw.filter(counts).length;
    if (raw.length > 10 * MAX_IMPORTED_LINKS || restored > MAX_IMPORTED_LINKS)
      throw new BrainError(`${key} holds ${restored > MAX_IMPORTED_LINKS ? `${restored} ${what}` : `${raw.length} entries`}; one import takes at most ${MAX_IMPORTED_LINKS} ${what}`
        + ` (and ${10 * MAX_IMPORTED_LINKS} entries in all), so nothing was saved. Restore a file this big in pieces, with /api/import/runs.`, 413);
  }
}

/** One piece of a restore in pieces: at most this many bytes as JSON, and at
 *  most this much work, so each piece saves well within a request's time. */
export const RESTORE_PIECE_BYTES = 4 * 1024 * 1024;
export const RESTORE_PIECE_MEMORIES = 200;
/** Cues and reminders in one memory piece, counted as the file lists them. */
export const RESTORE_PIECE_CUES = 2000;
/** Links, and dream proposals, in one links piece (each). */
export const RESTORE_PIECE_LINKS = 2000;
const MAX_RESTORE_PIECES = 2000;
/** A piece claimed by a request that then stopped answering is free again after this. */
const RESTORE_CLAIM_LAPSE_MS = 2 * 60_000;

interface ParsedImport {
  inputs: MemoryInput[];
  /** Each imported memory's reminders from the file, by its place in inputs. */
  reminders: { fires_after: string; fires_until: string | null; fired_at: string | null }[][];
  /** Every hand-picked cue of each imported memory, by its place in inputs. */
  allCues: string[][];
  /** The id each imported memory had in the file, by its place in inputs. */
  oldIds: (string | null)[];
  skipped: number;
}

export interface ImportRunStatus {
  id: string;
  status: "running" | "done";
  pieces: number;
  memory_pieces: number;
  memories: number;
  /** The pieces saved so far. */
  done: number[];
  totals: { memories: number; imported: number; merged: number; skipped: number; links: number; links_skipped: number; dream_rejections: number };
  expires_at: string;
  /** Pieces whose last try failed and that nobody is saving now. */
  failed: RestoreFailure[];
}

export type RestoreErrorCode = "cap_full" | "paused" | "conflict" | "failed";
export interface RestoreFailure { piece: number; code: RestoreErrorCode; final: boolean; message: string }

/** Why a restore piece failed, as a code that holds nothing of the file. */
function restoreErrorCode(e: unknown): RestoreErrorCode {
  const status = e instanceof BrainError ? e.status : 0;
  return status === 403 ? "cap_full" : status === 423 ? "paused" : status === 409 ? "conflict" : "failed";
}

export type ImportPieceAnswer = { state: "done"; result: Record<string, number> } | { state: "working" };

/** How an import tells a memory already here from a new one: its summary and
 *  its text as a write stores them (one line, trimmed). */
function importKey(summary: string, body: string | null): string {
  return normalizeText(oneLine(summary)) + "\u0000" + (body?.trim() ?? "");
}
