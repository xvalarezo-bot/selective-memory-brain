// Restoring an export in pieces. The server keeps how far a restore got, by
// account and file, so a dropped connection, a reload or a fresh sign-in picks
// it up where it stopped, and no piece is saved twice.
//
// Memory pieces come first; the links and rejected dreams come after, once
// every memory has its id here.

/** Kept under the server's limits (4 MB, 200 memories, 2000 cues, 2000 links). */
export const PIECE_LIMITS = { bytes: 3_500_000, memories: 200, cues: 2000, links: 2000 };

export interface RestoreTotals { memories: number; imported: number; merged: number; skipped: number; links: number; links_skipped: number; dream_rejections: number }
/** A piece whose last try failed and that nobody is saving now. `final`: it
 *  can't succeed until the owner acts (a full brain, memory paused). */
export interface PieceFailure { piece: number; code: string; final: boolean; message: string }
export interface RunStatus { id: string; status: "running" | "done"; pieces: number; memory_pieces: number; memories: number; done: number[]; totals: RestoreTotals; failed?: PieceFailure[] }
/** What a restore saved. `previously`: this file was already restored in full
 *  for this account, so nothing was sent; restoring it again is a choice. */
export type RestoreResult = RestoreTotals & { previously?: true };
export type PieceAnswer = { state: "done"; result: Record<string, number> } | { state: "working" };

/** How the restore reaches the server. An error with status 0 (or none) is a
 *  timeout or a lost connection: the piece may or may not have been saved.
 *  One that says the sign-in changed or was dropped ends the restore. */
export interface RestoreTransport {
  start(body: { fingerprint: string; pieces: number; memory_pieces: number; memories: number; again?: true }): Promise<RunStatus>;
  piece(runId: string, piece: number, body: unknown): Promise<PieceAnswer>;
  status(runId: string): Promise<RunStatus>;
}

export interface SplitFile { pieces: unknown[]; memoryPieces: number; memories: number }

const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

/** Split an export into pieces, each under PIECE_LIMITS. */
export function splitFile(data: unknown): SplitFile {
  const list: any[] = Array.isArray(data) ? data : Array.isArray((data as any)?.memories) ? (data as any).memories : [];
  if (!list.length) throw new Error("the file holds no memories");
  const pieces: unknown[] = [];
  let cur: any[] = [], bytes = 0, cues = 0;
  const flush = () => { if (cur.length) pieces.push({ memories: cur }); cur = []; bytes = 0; cues = 0; };
  for (const m of list) {
    const b = size(m) + 1, c = (Array.isArray(m?.cues) ? m.cues.length : 0) + (Array.isArray(m?.memory_cues) ? m.memory_cues.length : 0);
    if (cur.length && (cur.length >= PIECE_LIMITS.memories || bytes + b > PIECE_LIMITS.bytes || cues + c > PIECE_LIMITS.cues)) flush();
    cur.push(m); bytes += b; cues += c;
  }
  flush();
  const memoryPieces = pieces.length;
  const links: any[] = Array.isArray((data as any)?.memory_links) ? (data as any).memory_links : [];
  // Only rejected dreams are restored (the rest come back by themselves).
  const dreams: any[] = (Array.isArray((data as any)?.dream_proposals) ? (data as any).dream_proposals : []).filter((d: any) => d?.status === "rejected");
  let piece: { memory_links: any[]; dream_proposals: any[] } = { memory_links: [], dream_proposals: [] };
  bytes = 0;
  const flushLinks = () => {
    if (piece.memory_links.length || piece.dream_proposals.length) pieces.push(piece);
    piece = { memory_links: [], dream_proposals: [] }; bytes = 0;
  };
  for (const [key, items] of [["memory_links", links], ["dream_proposals", dreams]] as const) for (const item of items) {
    const b = size(item) + 1;
    if (piece[key].length >= PIECE_LIMITS.links || (bytes + b > PIECE_LIMITS.bytes && bytes > 0)) flushLinks();
    piece[key].push(item); bytes += b;
  }
  flushLinks();
  return { pieces, memoryPieces, memories: list.filter(m => !m?.status || m.status === "active").length };
}

