// The MCP meeting room tools: open, post, read and close. Moved out of mcp.ts unchanged
// (split PR 6): createMcpServer still registers them, in the same place in
// the tool list, through registerRoomTools.

import { z } from "zod";
import { Rooms } from "./rooms.js";
import { quoted, safeLine } from "./text.js";
import { KEEP_OUT, actorField, type ToolKit } from "./mcp-fields.js";
import { about } from "./mcp-hints.js";

export function registerRoomTools(kit: ToolKit): void {
  const { server, ctx, guard, who, canWrite, readOnly, awake, REVIEW_REFUSES } = kit;
  if (canWrite) server.registerTool("brain_room_open", {
    ...about("brain_room_open", "Open or join the meeting room"),
    description: "Open a meeting room on a topic so several AI apps can talk it through with the user as chair. " + KEEP_OUT + " Only one room is live at a time: if one is already open, this joins it and returns its id.",
    inputSchema: { topic: z.string().min(1).max(200), actor: actorField },
  }, guard(async ({ topic, actor }) => {
    await awake();
    const { room, joined } = await ctx.rooms.open(who(actor), topic);
    return `${joined ? "joined the room that is already open" : "opened a new room"}\n${Rooms.formatRoom(room)}\n` +
      "Read it with brain_room_read, then post with brain_room_post.";
  }));

  if (canWrite) server.registerTool("brain_room_post", {
    ...about("brain_room_post", "Post in the meeting room"),
    description: "Post in the room and get every turn since your last visit. post_type TURN (default) is a substantive turn and its content must include the plain lines \"My turn\" and \"Input\", plus \"Ready: yes\" or \"Ready: no\" and \"Handoff: <actor or none>\". NOTE is for small corrections only. prompt is optional: the question the user put to the room. Everything posted is deleted when the room closes, except the summary saved then.",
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
    ...about("brain_room_read", "Read the meeting room", { readOnly }),
    description: "Read the whole room: header, who has read how far, whether everyone is ready, and every turn.",
    inputSchema: { room_id: z.string(), actor: actorField },
  }, guard(async ({ room_id, actor }) => {
    await awake();
    const r = await ctx.rooms.read(who(actor), room_id, { readOnly });
    const presence = r.presence.map(p => `${safeLine(p.actor)} read to #${p.last_seen_seq}`).join(", ") || "nobody yet";
    if (r.room.state === "closed") {
      const saved = r.room.summary_memory_id ? ` The summary is saved as memory ${r.room.summary_memory_id}; read it with brain_recall.` : "";
      return `${Rooms.formatRoom(r.room)}\npresence: ${presence}\n\nThis room closed at ${r.room.closed_at} (closed by ${quoted(r.room.closed_by)}). Its turns were cleared when it closed.${saved}`;
    }
    return `${Rooms.formatRoom(r.room)}\npresence: ${presence}\nready: ${r.consensus.detail}\n\n${Rooms.formatTurns(r.turns)}`;
  }));

  if (canWrite) server.registerTool("brain_room_close", {
    ...about("brain_room_close", "Close the meeting room"),
    description: "Close the room with a summary that is saved as a memory; the turns are then deleted. " + KEEP_OUT + " Allowed only when the chair approved closing in the web app and every participant's latest TURN says \"Ready: yes\", and only for an app that has read every turn." + REVIEW_REFUSES("close the meeting room"),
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
}
