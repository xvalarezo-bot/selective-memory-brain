// Screen-space only. The same memory keeps its depth across page sizes,
// wake results and changes to the order of the graph.
export const DEPTH = [.12, .36, .67, 1] as const;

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

/** All the depth pictures together stay under this many pixels (about 24 MiB). */
export const SKY_BUFFER_PIXELS = 6_000_000;

/** Pixel density for the depth pictures: the screen's own where the budget
 * allows, shared only among the depths that hold a star. */
export function bufferScale(screen: number, w: number, h: number, layers: number): number {
  return Math.min(screen, Math.sqrt(SKY_BUFFER_PIXELS / (Math.max(1, layers) * Math.max(1, w * h))));
}

export function skyLayer(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) % DEPTH.length;
}

// Pixel offsets are independent of camera zoom. Snap to the target so the
// animation stops entirely, including when returning to the resting view.
export function approach(current: number, target: number, elapsed: number): number {
  const next = target + (current - target) * Math.exp(-elapsed / 90);
  return Math.abs(next - target) < .05 ? target : next;
}

// One small reusable sprite per tint. The bright core occupies 1/5 of the
// radius. Avoid per-memory gradients, blur filters and shadows during motion.
export function starSprite(rgb: string, gold = false) {
  const sprite = document.createElement("canvas");
  sprite.width = sprite.height = 96;
  const ctx = sprite.getContext("2d");
  if (!ctx) return sprite;
  const light = ctx.createRadialGradient(48, 48, 0, 48, 48, 48);
  light.addColorStop(0, gold ? "#fffde2" : "#f5fbff");
  light.addColorStop(.06, gold ? "#fff3b3" : "#e2efff");
  light.addColorStop(.11, `rgb(${rgb})`);
  light.addColorStop(.16, `rgba(${rgb}, .71)`);
  light.addColorStop(.23, `rgba(${rgb}, ${gold ? .63 : .34})`);
  light.addColorStop(.48, `rgba(${rgb}, ${gold ? .25 : .095})`);
  light.addColorStop(1, `rgba(${rgb}, 0)`);
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, 96, 96);
  // A small diffraction cross, cached with the glow rather than drawn per frame.
  const ray = ctx.createLinearGradient(0, 0, 96, 0);
  ray.addColorStop(0, `rgba(${rgb}, 0)`);
  ray.addColorStop(.5, "rgba(255,255,255,.6)");
  ray.addColorStop(1, `rgba(${rgb}, 0)`);
  ctx.fillStyle = ray;
  ctx.fillRect(0, 47, 96, 2);
  ctx.translate(96, 0); ctx.rotate(Math.PI / 2);
  ctx.fillRect(0, 47, 96, 2);
  return sprite;
}

// The phase is elapsed *visible* flight time. Manual zoom and pan stay separate
// so pausing, navigating and coming back never require a new layout or query.
export const IDLE_MS = 30_000;
export const LOOP_MS = 48_000;
export const newCamera = () => ({ s: 1, x: 0, y: 0, w: 0, h: 0, phase: 0, resume: 0 });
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
  const scale = 1 / (1 - .115 * depth * Math.sin(a));
  const range = Math.min(1, width / 640, height / 440) * scale * depth;
  return { scale, x: 21 * range * Math.sin(2 * a), y: 13 * range * Math.sin(3 * a) };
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

// Fill a wide or tall sky without the hard oval boundary of a force diagram.
// Preserve each axis's ordering (and therefore local neighbourhoods). Compute
// ranks only on layout changes, never on camera movement or a recall.
export function skyRanks(values: Float64Array) {
  const sorted = Array.from(values.keys()).sort((a, b) => values[a] - values[b]);
  const ranks = new Float64Array(values.length);
  sorted.forEach((i, k) => { ranks[i] = (k + .5) / sorted.length; });
  return ranks;
}
