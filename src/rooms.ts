// The meeting room: one shared thread where the AI apps connected to an
// account talk a question through, with the account owner as chair.
//
// States: open -> closing (chair approved closing in the web app, or the
// chair's own close is saving) -> closed.
// An AI can close the room only when the chair approved and every AI that
// posted a TURN said "Ready: yes" in its latest TURN and the closer has read
// every turn. Closing saves the summary as a memory and deletes the turns.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Brain, BrainError, isUuid, pageAll } from "./brain.js";
import { ReviewCameOn } from "./brain-write.js";
import { oneLine, parseTurn, quoteBody, quoted, ROOM_FENCE, ROOM_TOPIC_FENCE, safeLine } from "./text.js";

export const ROOM_MAX_TURN_CHARS = 50_000;
export const ROOM_MAX_TOTAL_CHARS = 1_500_000;
/** A chair's close claim left by a server that stopped mid-close lapses after this. */
const CLOSE_CLAIM_LAPSE_MS = 5 * 60_000;
/** The longest invited name: the same as the longest name a post is recorded under. */
export const INVITED_NAME_MAX = 64;

export interface Room {
  id: string;
  topic: string;
  state: "open" | "closing" | "closed";
  opened_by: string;
  opened_at: string;
  chair_approved_at: string | null;
  closed_at: string | null;
  closed_by: string | null;
  summary_memory_id: string | null;
  /** The apps the chair asked to take part, by the names they post under; null when anyone may. */
  invited: string[] | null;
}

export interface Turn {
  seq: number;
  actor: string;
  post_type: "TURN" | "NOTE" | "CHAIR";
  content: string;
  prompt: string | null;
  ready: boolean | null;
  handoff: string | null;
  created_at: string;
}

const ROOM_COLUMNS = "id, topic, state, opened_by, opened_at, chair_approved_at, closed_at, closed_by, summary_memory_id, invited";
/** The most apps a chair can name for one meeting. */
export const MAX_INVITED = 8;

/** How a name compares: case and spacing don't make two apps. */
export const sameName = (a: string, b: string) => oneLine(a).toLowerCase() === oneLine(b).toLowerCase();
const TURN_COLUMNS = "seq, actor, post_type, content, prompt, ready, handoff, created_at";

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

export class Rooms {
  constructor(private db: SupabaseClient, readonly ownerId: string, private brain: Brain) {}

  async live(): Promise<Room | null> {
    const { data, error } = await this.db.from("rooms").select(ROOM_COLUMNS)
      .eq("owner_id", this.ownerId).in("state", ["open", "closing"]).maybeSingle();
    fail("read live room", error);
    return (data as Room) ?? null;
  }

  async get(roomId: string): Promise<Room | null> {
    if (!isUuid(roomId)) return null;
    const { data, error } = await this.db.from("rooms").select(ROOM_COLUMNS)
      .eq("owner_id", this.ownerId).eq("id", roomId).maybeSingle();
    fail("read room", error);
    return (data as Room) ?? null;
  }

  async list(limit = 20): Promise<Room[]> {
    const { data, error } = await this.db.from("rooms").select(ROOM_COLUMNS)
      .eq("owner_id", this.ownerId).order("opened_at", { ascending: false }).limit(limit);
    fail("list rooms", error);
    return (data ?? []) as Room[];
  }

  /** The meeting whose summary this memory is, if it is one and the meeting is still listed. */
  async bySummary(memoryId: string): Promise<Pick<Room, "id" | "topic" | "closed_at"> | null> {
    if (!isUuid(memoryId)) return null;
    const { data, error } = await this.db.from("rooms").select("id, topic, closed_at")
      .eq("owner_id", this.ownerId).eq("summary_memory_id", memoryId).order("closed_at", { ascending: false }).limit(1);
    fail("read room by summary", error);
    return (data?.[0] as Pick<Room, "id" | "topic" | "closed_at">) ?? null;
  }

