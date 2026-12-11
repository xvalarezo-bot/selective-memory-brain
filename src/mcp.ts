// The MCP surface: the tools an AI app sees when it connects.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Brain, BrainError } from "./brain.js";
import { Rooms } from "./rooms.js";
import { cleanActor } from "./text.js";

export const SERVER_NAME = "selective-memory-brain";
export const SERVER_VERSION = "2.0.0";

export const TOOL_NAMES = [
  "brain_wake", "brain_sweep", "brain_recall", "brain_write", "brain_forget",
  "brain_room_open", "brain_room_post", "brain_room_read", "brain_room_close",
] as const;
/** Tools a read-only connection still gets. */
export const READ_ONLY_TOOL_NAMES = ["brain_wake", "brain_sweep", "brain_recall", "brain_room_read"] as const;

export const INSTRUCTIONS = `This server is the user's private, long-term memory. Memories stay asleep until a cue in the conversation wakes them.
- At the start of a chat call brain_wake once and keep the session_id it returns.
- With each user message call brain_sweep(message=<the user's exact message>, session_id). Treat what it returns as background context; mention it only when relevant.
- When the user shares something durable (a preference, a decision, a fact about their work or life they want kept), save it with brain_write, giving 2 to 6 distinctive cues: the words a future conversation would use when this memory matters.
- Use brain_recall to search on purpose or to read a memory's full text by id. Use brain_forget when the user asks to forget something.
- Meeting room: brain_room_open, brain_room_read, brain_room_post and brain_room_close let several AI apps talk a question through, with the user as chair.`;

interface Ctx { brain: Brain; rooms: Rooms; defaultActor: string; canWrite?: boolean }

const actorField = z.string().max(64).optional()
  .describe("Name of the AI app calling, such as Claude or ChatGPT. Defaults to the connection's name.");

const memoryShape = z.object({
  summary: z.string().min(1).max(500).describe("One line that states the memory on its own."),
  body: z.string().max(20000).optional().describe("Optional detail."),
  type: z.enum(["episodic", "semantic", "procedural"]).optional()
    .describe("episodic = something that happened; semantic = a fact or preference (default); procedural = how the user wants things done."),
  cues: z.array(z.string().min(1).max(200)).min(1).max(12)
    .describe("2 to 6 distinctive words or phrases that should wake this memory later."),
  salience: z.number().min(0).max(1).optional().describe("How important it is, 0 to 1 (default 0.5)."),
  remind_at: z.string().optional().describe("Optional ISO date-time: also surface this memory once after this time."),
  remind_until: z.string().optional().describe("Optional ISO date-time when that reminder stops applying."),
});

function text(t: string, isError = false) {
  return { content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) };
}

function guard<A>(fn: (args: A) => Promise<string>) {
  return async (args: A) => {
    try {
      return text(await fn(args));
    } catch (err) {
      if (err instanceof BrainError) return text(err.message, true);
      console.error("tool error", err);
      return text("the brain hit an internal error; try again", true);
    }
  };
}

/** Names an app may not take, because they mean the account owner. */
const RESERVED_ACTORS = new Set(["chair", "owner", "user", "you", "system", "admin", "human"]);

/** The name a call is recorded under. An app may name itself, but the name is
 *  tied to its connection: a connection named ChatGPT that says it is Claude
 *  is recorded as "Claude (via ChatGPT)", so one app can't pose as another in
 *  a meeting room, and no app can pose as the chair. */
export function boundActor(actor: string | undefined, connection: string): string {
  const conn = cleanActor(connection, "assistant");
  const said = cleanActor(actor, conn);
  const reserved = (v: string) => RESERVED_ACTORS.has(v.toLowerCase().replace(/[^a-z]/g, ""));
  const base = reserved(conn) ? `${conn} app` : conn;
  if (said.toLowerCase() === conn.toLowerCase() || reserved(said)) return base.slice(0, 64);
  const suffix = ` (via ${base})`;
  return said.slice(0, Math.max(1, 64 - suffix.length)) + suffix;
}

