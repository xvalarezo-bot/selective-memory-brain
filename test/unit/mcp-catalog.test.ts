// Characterization test for split PR 2: the tool name lists, in their order,
// and the reserved actor names, as on main a64067b, so moving them out of
// src/mcp.ts can show they are unchanged. (The tool list apps see, the
// instructions text and every input schema are pinned by mcp-surface.test.ts.)

import { test } from "node:test";
import assert from "node:assert/strict";
import { READ_ONLY_SHARE_TOOL_NAMES, READ_ONLY_TOOL_NAMES, SERVER_NAME, SERVER_VERSION, SHARE_TOOL_NAMES, TOOL_NAMES, boundActor } from "../../src/mcp.js";

test("the tool name lists keep their entries and their order", () => {
  assert.equal(SERVER_NAME, "selective-memory-brain");
  assert.equal(SERVER_VERSION, "2.0.0");
  assert.deepEqual([...TOOL_NAMES], [
    "brain_wake", "brain_sweep", "brain_recall", "brain_write", "brain_forget",
    "brain_room_open", "brain_room_post", "brain_room_read", "brain_room_close",
    "brain_checkpoint", "brain_recall_deep", "brain_timeline", "brain_status",
    "brain_sleep", "brain_consolidate_commit",
    "brain_memory_cue_audit", "brain_memory_cues_commit", "brain_memory_archive",
    "brain_todo_add", "brain_todo_list", "brain_todo_complete",
    "brain_project_open", "brain_project_list", "brain_project_read", "brain_project_update", "brain_project_close",
    "brain_link_add", "brain_link_list", "brain_link_remove",
    "brain_library_list",
    "brain_dream",
    "brain_friends_list", "brain_friend_request",
  ]);
  assert.deepEqual([...SHARE_TOOL_NAMES], [
    "brain_shares_list", "brain_share_preview", "brain_share_send", "brain_share_accept", "brain_share_decline", "brain_share_undo",
  ]);
  assert.deepEqual([...READ_ONLY_SHARE_TOOL_NAMES], ["brain_shares_list", "brain_share_preview"]);
  assert.deepEqual([...READ_ONLY_TOOL_NAMES], [
    "brain_wake", "brain_sweep", "brain_recall", "brain_room_read",
    "brain_recall_deep", "brain_timeline", "brain_status", "brain_memory_cue_audit",
    "brain_todo_list", "brain_project_list", "brain_project_read", "brain_link_list",
    "brain_library_list",
    "brain_friends_list",
  ]);
});

test("no app can take any of the reserved names, which all mean the owner", () => {
  for (const name of ["chair", "owner", "user", "you", "system", "admin", "human", "Owner", "SYSTEM", "a d m i n"]) {
    assert.equal(boundActor(name, "ChatGPT"), "ChatGPT", name);
    assert.equal(boundActor(undefined, name), `${name} app`, name);
  }
  assert.equal(boundActor("Gemini", "ChatGPT"), "Gemini (via ChatGPT)");
});