  async turns(roomId: string, afterSeq = 0): Promise<Turn[]> {
    // Read every page: a long room can pass the 1000-row limit of one request,
    // and consensus must see the whole transcript.
    return pageAll<Turn>((from, to) => this.db.from("room_turns").select(TURN_COLUMNS)
      .eq("owner_id", this.ownerId).eq("room_id", roomId).gt("seq", afterSeq).order("seq", { ascending: true })
      .range(from, to), "read turns");
  }

  private async lastSeen(roomId: string, actor: string): Promise<number> {
    const { data, error } = await this.db.from("room_presence").select("last_seen_seq")
      .eq("owner_id", this.ownerId).eq("room_id", roomId).eq("actor", actor).maybeSingle();
    fail("read presence", error);
    return data?.last_seen_seq ?? 0;
  }

  private async markSeen(roomId: string, actor: string, seq: number) {
    const { error } = await this.db.from("room_presence").upsert({
      room_id: roomId, owner_id: this.ownerId, actor, last_seen_seq: seq, last_seen_at: new Date().toISOString(),
    }, { onConflict: "room_id,actor" });
    fail("update presence", error);
  }

  async presence(roomId: string) {
    const { data, error } = await this.db.from("room_presence").select("actor, last_seen_seq, last_seen_at")
      .eq("owner_id", this.ownerId).eq("room_id", roomId).order("actor");
    fail("read presence", error);
    return (data ?? []) as { actor: string; last_seen_seq: number; last_seen_at: string }[];
  }

  /** One-line note for wake and sweep when a room is live. */
  async statusLine(actor: string): Promise<string | null> {
    const room = await this.live();
    if (!room) return null;
    const seen = await this.lastSeen(room.id, actor);
    const fresh = (await this.turns(room.id, seen)).length;
    const next = room.state === "closing"
      ? "The chair approved closing. Read all turns and check everyone is ready before brain_room_close."
      : "Join with brain_room_read, then brain_room_post.";
    // The names are the owner's own, typed as chair; still quoted, as data.
    const invited = room.invited?.length
      ? ` The chair invited ${room.invited.map(quoted).join(", ")}.${room.invited.some(n => sameName(n, actor)) ? "" : " You are not on that list, so join only if the user asks you to."}`
      : "";
    // The topic is whatever the opening app typed, so it comes after the
    // server's own words, fenced as data, never inside the status line.
    return [`meeting room open (room_id ${room.id}), ${fresh} new turn${fresh === 1 ? "" : "s"} for you. ${next}${invited} Its topic, as an app wrote it:`,
      ...ROOM_TOPIC_FENCE.wrap([`| ${safeLine(room.topic)}`])].join("\n");
  }

  /** Check the chair's list of apps: up to 8 names, each once, each 1 to 64
   *  characters: the longest name an app can post under, so any connection can be invited. */
  static cleanInvited(list: unknown): string[] | null {
    if (list === undefined || list === null) return null;
    if (!Array.isArray(list) || list.some(n => typeof n !== "string")) throw new BrainError("invited must be a list of app names");
    const out: string[] = [];
    for (const raw of list as string[]) {
      const n = oneLine(raw);
      if (!n || n.length > INVITED_NAME_MAX) throw new BrainError(`each invited app name must be 1 to ${INVITED_NAME_MAX} characters`);
      if (!out.some(o => sameName(o, n))) out.push(n);
    }
    if (out.length > MAX_INVITED) throw new BrainError(`invite at most ${MAX_INVITED} apps`);
    return out.length ? out : null;
  }

