// Screen-space only. The same memory keeps its depth across page sizes,
// wake results and changes to the order of the graph.
export const DEPTH = [.12, .36, .67, 1] as const;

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
  light.addColorStop(.09, gold ? "#fff3b3" : `rgb(${rgb})`);
  light.addColorStop(.17, `rgba(${rgb}, .96)`);
  light.addColorStop(.23, `rgba(${rgb}, ${gold ? .63 : .34})`);
  light.addColorStop(.48, `rgba(${rgb}, ${gold ? .25 : .095})`);
  light.addColorStop(1, `rgba(${rgb}, 0)`);
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, 96, 96);
  return sprite;
}
