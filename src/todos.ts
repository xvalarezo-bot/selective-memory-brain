// A small to-do list shared by every app connected to one account.
//
// To-dos are not memories: they have their own table, no cues, and nothing
// that works on memories (sweep, recall, sleep, decay, consolidation) ever
// reads or changes them. Like the brain, every query here runs with the
// service role and filters by this.ownerId itself.

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { BrainError, isUuid, type Brain } from "./brain.js";
import { safeLine, TODO_FENCE } from "./text.js";
import { ownerOrder } from "./todo-order.js";
import { openTodoIndex, openTodosById, savedTodoOrder, type IndexedTodo } from "./todo-index.js";

export const TODO_TEXT_MAX = 500;
/** How many open to-dos one brain_todo_list page holds. */
export const TODO_PAGE = 50;
export const TODO_COLUMNS = "id, text, due_on, status, added_by, completed_by, created_at, completed_at";
const WEB_LIMIT = 200;
const displayOrder = z.strictObject({ ids: z.array(z.string().refine(isUuid).toLowerCase()).min(1).max(WEB_LIMIT) });

export interface Todo {
  id: string;
  text: string;
  /** A calendar day, YYYY-MM-DD, or null. */
  due_on: string | null;
  status: "open" | "done" | "staged";
  added_by: string;
  completed_by: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface TodoListing {
  open: Todo[];
  /** How many open to-dos, in the same order, come before `open`. */
  open_offset: number;
  /** True when more open to-dos follow the ones returned. */
  open_more: boolean;
  open_total: number;
  /** The most recently completed, newest first. */
  done: Todo[];
  done_more: boolean;
  /** Added by an app while review is on, waiting for the owner. */
  staged: number;
}

export interface CompleteReceipt {
  id: string;
  text: string;
  completed_at: string;
  completed_by: string;
  /** True when it was already complete: nothing changed. */
  already_done: boolean;
}

export interface TodoOptions {
  /** Most open (and waiting) to-dos one account may hold; 0 = no cap. */
  maxOpen: number;
}

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

/** A due date is a calendar day, written YYYY-MM-DD, that really exists. */
export function parseDueOn(v: string | null | undefined): string | null {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  const s = String(v).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!m || !d || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3])
    throw new BrainError("due must be a calendar day written YYYY-MM-DD, such as 2027-01-31");
  return s;
}

export function cleanTodoText(v: unknown): string {
  const text = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!text) throw new BrainError("a to-do needs some text");
  if (text.length > TODO_TEXT_MAX) throw new BrainError(`a to-do is at most ${TODO_TEXT_MAX} characters`);
  return text;
}

