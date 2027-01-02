// The MCP memory link tools: add, list and remove. Moved out of mcp.ts unchanged
// (split PR 6): createMcpServer still registers them, in the same place in
// the tool list, through registerLinkTools.

import { z } from "zod";
import { LINK_NOTE_MAX, LINK_TYPES, Links } from "./links.js";
import { actorField, type ToolKit } from "./mcp-fields.js";
import { about } from "./mcp-hints.js";

export function registerLinkTools(kit: ToolKit): void {
  const { server, ctx, guard, who, canWrite, awake, notUnderReview, REVIEW_REFUSES } = kit;
  // -------------------------------------------------------------- links
  if (canWrite) server.registerTool("brain_link_add", {
    ...about("brain_link_add", "Link two memories"),
    description: `Link two of the user's memories and say why they belong together. type is one of: related, supports, contradicts (these read the same both ways), caused (from caused to), part_of (from is part of to), replaced_by (from was replaced by to). Adding the same link again returns the one already there. A memory holds at most 50 links. While the owner has review on, the link waits for their approval before it is on the graph or in recall.`,
    inputSchema: {
      from: z.string().describe("A memory id."),
      to: z.string().describe("The other memory's id."),
      type: z.enum(LINK_TYPES),
      note: z.string().max(LINK_NOTE_MAX).optional().describe("Optional: why, in a few words."),
      actor: actorField,
    },
  }, guard(async ({ from, to, type, note, actor }) => {
    await awake();
    return Links.formatAdded(await ctx.links.add(who(actor), { from, to, type, note }, { fromApp: true }), from);
  }));

  server.registerTool("brain_link_list", {
    ...about("brain_link_list", "List a memory's links"),
    description: "Read-only. One memory's links in both directions: for each, the link id, its type and direction, the other memory's id and summary, and the note. A linked memory that is archived is shown and marked. Listing strengthens nothing.",
    inputSchema: { id: z.string().describe("A memory id."), actor: actorField },
  }, guard(async ({ id }) => {
    await awake();
    return Links.formatListing(await ctx.links.list(id, { limit: 50 }));
  }));

  if (canWrite) server.registerTool("brain_link_remove", {
    ...about("brain_link_remove", "Remove a link"),
    description: "Remove one link by its id (from brain_link_list). The two memories stay as they are. Removing it again changes nothing." +
      REVIEW_REFUSES("remove links"),
    inputSchema: { id: z.string().describe("The link's id."), actor: actorField },
  }, guard(async ({ id }) => {
    await awake();
    await notUnderReview("remove links: removing one deletes it for good", "remove it");
    return Links.formatRemoved(await ctx.links.remove(id), id);
  }));
}
