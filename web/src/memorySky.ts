// Screen-space only. The same memory keeps its depth across page sizes,
// wake results and changes to the order of the graph.
// Far to near. The gaps are wide on purpose: depth is read from how
// differently the planes move, not only from size.
export const DEPTH = [.06, .17, .36, .64, 1] as const;
/** How many stars live on each plane. Most of a real sky is far away. */
export const SHARE = [.46, .28, .155, .08, .025] as const;
/** What a star on each plane looks like: radius of its core in px, how bright
 * it is, and how far its halo reaches (in cores). */
export const PLANE = [
  { core: .56, glow: .46, halo: 3.2 },
  { core: .7, glow: .6, halo: 3.2 },
  { core: .94, glow: .8, halo: 3.6 },
  { core: 1.3, glow: .94, halo: 7.5 },
  { core: 2.25, glow: 1, halo: 11 },
] as const;
/** Up to this many of the nearest stars are drawn on their own, so they can
 * breathe: every one of them in a sky of 2,000. Past it the rest share a picture. */
export const LIVE_STARS = 64;

/** Above this many threads the whole web never draws, even when asked for. */
export const REST_LINKS = 6000;

/** The whole web of link lines draws only when the owner turns Lines on (it
 * starts off: on a big sky every line meets in a bright tangle at the centre),
 * never while the sky shows only what woke, and never past REST_LINKS.
 * A picked or woken star always shows its own lines, whatever this says. */
export function restLines(show: boolean, isolated: boolean, count: number): boolean {
  return show && !isolated && count <= REST_LINKS;
}

/** Lines is on but the sky has too many threads to draw them all: say so,
 * so the pressed button never looks broken. */
export function linesCapped(show: boolean, isolated: boolean, count: number): boolean {
  return show && !isolated && count > REST_LINKS;
}

/** Sleeping stars are drawn once into one picture per depth, and each frame
 * moves those pictures instead of redrawing every star. This holds for a sky of
 * any size at fit or smaller. Zoomed in, the pictures would grow with the zoom,
 * so stars draw one by one and stars off the screen are skipped. */
export function cacheSleepers(isolated: boolean, zoom: number): boolean {
  return !isolated && zoom <= 1;
}

/** All the depth pictures together stay under this many pixels (about 29 MiB). */
export const SKY_BUFFER_PIXELS = 7_500_000;

/** Pixel density for the depth pictures: the screen's own where the budget
 * allows, shared only among the depths that hold a star. */
export function bufferScale(screen: number, w: number, h: number, layers: number): number {
  return Math.min(screen, Math.sqrt(SKY_BUFFER_PIXELS / (Math.max(1, layers) * Math.max(1, w * h))));
}