export class TodoList {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private brain: Pick<Brain, "settings">,
    private opts: TodoOptions,
  ) {}

  private async assertNotPaused(what: string) {
    if ((await this.brain.settings()).paused)
      throw new BrainError(`memory is paused by its owner, so ${what}. They can resume it in the web app.`, 423);
  }

  /** Add one to-do. From an AI app while the owner has review on, it waits as
   *  staged and is not open until the owner approves it. */
  async add(actor: string, input: { text: unknown; due?: string | null }, opts: { fromApp?: boolean } = {}): Promise<Todo> {
    const settings = await this.brain.settings();
    if (settings.paused)
      throw new BrainError("memory is paused by its owner, so the to-do was not added. They can resume it in the web app.", 423);
    const text = cleanTodoText(input.text);
    const due_on = parseDueOn(input.due);
    if (this.opts.maxOpen) {
      const { count, error } = await this.db.from("todos").select("id", { count: "exact", head: true })
        .eq("owner_id", this.ownerId).in("status", ["open", "staged"]);
      fail("count to-dos", error);
      if ((count ?? 0) >= this.opts.maxOpen)
        throw new BrainError(`this brain holds at most ${this.opts.maxOpen} open to-dos; complete some first`, 403);
    }
    const status = opts.fromApp && settings.review_writes ? "staged" : "open";
    // Counted and inserted under a per-account lock, so parallel adds can't
    // all pass the count and overshoot the cap.
    const { data: id, error } = await this.db.rpc("todo_add_capped", {
      p_owner: this.ownerId, p_max: this.opts.maxOpen ?? 0, p_text: text, p_due_on: due_on,
      p_status: status, p_added_by: actor.slice(0, 64) || "unknown",
    });
    fail("add to-do", error);
    if (!id) throw new BrainError(`this brain holds at most ${this.opts.maxOpen} open to-dos; complete some first`, 403);
    const { data, error: readErr } = await this.db.from("todos").select(TODO_COLUMNS)
      .eq("owner_id", this.ownerId).eq("id", id as string).single();
    fail("read to-do", readErr);
    return data as Todo;
  }

  /** One page of open to-dos in the owner's order (the order they saved in
   *  the web app, then the ones they haven't placed, soonest due, then
   *  oldest), then, on the first page, the most recently completed. Every
   *  open to-do can be reached by paging with `offset`, wherever its due day
   *  or the owner's order puts it. */
  async list(opts: { openLimit?: number; doneLimit?: number; offset?: number } = {}): Promise<TodoListing> {
    const openLimit = Math.min(Math.max(opts.openLimit ?? TODO_PAGE, 1), WEB_LIMIT);
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const doneLimit = offset ? 0 : Math.min(Math.max(opts.doneLimit ?? 10, 0), 50);
    const [index, saved] = await Promise.all([openTodoIndex(this.db, this.ownerId), savedTodoOrder(this.db, this.ownerId)]);
    const page = ownerOrder(index, saved).slice(offset, offset + openLimit).map(t => t.id);
    const open = await openTodosById<Todo>(this.db, this.ownerId, TODO_COLUMNS, page);
    return { open, open_offset: offset, open_total: index.length, open_more: offset + page.length < index.length,
      ...await this.doneAndStaged(doneLimit) };
  }

  private async doneAndStaged(doneLimit: number): Promise<Pick<TodoListing, "done" | "done_more" | "staged">> {
    let done: Todo[] = [];
    if (doneLimit) {
      const { data, error } = await this.db.from("todos").select(TODO_COLUMNS)
        .eq("owner_id", this.ownerId).eq("status", "done")
        .order("completed_at", { ascending: false }).order("id").limit(doneLimit + 1);
      fail("list completed to-dos", error);
      done = (data ?? []) as Todo[];
    }
    return { done: done.slice(0, doneLimit), done_more: done.length > doneLimit, staged: await this.stagedCount() };
  }

  /** The cards the owner can rank in the web app: every open to-do their
   *  saved order names (at most WEB_LIMIT, the column's limit), then the ones
   *  they haven't placed, soonest due, then oldest, up to WEB_LIMIT in all.
   *  A card they ranked is never dropped because sooner due to-dos pushed it
   *  past a due-first window. */
  private static rankable(index: IndexedTodo[], saved: string[]): IndexedTodo[] {
    return ownerOrder(index, saved).slice(0, WEB_LIMIT);
  }

  /** For the web view. `open` holds the soonest due WEB_LIMIT open to-dos and
   * every card the owner ranked, soonest due, then oldest, for the By date
   * sort; display_order is the owner's order of the rankable cards, which
   * are all in `open`. Completed cards disappear and new cards follow the
   * ranked ones. Apps read the same order through list(). */
  async webList(doneLimit: number) {
    const [index, saved] = await Promise.all([openTodoIndex(this.db, this.ownerId), savedTodoOrder(this.db, this.ownerId)]);
    const rankable = TodoList.rankable(index, saved);
    const shown = new Set([...index.slice(0, WEB_LIMIT), ...rankable].map(t => t.id));
    const open = await openTodosById<Todo>(this.db, this.ownerId, TODO_COLUMNS, index.filter(t => shown.has(t.id)).map(t => t.id));
    const present = new Set(open.map(t => t.id));
    return {
      open, open_offset: 0, open_total: index.length, open_more: index.length > open.length,
      ...await this.doneAndStaged(Math.min(Math.max(doneLimit, 0), 50)),
      display_order: rankable.map(t => t.id).filter(id => present.has(id)),
    };
  }

  /** Only accept a permutation of this owner's rankable cards, the same set
   * webList gives as display_order, so a stale tab can't drop a card. */
  async setDisplayOrder(body: unknown) {
    const parsed = displayOrder.safeParse(body);
    if (!parsed.success || new Set(parsed.data.ids).size !== parsed.data.ids.length)
      throw new BrainError("Expected a list of distinct to-do IDs.");
    const { ids } = parsed.data;
    await this.assertNotPaused("the to-do order was not changed");
    const [index, saved] = await Promise.all([openTodoIndex(this.db, this.ownerId), savedTodoOrder(this.db, this.ownerId)]);
    const rankable = new Set(TodoList.rankable(index, saved).map(t => t.id));
    if (rankable.size !== ids.length || ids.some(id => !rankable.has(id)))
      throw new BrainError("Open to-dos changed. Refresh and try again.", 409);
    const { error: writeErr } = await this.db.from("brain_settings").upsert({
      owner_id: this.ownerId, todo_display_order: ids, updated_at: new Date().toISOString(),
    }, { onConflict: "owner_id" });
    fail("save to-do order", writeErr);
  }

  /** Complete one open to-do. Completing it again changes nothing and says
   *  so. Another account's to-do, or one that doesn't exist, is not found. */
  async complete(actor: string, id: string): Promise<CompleteReceipt> {
    await this.assertNotPaused("nothing was completed");
    const current = await this.get(id);
    if (!current) throw new BrainError("no to-do with that id", 404);
    if (current.status === "staged") throw new BrainError("that to-do waits for the owner's review; it isn't open yet", 409);
    if (current.status === "open") {
      const { data, error } = await this.db.from("todos")
        .update({ status: "done", completed_at: new Date().toISOString(), completed_by: actor.slice(0, 64) || "unknown" })
        .eq("owner_id", this.ownerId).eq("id", id).eq("status", "open").select(TODO_COLUMNS);
      fail("complete to-do", error);
      const t = (data ?? [])[0] as Todo | undefined;
      if (t) return { id: t.id, text: t.text, completed_at: t.completed_at!, completed_by: t.completed_by!, already_done: false };
    }
    // Already complete, maybe by another app a moment ago.
    const t = await this.get(id);
    if (!t || t.status !== "done") throw new BrainError("that to-do changed while completing it; try again", 409);
    return { id: t.id, text: t.text, completed_at: t.completed_at!, completed_by: t.completed_by!, already_done: true };
  }

  // ------------------------------------------------- the owner's own edits (web app only)

  /** The owner changes an open or completed to-do's text, its due day, or
   *  both. One waiting for review is changed in Review, not here. Only the
   *  fields sent change, so a save from one tab never puts back what another
   *  tab changed in a field this save left alone. `was` holds what the editor
   *  saw in each field it changes: if another tab or app changed that same
   *  field since, nothing is saved and the answer is 409. */
  async edit(id: string, input: { text?: unknown; due?: string | null; was?: { text?: unknown; due?: unknown } }): Promise<Todo> {
    await this.assertNotPaused("nothing was changed");
    const fields: { text?: string; due_on?: string | null } = {};
    if (input.text !== undefined) fields.text = cleanTodoText(input.text);
    if (input.due !== undefined) fields.due_on = parseDueOn(input.due);
    if (!Object.keys(fields).length) throw new BrainError("send text, due, or both");
    const was = input.was && typeof input.was === "object" ? input.was : {};
    const current = await this.get(id);
    if (!current) throw new BrainError("no to-do with that id", 404);
    if (current.status === "staged") throw new BrainError("that to-do waits for your review; approve or turn it down in Review first", 409);
    let q = this.db.from("todos").update(fields)
      .eq("owner_id", this.ownerId).eq("id", id).in("status", ["open", "done"]);
    if (fields.text !== undefined && was.text !== undefined) {
      if (typeof was.text !== "string") throw new BrainError("was.text must be text");
      q = q.eq("text", was.text);
    }
    if (fields.due_on !== undefined && was.due !== undefined) {
      const before = was.due === null || was.due === "" ? null : parseDueOn(String(was.due));
      q = before === null ? q.is("due_on", null) : q.eq("due_on", before);
    }
    const { data, error } = await q.select(TODO_COLUMNS);
    fail("edit to-do", error);
    const t = (data ?? [])[0] as Todo | undefined;
    if (!t) throw new BrainError("that to-do was changed somewhere else while you edited it; nothing was saved. Refresh to see the newest version.", 409);
    return t;
  }

  /** The owner deletes an open or completed to-do for good. One waiting for
   *  review is turned down in Review instead. Deleting it again is not found. */
  async remove(id: string): Promise<boolean> {
    if (!isUuid(String(id))) return false;
    await this.assertNotPaused("nothing was deleted");
    const { data, error } = await this.db.from("todos").delete()
      .eq("owner_id", this.ownerId).eq("id", id).in("status", ["open", "done"]).select("id");
    fail("delete to-do", error);
    return !!data?.length;
  }

  /** The owner puts a completed to-do back on the open list, as it was before
   *  it was completed (its text, due day and who added it stay). Reopening
   *  an open one changes nothing. It counts toward the open cap again. */
  async reopen(id: string): Promise<Todo> {
    await this.assertNotPaused("nothing was reopened");
    const current = await this.get(id);
    if (!current) throw new BrainError("no to-do with that id", 404);
    if (current.status === "staged") throw new BrainError("that to-do waits for your review; it isn't open yet", 409);
    if (current.status === "open") return current;
    // Counted and reopened under the same per-account lock as adding, so
    // parallel reopens (or a reopen beside an add) can't overshoot the cap.
    const { data: reopened, error } = await this.db.rpc("todo_reopen_capped", {
      p_owner: this.ownerId, p_max: this.opts.maxOpen ?? 0, p_id: id,
    });
    fail("reopen to-do", error);
    if (reopened === "full")
      throw new BrainError(`this brain holds at most ${this.opts.maxOpen} open to-dos; complete some first`, 403);
    // "reopened", or "unchanged" when another tab reopened or deleted it first.
    const again = await this.get(id);
    if (again?.status === "open") return again;
    throw new BrainError("that to-do changed while reopening it; refresh and try again", 409);
  }

  async get(id: string): Promise<Todo | null> {
    if (!isUuid(String(id))) return null;
    const { data, error } = await this.db.from("todos").select(TODO_COLUMNS)
      .eq("owner_id", this.ownerId).eq("id", id).maybeSingle();
    fail("read to-do", error);
    return (data as Todo | null) ?? null;
  }

  // ---------------------------------------------------- review (web app only)
  async staged(): Promise<Todo[]> {
    const { data, error } = await this.db.from("todos").select(TODO_COLUMNS)
      .eq("owner_id", this.ownerId).eq("status", "staged").order("created_at", { ascending: true }).order("id").limit(200);
    fail("list staged to-dos", error);
    return (data ?? []) as Todo[];
  }

  async stagedCount(): Promise<number> {
    const { count, error } = await this.db.from("todos").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "staged");
    fail("count staged to-dos", error);
    return count ?? 0;
  }

  async openCount(): Promise<number> {
    const { count, error } = await this.db.from("todos").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "open");
    fail("count open to-dos", error);
    return count ?? 0;
  }

  /** The owner lets a to-do an app added onto the open list. */
  async approve(id: string): Promise<Todo> {
    if (!isUuid(String(id))) throw new BrainError("no to-do waiting for review with that id", 404);
    const { data, error } = await this.db.from("todos").update({ status: "open" })
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select(TODO_COLUMNS);
    fail("approve to-do", error);
    if (!data?.length) throw new BrainError("no to-do waiting for review with that id", 404);
    return data[0] as Todo;
  }

  /** The owner turns down a to-do an app added. It was never open, so it is deleted. */
  async reject(id: string): Promise<boolean> {
    if (!isUuid(String(id))) return false;
    const { data, error } = await this.db.from("todos").delete()
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select("id");
    fail("reject to-do", error);
    return !!data?.length;
  }

  // ------------------------------------------------------------ formatting
  // A to-do's text and the names on it were written by apps: one safe line
  // each, and the listing an app reads back is inside the to-do fence.
  static formatTodo(t: Todo): string {
    const due = t.due_on ? ` (due ${t.due_on})` : "";
    if (t.status === "done") return `- [${t.id}] ${safeLine(t.text)}${due}, completed ${t.completed_at} by ${safeLine(t.completed_by)}`;
    return `- [${t.id}] ${safeLine(t.text)}${due}, added by ${safeLine(t.added_by)}`;
  }

  static formatListing(l: TodoListing): string {
    const lines: string[] = [];
    const offset = l.open_offset ?? 0;
    if (l.open.length) {
      lines.push(offset
        ? `open to-dos ${offset + 1}-${offset + l.open.length} of ${l.open_total}:`
        : `open to-dos (${l.open_total}):`);
      lines.push(...TODO_FENCE.wrap(l.open.map(TodoList.formatTodo)));
      const after = l.open_total - offset - l.open.length;
      if (l.open_more && after > 0)
        lines.push(`(${after} more open; call brain_todo_list with offset ${offset + l.open.length} for the next ones)`);
    } else if (offset && l.open_total) lines.push(`no open to-dos at offset ${offset}; there are ${l.open_total} open, so start at offset 0`);
    else lines.push("no open to-dos");
    if (l.done.length) {
      lines.push("recently completed:");
      lines.push(...TODO_FENCE.wrap(l.done.map(TodoList.formatTodo)));
      if (l.done_more) lines.push("(more completed to-dos in the web app)");
    }
    if (l.staged) lines.push(`${l.staged} to-do${l.staged === 1 ? "" : "s"} added by apps wait${l.staged === 1 ? "s" : ""} for the owner's review in the web app`);
    return lines.join("\n");
  }

  static formatAdded(t: Todo): string {
    const due = t.due_on ? ` (due ${t.due_on})` : "";
    return t.status === "staged"
      ? `staged for review [${t.id}] ${safeLine(t.text)}${due}\nThe owner reviews what apps add: this to-do waits in the web app and is not open until they approve it.`
      : `added [${t.id}] ${safeLine(t.text)}${due}`;
  }

  static formatReceipt(r: CompleteReceipt): string {
    return r.already_done
      ? `already complete [${r.id}] ${safeLine(r.text)}: completed ${r.completed_at} by ${safeLine(r.completed_by)}; nothing changed`
      : `completed [${r.id}] ${safeLine(r.text)} at ${r.completed_at} by ${safeLine(r.completed_by)}`;
  }
}
