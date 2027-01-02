import { HAZE_MARGIN, paintHaze, PLANE, starSprite, type Heavens } from "./memorySky.js";

// The picture behind "Share my sky". What goes in is only what a star looks
// like: a place, a size, a brightness and a colour. No id, name, cue, link or
// memory text ever reaches this file, so none can end up in a picture.

export interface CardStar { x: number; y: number; layer: number; core: number; alpha: number; rgb: string }

/** The card in its own units, drawn `scale` times as large: 1080 x 1350, which
 * feeds and chats show whole. The sky stops `foot` short of the lower edge, so
 * no star is hidden behind the words. */
export const CARD = { w: 432, h: 540, scale: 2.5, foot: 104 } as const;
export const SITE = "selectivememorybrain.com";

const surface = () => {
  const c = document.createElement("canvas");
  c.width = CARD.w * CARD.scale; c.height = CARD.h * CARD.scale;
  const g = c.getContext("2d");
  if (!g) throw new Error("no canvas");
  g.scale(CARD.scale, CARD.scale);
  return g;
};

/** Where a star stands on the card, from its place in the sky (0 to 1 each way). */
export const onCard = (u: number, v: number) => ({ x: 16 + u * (CARD.w - 32), y: 18 + v * (CARD.h - CARD.foot - 30) });

/** The sky alone: night, haze and stars, no words. */
async function paintSky(stars: CardStar[], heaven: Heavens): Promise<HTMLCanvasElement> {
  const g = surface(), { w, h } = CARD;
  const night = g.createRadialGradient(w / 2, h * .42, 0, w / 2, h * .42, h * .72);
  night.addColorStop(0, "#0d1938"); night.addColorStop(.48, "#070d20"); night.addColorStop(.84, "#03060f"); night.addColorStop(1, "#02040b");
  g.fillStyle = night; g.fillRect(0, 0, w, h);
  const cloud = paintHaze(heaven);
  if (cloud) {
    const picture = new Image();
    picture.src = cloud;
    await picture.decode();
    // As in the app: the haze gathers as the memories do.
    g.globalAlpha = .4 + .6 * Math.min(1, stars.length / 700);
    const tall = h - CARD.foot, m = HAZE_MARGIN;
    g.drawImage(picture, -w * m, -tall * m, w * (1 + 2 * m), tall * (1 + 2 * m));
  }
  const sprites = new Map<string, HTMLCanvasElement>();
  for (const s of stars.slice().sort((a, b) => a.layer - b.layer)) {
    const kind = PLANE[s.layer].halo > 5 ? "near" : "far", key = kind + s.rgb, R = s.core * PLANE[s.layer].halo;
    if (!sprites.has(key)) sprites.set(key, starSprite(s.rgb, kind));
    g.globalAlpha = s.alpha;
    g.drawImage(sprites.get(key)!, s.x - R, s.y - R, R * 2, R * 2);
  }
  return g.canvas;
}

/** The whole card: the sky, then the only two lines of words on it. */
export async function skyCard(stars: CardStar[], heaven: Heavens, count: string): Promise<HTMLCanvasElement> {
  const sky = await paintSky(stars, heaven);
  const family = '"Atkinson Hyperlegible Next", system-ui, sans-serif';
  // The app's own font, already on this server. Without it the card still reads.
  await document.fonts?.load?.(`750 30px ${family}`).catch(() => {});
  const g = surface(), { w, h, foot } = CARD;
  g.drawImage(sky, 0, 0, w, h);
  const dusk = g.createLinearGradient(0, h - foot - 40, 0, h);
  dusk.addColorStop(0, "rgba(2, 4, 11, 0)"); dusk.addColorStop(.5, "rgba(2, 4, 11, .62)"); dusk.addColorStop(1, "rgba(2, 4, 11, .9)");
  g.fillStyle = dusk; g.fillRect(0, h - foot - 40, w, foot + 40);
  g.textAlign = "center"; g.textBaseline = "alphabetic";
  let size = 31;
  const set = () => { g.font = `750 ${size}px ${family}`; };
  for (set(); size > 18 && g.measureText(count).width > w - 56; set()) size--;
  g.fillStyle = "#f3f6fc"; g.fillText(count, w / 2, h - 54);
  g.font = `550 16px ${family}`;
  g.fillStyle = "#b4c1d6"; g.fillText(SITE, w / 2, h - 27);
  return g.canvas;
}
