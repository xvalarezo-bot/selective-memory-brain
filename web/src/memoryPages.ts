// Loading more memories than one request returns. The server gives at most 200
// memories a request (newest first), so the graph reads as many pages as the
// size picked on screen needs, a few at a time, and the list moves page by page.

/** The most memories one /memories request returns (the server's cap). */
export const PAGE = 200;
/** Memories on one page of the list. */
export const LIST_PAGE = 100;
/** The background limit. Link requests are separately bounded below. */
export const GRAPH_MAX = 10_000;
/** Pages read at the same time. */
const PARALLEL = 3;

export const GRAPH_SIZES = ["200", "500", "all"] as const;
export type GraphSize = (typeof GRAPH_SIZES)[number];
export const isGraphSize = (v: unknown): v is GraphSize => (GRAPH_SIZES as readonly unknown[]).includes(v);
/** How many memories a graph size asks for. */
export const graphWant = (size: GraphSize): number => (size === "all" ? GRAPH_MAX : Number(size));

export interface Page<T> { memories: T[]; total: number }

/**
 * Reads the newest `want` memories (or all there are, if fewer) in pages of
 * PAGE, a few at once, and returns them newest first with no memory twice.
 * A memory saved meanwhile can shift the pages by one; the extra copy is
 * dropped and the picture is at most one memory short, never wrong.
 */
export async function loadPages<T extends { id: string }>(
  get: (offset: number, limit: number) => Promise<Page<T>>,
  want: number,
  onProgress?: (loaded: number, of: number) => void,
): Promise<Page<T>> {
  const first = await get(0, Math.max(1, Math.min(PAGE, want)));
  const target = Math.min(Math.max(want, 0), first.total);
  const offsets: number[] = [];
  for (let o = PAGE; o < target; o += PAGE) offsets.push(o);
  const pages: T[][] = new Array(offsets.length);
  let loaded = first.memories.length;
  onProgress?.(Math.min(loaded, target), target);
  let next = 0;
  const worker = async () => {
    while (next < offsets.length) {
      const k = next++;
      const r = await get(offsets[k], Math.min(PAGE, target - offsets[k]));
      pages[k] = r.memories;
      loaded += r.memories.length;
      onProgress?.(Math.min(loaded, target), target);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, offsets.length) }, worker));
  const seen = new Set<string>();
  const memories: T[] = [];
  for (const m of [first.memories, ...pages].flat()) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    memories.push(m);
  }
  return { memories: memories.slice(0, target || memories.length), total: first.total };
}

/** The list page that holds a given position, kept inside the list. */
export function clampPage(page: number, total: number, size = LIST_PAGE): number {
  const last = Math.max(0, Math.ceil(total / size) - 1);
  return Math.max(0, Math.min(Number.isFinite(page) ? Math.floor(page) : 0, last));
}

/** /links/among only returns edges with both ends in its input. Pair half-size
 * groups so even cross-group links are covered, with at most 5000 IDs per call.
 * The caller deduplicates within-group links by id in realLinks. */
export function linkBatches(ids: string[]): string[][] {
  if (ids.length < 2) return [];
  if (ids.length <= 5000) return [ids];
  const groups: string[][] = [], batches: string[][] = [];
  for (let i = 0; i < ids.length; i += 2500) {
    const group = ids.slice(i, i + 2500);
    for (const earlier of groups) batches.push(earlier.concat(group));
    groups.push(group);
  }
  return batches;
}