/** A steady number for a text, well mixed in every bit. */
export function skyHash(text: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
const unit = (text: string, salt: number) => skyHash(text, salt) / 2 ** 32;
function dice(seed: number) {
  let a = seed | 0;
  return () => {
    a = a + 0x6d2b79f5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
  };
}

export function skyLayer(id: string): number {
  let u = unit(id, 1);
  for (let k = 0; k < SHARE.length; k++) { if (u < SHARE[k]) return k; u -= SHARE[k]; }
  return 0;
}

/** The plane of every star in a sky. A deep sky needs many stars: with a few, most
 * of them far and dim would read as an empty one. So up to 24 memories all stand
 * two planes nearer, and as a brain grows to 200 they step back one by one. From
 * 200 on a star's plane is its own. Any sky this small has one star up close. */
export function skyLayers(ids: string[]): number[] {
  const near = DEPTH.length - 1, lift = (200 - ids.length) / 176;
  const layers = ids.map(id => unit(id, 5) < lift ? Math.min(near, skyLayer(id) + 2) : skyLayer(id));
  if (lift > 0 && ids.length && !layers.includes(near)) {
    layers[ids.reduce((best, id, i) => unit(id, 1) > unit(ids[best], 1) ? i : best, 0)] = near;
  }
  return layers;
}

/** Core radius and brightness of a sleeping star. The plane decides most of it;
 * within a plane a few are brighter than the rest. `weight` (0 to 1, how much the
 * memory is used) and `strength` nudge it, never enough to hide a memory. */
export function starLook(id: string, layer: number, weight: number, strength: number) {
  const plane = PLANE[layer], magnitude = unit(id, 2) ** 3;
  const faded = .3 * (1 - strength) * (1 - .7 * DEPTH[layer]);
  return {
    core: plane.core * (.84 + .4 * magnitude + .16 * weight),
    alpha: Math.max(layer > 2 ? .88 : .26, Math.min(1, plane.glow * (1.06 - .24 * (1 - magnitude) * (1 - .8 * DEPTH[layer])) - faded)),
  };
}

/** How far a plane follows a drag: the middle planes stay under the finger, near
 * stars run ahead and far ones lag behind. Near moves about five times as far. */
export const dragGain = (depth: number) => .22 + 1.33 * depth;

// ---- The shape of the sky -------------------------------------------------
// One soft field says where stars gather: a winding band with a dark rift, a few
// clusters, a few voids. Stars are scattered by it and the haze is painted from
// it, so the band is where the memories really are. It says nothing about the
// memories themselves: only shared cues and links bring two stars together.

export interface Heavens {
  /** 0 to 1: how likely a star is to sit at this point of the sky (0 to 1 each way). */
  stars(u: number, v: number): number;
  /** 0 to 1: how bright the haze is there. Defined outside 0 to 1 as well. */
  haze(u: number, v: number): number;
}

/** The same seed always gives the same sky. Each account gets its own. */
export function heavens(seed: number): Heavens {
  const random = dice(seed), between = (a: number, b: number) => a + (b - a) * random();
  const grid = Float32Array.from({ length: 4096 }, random);
  const noise = (x: number, y: number) => {
    const i = Math.floor(x), j = Math.floor(y), dx = x - i, dy = y - j;
    const fx = dx * dx * (3 - 2 * dx), fy = dy * dy * (3 - 2 * dy);
    const a = i & 63, b = i + 1 & 63, top = (j & 63) * 64, low = (j + 1 & 63) * 64;
    return (grid[a + top] * (1 - fx) + grid[b + top] * fx) * (1 - fy) + (grid[a + low] * (1 - fx) + grid[b + low] * fx) * fy;
  };
  const cloud = (u: number, v: number, f: number) =>
    (noise(u * f, v * f) * 8 + noise(u * f * 2.1 + 9, v * f * 2.1 + 5) * 4 + noise(u * f * 4.3 + 31, v * f * 4.3 + 17) * 2 + noise(u * f * 9 + 3, v * f * 9 + 41)) / 15;
  const lean = (random() < .5 ? -1 : 1) * between(.42, .72);
  const shift = between(-.06, .06), bend = between(.05, .09), turn = between(0, Math.PI * 2);
  const width = between(.115, .145), tilt = Math.cos(Math.atan(lean));
  const spine = (u: number) => .5 + shift + lean * (u - .5) + bend * Math.sin(u * 5.2 + turn);
  const away = (u: number, v: number) => (v - spine(u)) * tilt;
  const blob = (x: number, y: number, r: number, k: number) => ({ x, y, r, k });
  // Clusters on the band and off it; voids only off it.
  const knots = [.2, .5, .79].map(at => {
    const u = at + between(-.08, .08);
    return blob(u, spine(u) + between(-.05, .05), between(.045, .08), between(.5, .85));
  });
  const loose = [-1, 1].map(side => {
    const u = between(.16, .84);
    return blob(u, Math.max(.14, Math.min(.86, spine(u) + side * between(.24, .34))), between(.035, .06), between(.4, .7));
  });
  const voids = [-1, 1, -1].map(side => {
    const u = between(.1, .9);
    return blob(u, spine(u) + side * between(.2, .36), between(.1, .16), 1);
  });
  const sum = (list: ReturnType<typeof blob>[], u: number, v: number) => {
    let t = 0;
    for (const b of list) {
      const far = ((u - b.x) * (u - b.x) + (v - b.y) * (v - b.y)) / (b.r * b.r);
      if (far < 9) t += b.k * Math.exp(-far);
    }
    return t;
  };
  const river = (u: number, v: number) => {
    const d = away(u, v), w = width * (.75 + .5 * noise(u * 3 + 7, 2));
    if (Math.abs(d) > 3 * w) return 0;
    const rift = Math.exp(-(((d - .03 * Math.sin(u * 9 + turn)) / (w * .26)) ** 2)) * smooth((cloud(u + 3, v, 4.5) - .36) * 4);
    return Math.exp(-((d / w) ** 2)) * (1 - .8 * rift);
  };
  const fade = (n: number) => .22 + .78 * smooth(Math.min(n, 1 - n) / .11);
  return {
    stars: (u, v) => {
      if (u < 0 || v < 0 || u > 1 || v > 1) return 0;
      const patchy = .35 + 1.3 * smooth((cloud(u, v, 6) - .26) * 2.1);
      const n = (.13 + .68 * river(u, v)) * patchy + sum(knots, u, v) * .7 + sum(loose, u, v) * .62;
      return Math.max(.012, Math.min(1, n * (1 - .93 * Math.min(1, sum(voids, u, v))))) * fade(u) * fade(v);
    },
    haze: (u, v) => {
      const flow = river(u, v), thick = flow && flow * (.12 + 1.9 * smooth((cloud(u, v, 7) - .27) * 1.9) ** 1.5);
      return 1 - Math.exp(-1.15 * (thick + sum(knots, u, v) * .22 + sum(loose, u, v) * .1));
    },
  };
}

/** Where every star sits, 0 to 1 each way. A memory with no shared cue or link
 * has a place of its own that never depends on the others, so it stays put from
 * 200 to 500 to All. Memories that are joined start from one of them and
 * step outward, so only real links ever gather stars. */
export function scatter(ids: string[], edges: { a: number; b: number }[], sky: Heavens, seed = 0) {
  const n = ids.length, u = new Float64Array(n), v = new Float64Array(n);
  const near: number[][] = Array.from({ length: n }, () => []);
  for (const { a, b } of edges) { near[a].push(b); near[b].push(a); }
  const rank = ids.map(id => skyHash(id, seed));
  const first = Array.from(ids.keys()).sort((a, b) => rank[a] - rank[b] || (ids[a] < ids[b] ? -1 : 1));
  for (const list of near) list.sort((a, b) => rank[a] - rank[b]);
  const seen = new Uint8Array(n);
  function alone(i: number) {
    const random = dice(rank[i]);
    for (let k = 0; k < 400; k++) {
      u[i] = random(); v[i] = random();
      if (random() < sky.stars(u[i], v[i])) return;
    }
  }
  // How many stars already sit in each patch, so a long chain of links runs on
  // through the sky instead of piling up in one bright ball.
  const crowd = new Float32Array(40 * 40), patch = (x: number, y: number) => Math.min(39, Math.floor(x * 40)) + 40 * Math.min(39, Math.floor(y * 40));
  const full = Math.max(1, n / 420);
  function beside(i: number, parent: number, sibling: number, size: number) {
    const random = dice(rank[i]);
    const step = .022 + .01 * Math.sqrt(sibling) + .17 * Math.sqrt(size / n) * Math.min(1, size / 40);
    let best = -1;
    for (let k = 0; k < 12; k++) {
      const a = random() * Math.PI * 2, r = step * (.45 + random() * (1 + k * .12));
      const x = u[parent] + Math.cos(a) * r, y = v[parent] + Math.sin(a) * r;
      if (x < .01 || y < .01 || x > .99 || y > .99) continue;
      const score = sky.stars(x, y) * (.25 + random()) / (1 + crowd[patch(x, y)] / full);
      if (score > best) { best = score; u[i] = x; v[i] = y; }
    }
    if (best < 0) { u[i] = Math.max(.02, Math.min(.98, u[parent])); v[i] = Math.max(.02, Math.min(.98, v[parent])); }
  }
  for (const root of first) {
    if (seen[root]) continue;
    seen[root] = 1;
    const group = [root], from = [-1], place = [0];
    for (const p of group) {
      let sibling = 0;
      for (const i of near[p]) if (!seen[i]) { seen[i] = 1; group.push(i); from.push(p); place.push(sibling++); }
    }
    group.forEach((i, k) => {
      if (k) beside(i, from[k], place[k], group.length); else alone(i);
      crowd[patch(u[i], v[i])]++;
    });
  }
  return { u, v };
}

/** Keeps a star out from under the buttons in the four corners, where it could
 * not be tapped, by folding its height back over their edge. */
export function clearOfControls(x: number, y: number, w: number, h: number): number {
  const top = x < 168 || x > w - 62 ? 62 : 0, bottom = x < 190 || x > w - 176 ? h - 62 : h;
  if (y < top) return Math.min(h / 2, top + (top - y) * .9);
  if (y > bottom) return Math.max(h / 2, bottom - (y - bottom) * .9);
  return y;
}

/** The haze behind the stars, painted once and small: it has no edges or points
 * in it, so nothing there can pass for a memory. One picture is stretched to any
 * stage, so turning a phone or hiding its address bar paints nothing again. It
 * reaches past the stage by HAZE_MARGIN and fades out, so a drag never shows
 * where it stops. */
export const HAZE_MARGIN = .2;
export const HAZE_DEPTH = .03;
export function paintHaze(sky: Heavens): string {
  const cols = 240, rows = 176;
  const c = document.createElement("canvas");
  c.width = cols; c.height = rows;
  const g = c.getContext("2d"), image = g?.createImageData?.(cols, rows);
  if (!g || !image) return "";
  const grain = dice(7), span = 1 + 2 * HAZE_MARGIN;
  const fade = (n: number) => smooth(Math.min(n, 1 - n) / .17);
  const thick = new Float32Array(cols * rows);
  for (let j = 0, i = 0; j < rows; j++) for (let k = 0; k < cols; k++, i++)
    thick[i] = sky.haze((k + .5) / cols * span - HAZE_MARGIN, (j + .5) / rows * span - HAZE_MARGIN);
  for (let j = 0, i = 0; j < rows; j++) for (let k = 0; k < cols; k++, i++) {
    const m = thick[i], at = i * 4;
    const warm = thick[Math.max(0, j - 14) * cols + Math.min(cols - 1, k + 27)];
    // Indigo at the edges, paler blue where it is thick, a little mauve. Never
    // gold: gold means a memory woke.
    image.data[at] = 70 + 104 * m + 26 * warm;
    image.data[at + 1] = 92 + 104 * m - 10 * warm;
    image.data[at + 2] = 178 + 66 * m;
    // A touch of grain hides the steps between such faint shades.
    image.data[at + 3] = Math.max(0, 255 * .4 * m * fade((k + .5) / cols) * fade((j + .5) / rows) + (m > .01 ? grain() * 1.6 - .8 : 0));
  }
  g.putImageData(image, 0, 0);
  return c.toDataURL();
}

// Pixel offsets are independent of camera zoom. Snap to the target so the
// animation stops entirely, including when returning to the resting view.
export function approach(current: number, target: number, elapsed: number): number {
  const next = target + (current - target) * Math.exp(-elapsed / 90);
  return Math.abs(next - target) < .05 ? target : next;
}

// One small reusable sprite per tint and kind: a round core that melts into a
// round halo, like a star through still air. No rays. Avoid per-memory
// gradients, blur filters and shadows during motion.
type Kind = "far" | "near" | "awake";
const STOPS: Record<Kind, [number, string | number][]> = {
  // [distance from the middle, a colour or how much of the tint]
  far: [[0, "#fbfdff"], [.2, "#e9f2ff"], [.34, .82], [.52, .3], [.75, .07], [1, 0]],
  near: [[0, "#ffffff"], [.05, "#ffffff"], [.095, .95], [.14, .5], [.21, .24], [.35, .1], [.58, .032], [1, 0]],
  awake: [[0, "#fffde2"], [.08, "#fff3b3"], [.14, 1], [.2, .78], [.28, .56], [.48, .25], [.72, .08], [1, 0]],
};
export function starSprite(rgb: string, kind: Kind) {
  const sprite = document.createElement("canvas"), half = kind === "far" ? 24 : 64;
  sprite.width = sprite.height = half * 2;
  const ctx = sprite.getContext("2d");
  if (!ctx) return sprite;
  const light = ctx.createRadialGradient(half, half, 0, half, half, half);
  for (const [at, c] of STOPS[kind]) light.addColorStop(at, typeof c === "string" ? c : `rgba(${rgb}, ${c})`);
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, half * 2, half * 2);
  return sprite;
}

