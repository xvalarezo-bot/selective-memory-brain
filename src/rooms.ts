// The meeting room: one shared thread where the AI apps connected to an
// account talk a question through, with the account owner as chair.
//
// States: open -> closing (chair approved closing in the web app) -> closed.
// An AI can close the room only when the chair approved and every AI that
// posted a TURN said "Ready: yes" in its latest TURN and the closer has read
// every turn. Closing saves the summary as a memory and deletes the turns.

import type { SupabaseClient } from "@supabase/supabase-js";
import { Brain, BrainError, isUuid, pageAll } from "./brain.js";
import { oneLine, parseTurn, quoteBody, quoted, ROOM_FENCE, ROOM_TOPIC_FENCE, safeLine } from "./text.js";

export const ROOM_MAX_TURN_CHARS = 50_000;
export const ROOM_MAX_TOTAL_CHARS = 1_500_000;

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

const ROOM_COLUMNS = "id, topic, state, opened_by, opened_at, chair_approved_at, closed_at, closed_by, summary_memory_id";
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
    // The topic is whatever the opening app typed, so it comes after the
    // server's own words, fenced as data, never inside the status line.
    return [`meeting room open (room_id ${room.id}), ${fresh} new turn${fresh === 1 ? "" : "s"} for you. ${next} Its topic, as an app wrote it:`,
      ...ROOM_TOPIC_FENCE.wrap([`| ${safeLine(room.topic)}`])].join("\n");
  }

  async open(actor: string, topic: string): Promise<{ room: Room; joined: boolean }> {
    const t = oneLine(topic);
    if (!t || t.length > 200) throw new BrainError("topic must be 1 to 200 characters");
    const existing = await this.live();
    if (existing) {
      await this.markSeen(existing.id, actor, await this.lastSeen(existing.id, actor));
      return { room: existing, joined: true };
    }
    const { data, error } = await this.db.from("rooms")
      .insert({ owner_id: this.ownerId, topic: t, opened_by: actor }).select(ROOM_COLUMNS).single();
    if (error?.code === "23505") return this.open(actor, topic); // someone opened one a moment ago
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
    const existing = await this.turns(roomId);
    const total = existing.reduce((n, t) => n + t.content.length, 0);
    if (total + content.length > ROOM_MAX_TOTAL_CHARS)
      throw new BrainError("the room is full (1.5 MB); close it with a summary and open a new one");
    const unseen = existing.filter(t => t.seq > 0);
    const lastSeen = await this.lastSeen(roomId, actor);
    let seq = (existing.at(-1)?.seq ?? 0) + 1;
    for (let attempt = 0; attempt < 5; attempt++) {
      const { error } = await this.db.from("room_turns").insert({
        room_id: roomId, owner_id: this.ownerId, seq, actor, post_type: postType,
        content, prompt: prompt?.slice(0, 5000) || null, ready, handoff,
      });
      if (!error) break;
      if (error.code !== "23505" || attempt === 4) fail("post turn", error);
      const latest = await this.turns(roomId, seq - 1);
      seq = (latest.at(-1)?.seq ?? seq) + 1;
    }
    const since = [...unseen.filter(t => t.seq > lastSeen && t.actor !== actor), ...(await this.turns(roomId, seq))];
    await this.markSeen(roomId, actor, seq);
    return { room, seq, since };
  }

  async read(actor: string, roomId: string, opts: { readOnly?: boolean } = {}) {
    const room = await this.get(roomId);
    if (!room) throw new BrainError("room not found", 404);
    const turns = await this.turns(roomId);
    // A read-only connection can follow the room but leaves no trace in it.
    if (room.state !== "closed" && !opts.readOnly) await this.markSeen(roomId, actor, turns.at(-1)?.seq ?? 0);
    return { room, turns, presence: await this.presence(roomId), consensus: consensus(turns) };
  }

  /** Close with a summary that becomes a memory. Turns are deleted afterwards. */
  async close(actor: string, roomId: string, summary: { summary: string; body?: string | null; cues: string[] }, opts: { chair?: boolean } = {}) {
    const room = await this.get(roomId);
    if (!room) throw new BrainError("room not found", 404);
    if (room.state === "closed") throw new BrainError("this room is already closed");
    // Under review an app can't close the room: the summary would only be
    // staged while the turns are deleted at once, so an owner who rejects the
    // summary would lose the whole meeting. The chair closes it in the web app.
    if (!opts.chair && (await this.brain.settings()).review_writes)
      throw new BrainError("the owner has review on, so apps can't close the meeting room: the summary would be a memory they haven't approved, and the turns would be gone. " +
        "Tell the user the room is ready to close; they close it in the web app with the summary.", 409);
    const turns = await this.turns(roomId);
    if (!opts.chair) {
      const lastSeq = turns.at(-1)?.seq ?? 0;
      if ((await this.lastSeen(roomId, actor)) < lastSeq)
        throw new BrainError("read every turn first (brain_room_read), then close");
      // Even an older approval made before everyone was ready cannot bypass consensus.
      requireReady(turns);
      if (room.state !== "closing" || !room.chair_approved_at)
        throw new BrainError("waiting for chair approval. Ask the owner to choose Let them close in the web app.", 409);
    }
    if (!summary.summary?.trim()) throw new BrainError("summary is required");
    const transcriptNote = turns.length
      ? `\n\nParticipants: ${[...new Set(turns.map(t => safeLine(t.actor)))].join(", ")}. ${turns.length} posts.` : "";
    const [saved] = await this.brain.write(actor, [{
      summary: `Meeting "${room.topic}": ${summary.summary.trim()}`.slice(0, 500),
      body: ((summary.body ?? "").trim() + transcriptNote).trim() || null,
      type: "episodic",
      cues: summary.cues?.length ? summary.cues : [room.topic],
      salience: 0.7,
    }], { fromApp: !opts.chair });
    const update = this.db.from("rooms").update({
      state: "closed", closed_at: new Date().toISOString(), closed_by: opts.chair ? `chair (${actor})` : actor,
      summary_memory_id: saved.id,
    }).eq("owner_id", this.ownerId).eq("id", roomId).neq("state", "closed");
    // Keep it open revokes this approval even if a summary was being written.
    if (!opts.chair) update.eq("state", "closing").eq("chair_approved_at", room.chair_approved_at!);
    const { data: closed, error } = await update.select(ROOM_COLUMNS);
    fail("close room", error);
    if (!closed?.length) throw new BrainError("this room changed while saving the summary. Check the saved memory before retrying.", 409);
    const { error: delErr } = await this.db.from("room_turns").delete().eq("owner_id", this.ownerId).eq("room_id", roomId);
    fail("clear turns", delErr);
    return { room: closed[0] as Room, memory_id: saved.id, staged: saved.staged };
  }

  /** Chair actions from the web app. */
  async chairApproveClose(roomId: string) {
    if (!await this.get(roomId)) throw new BrainError("room not found", 404);
    // Closing pauses new TURNs, so don't lock participants out before they can agree.
    requireReady(await this.turns(roomId));
    return this.setState(roomId, "open", "closing");
  }
  async chairReopen(roomId: string) { return this.setState(roomId, "closing", "open"); }

  async chairNote(roomId: string, content: string) {
    const room = await this.get(roomId);
    if (!room || room.state === "closed") throw new BrainError("no live room with that id", 404);
    const text = content.trim();
    if (!text || text.length > 5000) throw new BrainError("note must be 1 to 5000 characters");
    const last = (await this.turns(roomId)).at(-1)?.seq ?? 0;
    const { error } = await this.db.from("room_turns").insert({
      room_id: roomId, owner_id: this.ownerId, seq: last + 1, actor: "chair", post_type: "CHAIR", content: text,
    });
    fail("post chair note", error);
  }

  async discard(roomId: string): Promise<boolean> {
    if (!isUuid(roomId)) return false;
    const { data, error } = await this.db.from("rooms").delete().eq("owner_id", this.ownerId).eq("id", roomId).select("id");
    fail("discard room", error);
    return (data ?? []).length > 0;
  }

  private async setState(roomId: string, from: Room["state"], to: Room["state"]) {
    const { data, error } = await this.db.from("rooms").update({
      state: to, chair_approved_at: to === "closing" ? new Date().toISOString() : null,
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
    return `room ${room.id}: ${quoted(room.topic)} | state: ${room.state} | opened by ${quoted(room.opened_by)} at ${room.opened_at}`;
  }
}

/** Ready when every actor that posted a TURN said "Ready: yes" in its latest TURN. */
export function consensus(turns: Turn[]): { all_ready: boolean; detail: string; participants: Record<string, boolean> } {
  const latest = new Map<string, boolean>();
  for (const t of turns) if (t.post_type === "TURN") latest.set(t.actor, !!t.ready);
  if (!latest.size) return { all_ready: false, detail: "no TURN has been posted yet", participants: {} };
  const waiting = [...latest].filter(([, r]) => !r).map(([a]) => a);
  return {
    all_ready: waiting.length === 0,
    detail: waiting.length ? `waiting on ${waiting.join(", ")}` : "everyone is ready",
    participants: Object.fromEntries(latest),
  };
}

function requireReady(turns: Turn[]) {
  const c = consensus(turns);
  if (!c.all_ready)
    throw new BrainError(`not ready to close: ${c.detail}. Every participant's latest TURN must say "Ready: yes" before the chair can let apps close.`, 409);
}
