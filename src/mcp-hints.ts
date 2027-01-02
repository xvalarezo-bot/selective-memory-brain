// What each MCP tool is allowed to do, said the way the protocol says it
// (ToolAnnotations): apps use these to group tools and to decide when to ask
// the user first, and a connector directory checks them against what the tool
// does. Every tool has a line here; a tool without one doesn't compile.
//
// The rules behind the lines:
// - read: the call saves and changes nothing of the user's.
// - chat: it only keeps track of this chat (which memories came up, which
//   reminder was given, who has read a room, what gets stronger by waking). A
//   read-only connection does none of that that the user could notice, so
//   there it is a read.
// - add: it can add something, and changes nothing that was there.
// - change: it can replace, archive, close, weaken or delete something that
//   was there, even if the owner can bring it back in the web app.
// - once: calling it again with the same input does nothing more.
// - people: the words come from, or the answer goes to, another person.

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

type Does = "read" | "chat" | "add" | "change";
const line = (does: Does, ...also: ("once" | "people")[]) => ({ does, once: also.includes("once"), people: also.includes("people") });

const TOOLS = {
  brain_admin_telemetry: line("read"),
  brain_wake: line("chat"),
  brain_sweep: line("chat"),
  brain_recall: line("read"),
  brain_recall_deep: line("read"),
  brain_timeline: line("read"),
  brain_status: line("read"),
  brain_memory_cue_audit: line("read"),
  // A save can fold into a memory with the same summary, and supersedes archives the ones it replaces.
  brain_write: line("change"),
  brain_checkpoint: line("change"),
  brain_sleep: line("change"),
  brain_consolidate_commit: line("change", "once"),
  brain_memory_cues_commit: line("add", "once"),
  brain_memory_archive: line("change", "once"),
  brain_forget: line("change", "once"),
  brain_room_open: line("add", "once"),
  brain_room_post: line("add"),
  brain_room_read: line("chat", "once"),
  brain_room_close: line("change", "once"),
  brain_todo_add: line("add"),
  brain_todo_list: line("read"),
  brain_todo_complete: line("change", "once"),
  brain_project_open: line("add"),
  brain_project_list: line("read"),
  brain_project_read: line("read"),
  brain_project_update: line("change"),
  brain_project_close: line("change", "once"),
  brain_link_add: line("add", "once"),
  brain_link_list: line("read"),
  brain_link_remove: line("change", "once"),
  // Asking saves a request the owner sees, and a page read moves it on.
  brain_library_list: line("add"),
  brain_dream: line("add"),
  brain_friends_list: line("read"),
  brain_friend_request: line("add", "once", "people"),
  brain_shares_list: line("read"),
  brain_share_preview: line("read", "people"),
  brain_share_send: line("add", "people"),
  brain_share_accept: line("add", "once", "people"),
  brain_share_decline: line("change", "once", "people"),
  brain_share_undo: line("change", "once"),
} as const satisfies Record<string, ReturnType<typeof line>>;

export type ToolName = keyof typeof TOOLS;

/** A tool's title and hints, all four written out: what is left unsaid, the
 *  protocol reads as "may destroy things, may reach anywhere". */
export function about(name: ToolName, title: string, connection: { readOnly?: boolean } = {}): { title: string; annotations: Required<ToolAnnotations> } {
  const { does, once, people } = TOOLS[name];
  const reads = does === "read" || (does === "chat" && connection.readOnly === true);
  return {
    title,
    annotations: { title, readOnlyHint: reads, destructiveHint: does === "change", idempotentHint: reads || once, openWorldHint: people },
  };
}
