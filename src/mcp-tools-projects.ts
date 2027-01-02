// The MCP project board tools: open, list, read, update and close. Moved out of mcp.ts unchanged
// (split PR 6): createMcpServer still registers them, in the same place in
// the tool list, through registerProjectTools.

import { z } from "zod";
import { PROJECT_LIMITS, Projects, UPDATE_KINDS, isStateKind } from "./projects.js";
import { KEEP_OUT, actorField, type ToolKit } from "./mcp-fields.js";
import { about } from "./mcp-hints.js";

export function registerProjectTools(kit: ToolKit): void {
  const { server, ctx, guard, who, canWrite, awake } = kit;
  // ----------------------------------------------------------- projects
  const L = PROJECT_LIMITS;
  if (canWrite) server.registerTool("brain_project_open", {
    ...about("brain_project_open", "Open a project"),
    description: `Open a project whiteboard for work that will span chats or apps: a title and a goal. ${KEEP_OUT} Every app connected to this brain sees the board and can carry on. At most ${L.steps} steps per board. While the owner has review on, it waits for their approval before it is on the board.`,
    inputSchema: {
      title: z.string().min(1).max(L.title).describe("A short name for the project."),
      goal: z.string().min(1).max(L.goal).describe("What finished looks like."),
      actor: actorField,
    },
  }, guard(async ({ title, goal, actor }) => {
    await awake();
    return Projects.formatOpened(await ctx.projects.open(who(actor), { title, goal }, { fromApp: true }));
  }));

  server.registerTool("brain_project_list", {
    ...about("brain_project_list", "List projects"),
    description: "Read-only. Active projects first, each with one line on where it stands (next step, current step, blockers), then the most recently closed with the id of their outcome memory. Long lists are cut and say how many more there are.",
    inputSchema: { actor: actorField },
  }, guard(async () => {
    await awake();
    return Projects.formatListing(await ctx.projects.list({ activeLimit: 50, closedLimit: 10 }));
  }));

  server.registerTool("brain_project_read", {
    ...about("brain_project_read", "Read a project board"),
    description: `Read-only. One project's board first (goal, steps marked [ ] to do, [~] in progress or [x] done, next step, blockers, decisions), then its last ${L.logShown} log entries with who changed what and when. Read it before carrying on with a project another app worked on.`,
    inputSchema: { id: z.string().describe("The project's id from brain_wake or brain_project_list."), actor: actorField },
  }, guard(async ({ id }) => {
    await awake();
    return Projects.formatBoard(await ctx.projects.read(id));
  }));

  if (canWrite) server.registerTool("brain_project_update", {
    ...about("brain_project_update", "Update a project board"),
    description: `Make one change to an active board, logged with your name and the time. ${KEEP_OUT} change is one of: note (text; log only), add_step (text), step_in_progress, step_done or reopen_step, which puts it back to to do (step: its number), next_step (text), add_blocker (text), clear_blocker (blocker: its number), decision (text). Steps are an ordered list and keep their numbers. Mark a step in progress when you start it, so other apps see who is on it and since when. While the owner has review on, the change waits for their approval and the board stays as it is.`,
    inputSchema: {
      id: z.string().describe("The project's id."),
      change: z.enum(UPDATE_KINDS),
      text: z.string().max(L.note).optional().describe("The note, step, next step, blocker or decision."),
      step: z.number().int().min(1).max(L.steps).optional().describe("For step_in_progress, step_done and reopen_step: the step's number."),
      blocker: z.number().int().min(1).optional().describe("For clear_blocker: the blocker's number."),
      actor: actorField,
    },
  }, guard(async ({ id, change, text, step, blocker, actor }) => {
    await awake();
    const n = isStateKind(change) ? step : change === "clear_blocker" ? blocker : undefined;
    return Projects.formatUpdate(await ctx.projects.update(who(actor), id, { kind: change, text, n }, { fromApp: true }));
  }));

  if (canWrite) server.registerTool("brain_project_close", {
    ...about("brain_project_close", "Close a project"),
    description: `Close a finished project with its outcome. ${KEEP_OUT} Saves ONE summary memory (the outcome plus the board's goal, steps and decisions) with the cues you give, then clears the board and its log; a board too large for one memory goes on in numbered parts saved with it, so nothing is cut. The project stays listed as closed with the id of that memory. Closing again changes nothing. While the owner has review on, apps can't close projects: tell the user, who closes it in the web app.`,
    inputSchema: {
      id: z.string().describe("The project's id."),
      outcome: z.string().min(1).max(L.outcome).describe("What was done and how it ended; its first line becomes the memory's summary."),
      cues: z.array(z.string().min(1).max(200)).min(1).max(12).describe("1 to 12 cues for recalling this project later; 2 to 6 distinctive phrases work best."),
      actor: actorField,
    },
  }, guard(async ({ id, outcome, cues, actor }) => {
    await awake();
    return Projects.formatClose(await ctx.projects.close(who(actor), id, { outcome, cues }, { fromApp: true }));
  }));
}