/** A near star breathes with the flight (-1 to 1, out and in): it stops when the flight stops, and a
 * whole number of breaths per loop means it never skips. */
export function breath(phase: number, id: string): number {
  const beats = 5 + skyHash(id, 3) % 7, start = unit(id, 4) * Math.PI * 2;
  return Math.sin(phase / LOOP_MS * Math.PI * 2 * beats + start);
}

/** A wake, start to rest: the stars light within BLOOM_MS, the best match first and
 * the last one LAG_MS behind it, and the glow of each swells and sinks in three
 * soft beats, each weaker than the last. FLARE_MS is when the last one rests. */
export const BLOOM_MS = 1300;
const LAG_MS = 520, BEAT_MS = 1150, BEATS = 3;
export const FLARE_MS = LAG_MS + BEATS * BEAT_MS;
/** How far one star's glow has swollen (0 to 1), `ms` after the wake began. It
 * starts and ends at exactly 0, so the flare settles into the plain woken glow. */
export function flare(ms: number, place: number, count: number): number {
  const t = ms - (count > 1 ? LAG_MS * place / (count - 1) : 0);
  if (t <= 0 || t >= BEATS * BEAT_MS) return 0;
  return 1.4 * Math.exp(-t / 1600) * (.5 - .5 * Math.cos(t / BEAT_MS * Math.PI * 2));
}

