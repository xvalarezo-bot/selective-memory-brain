// What each MCP tool is allowed to do, said the way the protocol says it
// (ToolAnnotations): apps use these to group tools and to decide when to ask
// the user first, and a connector directory checks them against what the tool
// does. Every tool has a line here; a tool without one doesn't compile.
//
// The rules behind the lines:
// - read: the call saves and changes nothing of the user's. What calls cost is
//   counted, as for every tool: how many there are, and a search's share of the
//   day's allowance for the larger recall model.
// - chat: it answers, and keeps track of the chat: that one started, which the
//   next app is told at its wake, and what it was shown, so a second sweep
//   leaves that out. That holds on a read-only connection too, so it is never
//   a read; there it only adds (a sweep also gives new cues their vector for the
//   larger recall model). With write access it also uses up reminders
//   and strengthens what wakes, so there it is a change.
// - room: it answers, and notes how far this app has read the room. A
//   read-only connection leaves no such note, so only there is it a read.
// - add: it can add something, and changes nothing that was there but the
//   app's own marks: how far it has read a room, and how far its own request
//   for the library has got.
// - change: it can replace, archive, close, weaken, use up or delete something
//   that was there, even if the owner can bring it back in the web app.
// - once: calling it again with the same input writes nothing more, not even a
//   new time on what is there already.
//
// test/e2e/tool-hints.test.ts calls every read, every "add", and every
// "once" tool twice, and compares the account's tables before and after.
// - people: the words come from, or the answer goes to, another person.

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

type Does = "read" | "chat" | "room" | "add" | "change";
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
  // Again, it writes a new archive time.
  brain_forget: line("change"),
  // Again, it joins the same room, with a new time last seen.
  brain_room_open: line("add"),
  brain_room_post: line("add"),
  brain_room_read: line("room"),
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
  // It uses up the friend's offer.
  brain_share_accept: line("change", "once", "people"),
  brain_share_decline: line("change", "once", "people"),
  brain_share_undo: line("change", "once"),
} as const satisfies Record<string, ReturnType<typeof line>>;

export type ToolName = keyof typeof TOOLS;

/** A tool's title and hints, all four written out: what is left unsaid, the
 *  protocol reads as "may destroy things, may reach anywhere". */
export function about(name: ToolName, title: string, connection: { readOnly?: boolean } = {}): { title: string; annotations: Required<ToolAnnotations> } {
  const { does, once, people } = TOOLS[name];
  const readOnly = connection.readOnly === true;
  const reads = does === "read" || (does === "room" && readOnly), changes = does === "change" || (does === "chat" && !readOnly);
  return {
    title,
    annotations: { title, readOnlyHint: reads, destructiveHint: changes, idempotentHint: reads || once, openWorldHint: people },
  };
}
