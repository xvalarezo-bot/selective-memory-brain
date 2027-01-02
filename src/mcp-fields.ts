// The shared pieces of the MCP tools: the context they run with, the input
// fields several tools use, the text result, and how an app's name is bound
// to its connection. Moved out of mcp.ts unchanged (split PR 2).

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Operation, Outcome, telemetry } from "./admin.js";
import type { Brain } from "./brain.js";
import type { Rooms } from "./rooms.js";
import type { TodoList } from "./todos.js";
import type { Projects } from "./projects.js";
import type { Library } from "./library.js";
import type { Links } from "./links.js";
import type { Dreams } from "./dreams.js";
import type { Social } from "./social.js";
import type { Shares } from "./shares.js";
import type { DreamConfig } from "./config.js";
import { LINKED_PER_MEMORY, LINKED_TOTAL } from "./neighbors.js";
import { CLAIM_KINDS } from "./maintenance.js";
import { cleanActor } from "./text.js";
import { nameSkeleton } from "./names.js";

export interface Ctx {
  social: Social;
  /** Present only while the server has memory sharing on. */
  shares?: Shares;
  brain: Brain; rooms: Rooms; todos: TodoList; projects: Projects; links: Links; library: Library; dreams: Dreams; dreamConfig: DreamConfig;
  defaultActor: string; canWrite?: boolean;
  /** This server's own address, for its site and icons. */
  publicUrl?: string;
  /** The connection took a well-known AI name its addresses don't back up. */
  unverifiedName?: boolean;
  recordCall?: (operation: Operation, outcome: Outcome, ms: number) => void;
  adminTelemetry?: () => Promise<ReturnType<typeof telemetry> | null>;
}

export const actorField = z.string().max(64).optional()
  .describe("Name of the AI app calling, such as Claude or ChatGPT. Defaults to the connection's name.");

export const includeLinkedField = z.boolean().optional()
  .describe(`Off by default. When true, each memory returned also brings the memories it is directly linked to (one hop; at most ${LINKED_PER_MEMORY} per memory and ${LINKED_TOTAL} in all), listed apart and marked as linked, never as if a cue woke them.`);

/** In the description of every tool whose words can end up in a memory, at once
 *  or when a project or room closes (title, goal, steps, topic). INSTRUCTIONS
 *  says it too, but an app may never show those to its model. It only tells:
 *  nothing here reads a memory for a password. cue-wording.test.ts lists every
 *  input and where it goes; keep-out.test.ts sends words and looks. */
export const KEEP_OUT = "Leave out passwords, sign-in codes and card numbers, and anything the user asks you to keep out.";

export const memoryShape = z.object({
  summary: z.string().min(1).max(500).describe("One line that states one fact on its own, with its details (names, numbers, dates), not a headline."),
  body: z.string().max(20000).optional().describe("The rest of the detail: the reason, what changed, what was said. Optional."),
  type: z.enum(["episodic", "semantic", "procedural"]).optional()
    .describe("episodic = something that happened; semantic = a fact or preference (default); procedural = how the user wants things done (shown at wake as a standing rule only after the owner approves it in the web app)."),
  cues: z.array(z.string().min(1).max(200)).min(1).max(12)
    .describe("4 to 6 distinctive words or phrases the user would really say when this matters, such as slang and half-sentences. At least one in the memory's own language and at least one in English, or in the user's other language when the memory is in English (all in English if they have only ever used English). A cue made only of common words (the, you, de, que...) is refused."),
  salience: z.number().min(0).max(1).optional().describe("How important it is, 0 to 1 (default 0.5)."),
  remind_at: z.string().optional().describe("Optional ISO date-time: also surface this memory once after this time."),
  remind_until: z.string().optional().describe("Optional ISO date-time when that reminder stops applying."),
  valence: z.number().min(-1).max(1).optional()
    .describe("How it felt, -1 to 1 (default 0). A painful lesson (-0.7 or lower) never fades below a floor."),
  claim_kind: z.enum(CLAIM_KINDS).optional()
    .describe("FACT, INFERENCE, DECISION, SPECULATION, TODO or ERROR. DECISION and ERROR are kept out of merges."),
  supersedes: z.array(z.string()).max(20).optional()
    .describe("Ids of memories this one corrects or replaces: they are archived and linked to it."),
});

export function text(t: string, isError = false) {
  return { content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) };
}

/** createMcpServer's guard: runs a handler, turns its text or error into a
 *  tool result, and counts the call under `operation`. */
export type Guard = <A>(fn: (args: A) => Promise<string>, operation?: Operation | null) => (args: A) => Promise<ReturnType<typeof text>>;

/** What createMcpServer hands the tool groups that live in their own files
 *  (split PR 6): the server to register on and the helpers those tools
 *  share, each the same one the rest of the tools use. */
export interface ToolKit {
  server: McpServer;
  ctx: Ctx;
  guard: Guard;
  who: (actor?: string) => string;
  canWrite: boolean;
  readOnly: boolean;
  awake: () => Promise<void>;
  notUnderReview: (cant: string, doIt: string) => Promise<void>;
  REVIEW_REFUSES: (what: string) => string;
}

/** Names an app may not take, because they mean the account owner. */
const RESERVED_ACTORS = new Set(["chair", "owner", "user", "you", "system", "admin", "human"]);

/** The name a call is recorded under. An app may name itself, but the name is
 *  tied to its connection: a connection named ChatGPT that says it is Claude
 *  is recorded as "Claude (via ChatGPT)", so one app can't pose as another in
 *  a meeting room, and no app can pose as the chair. Names are compared after
 *  folding lookalike letters, so "Claude" spelled with a Cyrillic C still
 *  counts as Claude, and "owner" with a Cyrillic o still counts as owner.
 *  A connection that took a well-known AI name it can't prove (see names.ts) is marked "(unverified)". */
export function boundActor(actor: string | undefined, connection: string, unverified = false): string {
  const conn = cleanActor(connection, "assistant");
  const said = cleanActor(actor, conn);
  const reserved = (v: string) => RESERVED_ACTORS.has(nameSkeleton(v).replace(/ /g, ""));
  const named = reserved(conn) ? `${conn} app` : conn;
  const base = unverified ? `${named.slice(0, 64 - 13)} (unverified)` : named;
  const same = nameSkeleton(said).replace(/ /g, "") === nameSkeleton(conn).replace(/ /g, "");
  if (same || reserved(said)) return base.slice(0, 64);
  const suffix = ` (via ${base})`;
  return said.slice(0, Math.max(1, 64 - suffix.length)) + suffix;
}