  async open(actor: string, topic: string, invited: string[] | null = null): Promise<{ room: Room; joined: boolean }> {
    const t = oneLine(topic);
    if (!t || t.length > 200) throw new BrainError("topic must be 1 to 200 characters");
    const existing = await this.live();
    if (existing) {
      await this.markSeen(existing.id, actor, await this.lastSeen(existing.id, actor));
      return { room: existing, joined: true };
    }
    const { data, error } = await this.db.from("rooms")
      .insert({ owner_id: this.ownerId, topic: t, opened_by: actor, invited }).select(ROOM_COLUMNS).single();
    if (error?.code === "23505") return this.open(actor, topic, invited); // someone opened one a moment ago
    fail("open room", error);
    await this.markSeen(data!.id, actor, 0);
    return { room: data as Room, joined: false };
  }

  async post(actor: string, roomId: string, content: string, postType: "TURN" | "NOTE", prompt?: string | null) {
    const room = await this.get(roomId);
    if (!room) throw new BrainError("room not found", 404);
    if (room.state === "closed") throw new BrainError("this room is closed");
    if (room.state === "closing")
      throw new BrainError("the chair approved closing this room, so posts are paused. Read all turns and check everyone is ready before brain_room_close");
    if (!content.trim()) throw new BrainError("content is empty");
    if (content.length > ROOM_MAX_TURN_CHARS)
      throw new BrainError(`turn too large (${content.length} > ${ROOM_MAX_TURN_CHARS} characters); trim or split it`);
    let ready: boolean | null = null;
    let handoff: string | null = null;
    if (postType === "TURN") {
      const parsed = parseTurn(content);
      if ("error" in parsed) throw new BrainError(parsed.error);
      ready = parsed.ready; handoff = parsed.handoff;
    }
    const lastSeen = await this.lastSeen(roomId, actor);
    // Added under the room's lock: the number, the room's state and its size
    // are checked in the same step, so a post never lands in a room that has
    // started closing, where the close would delete it.
    const seq = await this.addTurn(roomId, {
      actor, post_type: postType, content, prompt: prompt?.slice(0, 5000) || null, ready, handoff,
    }, false);
    // Everything posted since this app last looked, read after its own post,
    // so a post saved at the same moment by another app is never skipped.
    const after = await this.turns(roomId, lastSeen);
    const since = after.filter(t => t.seq !== seq && !(t.actor === actor && t.seq < seq));
    await this.markSeen(roomId, actor, Math.max(seq, after.at(-1)?.seq ?? 0));
    return { room, seq, since };
  }

  async read(actor: string, roomId: string, opts: { readOnly?: boolean } = {}) {
    const room = await this.get(roomId);
    if (!room) throw new BrainError("room not found", 404);
    const turns = await this.turns(roomId);
    // A read-only connection can follow the room but leaves no trace in it.
    if (room.state !== "closed" && !opts.readOnly) await this.markSeen(roomId, actor, turns.at(-1)?.seq ?? 0);
    return { room, turns, presence: await this.presence(roomId), consensus: consensus(turns, room.invited) };
  }