/** How far awake one star is (0 to 1) while a wake plays from 0 to 1: the best
 * match first, the others close behind, all of them done at 1. */
export function waking(progress: number, place: number, count: number): number {
  const wait = count > 1 ? .4 * place / (count - 1) : 0;
  return smooth((progress - wait) / .6);
}

// The phase is elapsed *visible* flight time. Manual zoom and pan stay separate
// so pausing, navigating and coming back never require a new layout or query.
export const IDLE_MS = 30_000;
export const LOOP_MS = 48_000;
// (x, y) moves every plane alike; (tx, ty) is how far drags have travelled,
// which each plane follows by its own dragGain.
export const newCamera = () => ({ s: 1, x: 0, y: 0, tx: 0, ty: 0, w: 0, h: 0, phase: 0, resume: 0 });

/** Moves the camera by a drag, and stops before the last plane could leave the
 * picture. (x, y) moves every plane alike; (tx, ty) is the part that near planes
 * run ahead of, so it grows only with Motion on. It has the same limit of its
 * own: drags with Motion on, undone with Motion off, can't pull the planes apart. */
export function pan(z: ReturnType<typeof newCamera>, dx: number, dy: number, parallax: boolean) {
  const stop = (at: number, by: number, size: number) => { const end = size * (z.s * .5 + .2); return Math.max(-end, Math.min(end, at + by)); };
  const x = stop(z.x, dx, z.w), y = stop(z.y, dy, z.h);
  dx = x - z.x; dy = y - z.y;
  z.x = x; z.y = y;
  if (parallax) { z.tx = stop(z.tx, dx, z.w); z.ty = stop(z.ty, dy, z.h); }
}
export type Camera = ReturnType<typeof newCamera>;