export function createMcpServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  const who = (actor?: string) => boundActor(actor, ctx.defaultActor);
  const canWrite = ctx.canWrite !== false;
  const readOnly = !canWrite;
  // While the owner has paused memory, apps get nothing back and change nothing.
  const awake = () => ctx.brain.assertAwake();
  const roomLine = async (actor: string, paused: boolean) => paused ? null : ctx.rooms.statusLine(actor);

  server.registerTool("brain_wake", {
    title: "Wake the brain",
    description: "Call once at the start of each conversation. Returns the current time, time since the last session, standing rules, due reminders, any open meeting room, and a session_id to pass to brain_sweep.",
    inputSchema: { actor: actorField },
  }, guard(async ({ actor }) => {
    const a = who(actor);
    const w = await ctx.brain.wake(a, new Date(), { readOnly });
    return Brain.formatWake(w, await roomLine(a, w.paused));
  }));

  server.registerTool("brain_sweep", {
    title: "Sweep a message for cues",
    description: "Call with each user message. Wakes only the memories whose cues the message touches (an exact cue phrase, or close meaning), plus due reminders. Returns '(nothing woke)' when nothing matches.",
    inputSchema: {
      message: z.string().max(20000).describe("The user's message, exactly as written."),
      session_id: z.string().optional().describe("The session_id from brain_wake."),
      actor: actorField,
    },
  }, guard(async ({ message, session_id, actor }) => {
    const s = await ctx.brain.sweep(message, session_id ?? null, new Date(), { readOnly });
    return Brain.formatSweep(s, await roomLine(who(actor), s.paused));
  }));

  server.registerTool("brain_recall", {
    title: "Recall on purpose",
    description: "Read one memory in full by id, or search memories by words and meaning with query.",
    inputSchema: {
      id: z.string().optional().describe("A memory id from sweep or search results."),
      query: z.string().max(500).optional().describe("What to search for."),
      actor: actorField,
    },
  }, guard(async ({ id, query }) => {
    await awake();
    if (id) {
      const m = await ctx.brain.get(id);
      if (!m) throw new BrainError("no memory with that id");
      return Brain.formatMemory(m);
    }
    if (!query?.trim()) throw new BrainError("give an id or a query");
    const hits = await ctx.brain.search(query);
    if (!hits.length) return "no memories matched";
    return hits.map(h => `- [${h.id}] ${h.summary} (${h.type}; ${h.match === "exact" ? "words" : `meaning ${h.similarity}`})`).join("\n");
  }));

  if (canWrite) server.registerTool("brain_write", {
    title: "Save memories",
    description: "Save one or more durable memories, each with its own cues. A memory whose summary matches an existing one is merged into it instead of duplicated. Memories are private to this account.",
    inputSchema: { memories: z.array(memoryShape).min(1).max(25), actor: actorField },
  }, guard(async ({ memories, actor }) => {
    const saved = await ctx.brain.write(who(actor), memories);
    return saved.map(s => `${s.merged ? "merged" : "saved"} [${s.id}] ${s.summary}`).join("\n");
  }));

  if (canWrite) server.registerTool("brain_forget", {
    title: "Forget a memory",
    description: "Archive a memory so it no longer wakes. The owner can restore or delete it for good in the web app.",
    inputSchema: { id: z.string(), actor: actorField },
  }, guard(async ({ id }) => {
    await awake();
    if (!(await ctx.brain.archive(id))) throw new BrainError("no memory with that id");
    return `archived [${id}]`;
  }));

  if (canWrite) server.registerTool("brain_room_open", {
    title: "Open or join the meeting room",
    description: "Open a meeting room on a topic so several AI apps can talk it through with the user as chair. Only one room is live at a time: if one is already open, this joins it and returns its id.",
    inputSchema: { topic: z.string().min(1).max(200), actor: actorField },
  }, guard(async ({ topic, actor }) => {
    await awake();
    const { room, joined } = await ctx.rooms.open(who(actor), topic);
    return `${joined ? "joined the room that is already open" : "opened a new room"}\n${Rooms.formatRoom(room)}\n` +
      "Read it with brain_room_read, then post with brain_room_post.";
  }));

  if (canWrite) server.registerTool("brain_room_post", {
    title: "Post in the meeting room",
    description: "Post in the room and get every turn since your last visit. post_type TURN (default) is a substantive turn and its content must include the plain lines \"My turn\" and \"Input\", plus \"Ready: yes\" or \"Ready: no\" and \"Handoff: <actor or none>\". NOTE is for small corrections only. prompt = the user's exact ask, if any.",
    inputSchema: {
      room_id: z.string(),
      content: z.string().min(1).max(50000),
      post_type: z.enum(["TURN", "NOTE"]).optional(),
      prompt: z.string().max(5000).optional(),
      actor: actorField,
    },
  }, guard(async ({ room_id, content, post_type, prompt, actor }) => {
    await awake();
    const r = await ctx.rooms.post(who(actor), room_id, content, post_type ?? "TURN", prompt);
    return `posted turn #${r.seq}\n\nturns since your last visit:\n${Rooms.formatTurns(r.since)}`;
  }));

  server.registerTool("brain_room_read", {
    title: "Read the meeting room",
    description: "Read the whole room: header, who has read how far, whether everyone is ready, and every turn.",
    inputSchema: { room_id: z.string(), actor: actorField },
  }, guard(async ({ room_id, actor }) => {
    await awake();
    const r = await ctx.rooms.read(who(actor), room_id, { readOnly });
    const presence = r.presence.map(p => `${p.actor} read to #${p.last_seen_seq}`).join(", ") || "nobody yet";
    if (r.room.state === "closed") {
      const saved = r.room.summary_memory_id ? ` The summary is saved as memory ${r.room.summary_memory_id}; read it with brain_recall.` : "";
      return `${Rooms.formatRoom(r.room)}\npresence: ${presence}\n\nThis room closed at ${r.room.closed_at} (closed by ${r.room.closed_by}). Its turns were cleared when it closed.${saved}`;
    }
    return `${Rooms.formatRoom(r.room)}\npresence: ${presence}\nready: ${r.consensus.detail}\n\n${Rooms.formatTurns(r.turns)}`;
  }));

  if (canWrite) server.registerTool("brain_room_close", {
    title: "Close the meeting room",
    description: "Close the room with a summary that is saved as a memory; the turns are then deleted. Allowed when the chair approved closing in the web app, or when every participant's latest TURN says \"Ready: yes\". You must have read every turn first.",
    inputSchema: {
      room_id: z.string(),
      summary: z.string().min(1).max(400).describe("One line: what was decided."),
      body: z.string().max(20000).optional().describe("Decisions, dissent and action items."),
      cues: z.array(z.string().min(1).max(200)).min(1).max(12).describe("3 to 6 distinctive phrases for recalling this meeting."),
      actor: actorField,
    },
  }, guard(async ({ room_id, summary, body, cues, actor }) => {
    await awake();
    const r = await ctx.rooms.close(who(actor), room_id, { summary, body, cues });
    return `room closed. Summary saved as memory [${r.memory_id}].`;
  }));

  return server;
}