  /** Close with a summary that becomes a memory. Turns are deleted afterwards.
   *  The room closes only if nothing changed since the closer read the
   *  transcript: a post, a chair note or a reopen in the meantime keeps the
   *  room and its turns, takes back the summary just saved, and the close
   *  is refused so it can be done again. */
  async close(actor: string, roomId: string, summary: { summary: string; body?: string | null; cues: string[] }, opts: { chair?: boolean } = {}) {
    let room = await this.get(roomId);
    if (!room) throw new BrainError("room not found", 404);
    if (room.state === "closed") throw new BrainError("this room is already closed");
    // Under review an app can't close the room: the summary would only be
    // staged while the turns are deleted at once, so an owner who rejects the
    // summary would lose the whole meeting. The chair closes it in the web app.
    if (!opts.chair && (await this.brain.settings()).review_writes) throw reviewRefusesRoomClose();
    const text = oneLine(summary.summary);
    if (!text) throw new BrainError("summary is required");
    let turns: Turn[];
    // The chair's own close in flight: it pauses posts but grants apps nothing.
    let claim: string | null = null;
    let reopenOnFail = false;
    if (!opts.chair) {
      turns = await this.turns(roomId);
      const lastSeq = turns.at(-1)?.seq ?? 0;
      if ((await this.lastSeen(roomId, actor)) < lastSeq)
        throw new BrainError("read every turn first (brain_room_read), then close");
      // Even an older approval made before everyone was ready cannot bypass consensus.
      requireReady(turns, room.invited);
      if (room.state !== "closing" || !room.chair_approved_at)
        throw new BrainError("waiting for chair approval. Ask the owner to choose Let them close in the web app.", 409);
    } else {
      // Claim the close first, so posts pause before the turns are read.
      // The claim is exclusive: a second close can't take over one still
      // saving, or both would race to finish with different summaries. A
      // claim left by a server that stopped mid-close lapses after a while.
      claim = randomUUID();
      const stale = new Date(Date.now() - CLOSE_CLAIM_LAPSE_MS).toISOString();
      const now = new Date().toISOString();
      const { data, error } = await this.db.from("rooms")
        .update(room.state === "open" ? { state: "closing", close_claim: claim, close_claimed_at: now } : { close_claim: claim, close_claimed_at: now })
        .eq("owner_id", this.ownerId).eq("id", roomId).eq("state", room.state)
        .or(`close_claim.is.null,close_claimed_at.is.null,close_claimed_at.lt.${stale}`).select(ROOM_COLUMNS);
      fail("claim room close", error);
      if (!data?.length) throw new BrainError("this room is being closed right now, or it changed. Look at it again in a minute.", 409);
      reopenOnFail = room.state === "open";
      room = data[0] as Room;
      try {
        turns = await this.turns(roomId);
      } catch (err) {
        await this.releaseClaim(roomId, claim, reopenOnFail);
        throw err;
      }
    }
    let saved: Awaited<ReturnType<Brain["write"]>>[number] | undefined;
    try {
      // A summary too long for one line keeps its whole text in the body.
      const head = `Meeting "${oneLine(room.topic)}": `;
      const line = head.length + text.length <= 500 ? head + text : `${(head + text).slice(0, 499).trimEnd()}…`;
      const note = [
        turns.length ? `Participants: ${[...new Set(turns.map(t => safeLine(t.actor)))].join(", ")}. ${turns.length} posts.` : null,
        `Room opened by ${safeLine(room.opened_by)} at ${room.opened_at}.`,
      ].filter(Boolean).join(" ");
      const body = [line === head + text ? null : `Summary: ${text}`, (summary.body ?? "").trim() || null, note]
        .filter(Boolean).join("\n\n");
      // Saved as distinct: a meeting with the same topic and summary as an
      // earlier one is a new meeting, and the earlier memory stays as it was.
      [saved] = await this.brain.write(actor, [{
        summary: line,
        body,
        type: "episodic",
        cues: summary.cues?.length ? summary.cues : [room.topic],
        salience: 0.7,
      }], { fromApp: !opts.chair, distinct: true, refuseIfStaged: !opts.chair });
      let outcome: unknown;
      try {
        const { data, error } = await this.db.rpc("room_finish_close", {
          p_owner: this.ownerId, p_room: roomId, p_claim: claim, p_approved_at: claim ? null : room.chair_approved_at,
          p_last_seq: turns.at(-1)?.seq ?? 0, p_closed_by: opts.chair ? `chair (${actor})` : actor, p_memory: saved.id,
        });
        fail("close room", error);
        outcome = data;
      } catch (err) {
        // The answer was lost, so the close may have happened. What the room
        // holds now decides: closed on this summary is a close that worked.
        const now = await this.get(roomId).catch(() => undefined);
        if (now?.state === "closed" && now.summary_memory_id === saved.id) outcome = "closed";
        else if (now === undefined || now === null || now.state === "closed") {
          // It can't be told, or another close finished: keep the summary.
          saved = undefined;
          throw err;
        } else throw err;
      }
      if (outcome !== "closed")
        throw new BrainError("this room changed while saving the summary (a new post, a chair note, or it was reopened), so it was not closed. Read it again, then close it.", 409);
    } catch (err) {
      // Nothing was closed: a summary this close just made would describe a
      // meeting that is still going, so it is taken back, unless a room uses
      // it (an identical close that finished first reused it). One that was
      // already here (the same close made before) stays.
      if (saved && !saved.merged)
        await this.db.rpc("room_drop_summary", { p_owner: this.ownerId, p_room: roomId, p_memory: saved.id });
      if (claim) await this.releaseClaim(roomId, claim, reopenOnFail);
      // Review came on while the summary was saving: nothing was saved, and
      // the room and its turns stay as they were.
      throw err instanceof ReviewCameOn ? reviewRefusesRoomClose() : err;
    }
    const closed = await this.get(roomId);
    return { room: closed as Room, memory_id: saved.id, staged: saved.staged };
  }

