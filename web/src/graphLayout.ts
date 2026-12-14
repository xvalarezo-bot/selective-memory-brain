// The maths behind the Memories graph, kept apart from drawing so it can be
// tested: which memories are linked (they share a cue), where each one sits
// (a small force layout), and which links a recall lights up.

export interface LinkSource { id: string; cues: string[] }
export interface Link { a: number; b: number; cues: string[] }
export interface Hitlike { id: string; matched_cue: string }

export const normCue = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Two memories are linked when they share a cue. A cue shared by many memories
 * would join every pair (a 40-memory cue makes 780 lines), so past `clique`
 * members its memories are joined in a ring instead: still one visible cluster,
 * at a line per memory.
 */
export function cueLinks(memories: LinkSource[], clique = 6): Link[] {
  const groups = new Map<string, { text: string; members: number[] }>();
  memories.forEach((m, i) => {
    const seen = new Set<string>();
    for (const c of m.cues) {
      const k = normCue(c);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      const g = groups.get(k) ?? { text: c.trim(), members: [] };
      g.members.push(i);
      groups.set(k, g);
    }
  });
  const links = new Map<string, Link>();
  const join = (x: number, y: number, cue: string) => {
    const a = Math.min(x, y), b = Math.max(x, y);
    if (a === b) return;
    const key = `${a}-${b}`;
    const l = links.get(key);
    if (l) { if (!l.cues.includes(cue)) l.cues.push(cue); } else links.set(key, { a, b, cues: [cue] });
  };
  for (const { text, members } of groups.values()) {
    if (members.length < 2) continue;
    if (members.length <= clique) {
      for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) join(members[i], members[j], text);
    } else {
      for (let i = 0; i < members.length; i++) join(members[i], members[(i + 1) % members.length], text);
    }
  }
  return [...links.values()].sort((p, q) => p.a - q.a || p.b - q.b);
}

/** How many other memories each memory is linked to. */
export function degrees(n: number, links: Link[]): number[] {
  const d = new Array(n).fill(0);
  for (const l of links) { d[l.a]++; d[l.b]++; }
  return d;
}

/**
 * What a recall wakes: the memories it returned, and the links that carry the
 * cue that woke them (or join two woken memories).
 */
export function woken(ids: string[], links: Link[], hits: Hitlike[]): { nodes: Set<number>; links: Set<number> } {
  const index = new Map(ids.map((id, i) => [id, i]));
  const nodes = new Set<number>();
  const cues = new Set<string>();
  for (const h of hits) {
    const i = index.get(h.id);
    if (i !== undefined) { nodes.add(i); cues.add(normCue(h.matched_cue)); }
  }
  const lit = new Set<number>();
  links.forEach((l, k) => {
    const a = nodes.has(l.a), b = nodes.has(l.b);
    if ((a && b) || ((a || b) && l.cues.some(c => cues.has(normCue(c))))) lit.add(k);
  });
  return { nodes, links: lit };
}

export interface Layout { n: number; x: Float64Array; y: Float64Array; vx: Float64Array; vy: Float64Array; alpha: number }

/** Start on a sunflower spiral, so the same memories always settle the same way. */
export function startLayout(n: number): Layout {
  const x = new Float64Array(n), y = new Float64Array(n);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt((i + 0.5) / Math.max(n, 1));
    x[i] = Math.cos(i * golden) * r;
    y[i] = Math.sin(i * golden) * r;
  }
  return { n, x, y, vx: new Float64Array(n), vy: new Float64Array(n), alpha: 1 };
}

/** From this many memories on, the push between memories is worked out on a
 *  grid, only between near neighbours, so a graph of every memory stays quick. */
export const GRID_FROM = 300;

/**
 * One step of a small force layout: every memory pushes the others away, a link
 * pulls its two ends together, and a weak pull to the middle keeps loose
 * memories near. Up to GRID_FROM memories every pair is compared (O(n²), nothing
 * at a few hundred); past that only memories in nearby grid cells push each
 * other, which is about O(n) and looks the same, since the push fades fast with
 * distance. Returns false once it has settled.
 */
