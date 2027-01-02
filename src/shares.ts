// Omega: sharing one memory with a friend.
//
// A share carries a snapshot of the sender's memory, taken when it is sent.
// The recipient sees only who sent it, what kind of memory it is and when it
// runs out until they ask to preview it, and the preview is fenced as data.
// Accepting makes a new memory in the recipient's brain through one dedicated
// database function: never the approve or merge path, never owner-approved,
// importance capped at SHARE_SALIENCE_CAP, cues checked again, hidden
// characters stripped, and a fresh id. Once accepted the copy is the
// recipient's; nothing syncs back or forth.
//
// Every step that crosses two accounts (send, release, accept) checks in the
// database, in one transaction, that the two are friends and neither has
// blocked the other.
import type { SupabaseClient } from "@supabase/supabase-js";
import { BrainError, isUuid, type Brain, type BrainOptions } from "./brain.js";
import { brainFull, memoryLimit } from "./brain-core.js";
import { toPgVector, type Embedder } from "./embeddings.js";
import { cueProblem, normalizeText, oneLine } from "./text.js";
import type { Person, Social } from "./social.js";

/** Shares one account may send per day, and may have waiting at once. */
export const SHARES_PER_DAY = 20;
export const SHARE_PENDING_CAP = 50;
/** A shared memory never arrives more important than this. */
export const SHARE_SALIENCE_CAP = 0.5;
/** A memory holds at most this many cues, the summary's own cue included. */
const MAX_CUES = 12;
/** Days after accepting during which a share can be undone (share_undo in SQL holds the same number). */
export const UNDO_DAYS = 7;
/** What every share that isn't waiting for this account answers. */
const DUPLICATE = "You already have a memory with this summary. Nothing was merged or changed; decline the share, or change your memory first.";
export const SHARE_NOT_FOUND = "That share isn't waiting for you. It may have run out, or been taken back.";
export const SHARING_OFF = "Sharing memories isn't turned on on this server yet.";

/** Someone on a share, with the name this account gave them, if any. */
export interface SharePerson extends Person { nickname: string | null }
/** A share waiting for this account: who, what kind, until when. Never its text. */
export interface IncomingShare {
  id: string; from: SharePerson; type: string; status: "pending" | "staged";
  /** For a staged share: the AI app that accepted it, waiting for the owner. */
  accepted_by: string | null;
  created_at: string; expires_at: string;
}
/** The text of a waiting share, shown only when asked for. */
export interface SharePreview {
  id: string; from: SharePerson; type: string; summary: string; body: string | null; cues: string[];
  created_at: string; expires_at: string;
}
export type OutgoingStatus = "held" | "waiting" | "accepted" | "not accepted";
export interface OutgoingShare {
  id: string; to: SharePerson; summary: string; status: OutgoingStatus; memory_id: string | null;
  created_at: string; expires_at: string;
  /** Only while held: exactly what would go, and which app sent it, so the
   *  owner sees the whole share before letting it go. */
  held?: { body: string | null; cues: string[]; sent_by: string };
}
/** A share this account accepted, which it can undo. */
export interface AcceptedShare {
  id: string; from: SharePerson; summary: string; memory_id: string | null; accepted_by: string | null; decided_at: string | null;
  /** Whether undo still applies: within UNDO_DAYS, the copy still active,
   *  unchanged (text and cues), not approved and not linked. */
  can_undo: boolean;
}
/** A share an AI app accepted for the owner, not yet told to them. */
export interface AppAccepted { id: string; from: SharePerson; accepted_by: string | null; accepted_at: string | null; undone: boolean }
/** Items one wake lists in each notice, before it gives a count. */
export const WAKE_ITEMS = 3;
/** Where a memory came from, when a friend shared it. shared_by is null for a deleted account. */
/**
 * Who shared a memory. `changed` is true once the copy is no longer only what
 * the friend sent (edited, merged into, or made more important here): it then
 * reads as having started from their share, not as their words.
 */
export interface Provenance { shared_by: Person | null; shared_at: string; accepted_at: string; accepted_by: string; changed: boolean }
/** Who is acting: the web app (the owner) or an AI app. */
export interface Actor { actor: string; fromApp: boolean }

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

