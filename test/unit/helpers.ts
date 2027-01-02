import type { AppConfig } from "../../src/config.js";

export function testConfig(over: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3999, publicUrl: "http://localhost:3999",
    supabaseUrl: "http://127.0.0.1:9", supabaseAnonKey: "anon", supabaseServiceKey: "service",
    embedProvider: "hash", semanticThreshold: 0.45, sweepLimit: 5,
    accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 86400, maxMemories: 0, maxOpenTodos: 500, maxActiveProjects: 20, maxLinks: 5000,
    dreams: { threshold: 0.6, duplicateThreshold: 0.9, maxScan: 500, maxNew: 10, maxPending: 50, minMemories: 5 },
    webDir: "/nonexistent", trustProxy: 0,
    ...over,
  };
}

/** Where the words an app writes go: every input of every tool that can hold
 *  words, ids included. The tool listing must match this to the last input, so
 *  a new one has to be placed (cue-wording.test.ts); test/e2e/keep-out.test.ts
 *  sends words through them and reads the database. */
export const LANDS = "a memory";
export const WORDS_GO: Record<string, Record<string, string>> = {
  [LANDS]: {
    brain_write: "memories[].summary memories[].body memories[].cues[]", brain_checkpoint: "memories[].summary memories[].body memories[].cues[]",
    brain_consolidate_commit: "merges[].summary merges[].body merges[].cues[]", brain_memory_cues_commit: "updates[].cues[]",
    brain_project_open: "title goal", brain_project_update: "text", brain_project_close: "outcome cues[]", // the board goes into the closing memory
    brain_room_open: "topic", brain_room_close: "summary body cues[]", // the topic heads the closing memory
  },
  "deleted when the room closes": { brain_room_post: "content prompt" },
  "the to-do list": { brain_todo_add: "text" },
  "the link": { brain_link_add: "note" },
  "looked up": { brain_sweep: "message", brain_recall: "query", brain_memory_archive: "summary_prefix superseded_by_summary_prefix" },
  "a person's name": { brain_friend_request: "username", brain_share_send: "friend" },
  "a time": { brain_write: "memories[].remind_at memories[].remind_until", brain_checkpoint: "memories[].remind_at memories[].remind_until", brain_timeline: "around", brain_todo_add: "due" },
  "an id": {
    brain_write: "memories[].supersedes[]", brain_checkpoint: "memories[].supersedes[]", brain_sweep: "session_id", brain_recall: "id", brain_recall_deep: "id",
    brain_consolidate_commit: "cycle_id merges[].ids[] contradictions[].keep_id contradictions[].drop_id", brain_memory_cues_commit: "updates[].memory_id",
    brain_memory_archive: "id superseded_by_id", brain_forget: "id", brain_room_post: "room_id", brain_room_read: "room_id", brain_room_close: "room_id",
    brain_todo_complete: "id", brain_project_read: "id", brain_project_update: "id", brain_project_close: "id", brain_link_add: "from to", brain_link_list: "id",
    brain_link_remove: "id", brain_library_list: "request_id", brain_share_preview: "id", brain_share_send: "memory_id", brain_share_accept: "id", brain_share_decline: "id", brain_share_undo: "id",
  },
};
/** "tool path" for each input in these groups. */
export const placed = (...groups: string[]) =>
  groups.flatMap(g => Object.entries(WORDS_GO[g]).flatMap(([tool, paths]) => paths.split(" ").map(p => `${tool} ${p}`))).sort();

/** Words of a schema that say something about it and let nothing more in. */
const SAYS = ["$schema", "description", "title", "default", "readOnly", "format", "pattern", "contentEncoding", "contentMediaType", "required",
  "minLength", "maxLength", "minItems", "maxItems", "uniqueItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"];
const READS = ["type", "enum", "const", "anyOf", "oneOf", "allOf", "properties", "additionalProperties", "propertyNames", "items", "additionalItems"];

/** Every place in a tool's input schema that can hold words of the app's own.
 *  A string counts whatever its format or pattern says; only a fixed list of
 *  values doesn't. Whatever isn't known here is an error, never skipped: teach
 *  this function the shape, and say what it lets in. */
export function wordInputs(schema: unknown, at = ""): string[] {
  const no = (what: string): never => { throw new Error(`${at || "the input"}: ${what}. Say in wordInputs (test/unit/helpers.ts) what it lets in`); };
  if (schema === true) return [at];
  if (schema === false) return [];
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return no(`${JSON.stringify(schema)} is not a schema`);
  const s = schema as Record<string, any>;
  const odd = Object.keys(s).filter(k => !SAYS.includes(k) && !READS.includes(k));
  if (odd.length) no(`unknown in a schema: ${odd.join(", ")}`);
  if ("const" in s || "enum" in s) return [];
  const out: string[] = [], add = (x: unknown, where: string) => { out.push(...wordInputs(x, where)); };
  const parts = [...s.anyOf ?? [], ...s.oneOf ?? [], ...s.allOf ?? []];
  for (const x of parts) add(x, at);
  // No type and no alternatives: anything goes in.
  if (s.type === undefined && !parts.length) out.push(at);
  for (const type of [s.type ?? []].flat()) switch (type) {
    case "number": case "integer": case "boolean": case "null": break;
    case "string": out.push(at); break;
    case "array": {
      const tuple = Array.isArray(s.items);
      if (tuple) s.items.forEach((x: unknown, i: number) => add(x, `${at}[${i}]`));
      add((tuple ? s.additionalItems : s.items) ?? true, `${at}[]`);
      break;
    }
    case "object":
      for (const [k, x] of Object.entries(s.properties ?? {})) add(x, at ? `${at}.${k}` : k);
      // Left out, the server drops what isn't named. Otherwise the app may name fields itself, and a name is words too.
      if ((s.additionalProperties ?? false) !== false) { add(s.propertyNames ?? true, `${at}{name}`); add(s.additionalProperties, `${at}{}`); }
      else if (s.propertyNames) no("propertyNames without additionalProperties");
      break;
    default: no(`unknown type ${JSON.stringify(type)}`);
  }
  // Read only under their own type above, so elsewhere they'd be missed.
  const types = [s.type ?? []].flat();
  if (!types.includes("object") && ["properties", "additionalProperties", "propertyNames"].some(k => k in s)) no("fields on something that isn't an object");
  if (!types.includes("array") && ["items", "additionalItems"].some(k => k in s)) no("items on something that isn't a list");
  return [...new Set(out)];
}

/** "tool path" for every input of these tools that can hold words, but for the
 *  app's own name (actor), which every tool takes. */
export function toolWords(tools: { name: string; inputSchema: any }[]): string[] {
  return [...new Set(tools.flatMap(t => {
    // The SDK lists a tool whose whole input is a union, or not a plain object, as one that takes nothing.
    if (!Object.keys(t.inputSchema.properties ?? {}).length && t.name !== "brain_admin_telemetry")
      throw new Error(`${t.name}: the listing shows no inputs, which is also how it shows ones it can't describe`);
    let paths: string[];
    try { paths = wordInputs(t.inputSchema); } catch (err) { throw new Error(`${t.name} ${(err as Error).message}`); }
    return paths.filter(p => p !== "actor").map(p => `${t.name} ${p}`);
  }))].sort();
}
