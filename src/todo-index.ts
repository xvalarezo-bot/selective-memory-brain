// Reading open to-dos for the owner's order, shared by brain.ts (wake) and
// todos.ts (the list and the web view) so neither imports the other.
//
// The owner's order can name any open to-do, wherever its due day puts it,
// so ranking starts from every open to-do's id and due day, not from a window
// of the soonest due. Text is then read only for the to-dos shown.

import type { SupabaseClient } from "@supabase/supabase-js";

/** Rows per read of the id index: within PostgREST's default max rows. */
const INDEX_PAGE = 1000;
/** Ids per read by id, so the request address stays short. */
const ID_CHUNK = 50;

export interface IndexedTodo { id: string; due_on: string | null }

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

/** Every open to-do's id and due day, soonest due, then oldest. */
export async function openTodoIndex(db: SupabaseClient, ownerId: string): Promise<IndexedTodo[]> {
  const out: IndexedTodo[] = [];
  for (let from = 0; ; from += INDEX_PAGE) {
    const { data, error } = await db.from("todos").select("id, due_on")
      .eq("owner_id", ownerId).eq("status", "open")
      .order("due_on", { ascending: true, nullsFirst: false }).order("created_at", { ascending: true }).order("id")
      .range(from, from + INDEX_PAGE - 1);
    fail("list open to-dos", error);
    out.push(...((data ?? []) as IndexedTodo[]));
    if ((data ?? []).length < INDEX_PAGE) return out;
  }
}

/** The order the owner saved in the web app. It may name to-dos that are no
 *  longer open. Empty when they never moved a card. */
export async function savedTodoOrder(db: SupabaseClient, ownerId: string): Promise<string[]> {
  const { data, error } = await db.from("brain_settings").select("todo_display_order")
    .eq("owner_id", ownerId).maybeSingle();
  fail("read to-do order", error);
  return data?.todo_display_order ?? [];
}

/** Open to-dos by id, in the order of `ids`. One completed in the meantime is
 *  left out. */
export async function openTodosById<T extends { id: string }>(db: SupabaseClient, ownerId: string, columns: string, ids: readonly string[]): Promise<T[]> {
  const byId = new Map<string, T>();
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data, error } = await db.from("todos").select(columns)
      .eq("owner_id", ownerId).eq("status", "open").in("id", ids.slice(i, i + ID_CHUNK));
    fail("read open to-dos", error);
    for (const row of (data ?? []) as unknown as T[]) byId.set(row.id, row);
  }
  return ids.flatMap(id => byId.get(id) ?? []);
}
