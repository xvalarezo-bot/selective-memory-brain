// The shape of the landing page's memory web, kept apart from drawing so it can be tested.

export type Pt = { x: number; y: number; phase: number };

/** Dots on a sunflower spiral in the unit disc, each tied to its nearest few. */
export function buildWeb(count = 62, k = 3) {
  const nodes: Pt[] = Array.from({ length: count }, (_, i) => {
    const a = i * 2.399963, r = Math.sqrt((i + 0.5) / count);
    return { x: Math.cos(a) * r, y: Math.sin(a) * r, phase: (i * 1.7) % (Math.PI * 2) };
  });
  const seen = new Set<string>();
  const edges: [number, number][] = [];
  nodes.forEach((p, i) => {
    nodes.map((q, j) => ({ j, d: Math.hypot(p.x - q.x, p.y - q.y) }))
      .filter(n => n.j !== i).sort((a, b) => a.d - b.d).slice(0, k)
      .forEach(({ j }) => {
        const key = i < j ? `${i}-${j}` : `${j}-${i}`;
        if (!seen.has(key)) { seen.add(key); edges.push(i < j ? [i, j] : [j, i]); }
      });
  });
  return { nodes, edges };
}

/** Shortest chain of linked dots from one dot to another. */
export function pathBetween(edges: [number, number][], count: number, from: number, to: number): number[] {
  const next: number[][] = Array.from({ length: count }, () => []);
  for (const [a, b] of edges) { next[a].push(b); next[b].push(a); }
  const prev = new Array<number>(count).fill(-1);
  const queue = [from];
  prev[from] = from;
  while (queue.length) {
    const n = queue.shift()!;
    if (n === to) break;
    for (const m of next[n]) if (prev[m] === -1) { prev[m] = n; queue.push(m); }
  }
  if (prev[to] === -1) return [from];
  const path = [to];
  while (path[path.length - 1] !== from) path.push(prev[path[path.length - 1]]);
  return path.reverse();
}

/** Which example is showing and how far into it we are, `seconds` after the drawing started.
 *  A frame's timestamp can be a moment earlier than the start, so a slightly negative time counts as 0. */
export function sceneAt(seconds: number, count: number, cycle: number): { which: number; local: number } {
  const t = Math.max(0, seconds);
  return { which: Math.floor(t / cycle) % count, local: t % cycle };
}
