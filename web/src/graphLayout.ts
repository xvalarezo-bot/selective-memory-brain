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

/** Keep the force layout for small webs. For larger ones visit connected
 * components in breadth-first order, placing neighbours around a common
 * centre. A spatial hash keeps the dots apart without a simulation per frame.
 * Every position depends only on the background graph, never the sweep. */
export function constellation(n: number, edges: Link[]): Layout {
  if (n < 80) return settle(startLayout(n), edges);
  const L = startLayout(n);
  const adjacent: number[][] = Array.from({ length: n }, () => []);
  for (const { a, b } of edges) { adjacent[a].push(b); adjacent[b].push(a); }
  const seen = new Set<number>();
  const groups: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (seen.has(i)) continue;
    const group = [i];
    seen.add(i);
    for (const v of group) for (const u of adjacent[v]) {
      if (!seen.has(u)) { seen.add(u); group.push(u); }
    }
    groups.push(group);
  }
  groups.sort((a, b) => b.length - a.length);
  let seed = 42;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const cell = 0.98 / Math.sqrt(n), occupied = new Map<number, number[]>();
  const key = (x: number, y: number) => x + y * 4096;
  function free(x: number, y: number, col: number, row: number) {
    for (let i = col - 1; i <= col + 1; i++) for (let j = row - 1; j <= row + 1; j++) {
      const list = occupied.get(key(i, j));
      if (list?.some(k => (L.x[k] - x) ** 2 + (L.y[k] - y) ** 2 < cell ** 2)) return false;
    }
    return true;
  }
  for (const group of groups) {
    const angle = random() * Math.PI * 2;
    // Leave space around multi-node components so clusters stay legible
    // as the number of unrelated memories grows.
    const step = group.length < 16 ? Math.max(cell, group.length >= 4 ? .16 : .068) : cell;
    const radius = Math.sqrt(random()) * (1 - Math.min(1, step * Math.sqrt(group.length)));
    const cx = Math.cos(angle) * radius, cy = Math.sin(angle) * radius;
    group.forEach((i, k) => {
      for (let attempt = 0; ; attempt++) {
        const a = angle + (k + attempt) * 2.399963;
        const r = step * Math.sqrt(k + attempt * 1.6) * .87;
        const x = attempt < 24 ? cx + Math.cos(a) * r : random() * 2 - 1;
        const y = attempt < 24 ? cy + Math.sin(a) * r : random() * 2 - 1;
        const col = Math.floor(x / cell), row = Math.floor(y / cell);
        if (attempt < 100 && (x ** 4 + y ** 4 > 1 || !free(x, y, col, row))) continue;
        L.x[i] = x; L.y[i] = y;
        const bucket = key(col, row), list = occupied.get(bucket) ?? [];
        list.push(i); occupied.set(bucket, list);
        break;
      }
    });
  }
  return L;
}

/** Map only the matching points into the stage, preserving their relative
 * positions. Singletons are centred. The ordinary camera stays untouched. */
export function frameMatches(pos: { px: Float64Array; py: Float64Array }, nodes: Set<number>, w: number, h: number) {
  if (!nodes.size) return;
  const xs = Array.from(nodes, i => pos.px[i]), ys = Array.from(nodes, i => pos.py[i]);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
  const scale = Math.min((w - 96) / Math.max(right - left, 1), (h - 96) / Math.max(bottom - top, 1));
  for (const i of nodes) {
    pos.px[i] = w / 2 + (pos.px[i] - (left + right) / 2) * scale;
    pos.py[i] = h / 2 + (pos.py[i] - (top + bottom) / 2) * scale;
  }
}

interface Box { x: number; y: number; width: number; height: number }
/** Pick the closest free label position, falling back to a number alone.
 * Keep the target clear of other labels, controls and the matched dots. */
export function pinBox(x: number, y: number, width: number, height: number, labelWidth: number, taken: Box[]) {
  const clear = (a: Box) => !taken.some(b => a.x < b.x + b.width + 2 && b.x < a.x + a.width + 2 &&
    a.y < b.y + b.height + 2 && b.y < a.y + a.height + 2);
  if (x < 0 || x > width || y < 0 || y > height) return;
  for (const size of [labelWidth, 44]) {
    for (let distance = 35; distance < Math.max(width, height); distance += 18) {
      for (let k = 0; k < 16; k++) {
        const angle = k * Math.PI / 8;
        const box = {
          x: Math.max(4, Math.min(width - size - 4, x + Math.sin(angle) * distance - size / 2)),
          y: Math.max(4, Math.min(height - 48, y - Math.cos(angle) * distance - 22)),
          width: size, height: 44,
        };
        if (clear(box)) return box;
      }
      if (size > 44 && distance > 55) break;
    }
  }
}