export function stepLayout(L: Layout, links: Link[]): boolean {
  if (L.alpha < 0.004) return false;
  const { n, x, y, vx, vy } = L;
  const spread = 0.9 / Math.sqrt(Math.max(n, 1));      // distance memories keep apart
  const repel = 0.0009 * spread * spread * 60;
  const push = (i: number, j: number, cut2: number) => {
    let dx = x[i] - x[j], dy = y[i] - y[j];
    let d2 = dx * dx + dy * dy;
    if (d2 < 1e-9) { dx = (i - j) * 1e-4; dy = 1e-4; d2 = dx * dx + dy * dy; }
    if (d2 > cut2) return;                              // far apart: no push worth computing
    const f = (repel / d2) * L.alpha;
    vx[i] += dx * f; vy[i] += dy * f; vx[j] -= dx * f; vy[j] -= dy * f;
  };
  if (n <= GRID_FROM) {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) push(i, j, 0.5);
  } else {
    const cut = Math.min(Math.SQRT1_2, spread * 8), cut2 = cut * cut;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) { minX = Math.min(minX, x[i]); maxX = Math.max(maxX, x[i]); minY = Math.min(minY, y[i]); maxY = Math.max(maxY, y[i]); }
    // Cells at least `cut` wide, so every memory within `cut` is in the 3×3 block around a cell.
    const sizeX = Math.max(cut, (maxX - minX) / 511), sizeY = Math.max(cut, (maxY - minY) / 511);
    const cols = Math.floor((maxX - minX) / sizeX) + 1, rows = Math.floor((maxY - minY) / sizeY) + 1;
    // A linked list per cell: head[cell] is its first memory, next[i] the one after i.
    const head = new Int32Array(cols * rows).fill(-1), next = new Int32Array(n), cell = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const cx = Math.min(cols - 1, Math.floor((x[i] - minX) / sizeX)), cy = Math.min(rows - 1, Math.floor((y[i] - minY) / sizeY));
      const c = cy * cols + cx;
      cell[i] = c; next[i] = head[c]; head[c] = i;
    }
    for (let i = 0; i < n; i++) {
      const cx = cell[i] % cols, cy = (cell[i] - cx) / cols;
      for (let oy = -1; oy <= 1; oy++) {
        const ry = cy + oy;
        if (ry < 0 || ry >= rows) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const rx = cx + ox;
          if (rx < 0 || rx >= cols) continue;
          for (let j = head[ry * cols + rx]; j !== -1; j = next[j]) if (j > i) push(i, j, cut2);
        }
      }
    }
  }
  const rest = spread * 1.1;
  for (const l of links) {
    const dx = x[l.b] - x[l.a], dy = y[l.b] - y[l.a];
    const d = Math.sqrt(dx * dx + dy * dy) || 1e-6;
    const f = ((d - rest) / d) * 0.12 * L.alpha;
    vx[l.a] += dx * f; vy[l.a] += dy * f; vx[l.b] -= dx * f; vy[l.b] -= dy * f;
  }
  for (let i = 0; i < n; i++) {
    vx[i] -= x[i] * 0.04 * L.alpha; vy[i] -= y[i] * 0.04 * L.alpha;
    vx[i] *= 0.55; vy[i] *= 0.55;
    x[i] += vx[i]; y[i] += vy[i];
  }
  L.alpha *= 0.985;
  return true;
}

/** Run the layout to rest at once (reduced motion, or when nothing is drawn). */
export function settle(L: Layout, links: Link[], maxSteps = 600): Layout {
  for (let s = 0; s < maxSteps && stepLayout(L, links); s++) { /* settle */ }
  return L;
}

/** Fit layout coordinates into a w×h box with a margin. */
export function fit(L: Layout, w: number, h: number, pad: number): { px: Float64Array; py: Float64Array } {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < L.n; i++) {
    minX = Math.min(minX, L.x[i]); maxX = Math.max(maxX, L.x[i]);
    minY = Math.min(minY, L.y[i]); maxY = Math.max(maxY, L.y[i]);
  }
  const spanX = Math.max(maxX - minX, 0.2), spanY = Math.max(maxY - minY, 0.2);
  // Stretch a round web to use a wide box, but not so far that it looks squashed.
  let sx = (w - 2 * pad) / spanX, sy = (h - 2 * pad) / spanY;
  sx = Math.min(sx, sy * 1.7); sy = Math.min(sy, sx * 1.7);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const px = new Float64Array(L.n), py = new Float64Array(L.n);
  for (let i = 0; i < L.n; i++) { px[i] = w / 2 + (L.x[i] - cx) * sx; py[i] = h / 2 + (L.y[i] - cy) * sy; }
  return { px, py };
}

/** How bright a memory's dot is: strong memories glow, fading ones dim, but
 *  never so far that they can't be seen or pointed at. */
export function strengthAlpha(strength: number): number {
  const s = Number.isFinite(strength) ? Math.min(1, Math.max(0, strength)) : 0.5;
  return Math.round((0.3 + 0.65 * s) * 1000) / 1000;
}

/** A link someone made between two memories (not a shared cue), by dot index.
 *  For caused, part_of and replaced_by the line points from `a` to `b`. */
export interface RealLink { id: string; a: number; b: number; type: string; directed: boolean }
export interface LinkRowlike { id: string; from_id: string; to_id: string; type: string }
const DIRECTED = new Set(["caused", "part_of", "replaced_by"]);

/** The links whose two memories are both on the graph, each once. */
export function realLinks(ids: string[], rows: LinkRowlike[]): RealLink[] {
  const index = new Map(ids.map((id, i) => [id, i]));
  const seen = new Set<string>();
  const out: RealLink[] = [];
  for (const r of rows) {
    const a = index.get(r.from_id), b = index.get(r.to_id);
    if (a === undefined || b === undefined || a === b || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push({ id: r.id, a, b, type: r.type, directed: DIRECTED.has(r.type) });
  }
  return out;
}

/** Everything that pulls two dots together in the layout: shared cues and real
 *  links alike, so two linked memories sit near each other with no cue in common. */
export function layoutEdges(cue: Link[], real: RealLink[]): Link[] {
  const seen = new Set(cue.map(l => `${l.a}-${l.b}`));
  const out = [...cue];
  for (const r of real) {
    const a = Math.min(r.a, r.b), b = Math.max(r.a, r.b), k = `${a}-${b}`;
    if (!seen.has(k)) { seen.add(k); out.push({ a, b, cues: [] }); }
  }
  return out;
}