/** The SHA-256 of a file's text, in hex: which file a restore is for. */
export async function fingerprint(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** A timeout, a lost connection or a busy server, worth trying again. A request refused
 *  because the sign-in changed, ended or the restore was called off is not,
 *  even though it has no status either. */
const lostConnection = (e: unknown) => {
  // The server had too much to read just then: it read and saved nothing.
  if ((e as any)?.code === "busy") return true;
  const kind = (e as any)?.kind;
  if (kind) return kind === "timeout" || kind === "network";
  return !(e as any)?.status;
};

/** The password a step asked for wasn't given, so the restore stopped there.
 *  What was saved stays, and the same file picks it up where it stopped. */
export class RestoreUnconfirmed extends Error { readonly kind = "unconfirmed"; constructor() { super("the restore needs the password to go on"); } }

/** The restore was called off: the page went away, or the sign-in changed. */
export class RestoreCancelled extends Error { readonly kind = "cancelled"; constructor() { super("the restore was stopped"); } }

export interface RestoreOptions {
  /** Called with the pieces saved so far, as "k of n". */
  onProgress?: (done: number, total: number) => void;
  /** Waits between tries; tests make it instant. */
  sleep?: (ms: number) => Promise<void>;
  /** Tries per piece after a timeout or a lost connection. */
  tries?: number;
  /** Restore a file already restored in full, as a new run. */
  again?: boolean;
  /** Whether the restore is still wanted; checked before every request. */
  live?: () => boolean;
}

/** Restore a file's text, picking up any restore of the same file already
 *  under way for this account. Gives what the whole restore saved. */
export async function restoreFile(text: string, t: RestoreTransport, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const data = JSON.parse(text);
  const split = splitFile(data);
  const pause = opts.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const live = () => { if (opts.live && !opts.live()) throw new RestoreCancelled(); };
  const sleep = async (ms: number) => { live(); await pause(ms); live(); };
  const tries = opts.tries ?? 8;
  const startBody = { fingerprint: await fingerprint(text), pieces: split.pieces.length, memory_pieces: split.memoryPieces, memories: split.memories,
    ...(opts.again ? { again: true as const } : {}) };
  const retry = async <T>(f: () => Promise<T>): Promise<T> => {
    for (let k = 1; ; k++) {
      live();
      try { return await f(); } catch (e) { if (!lostConnection(e) || k >= tries) throw e; await sleep(Math.min(8000, 500 * 2 ** k)); }
    }
  };
  const run = await retry(() => t.start(startBody));
  // Already restored in full: nothing is sent again unless asked.
  if (run.status === "done" && !opts.again) return { ...run.totals, previously: true };
  const done = new Set(run.done);
  const report = () => opts.onProgress?.(done.size, split.pieces.length);
  report();
  for (let n = 0; n < split.pieces.length; n++) {
    if (done.has(n)) continue;
    for (let k = 1; !done.has(n); k++) {
      live();
      let answer: PieceAnswer | null = null;
      // A run that is gone (404) is not started again here: the server is
      // asked again only when the owner imports the file again.
      try { answer = await t.piece(run.id, n, split.pieces[n]); }
      catch (e) { if (!lostConnection(e) || k >= tries) throw e; }
      if (answer?.state === "done") { done.add(n); break; }
      // Still saving, or the answer was lost: follow the run until it says.
      for (let w = 0; w < 10 && !done.has(n); w++) {
        await sleep(Math.min(4000, 500 * 2 ** Math.min(w, 3)));
        const s = await retry(() => t.status(run.id));
        s.done.forEach(d => done.add(d));
        const failed = s.failed?.find(f => f.piece === n);
        // A try nobody waited for failed: one that can't succeed until the
        // owner acts ends the restore with what to do; another is sent again.
        if (failed?.final) throw new Error(failed.message);
        if (failed || !answer) break;
      }
      if (!done.has(n) && k >= (answer?.state === "working" ? 3 * tries : tries)) throw new Error("the restore stopped answering; import the same file again to pick it up");
    }
    report();
  }
  const final = await retry(() => t.status(run.id));
  if (final.status !== "done") throw new Error(`the restore saved ${final.done.length} of ${final.pieces} pieces; import the same file again to finish it`);
  return final.totals;
}
