// The MCP to-do tools: add, list and complete. Moved out of mcp.ts unchanged
// (split PR 6): createMcpServer still registers them, in the same place in
// the tool list, through registerTodoTools.

import { z } from "zod";
import { TODO_PAGE, TODO_TEXT_MAX, TodoList } from "./todos.js";
import { actorField, type ToolKit } from "./mcp-fields.js";
import { about } from "./mcp-hints.js";

export function registerTodoTools(kit: ToolKit): void {
  const { server, ctx, guard, who, canWrite, awake, notUnderReview, REVIEW_REFUSES } = kit;
  // ------------------------------------------------------------- to-dos
  if (canWrite) server.registerTool("brain_todo_add", {
    ...about("brain_todo_add", "Add a to-do"),
    description: "Add one to-do to the user's shared list, such as \"buy fish oil\", with an optional due day. Every app connected to this brain sees it until it is completed. While the owner has review on, it waits for their approval before it is open.",
    inputSchema: {
      text: z.string().min(1).max(TODO_TEXT_MAX).describe("What needs doing, in a few words."),
      due: z.string().max(10).optional().describe("Optional due day, YYYY-MM-DD."),
      actor: actorField,
    },
  }, guard(async ({ text, due, actor }) => {
    await awake();
    return TodoList.formatAdded(await ctx.todos.add(who(actor), { text, due }, { fromApp: true }));
  }));

  server.registerTool("brain_todo_list", {
    ...about("brain_todo_list", "List to-dos"),
    description: `Read-only. The open to-dos first, in the order the owner set in the web app (the first is what they rank highest); open to-dos they haven't placed yet follow, soonest due, then oldest. Each shows its due day if it has one. ${TODO_PAGE} open to-dos per page: when more follow, the list says so and gives the offset for the next page, so every open to-do can be reached. The first page also lists the most recently completed.`,
    inputSchema: {
      offset: z.number().int().min(0).max(1_000_000).optional()
        .describe("How many open to-dos to skip, in the same order, to read a later page. Leave out for the first page."),
      actor: actorField,
    },
  }, guard(async ({ offset }) => {
    await awake();
    return TodoList.formatListing(await ctx.todos.list({ openLimit: TODO_PAGE, doneLimit: 10, offset }));
  }));

  if (canWrite) server.registerTool("brain_todo_complete", {
    ...about("brain_todo_complete", "Complete a to-do"),
    description: "Mark one open to-do done, by its id, when the user says it is done. Completing it again changes nothing. Returns a receipt. Completing a to-do saves no memory." +
      REVIEW_REFUSES("complete to-dos"),
    inputSchema: { id: z.string().describe("The to-do's id from brain_wake or brain_todo_list."), actor: actorField },
  }, guard(async ({ id, actor }) => {
    await awake();
    await notUnderReview("complete to-dos: marking one done is the owner's decision", "mark it done");
    return TodoList.formatReceipt(await ctx.todos.complete(who(actor), id));
  }));
}
