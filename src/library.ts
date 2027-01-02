// An app reading the whole library (brain_library_list): every active and
// archived memory, in pages, and only after the owner says yes to that one
// request on the Review screen of the web app. What a yes is, and what ends
// it, is decided in the database (20270201000000_library_requests.sql), in
// the same step that gives a page.
//
// Like the brain, every query here runs with the service-role client and
// filters by this.ownerId itself. Never add a query without that filter.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BrainError, fail, isUuid } from "./brain-core.js";
import { fence, oneLine, safeLine } from "./text.js";

/** Memories on one page: at most about 30,000 characters, which apps take in one answer. */
export const LIBRARY_PAGE_SIZE = 50;
/** How long a yes lasts. */
export const LIBRARY_YES_MINUTES = 60;
/** How often one connection may ask in 24 hours, so an app can't wear the owner down. */
export const LIBRARY_ASKS_PER_DAY = 10;

/** What every request without a usable yes answers, whatever the reason. */
export const LIBRARY_NO_YES = "There is no yes from the owner for this request, so nothing was read. The owner answers each request once, on the Review screen of the web app, and a yes lasts one hour. " +
  "If the user still wants this and nothing waits for them there, call brain_library_list with no request_id to ask again.";
export const LIBRARY_GONE = "That library request isn't waiting any more. It may have run out, or been answered.";
const DISCONNECTED = "That app is no longer connected, so its library request is gone.";
const PAUSED = "memory is paused by its owner: nothing can be recalled or saved until they resume it in the web app.";
const NOT_READY = "this server can't take library requests yet; nothing was read";

/** The connection a call comes from: its grant stays the same when an app refreshes its tokens. */
export interface Connection { grantId: string; tokenId: string; name: string }

export type LibraryAsk =
  | { outcome: "asked" | "waiting"; id: string }
  | { outcome: "approved"; id: string; until: string; next: number; pages: number };

export interface LibraryRow {
  id: string; summary: string; type: string; status: "active" | "archived"; archive_reason: string | null; created_at: string;
  /** It says more than its summary. */
  details: boolean;
}
export interface LibraryPage {
  id: string; page: number; pages: number; total: number;
  /** The place in the library of this page's first memory. */
  from: number;
  /** How many memories this page had at the yes: the ones deleted since are missing from `memories`. */
  asked_for: number;
  /** When the owner said yes, and until when. */
  as_of: string; until: string;
  memories: LibraryRow[];
}

/** A request on the owner's screen. */
export interface LibraryRequest {
  id: string; app: string; status: "waiting" | "approved" | "done"; created_at: string; expires_at: string;
  /** After a yes: how many memories are on its list, and how far down the list the app got.
   *  Not how many it was given: one deleted since the yes is passed over. */
  total: number | null; reached: number;
}

const code = (e: unknown) => (e as { code?: string } | null)?.code;
/** The migration isn't in this database yet. */
const missing = (e: unknown) => ["PGRST202", "PGRST205", "42P01"].includes(code(e) ?? "");

export class Library {
  constructor(private db: SupabaseClient, readonly ownerId: string, private connection?: Connection) {}

  private get from(): Connection {
    if (!this.connection) throw new Error("only a connected app asks for the library");
    return this.connection;
  }

  /** An app asks. Nothing is read: the request waits for the owner. */
  async ask(): Promise<LibraryAsk> {
    const { data, error } = await this.db.rpc("library_ask", {
      p_owner: this.ownerId, p_grant: this.from.grantId, p_asked_by: oneLine(this.from.name).slice(0, 120) || "app", p_daily: LIBRARY_ASKS_PER_DAY,
    });
    if (missing(error)) throw new BrainError(NOT_READY, 503);
    fail("ask for the library", error);
    const row = (data as { outcome: string; request_id: string; until: string; next_page: number; page_count: number }[])[0];
    switch (row?.outcome) {
      case "asked": case "waiting": return { outcome: row.outcome, id: row.request_id };
      case "approved": return { outcome: "approved", id: row.request_id, until: row.until, next: row.next_page, pages: row.page_count };
      case "cap": throw new BrainError(`This connection already asked for the library ${LIBRARY_ASKS_PER_DAY} times in the last 24 hours. Nothing was asked or read.`, 429);
      default: throw new Error(`ask for the library: unexpected outcome ${row?.outcome}`);
    }
  }

  /** One page, if the owner said yes to this request and the yes still stands. */
  async page(id: string, page: number): Promise<LibraryPage> {
    if (!isUuid(id)) throw new BrainError(LIBRARY_NO_YES, 403);
    const { data, error } = await this.db.rpc("library_page", {
      p_owner: this.ownerId, p_grant: this.from.grantId, p_token: this.from.tokenId, p_request: id, p_page: page,
    });
    if (missing(error)) throw new BrainError(NOT_READY, 503);
    fail("read the library", error);
    const r = data as { outcome: string; next_page: number; done: boolean } & Omit<LibraryPage, "id">;
    switch (r?.outcome) {
      case "page": return { ...r, id: id.toLowerCase() };
      case "no_yes": throw new BrainError(LIBRARY_NO_YES, 403);
      case "paused": throw new BrainError(PAUSED, 423);
      case "order": throw new BrainError(r.done
        ? `The library was read to the end, and this yes was for one pass. Only the last page, ${r.pages}, can be given again. Another pass needs a new yes.`
        : `Pages go in order: page ${r.next_page} of ${r.pages} is next${r.next_page > 1 ? `, and page ${r.next_page - 1} can be given again` : ""}. Nothing was read.`, 409);
      default: throw new Error(`read the library: unexpected outcome ${r?.outcome}`);
    }
  }