  /** Undo the chair's claim on a close that failed: only this close's own
   *  claim, and the room goes back to open only if this close moved it. */
  private async releaseClaim(roomId: string, claim: string, reopen: boolean) {
    await this.db.from("rooms").update(reopen ? { state: "open", close_claim: null, close_claimed_at: null } : { close_claim: null, close_claimed_at: null })
      .eq("owner_id", this.ownerId).eq("id", roomId).eq("state", "closing").eq("close_claim", claim);
  }

  /** Chair actions from the web app. */
  async chairApproveClose(roomId: string) {
    const room = await this.get(roomId);
    if (!room) throw new BrainError("room not found", 404);
    // Closing pauses new TURNs, so don't lock participants out before they can agree.
    requireReady(await this.turns(roomId), room.invited);
    return this.setState(roomId, "open", "closing");
  }
  async chairReopen(roomId: string) { return this.setState(roomId, "closing", "open"); }

  async chairNote(roomId: string, content: string) {
    const room = await this.get(roomId);
    if (!room || room.state === "closed") throw new BrainError("no live room with that id", 404);
    const text = content.trim();
    if (!text || text.length > 5000) throw new BrainError("note must be 1 to 5000 characters");
    // A note can land while apps are closing on the chair's grant, or while
    // the chair's own close is saving: that close then sees a turn it never
    // read, keeps the room and the note, and asks to be done again.
    await this.addTurn(roomId, { actor: "chair", post_type: "CHAIR", content: text, prompt: null, ready: null, handoff: null }, true);
  }

  /** Add one turn under the room's lock. */
  private async addTurn(roomId: string, t: { actor: string; post_type: Turn["post_type"]; content: string; prompt: string | null; ready: boolean | null; handoff: string | null }, allowClosing: boolean): Promise<number> {
    const { data, error } = await this.db.rpc("room_add_turn", {
      p_owner: this.ownerId, p_room: roomId, p_actor: t.actor, p_post_type: t.post_type, p_content: t.content,
      p_prompt: t.prompt, p_ready: t.ready, p_handoff: t.handoff, p_allow_closing: allowClosing, p_max_total: ROOM_MAX_TOTAL_CHARS,
    });
    fail("post turn", error);
    const r = data as { outcome: string; seq?: number };
    if (r.outcome === "added") return r.seq!;
    if (r.outcome === "missing") throw new BrainError("room not found", 404);
    if (r.outcome === "full") throw new BrainError("the room is full (1.5 MB); close it with a summary and open a new one");
    if (r.outcome === "closing")
      throw new BrainError("the chair approved closing this room, so posts are paused. Read all turns and check everyone is ready before brain_room_close");
    throw new BrainError("this room is closed");
  }

