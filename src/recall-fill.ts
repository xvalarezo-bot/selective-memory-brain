// Giving cues their vector in the larger recall space (embedding_large), the
// one way both the server (a sweep, or a search in the web app) and `npm run reembed:large` do it.
//
// - Only cues of active memories: never archived ones or ones waiting for the
//   owner's review, which recall can't wake anyway.
// - A cue is claimed in the database (large_claimed_at) before it is sent, so
//   two requests or two server instances never pay to embed the same cue. A
//   claim lapses after CLAIM_MS, so a crashed holder delays a cue, never loses it.
//   Its time says whose it is: a request sends again and lets go only under the
//   claim it made, so one that was slow never undoes a newer one's.
// - Every request asks first whether the cues' owners have agreed to OpenAI
//   (embedAndSave), so no caller can forget to, and is counted against the
//   caller's ceiling before it is sent (EmbedOptions.reserve).
// - Every vector is checked (3,072 finite numbers, not all zero) before it is saved.

import { randomInt } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isRecallVector, toPgVector, type EmbedOptions, type RecallEmbedder } from "./embeddings.js";
import { OPENAI_CONSENT_VERSION, mayUseOpenAI } from "./openai-consent.js";
import type { EmbeddingLane } from "./admin-counters.js";

export const CLAIM_MS = 120_000;

export type CueRow = { id: string; owner_id: string; cue_text: string };
/** Cues one claimCues call holds, all under the same large_claimed_at. */
export type Held = { rows: CueRow[]; claim: string };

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

/** Claims these cues for embedding and returns the ones this caller now
 *  holds, as they read at the claim: the text that is sent is the cue's text
 *  at that moment, never an earlier read. One UPDATE decides it all at once:
 *  the cue must still belong to the owner it was read for, still be semantic,
 *  still lack a vector, not be held by someone else (claimed less than CLAIM_MS
 *  ago), and its memory must still be active in the same statement, so a memory
 *  archived or sent back to review after the read is never sent. Of two
 *  callers racing for a cue exactly one gets it. */
export async function claimCues(db: SupabaseClient, rows: CueRow[], now = Date.now()): Promise<Held> {
  // Postgres keeps microseconds: three random digits keep two claims made in
  // the same millisecond apart.
  const claim = new Date(now).toISOString().replace("Z", `${String(randomInt(1000)).padStart(3, "0")}Z`);
  if (!rows.length) return { rows: [], claim };
  const stale = new Date(now - CLAIM_MS).toISOString();
  const wanted = new Map(rows.map(r => [r.id, r]));
  const owners = [...new Set(rows.map(r => r.owner_id))];
  const { data, error } = await db.from("memory_cues").update({ large_claimed_at: claim })
    .in("id", [...wanted.keys()]).in("owner_id", owners).eq("kind", "semantic").is("embedding_large", null)
    .or(`large_claimed_at.is.null,large_claimed_at.lt."${stale}"`)
    .eq("memories.status", "active")
    .select("id, owner_id, cue_text, memories!inner(status)");
  if (error) throw new Error(`claim cues to embed: ${error.message}`);
  const held = new Map<string, CueRow>();
  for (const r of (data ?? []) as any[]) {
    const want = wanted.get(String(r?.id));
    // Only what was asked for, for the owner it was read for, and never a cue
    // whose memory the claim saw as anything but active.
    if (!want || String(r.owner_id) !== want.owner_id || typeof r.cue_text !== "string") continue;
    if (r.memories != null && r.memories.status !== "active") continue;
    held.set(want.id, { id: want.id, owner_id: want.owner_id, cue_text: r.cue_text });
  }
  return { rows: rows.filter(r => held.has(r.id)).map(r => held.get(r.id)!), claim };
}

/** True while every one of these cues may still be sent as it was claimed:
 *  this claim still holds it, it still belongs to the same owner, is still
 *  semantic, still lacks a larger vector, still has the same text, and its
 *  memory is still active. Asked before a failed batch is sent again, because
 *  the owner may have archived the memory, sent it back to review or edited
 *  the cue while the first attempt ran. Any doubt (a read error, a missing
 *  row) is a no. */
export async function stillEligible(db: SupabaseClient, { rows, claim }: Held): Promise<boolean> {
  if (!rows.length) return true;
  const { data, error } = await db.from("memory_cues").select("id, owner_id, cue_text, memories!inner(status)")
    .in("id", rows.map(r => r.id)).eq("kind", "semantic").is("embedding_large", null).eq("large_claimed_at", claim)
    .eq("memories.status", "active");
  if (error) return false;
  const now = new Map(((data ?? []) as any[]).map(r => [String(r?.id), r]));
  return rows.every(r => {
    const x = now.get(r.id);
    return !!x && String(x.owner_id) === r.owner_id && x.cue_text === r.cue_text
      && (x.memories == null || x.memories.status === "active");
  });
}

/** Lets go of this claim after a failed embed, so the next request can try at
 *  once. A cue someone else claimed since stays theirs. */
export async function releaseCues(db: SupabaseClient, { rows, claim }: Held): Promise<void> {
  if (!rows.length) return;
  await db.from("memory_cues").update({ large_claimed_at: null })
    .in("id", rows.map(r => r.id)).is("embedding_large", null).eq("large_claimed_at", claim);
}

/** Embeds claimed cues and saves their vectors. Returns how many were saved.
 *  Nothing is sent unless every owner of these cues has agreed (it throws
 *  ConsentMissing), and the database saves nothing for an owner who took it
 *  back meanwhile. Nothing is saved unless every vector is usable. A failed batch is sent
 *  again only if its cues are all still eligible (stillEligible); otherwise
 *  the call throws RetryDeferred and the cues wait for the next sweep. */
export async function embedAndSave(db: SupabaseClient, embedder: RecallEmbedder, held: Held, lane: EmbeddingLane,
  opts: Omit<EmbedOptions, "allowed">): Promise<number> {
  const { rows, claim } = held;
  if (!rows.length) return 0;
  const owners = [...new Set(rows.map(r => r.owner_id))];
  let vectors: number[][];
  try {
    const theirs = opts.beforeRetry;
    vectors = await embedder.embedMany(rows.map(r => r.cue_text), lane, {
      ...opts,
      allowed: () => mayUseOpenAI(db, owners),
      beforeRetry: async (start, count) =>
        (await stillEligible(db, { rows: rows.slice(start, start + count), claim })) && (theirs ? await theirs(start, count) : true),
    });
    if (vectors.length !== rows.length || !vectors.every(isRecallVector)) throw new Error("embedding returned unusable vectors");
  } catch (err) {
    await releaseCues(db, held).catch(() => {});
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
    const { data, error } = await db.rpc("brain_cue_large_set", { p_owner: owner, p_rows: list, p_version: OPENAI_CONSENT_VERSION });
    if (error) throw new Error(`save larger cue vectors: ${error.message}`);
    saved += Number(data ?? 0);
  }
  return saved;
}