  // ------------------------------------------------------------- the owner
  /** What waits for the owner, and what they said yes to within the hour, newest first. */
  async open(): Promise<LibraryRequest[]> {
    const now = new Date().toISOString();
    const { data, error } = await this.db.from("library_requests")
      .select("id, grant_id, asked_by, status, created_at, expires_at, total, page_size, pages_read")
      .eq("owner_id", this.ownerId).in("status", ["waiting", "approved", "done"]).gt("expires_at", now)
      .order("created_at", { ascending: false }).order("id").limit(200);
    if (missing(error)) return [];
    fail("read library requests", error);
    if (!data?.length) return [];
    // One whose app was disconnected, or whose tokens a new password ended, can't be used any more.
    const { data: live, error: tErr } = await this.db.from("access_tokens").select("grant_id")
      .eq("owner_id", this.ownerId).in("grant_id", [...new Set(data.map(r => r.grant_id as string))])
      .is("revoked_at", null).or(`expires_at.is.null,expires_at.gt.${now}`).limit(1000);
    fail("read connections", tErr);
    const connected = new Set((live ?? []).map(t => t.grant_id));
    return data.filter(r => connected.has(r.grant_id)).map(r => ({
      id: r.id, app: oneLine(r.asked_by), status: r.status, created_at: r.created_at, expires_at: r.expires_at,
      total: r.total, reached: Math.min(r.total ?? 0, r.pages_read * (r.page_size ?? 0)),
    }));
  }

  /** How many memories a yes given now would be over. */
  async size(): Promise<{ active: number; archived: number }> {
    const count = async (status: "active" | "archived") => {
      let q = this.db.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", this.ownerId).eq("status", status);
      // Replaced while it still waited for review: no app reads it (neverApproved).
      if (status === "archived") q = q.is("staged_reason", null);
      const { count: n, error } = await q;
      fail("count the library", error);
      return n ?? 0;
    };
    const [active, archived] = await Promise.all([count("active"), count("archived")]);
    return { active, archived };
  }

  /** The owner says yes to one request, once. Web app only. */
  async approve(id: string): Promise<void> {
    if (!isUuid(id)) throw new BrainError(LIBRARY_GONE, 404);
    const { data, error } = await this.db.rpc("library_approve", { p_owner: this.ownerId, p_request: id, p_page_size: LIBRARY_PAGE_SIZE, p_minutes: LIBRARY_YES_MINUTES });
    if (missing(error)) throw new BrainError(LIBRARY_GONE, 404);
    fail("approve library request", error);
    switch (data) {
      case "approved": return;
      case "gone": throw new BrainError(LIBRARY_GONE, 404);
      case "paused": throw new BrainError(PAUSED, 423);
      case "disconnected": throw new BrainError(DISCONNECTED, 409);
      default: throw new Error(`approve library request: unexpected outcome ${String(data)}`);
    }
  }

  /** The owner says no to a request that waits. */
  deny(id: string): Promise<boolean> { return this.end(id, ["waiting"], "denied"); }
  /** The owner takes a yes back, also after the last page, which can be given again until the hour is over. Once this is answered, no page follows. */
  stop(id: string): Promise<boolean> { return this.end(id, ["approved", "done"], "stopped"); }

  private async end(id: string, was: string[], status: "denied" | "stopped"): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.from("library_requests").update({ status, memory_ids: null, ...(status === "denied" ? { decided_at: new Date().toISOString() } : {}) })
      .eq("owner_id", this.ownerId).eq("id", id).in("status", was).gt("expires_at", new Date().toISOString()).select("id");
    if (missing(error)) return false;
    fail("end library request", error);
    return !!data?.length;
  }

  // ------------------------------------------------------------- text
  static formatAsk(a: LibraryAsk): string {
    if (a.outcome === "approved")
      return `The owner said yes to this connection's request [${a.id}], until ${a.until}. Page ${a.next} of ${a.pages} is next: call brain_library_list with request_id ${a.id} and page ${a.next}.`;
    return `${a.outcome === "waiting" ? "already waiting" : "waiting"} for the owner's yes [${a.id}]: nothing was read. The owner says yes or no to this one request on the Review screen of the web app, where it waits for 24 hours. Tell the user. ` +
      `After their yes, call brain_library_list with request_id ${a.id} and page 1: it lasts one hour, for this connection and for one pass through the library.`;
  }

  static formatPage(p: LibraryPage): string {
    const gone = p.asked_for - p.memories.length;
    const head = p.total === 0 ? "The library is empty: no active or archived memories when the owner said yes."
      : `library page ${p.page} of ${p.pages}: memories ${p.from} to ${p.from + p.asked_for - 1} of ${p.total}, newest first, active and archived, as it was when the owner said yes at ${p.as_of}.`;
    return [
      head,
      ...fence(p.memories.map(m => `- [${m.id}] ${safeLine(m.summary)} (${m.type}; ${m.status === "archived" ? `archived${m.archive_reason ? `, ${m.archive_reason.toLowerCase()}` : ""}` : "active"}; ${m.created_at.slice(0, 10)}${m.details ? "; has details" : ""})`)),
      ...(gone ? [`${gone} of this page's memories ${gone === 1 ? "was" : "were"} deleted since.`] : []),
      p.page < p.pages
        ? `Next: call brain_library_list with request_id ${p.id} and page ${p.page + 1}, before ${p.until}.`
        : `That was the last page. Until ${p.until} this page can be given again, in case it got lost; nothing else can. Another pass needs a new yes.`,
      ...(p.memories.some(m => m.details) ? ["brain_recall reads one memory's details by its id."] : []),
    ].join("\n");
  }
}
