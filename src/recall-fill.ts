// Giving cues their vector in the larger recall space (embedding_large), the
// one way both the server (a sweep or search) and `npm run reembed:large` do it.
//
// - Only cues of active memories: never archived ones or ones waiting for the
//   owner's review, which recall can't wake anyway.
// - A cue is claimed in the database (large_claimed_at) before it is sent, so
//   two requests or two server instances never pay to embed the same cue. A
//   claim lapses after CLAIM_MS, so a crashed holder delays a cue, never loses it.
// - Every vector is checked (3,072 finite numbers, not all zero) before it is saved.

import type { SupabaseClient } from "@supabase/supabase-js";
import { isRecallVector, toPgVector, type RecallEmbedder } from "./embeddings.js";
import type { EmbeddingLane } from "./admin-counters.js";

export const CLAIM_MS = 120_000;

export type CueRow = { id: string; owner_id: string; cue_text: string };

/** Semantic cues of active memories that have no larger vector yet, by id. */
export async function missingCues(db: SupabaseClient, opts: { owner?: string; after?: string | null; limit: number }): Promise<CueRow[]> {
  let q = db.from("memory_cues").select("id, owner_id, cue_text, memories!inner(status)")
    .eq("kind", "semantic").is("embedding_large", null).eq("memories.status", "active")
    .order("id").limit(opts.limit);
  if (opts.owner) q = q.eq("owner_id", opts.owner);
  if (opts.after) q = q.gt("id", opts.after);
  const { data, error } = await q;
  if (error) throw new Error(`read cues to embed: ${error.message}`);
  return ((data ?? []) as any[]).map(r => ({ id: String(r.id), owner_id: String(r.owner_id), cue_text: String(r.cue_text) }));
}

/** Claims these cues for embedding. Returns the ones this caller now holds, in
 *  the order given; a cue someone else holds (claimed less than CLAIM_MS ago),
 *  or that got a vector meanwhile, is left out. The claim is one UPDATE, so of
 *  two callers racing for a cue exactly one gets it. */
export async function claimCues(db: SupabaseClient, rows: CueRow[], now = Date.now()): Promise<CueRow[]> {
  if (!rows.length) return [];
  const stale = new Date(now - CLAIM_MS).toISOString();
  const { data, error } = await db.from("memory_cues").update({ large_claimed_at: new Date(now).toISOString() })
    .in("id", rows.map(r => r.id)).eq("kind", "semantic").is("embedding_large", null)
    .or(`large_claimed_at.is.null,large_claimed_at.lt."${stale}"`)
    .select("id");
  if (error) throw new Error(`claim cues to embed: ${error.message}`);
  const held = new Set(((data ?? []) as { id: unknown }[]).map(r => String(r.id)));
  return rows.filter(r => held.has(r.id));
}

/** Lets go of claims after a failed embed, so the next request can try at once. */
export async function releaseCues(db: SupabaseClient, rows: CueRow[]): Promise<void> {
  if (!rows.length) return;
  await db.from("memory_cues").update({ large_claimed_at: null })
    .in("id", rows.map(r => r.id)).is("embedding_large", null);
}

/** Embeds claimed cues and saves their vectors. Returns how many were saved.
 *  Nothing is saved unless every vector is usable. */
export async function embedAndSave(db: SupabaseClient, embedder: RecallEmbedder, rows: CueRow[], lane: EmbeddingLane): Promise<number> {
  if (!rows.length) return 0;
  let vectors: number[][];
  try {
    vectors = await embedder.embedMany(rows.map(r => r.cue_text), lane);
    if (vectors.length !== rows.length || !vectors.every(isRecallVector)) throw new Error("embedding returned unusable vectors");
  } catch (err) {
    await releaseCues(db, rows).catch(() => {});
    throw err;
  }
  const byOwner = new Map<string, { id: string; text: string; embedding: string }[]>();
  rows.forEach((r, i) => {
    const list = byOwner.get(r.owner_id) ?? [];
    list.push({ id: r.id, text: r.cue_text, embedding: toPgVector(vectors[i]) });
    byOwner.set(r.owner_id, list);
  });
  let saved = 0;
  for (const [owner, list] of byOwner) {
    const { data, error } = await db.rpc("brain_cue_large_set", { p_owner: owner, p_rows: list });
    if (error) throw new Error(`save larger cue vectors: ${error.message}`);
    saved += Number(data ?? 0);
  }
  return saved;
}
