import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { BrainError, isUuid } from "./brain.js";
import { MemoryChanged, ReauthRequired, sameWords, type SeenMemory } from "./brain-core.js";
import { LINKS_PER_MEMORY } from "./neighbors.js";
import { applyChange, PROJECT_COLUMNS, type Project, type LogEntry } from "./projects.js";

const request = z.strictObject({
  action: z.enum(["approve", "reject"]),
  items: z.array(z.strictObject({
    kind: z.enum(["memory", "todo", "project", "change", "link", "dream"]),
    id: z.string().refine(isUuid).toLowerCase(),
    // A memory's words as the page showed them, so nothing is approved unseen.
    seen: z.strictObject({ summary: z.string(), body: z.string().nullable(), type: z.string(), salience: z.number() }).optional(),
  })).min(1).max(50),
});

const gone = () => new BrainError("An item is no longer waiting for review.", 404);

/** Reuse the single-change board rules. These are reads only. Never take a
 * board patch from the browser. The RPC checks versions before applying it. */
async function prepareChanges(db: SupabaseClient, owner: string, ids: string[]) {
  const patches = new Map<string, { version: number; fields: Partial<Project> }>();
  if (!ids.length) return patches;
  const { data: logs, error } = await db.from("project_log").select("id, project_id, actor, kind, text, n")
    .eq("owner_id", owner).eq("status", "staged").in("id", ids);
  if (error) throw new Error("read pending changes");
  if (logs?.length !== ids.length) throw gone();
  const entries = new Map((logs as LogEntry[]).map(e => [e.id, e]));
  const { data, error: boardError } = await db.from("projects").select(PROJECT_COLUMNS)
    .eq("owner_id", owner).eq("status", "active").in("id", [...new Set(logs.map(e => e.project_id))]);
  if (boardError) throw new Error("read pending boards");
  const boards = new Map((data as Project[]).map(p => [p.id, p]));
  for (const id of ids) {
    const e = entries.get(id)!;
    const p = boards.get(e.project_id);
    if (!p || e.kind === "opened") throw gone();
    const fields = applyChange(p, { kind: e.kind, text: e.text, n: e.n }, e.actor, new Date().toISOString()) ?? {};
    patches.set(id, { version: p.version, fields });
    boards.set(p.id, { ...p, ...fields, version: p.version + 1 });
  }
  return patches;
}

/** `confirmRule` says whether the person proved who they are in the last few
 *  minutes; it is asked only when a selected memory would become a standing rule. */
export async function reviewBulk(db: SupabaseClient, owner: string, body: unknown, maxLinks: number, confirmRule: () => Promise<boolean>) {
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new BrainError("Choose a decision and 1 to 50 review items.");
  const { action, items } = parsed.data;
  if (new Set(items.map(i => i.id)).size !== items.length) throw new BrainError("Repeated review item.");
  const changes = await prepareChanges(db, owner, items.filter(i => action === "approve" && i.kind === "change").map(i => i.id));
  const memories = action === "approve" ? items.filter(i => i.kind === "memory") : [];
  const at = new Map<string, string>();
  let rules = false;
  if (memories.length) {
    const { data, error } = await db.from("memories").select("id, type, summary, body, salience, updated_at")
      .eq("owner_id", owner).eq("status", "staged").in("id", memories.map(i => i.id));
    if (error) throw new Error("read pending memories");
    const rows = new Map((data as (SeenMemory & { id: string; updated_at: string })[]).map(r => [r.id, r]));
    for (const { id, seen } of memories) {
      const row = rows.get(id);
      if (row && seen && !sameWords(seen, row)) throw new MemoryChanged(id);
      if (row) at.set(id, row.updated_at);
      rules ||= row?.type === "procedural";
    }
    if (rules && !(await confirmRule())) throw new ReauthRequired();
  }
  // The database looks again, with the memories locked: one that became
  // procedural since is refused unless the person confirmed (p_rules), and
  // one edited since it was read here is never approved unseen (at).
  const { data, error } = await db.rpc("review_bulk_rules", {
    p_rules: rules,
    p_owner: owner, p_action: action, p_items: items.map(({ kind, id }) => ({ kind, id, ...changes.get(id), ...(at.has(id) ? { at: at.get(id) } : {}) })),
    p_max_per_memory: LINKS_PER_MEMORY, p_max_links: maxLinks,
  });
  if (error) {
    if (error.code === "P0002") throw gone();
    if (error.code === "PT423") throw new BrainError("Memory is paused.", 423);
    if (["PT409", "23505", "40001", "40P01", "PT403", "PT410"].includes(error.code))
      throw new BrainError("Review the selection individually or refresh and try again.", 409);
    throw new Error("bulk review failed");
  }
  return { count: data as number };
}