/** A body as one or more plain lines: hidden characters out, line breaks kept. */
function cleanBody(v: string | null): string | null {
  if (!v) return null;
  const text = v.split(/\r?\n/).map(l => oneLine(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text ? text.slice(0, 20000) : null;
}

const paused = () => new BrainError("memory is paused by its owner, so nothing was shared. They can resume it in the web app.", 423);

export class Shares {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private embedder: Embedder,
    private social: Social,
    private brain: Brain,
    private opts: Pick<BrainOptions, "maxMemories" | "planLimit"> = {},
  ) {}

  /** These accounts as this one knows them: handle, and its own nickname for friends. */
  private async who(ids: string[]): Promise<Map<string, SharePerson>> {
    const unique = [...new Set(ids)];
    const people = await this.social.people(unique);
    const { data, error } = unique.length
      ? await this.db.from("friendships").select("friend_id, nickname").eq("owner_id", this.ownerId).in("friend_id", unique)
      : { data: [], error: null };
    fail("read nicknames", error);
    const nick = new Map((data ?? []).map(r => [r.friend_id as string, r.nickname as string | null]));
    return new Map(unique.map(id => [id, { ...people.get(id)!, nickname: nick.get(id) ?? null }]));
  }

  private async live(by: Actor) {
    const settings = await this.brain.settings();
    if (settings.paused) throw paused();
    return settings;
  }

  // ------------------------------------------------------------------ send
  /** Shares one active memory with one friend. From an AI app it is always
   *  held for the owner to approve once in the web app, whatever the review
   *  setting: an app can be steered by what it read, and a share can't be
   *  taken back once accepted. Only the owner's own send from the web app
   *  goes straight to the friend. */
  async send(friendRef: unknown, memoryId: unknown, by: Actor): Promise<{ id: string; status: "pending" | "held"; to: SharePerson }> {
    await this.live(by);
    await this.social.requireUsername();
    const ref = typeof friendRef === "string" ? friendRef.trim() : "";
    const found = ref ? await this.social.friend(ref) : null;
    if (!found) throw new BrainError("You can only share with a friend. Add them as a friend first.", 404);
    const mid = typeof memoryId === "string" ? memoryId.trim() : "";
    if (!isUuid(mid)) throw new BrainError("memory_id must be the id of one of your memories");
    const status = by.fromApp ? "held" : "pending";
    const { data, error } = await this.db.rpc("share_send", {
      p_sender: this.ownerId, p_recipient: found.id, p_memory: mid, p_status: status,
      p_sent_by: oneLine(by.actor).slice(0, 80) || "app", p_daily: SHARES_PER_DAY, p_pending_cap: SHARE_PENDING_CAP,
    });
    fail("share memory", error);
    const row = (data as { outcome: string; share_id: string | null }[])[0];
    switch (row?.outcome) {
      case "sent": return { id: row.share_id!, status, to: (await this.who([found.id])).get(found.id)! };
      case "not_friends": throw new BrainError("You can only share with a friend. Add them as a friend first.", 404);
      case "not_found": throw new BrainError("no active memory with that id", 404);
      case "already": throw new BrainError("That memory is already waiting with this friend.", 409);
      case "rate_limited": throw new BrainError(`You've shared ${SHARES_PER_DAY} memories today. Try again tomorrow.`, 429);
      case "pending_cap": throw new BrainError(`${SHARE_PENDING_CAP} of your shares are waiting. Take some back, or wait for answers.`, 429);
      default: throw new Error(`share memory: unexpected outcome ${row?.outcome}`);
    }
  }

  /** The owner lets a held share go to their friend. Web app only. */
  async release(id: string): Promise<void> {
    // Paused means nothing leaves this brain, the owner's own clicks included.
    await this.live({ actor: "web", fromApp: false });
    if (!isUuid(id)) throw new BrainError(SHARE_NOT_FOUND, 404);
    const { data, error } = await this.db.rpc("share_release", { p_sender: this.ownerId, p_share: id });
    fail("send held share", error);
    if (data === "not_friends") throw new BrainError("You're no longer friends, so the share was dropped.", 409);
    if (data !== "ok") throw new BrainError(SHARE_NOT_FOUND, 404);
  }

  /** How many shares apps sent wait for the owner's approval. */
  async heldCount(): Promise<number> {
    const { count, error } = await this.db.from("memory_shares").select("id", { count: "exact", head: true })
      .eq("sender_id", this.ownerId).eq("status", "held").gt("expires_at", new Date().toISOString());
    fail("count held shares", error);
    return count ?? 0;
  }

  /** The sender takes back a share that hasn't been accepted. */
  async cancel(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.rpc("share_cancel", { p_sender: this.ownerId, p_share: id });
    fail("take back share", error);
    return !!data;
  }

  // ----------------------------------------------------------------- lists
  /** Shares waiting for this account. Metadata only. */
  async incoming(): Promise<IncomingShare[]> {
    const { data, error } = await this.db.from("memory_shares")
      .select("id, sender_id, type, status, decided_by, created_at, expires_at")
      .eq("recipient_id", this.ownerId).in("status", ["pending", "staged"]).gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false }).limit(200);
    fail("read shares", error);
    const who = await this.who((data ?? []).map(r => r.sender_id));
    return (data ?? []).map(r => ({
      id: r.id, from: who.get(r.sender_id)!, type: r.type, status: r.status,
      accepted_by: r.status === "staged" ? r.decided_by : null, created_at: r.created_at, expires_at: r.expires_at,
    }));
  }

  /** Shares this account sent, newest first. The text shown is its own. */
  async outgoing(): Promise<OutgoingShare[]> {
    const { data, error } = await this.db.from("memory_shares")
      .select("id, recipient_id, summary, body, cues, sent_by, status, source_memory_id, created_at, expires_at")
      .eq("sender_id", this.ownerId).neq("status", "cancelled").order("created_at", { ascending: false }).limit(200);
    fail("read sent shares", error);
    const who = await this.who((data ?? []).map(r => r.recipient_id));
    const now = Date.now();
    return (data ?? []).map(r => {
      // A decline stays "waiting" until the share would have run out, and then
      // reads the same as running out or a closed friendship: neither the
      // answer nor its timing reaches the sender.
      const live = ["held", "pending", "staged", "declined"].includes(r.status) && Date.parse(r.expires_at) > now;
      const status: OutgoingStatus = r.status === "accepted" ? "accepted" : live ? (r.status === "held" ? "held" : "waiting") : "not accepted";
      return {
        id: r.id, to: who.get(r.recipient_id)!, summary: r.summary, status, memory_id: r.source_memory_id, created_at: r.created_at, expires_at: r.expires_at,
        ...(status === "held" ? { held: {
          body: cleanBody(r.body), cues: (r.cues ?? []).map((c: string) => oneLine(c)).filter(Boolean), sent_by: oneLine(r.sent_by).slice(0, 80),
        } } : {}),
      };
    });
  }

  /** Shares an AI app accepted straight away that the owner hasn't been told
   *  about yet, oldest first, including any an app then undid: an accept
   *  followed by an undo is still told, so an app can't hide it. Nothing is
   *  marked here; the wake marks the ones it showed with markAnnounced, after
   *  its text is built. */
  async announcements(): Promise<{ items: AppAccepted[]; more: number }> {
    const { data, error } = await this.db.from("memory_shares")
      .select("id, sender_id, status, decided_by, decided_at")
      .eq("recipient_id", this.ownerId).in("status", ["accepted", "undone"]).is("announced_at", null)
      .order("decided_at", { ascending: true }).limit(WAKE_ITEMS);
    fail("read app-accepted shares", error);
    const rows = data ?? [];
    const who = await this.who(rows.map(r => r.sender_id));
    const { count, error: cErr } = await this.db.from("memory_shares").select("id", { count: "exact", head: true })
      .eq("recipient_id", this.ownerId).in("status", ["accepted", "undone"]).is("announced_at", null);
    fail("count app-accepted shares", cErr);
    return {
      items: rows.map(r => ({ id: r.id, from: who.get(r.sender_id)!, accepted_by: r.decided_by, accepted_at: r.decided_at, undone: r.status === "undone" })),
      more: Math.max(0, (count ?? 0) - rows.length),
    };
  }

  /** These app-accepted shares have now been told to the owner. */
  async markAnnounced(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const { error } = await this.db.from("memory_shares").update({ announced_at: new Date().toISOString() })
      .eq("recipient_id", this.ownerId).in("id", ids).is("announced_at", null);
    fail("mark shares announced", error);
  }

  /** Shares this account accepted in the last 30 days, which it can undo. */
  async accepted(): Promise<AcceptedShare[]> {
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const { data, error } = await this.db.from("memory_shares")
      .select("id, sender_id, summary, copy_memory_id, decided_by, decided_at")
      .eq("recipient_id", this.ownerId).eq("status", "accepted").gt("decided_at", since)
      .order("decided_at", { ascending: false }).limit(100);
    fail("read accepted shares", error);
    const who = await this.who((data ?? []).map(r => r.sender_id));
    const copies = (data ?? []).map(r => r.copy_memory_id).filter(Boolean) as string[];
    const settled = new Set<string>();
    if (copies.length) {
      const { data: prov, error: pErr } = await this.db.from("memory_provenance").select("memory_id")
        .eq("owner_id", this.ownerId).in("memory_id", copies).not("changed_at", "is", null);
      fail("read changed copies", pErr);
      // Only an active, unapproved copy can be undone.
      const { data: mem, error: mErr } = await this.db.from("memories").select("id, status, owner_approved")
        .eq("owner_id", this.ownerId).in("id", copies);
      fail("read copies", mErr);
      const list = copies.join(",");
      const { data: links, error: lErr } = await this.db.from("memory_links").select("from_id, to_id")
        .eq("owner_id", this.ownerId).or(`from_id.in.(${list}),to_id.in.(${list})`);
      fail("read copies' links", lErr);
      for (const r of prov ?? []) settled.add(r.memory_id);
      for (const r of mem ?? []) if (r.owner_approved || r.status !== "active") settled.add(r.id);
      for (const r of links ?? []) { settled.add(r.from_id); settled.add(r.to_id); }
    }
    const undoSince = Date.now() - UNDO_DAYS * 86_400_000;
    return (data ?? []).map(r => ({
      id: r.id, from: who.get(r.sender_id)!, summary: r.summary, memory_id: r.copy_memory_id, accepted_by: r.decided_by, decided_at: r.decided_at,
      can_undo: !!r.decided_at && Date.parse(r.decided_at) > undoSince && !(r.copy_memory_id && settled.has(r.copy_memory_id)),
    }));
  }

  /** The text of one share waiting for this account. */
  async preview(id: string): Promise<SharePreview> {
    const row = await this.waiting(id);
    const from = (await this.who([row.sender_id])).get(row.sender_id)!;
    return {
      id: row.id, from, type: row.type, summary: oneLine(row.summary), body: cleanBody(row.body),
      cues: (row.cues ?? []).map((c: string) => oneLine(c)).filter(Boolean), created_at: row.created_at, expires_at: row.expires_at,
    };
  }

  private async waiting(id: string) {
    if (!isUuid(id)) throw new BrainError(SHARE_NOT_FOUND, 404);
    const { data, error } = await this.db.from("memory_shares").select("*")
      .eq("recipient_id", this.ownerId).eq("id", id).maybeSingle();
    fail("read share", error);
    if (!data || !["pending", "staged"].includes(data.status) || Date.parse(data.expires_at) <= Date.now())
      throw new BrainError(SHARE_NOT_FOUND, 404);
    return data;
  }

  // ---------------------------------------------------------------- accept
  /** Accepts one share by id. From an AI app on an account with review on, it
   *  waits as staged for the owner instead. Accepting twice gives one copy. */
  async accept(id: string, by: Actor): Promise<{ result: "accepted"; memory_id: string } | { result: "staged" }> {
    const settings = await this.live(by);
    if (!isUuid(id)) throw new BrainError(SHARE_NOT_FOUND, 404);
    const { data: row, error } = await this.db.from("memory_shares").select("*")
      .eq("recipient_id", this.ownerId).eq("id", id).maybeSingle();
    fail("read share", error);
    if (row?.status === "accepted" && row.copy_memory_id) return { result: "accepted", memory_id: row.copy_memory_id };
    if (!row || !["pending", "staged"].includes(row.status)) throw new BrainError(SHARE_NOT_FOUND, 404);
    const actor = oneLine(by.actor).slice(0, 80) || "app";
    const stage = by.fromApp && settings.review_writes;

    let summary = "", summaryNorm = "", body: string | null = null, cues: unknown[] = [];
    if (!stage) {
      summary = oneLine(row.summary).slice(0, 500);
      summaryNorm = normalizeText(summary);
      if (!summary || cueProblem(summary)) throw new BrainError("This shared memory's summary can't be used as a cue, so it can't be accepted.", 422);
      body = cleanBody(row.body);
      // The sender's cues are checked again here; any that wouldn't pass now are left out.
      const seen = new Set([summaryNorm]);
      const texts: { text: string; auto: boolean }[] = [{ text: summary.slice(0, 200), auto: true }];
      for (const raw of row.cues ?? []) {
        const c = oneLine(raw).slice(0, 200);
        const n = normalizeText(c);
        if (!c || cueProblem(c) || seen.has(n) || texts.length >= MAX_CUES) continue;
        seen.add(n); texts.push({ text: c, auto: false });
      }
      const vectors = await this.embedder.embedMany(texts.map(t => t.text));
      cues = texts.map((t, i) => ({ text: t.text, norm: normalizeText(t.text), auto: t.auto, embedding: toPgVector(vectors[i]) }));
    }

    const max = await memoryLimit(this.opts);
    const { data, error: accErr } = await this.db.rpc("share_accept", {
      p_owner: this.ownerId, p_share: id, p_actor: actor, p_stage: stage, p_announce: by.fromApp,
      p_summary: summary, p_summary_norm: summaryNorm, p_body: body, p_salience: Math.min(Number(row.salience), SHARE_SALIENCE_CAP),
      p_cues: cues, p_max: max,
    });
    // A plain memory written with the same summary at the same moment can still
    // meet the unique index first; that is the same answer as a duplicate.
    if (accErr && (accErr as { code?: string }).code === "23505") throw new BrainError(DUPLICATE, 409);
    fail("accept share", accErr);
    const out = (data as { outcome: string; copy_id: string | null }[])[0];
    switch (out?.outcome) {
      case "accepted": return { result: "accepted", memory_id: out.copy_id! };
      // Also when review was turned on since it was read above.
      case "staged": return { result: "staged" };
      case "paused": throw paused();
      case "duplicate": throw new BrainError(DUPLICATE, 409);
      case "full": throw new BrainError(brainFull(max), 403);
      case "not_found": throw new BrainError(SHARE_NOT_FOUND, 404);
      default: throw new Error(`accept share: unexpected outcome ${out?.outcome}`);
    }
  }

  /** Turns a waiting share down. */
  async decline(id: string, by: Actor): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.rpc("share_decline", { p_owner: this.ownerId, p_share: id, p_actor: oneLine(by.actor).slice(0, 80) || "app" });
    fail("decline share", error);
    return !!data;
  }

  /**
   * Undoes an accepted share: this account's copy is deleted. Only within
   * UNDO_DAYS of accepting, and only while the copy is unchanged and not
   * approved by the owner; otherwise nothing happens and this returns false.
   */
  async undo(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.rpc("share_undo", { p_owner: this.ownerId, p_share: id });
    fail("undo share", error);
    return !!data;
  }

  /** Who shared this memory with this account, if a friend did. */
  async provenance(memoryId: string): Promise<Provenance | null> {
    if (!isUuid(memoryId)) return null;
    const { data, error } = await this.db.from("memory_provenance").select("sender_id, shared_at, accepted_at, accepted_by, changed_at")
      .eq("owner_id", this.ownerId).eq("memory_id", memoryId).maybeSingle();
    fail("read provenance", error);
    if (!data) return null;
    const sender = data.sender_id ? (await this.social.people([data.sender_id])).get(data.sender_id)! : null;
    return { shared_by: sender, shared_at: data.shared_at, accepted_at: data.accepted_at, accepted_by: data.accepted_by, changed: !!data.changed_at };
  }
}