export function smooth(n: number) {
  const t = Math.max(0, Math.min(1, n));
  return t * t * (3 - 2 * t);
}

export function advance(camera: Camera, now: number, delta: number) {
  // Ease up to cruising speed after idle. Cap the step even on a stalled tab.
  const speed = camera.resume ? smooth((now - camera.resume) / 1300) : 1;
  camera.phase = (camera.phase + speed * Math.min(60, Math.max(0, delta))) % LOOP_MS;
}

// Pinhole projection of parallel planes. A closed camera path gives forward
// travel and a slow return without recycling stars or losing their identities.
export function project(phase: number, depth: number, width: number, height: number) {
  const a = phase / LOOP_MS * Math.PI * 2;
  const scale = 1 / (1 - .15 * depth * Math.sin(a));
  const range = Math.min(1, width / 560, height / 440) * scale * depth;
  return { scale, x: 46 * range * Math.sin(2 * a), y: 24 * range * Math.sin(3 * a) };
}

// Move the whole background toward the matches, retaining their relative
// positions. The explicit Focus control can still isolate them completely.
export function frameSky(x: Float64Array, y: Float64Array, matches: Set<number>, w: number, h: number) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const i of matches) {
    left = Math.min(left, x[i]); right = Math.max(right, x[i]);
    top = Math.min(top, y[i]); bottom = Math.max(bottom, y[i]);
  }
  const scale = Math.max(.6, Math.min(1.6, (w - 88) / Math.max(1, right - left), (h - 150) / Math.max(1, bottom - top)));
  return { scale, x: (w - left - right) * scale / 2, y: (h - top - bottom) * scale / 2 };
}

/** Half a woken star's target, in px (styles.css .mgraph-dot.woken). */
const WOKEN_REACH = 15;
/** The star a press at (x, y) means, of those on screen: a woken one it lands on,
 * even under another star's target (an open card lifts its star's whole plane
 * above them), else the closest, with a little more reach for near planes. */
export function starNear(x: number, y: number, px: ArrayLike<number>, py: ArrayLike<number>, there: number[], woken: { has(i: number): boolean }, layers: ArrayLike<number>): number | undefined {
  let best: number | undefined, least = Infinity, gold = false;
  for (const i of there) {
    const d = Math.hypot(px[i] - x, py[i] - y), hit = d <= WOKEN_REACH && woken.has(i);
    if (gold && !hit) continue;
    const far = hit ? d : d - layers[i];
    if (hit !== gold || far < least) { least = far; best = i; gold = hit; }
  }
  return best;
}