  async discard(roomId: string): Promise<boolean> {
    if (!isUuid(roomId)) return false;
    const { data, error } = await this.db.from("rooms").delete().eq("owner_id", this.ownerId).eq("id", roomId).select("id");
    fail("discard room", error);
    return (data ?? []).length > 0;
  }

  private async setState(roomId: string, from: Room["state"], to: Room["state"]) {
    const { data, error } = await this.db.from("rooms").update({
      // Reopening also cancels the chair's own close if one is still saving.
      state: to, chair_approved_at: to === "closing" ? new Date().toISOString() : null, close_claim: null, close_claimed_at: null,
    }).eq("owner_id", this.ownerId).eq("id", roomId).eq("state", from).select(ROOM_COLUMNS);
    fail("update room", error);
    if (!data?.length) throw new BrainError(`room is not ${from}`, 409);
    return data[0] as Room;
  }

  /** Each turn is a header line the server writes, then the turn's text with
   *  every line quoted "| ", all inside the room fence. A turn can't forge a
   *  header ("#8 chair [CHAIR]") or close the fence: its lines read as quoted data. */
  static formatTurns(turns: Turn[]): string {
    if (!turns.length) return "(no turns yet)";
    const lines: string[] = [];
    turns.forEach((t, i) => {
      if (i) lines.push("", "---", "");
      lines.push(`#${t.seq} ${safeLine(t.actor)} [${t.post_type}]${t.post_type === "TURN" ? ` ready=${t.ready ? "yes" : "no"} handoff=${safeLine(t.handoff)}` : ""} ${t.created_at}`);
      lines.push(...quoteBody(t.content));
    });
    return ROOM_FENCE.wrap(lines).join("\n");
  }

  static formatRoom(room: Room): string {
    const invited = room.invited?.length ? ` | the chair invited: ${room.invited.map(quoted).join(", ")}` : "";
    return `room ${room.id}: ${quoted(room.topic)} | state: ${room.state} | opened by ${quoted(room.opened_by)} at ${room.opened_at}${invited}`;
  }
}

/** Why an app can't close the room while the owner has review on. */
function reviewRefusesRoomClose() {
  return new BrainError("the owner has review on, so apps can't close the meeting room: the summary would be a memory they haven't approved, and the turns would be gone. " +
    "Tell the user the room is ready to close; they close it in the web app with the summary.", 409);
}

/** Ready when every actor that posted a TURN said "Ready: yes" in its latest
 *  TURN, and every app the chair invited has posted one. `missing` lists the
 *  invited apps with no TURN yet. */
export function consensus(turns: Turn[], invited: string[] | null = null): { all_ready: boolean; detail: string; participants: Record<string, boolean>; missing: string[] } {
  // A post from an invited app counts under its invited spelling, so "Muse"
  // and "muse" are one participant with one latest TURN, matched the same way
  // the invite list itself is. Anyone else keeps the name they posted under.
  const as = (actor: string) => (invited ?? []).find(n => sameName(n, actor)) ?? actor;
  const latest = new Map<string, boolean>();
  for (const t of turns) if (t.post_type === "TURN") latest.set(as(t.actor), !!t.ready);
  const missing = (invited ?? []).filter(n => !latest.has(n));
  if (!latest.size) return { all_ready: false, detail: "no TURN has been posted yet", participants: {}, missing };
  const waiting = [...[...latest].filter(([, r]) => !r).map(([a]) => a), ...missing.map(n => `${n} (no TURN yet)`)];
  return {
    all_ready: waiting.length === 0,
    detail: waiting.length ? `waiting on ${waiting.join(", ")}` : "everyone is ready",
    participants: Object.fromEntries(latest),
    missing,
  };
}

function requireReady(turns: Turn[], invited: string[] | null = null) {
  const c = consensus(turns, invited);
  if (!c.all_ready)
    throw new BrainError(`not ready to close: ${c.detail}. Every participant's latest TURN must say "Ready: yes" before the chair can let apps close.`, 409);
}
