// The MCP tool that lists the whole library, page by page, once the owner has
// said yes to that request in the web app (library.ts).

import { z } from "zod";
import { LIBRARY_ASKS_PER_DAY, LIBRARY_PAGE_SIZE, Library } from "./library.js";
import { BrainError } from "./brain.js";
import { actorField, type ToolKit } from "./mcp-fields.js";

export function registerLibraryTools(kit: ToolKit): void {
  const { server, ctx, guard, awake } = kit;
  // A read-only connection gets it too: it changes no memory, and the owner says yes each time.
  server.registerTool("brain_library_list", {
    title: "List the whole library",
    description: `List every active and archived memory, ${LIBRARY_PAGE_SIZE} to a page, newest first: id, summary, kind, date and whether it is archived. Only when the user asks for all of their memories; to find some, use brain_recall. ` +
      "The owner has to say yes each time. Call it with no request_id to ask: nothing is read, and the request waits for them on the Review screen of the web app, so tell the user. " +
      "After their yes, call it with that request_id and page 1, then 2, and so on. A yes lasts one hour, for this connection and one pass, and only the page given last can be given again; there is no always-allow. " +
      `It changes no memory: asking only saves the request, at most ${LIBRARY_ASKS_PER_DAY} in 24 hours. Memories waiting for review are left out.`,
    inputSchema: {
      request_id: z.string().optional().describe("The request's id, from the answer to asking. Leave it out to ask."),
      page: z.number().int().min(1).optional().describe("The page to read, in order from 1 (default 1). Only with request_id."),
      actor: actorField,
    },
    // Not a plain read: asking saves a request that the owner sees, and a page read moves it on.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, guard(async ({ request_id, page }) => {
    await awake();
    if (!request_id) {
      if (page !== undefined) throw new BrainError("a page needs its request_id. Call brain_library_list with neither to ask the owner first.");
      return Library.formatAsk(await ctx.library.ask());
    }
    return Library.formatPage(await ctx.library.page(request_id, page ?? 1));
  }));
}
