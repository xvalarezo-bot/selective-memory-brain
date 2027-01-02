import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useApi, type Hit, type Memory, type MemoryLink } from "./api";
import { cueLinks, degrees, fit, layoutEdges, realLinks, settle, startLayout, frameMatches, pinBox, strengthAlpha, woken } from "./graphLayout";
import { GRAPH_SIZES, linkBatches, type GraphSize } from "./memoryPages";
import { driveSky, SkyCameras, useSkyLines, useSkyMotion } from "./skyCamera";
import { approach, BLOOM_MS, breath, bufferScale, cacheSleepers, clearOfControls, DEPTH, dragGain, flare, FLARE_MS, HAZE_DEPTH, HAZE_MARGIN, heavens, linesCapped, LIVE_STARS, paintHaze, PLANE,
  restLines, scatter, skyHash, skyLayers, starLook, starSprite, project, frameSky, smooth, newCamera, pan, starNear, waking } from "./memorySky";
import { SkyShare } from "./SkyShare";
import { CARD, onCard, type CardStar } from "./skyCard";
import type { Strings } from "./i18n";

// Canvas and accessible targets share the same camera and depth planes.
// The same projection drives the stars, links, preview and accessible buttons.
// Sleeping memories keep a quiet colour by type; waking is the only gold on the stage (styles.css --glow).
const COLOR: Record<Memory["type"], string> = { semantic: "147, 197, 253", episodic: "134, 214, 176", procedural: "196, 181, 253" };
const LIT = "255, 196, 92";
const LINK = "226, 232, 240";
const CUE = "170, 202, 255";
const CONTRA = "248, 113, 113";
const PICK = "#bbaaff";   // the selection colour, bright enough on the night sky
const PAD = 28;
const GAP = 16;     // space between a dot and its preview card
const userCues = (m: Memory) => m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text);
const short = (s: string, n = 34) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// How much a memory is used, 0 to 1: a small nudge to its star's size.
const weight = (m: Memory) => Math.min(1, .6 * m.salience + Math.min(.4, Math.log2(1 + m.fire_count) * .1));
const SMALL = 24;    // fewer memories than this settle as a small web, with room around each
const GLIDE = 260;   // ms: how quickly the sky comes to rest after a flick
const ZOOM_MIN = 0.5, ZOOM_MAX = 8, ZOOM_STEP = 1.4;
const FITTED = { s: 1, x: 0, y: 0, tx: 0, ty: 0 };
interface Props {
  scene: "active" | "archived" | "recall"; held: boolean;
  memories: Memory[]; total: number; t: Strings; onOpen: (id: string) => void;
  hits: Hit[] | null; highlight: string | null; onPick: (id: string) => void;
  size: GraphSize; onSize: (size: GraphSize) => void; loading: boolean;
  /** A memory to find: it is added if the loaded set lacks it, and opens with its card. */
  spot?: string | null;
}

export const MemoriesGraph = memo(function MemoriesGraph({ scene, held, memories: background, total, t, onOpen, hits, highlight, onPick, size, onSize, loading, spot = null }: Props) {
  const api = useApi();
  // A match (or the memory to find) can predate the newest page. Load its
  // actual details, never infer a cue from the query. Keep the result list
  // available if a read fails.
  const outside = useMemo(() => {
    const known = new Set(background.map(m => m.id));
    return hits?.filter(h => !known.has(h.id)) ?? [];
  }, [hits, background]);
  const missing = useMemo(() => {
    const ids = outside.map(h => h.id);
    if (spot && !ids.includes(spot) && !background.some(m => m.id === spot)) ids.push(spot);
    return ids;
  }, [outside, spot, background]);
  const [extra, setExtra] = useState<{ source: string[]; nodes: Memory[] } | null>(null);
  useEffect(() => {
    if (!missing.length) return;
    let live = true;
    const kept = scene === "archived" ? "archived" : "active";
    Promise.all(missing.map(id => api<Memory>(`/memories/${id}`).catch(() => null))).then(rows => {
      if (live) setExtra({ source: missing, nodes: rows.filter((m): m is Memory => m?.status === kept) });
    });
    return () => { live = false; };
  }, [missing, scene]);
  const memories = useMemo(() => extra?.source === missing ? background.concat(extra.nodes) : background, [background, missing, extra]);
  const ids = useMemo(() => memories.map(m => m.id), [memories]);
  const layers = useMemo(() => skyLayers(ids), [ids]);
  const links = useMemo(() => cueLinks(memories.map(m => ({ id: m.id, cues: userCues(m) }))), [memories]);
  const degree = useMemo(() => degrees(memories.length, links), [memories, links]);
  // Batch sequentially. A superseded view should stop asking for more rows.
  const [rows, setRows] = useState<MemoryLink[]>([]);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [linksTry, setLinksTry] = useState(0);
  useEffect(() => {
    let live = true;
    setLinksError(null);
    async function loadLinks() {
      const all: MemoryLink[] = [];
      for (const batch of linkBatches(ids)) {
        const r = await api<{ links: MemoryLink[] }>("/links/among", { body: { ids: batch } });
        if (!live) return;
        all.push(...r.links);
      }
      if (live) setRows(all);
    }
    loadLinks().catch(e => { if (live) { setRows([]); setLinksError(e.message); } });
    return () => { live = false; };
  }, [ids, linksTry]);
  const real = useMemo(() => realLinks(ids, rows), [ids, rows]);
  const edges = useMemo(() => layoutEdges(links, real), [links, real]);
  const cameras = useContext(SkyCameras);
  const seed = cameras?.seed ?? 0;
  const heaven = useMemo(() => heavens(seed), [seed]);
  const { web, field } = useMemo(() => {
    const own = edges.filter(l => l.a < background.length && l.b < background.length);
    return background.length < SMALL
      ? { web: settle(startLayout(background.length), own), field: null }
      : { web: null, field: scatter(background.map(m => m.id), own, heaven, seed) };
  }, [background, edges, heaven, seed]);
  const [onlyHits, setOnlyHits] = useState(false);
  const pins = useRef(new Map<string, HTMLButtonElement>());
  const lit = useMemo(() => woken(ids, links, hits ?? []), [ids, links, hits]);
  const [focus, setFocus] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);     // a tap on a phone keeps the preview open
  const [active, setActive] = useState(0);         // the one dot reachable with Tab
  const isolated = onlyHits && lit.nodes.size > 0;
  const shown = (i: number) => !isolated || lit.nodes.has(i);
  const inView = (l: { a: number; b: number }) => shown(l.a) && shown(l.b);
  const cueCount = isolated ? links.filter(inView).length : links.length;
  const linkCount = isolated ? real.filter(inView).length : real.length;
  const [expanded, setExpanded] = useState(false);

  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const dots = useRef<(HTMLButtonElement | null)[]>([]);
  const planes = useRef<(HTMLDivElement | null)[]>([]);
  const aim = useRef<(x: number, y: number) => void>(() => {});
  const pointer = useRef("mouse");
  const kick = useRef<(move?: boolean) => void>(() => {});
  // What the drawing needs from React, read on each frame.
  const view = useRef({ lit, lines: false, focus: null as number | null, pinned: false, pick: -1, near: new Set<number>(), pos: { px: new Float64Array(0), py: new Float64Array(0) } as { px: Float64Array; py: Float64Array } });
  // Zoom and pan: s is the scale about the picture's middle, then (x, y) moves it.
  // The flight (phase) carries on from the last visit; zoom and pan never do:
  // every Sky opens fitted, so a zoom from another screen can't hide the stars.
  const zoom = useRef<ReturnType<typeof newCamera>>(null!);
  if (!zoom.current) zoom.current = Object.assign(cameras?.[scene] ?? newCamera(), FITTED);
  const motion = useSkyMotion();
  const lines = useSkyLines();
  useEffect(() => { view.current.lines = lines.shown; kick.current(); }, [lines.shown]);
  const arrival = useRef(0);
  const framing = useRef(false);
  const exploring = useRef(false);
  const hold = useRef(() => {});
  const parallax = useRef({ x: 0, y: 0 });
  const previous = useRef(FITTED);
  const glide = useRef({ x: 0, y: 0, at: 0 });     // px per ms, after a flick
  const played = useRef(FLARE_MS);                 // ms of the last wake that have played
  const haze = useRef<HTMLDivElement>(null);
  function isolate(value: boolean) {
    hide();
    if (value) {
      const { s, x, y, tx, ty } = zoom.current;
      previous.current = { s, x, y, tx, ty };
      resetZoom();
    } else {
      Object.assign(zoom.current, previous.current);
      glide.current.x = glide.current.y = 0;
      zoomAt(1);
    }
    setOnlyHits(value);
  }
  useEffect(() => {
    const picture = paintHaze(heaven);      // empty where there is no canvas to paint on
    if (haze.current) haze.current.style.backgroundImage = picture && `url(${picture})`;
  }, [heaven]);
  const expandButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);

  /** Zooms by `factor` keeping the point (cx, cy) of the picture still. */
  function zoomAt(factor: number, cx?: number, cy?: number) {
    const z = zoom.current;
    const s = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z.s * factor));
    const ox = (cx ?? z.w / 2) - z.w / 2, oy = (cy ?? z.h / 2) - z.h / 2;
    z.x = ox - (ox - z.x) * (s / z.s); z.y = oy - (oy - z.y) * (s / z.s);
    z.tx *= s / z.s; z.ty *= s / z.s; z.s = s;
    kick.current(true);
  }
  /** Moves the sky by a drag. With Motion on, near stars run ahead of the finger
   * and far ones lag; with it off (or reduced motion) the whole sky moves as one
   * sheet. */
  function panBy(dx: number, dy: number) {
    pan(zoom.current, dx, dy, motion.enabled);
    kick.current();
  }
  function resetZoom() {
    Object.assign(zoom.current, FITTED);
    glide.current.x = glide.current.y = 0;
    kick.current(true);
  }
  /** Fit: the whole sky, as it first opens. Not the view before Focus, and not the framing of a wake. */
  function fitAll() {
    hide();
    framing.current = false;
    arrival.current = 0;
    aim.current(0, 0);
    if (onlyHits) setOnlyHits(false);
    resetZoom();
  }

  useEffect(() => {
    const near = new Set<number>();
    const selected = focus ?? (highlight ? ids.indexOf(highlight) : -1);
    for (const l of edges) { if (l.a === selected) near.add(l.b); if (l.b === selected) near.add(l.a); }
    view.current.focus = focus;
    view.current.pinned = pinned;
    view.current.near = near;
    kick.current();
  }, [focus, pinned, edges, highlight, ids]);
  useEffect(() => {
    view.current.pick = highlight ? ids.indexOf(highlight) : -1;
    const { pick, pos } = view.current;
    const { w, h } = zoom.current;
    if (pick >= 0 && (pos.px[pick] < 0 || pos.px[pick] > w || pos.py[pick] < 0 || pos.py[pick] > h)) resetZoom();
    const changed = view.current.lit !== lit;
    view.current.lit = lit;
    kick.current(changed);
  }, [highlight, lit, ids]);

  useEffect(() => {
    if (onlyHits) isolate(false);
    else if (hits?.length) resetZoom();
    exploring.current = false;
    framing.current = !!hits?.length;
    arrival.current = 0;
    played.current = 0;
    if (hits) hold.current();
  }, [hits]);

  useEffect(() => {
    const el = canvas.current, box = wrap.current;
    if (!el || !box) return;
    const ctx = (() => { try { return el.getContext("2d"); } catch { return null; } })();
    const n = memories.length;
    // Additional results occupy their own positions. Their presence must
    // never change the scale or placement of the background.
    const base = background.length;
    let w = 0, h = 0, dirty = true;
    const animate = motion.enabled && !held && !!ctx;
    const camera = zoom.current;
    const offset = parallax.current;
    let targetX = offset.x, targetY = offset.y;
    aim.current = (u, v) => {
      if (!animate || view.current.focus !== null || isolated) return;
      const limit = Math.min(26, w * .04);
      targetX = Math.max(-1, Math.min(1, u)) * limit;
      targetY = Math.max(-1, Math.min(1, v)) * limit;
      if (targetX !== offset.x || targetY !== offset.y) kick.current();
    };
    const stars = ctx && {
      far: { semantic: starSprite(COLOR.semantic, "far"), episodic: starSprite(COLOR.episodic, "far"), procedural: starSprite(COLOR.procedural, "far") },
      near: { semantic: starSprite(COLOR.semantic, "near"), episodic: starSprite(COLOR.episodic, "near"), procedural: starSprite(COLOR.procedural, "near") },
      awake: starSprite(LIT, "awake"),
    };
    const sky = memories.map((m, i) => starLook(m.id, layers[i], weight(m), strengthAlpha(m.strength)));
    const sprite = (i: number) => stars![PLANE[layers[i]].halo > 5 ? "near" : "far"][memories[i].type];
    // A few of the nearest stars draw on their own each frame, so they can breathe.
    const nearest = DEPTH.length - 1;
    const live = new Set(ids.map((_, i) => i).filter(i => layers[i] === nearest).sort((a, b) => skyHash(ids[a]) - skyHash(ids[b])).slice(0, LIVE_STARS));
    const px = new Float64Array(n), py = new Float64Array(n);
    const homeX = new Float64Array(n), homeY = new Float64Array(n);
    view.current.pos = { px, py };
    // Sleeping stars are rasterized once per depth at fit or smaller, so a
    // frame moves a few pictures instead of redrawing every star. Zoomed-in
    // views cull offscreen stars instead, so the buffers never grow with the zoom.
    let skies: (HTMLCanvasElement | null)[] = [];
    let scale = 1;
    const transforms = DEPTH.map(() => ({ x: 0, y: 0, scale: 1 }));
    const sleepingRadius = (i: number) => sky[i].core * scale;
    const size = () => {
      const r = box.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, n >= 2000 ? 1.5 : 2);
      w = Math.max(1, r.width); h = Math.max(1, r.height); dirty = true;
      zoom.current.w = w; zoom.current.h = h;
      if (ctx) { el.width = Math.round(w * d); el.height = Math.round(h * d); ctx.setTransform(d, 0, 0, d, 0, 0); }
    };

    // Move the invisible buttons (and an open preview) onto their dots.
    const place = () => {
      const z = zoom.current;
      if (dirty) {
        if (field) {
          for (let i = 0; i < base; i++) {
            px[i] = 8 + field.u[i] * (w - 16);
            py[i] = clearOfControls(px[i], 8 + field.v[i] * (h - 16), w, h) - 43;
          }
        } else if (web) {
          const fitted = fit(web, w, h - 86, PAD);
          px.set(fitted.px); py.set(fitted.py);
        }
        for (let i = base; i < n; i++) {
          const a = (i - base) * 2.399963;
          px[i] = w * (.5 + .29 * Math.cos(a));
          py[i] = (h - 86) * (.5 + .3 * Math.sin(a));
        }
        if (isolated) frameMatches({ px, py }, view.current.lit.nodes, w, h - 86);
        for (let i = 0; i < n; i++) {
          homeX[i] = (px[i] - w / 2) * z.s + w / 2;
          homeY[i] = (py[i] - (h - 86) / 2) * z.s + h / 2;
          const b = dots.current[i];
          if (b) { b.style.left = `${homeX[i]}px`; b.style.top = `${homeY[i]}px`; }
        }
        // Stars grow a little where there is room: a young sky, a big screen, a close look.
        scale = .62 + .95 * Math.min(1.3, Math.sqrt(w * h / (Math.max(n, 1) * 2300)) * z.s);
        skies = [];
        if (stars && cacheSleepers(isolated, z.s)) {
          const used = DEPTH.map(() => false);
          for (let i = 0; i < n; i++) if (!view.current.lit.nodes.has(i) && !live.has(i)) used[layers[i]] = true;
          const d = bufferScale(el.width / w, w, h, used.filter(Boolean).length);
          const buffers = DEPTH.map((_, k) => {
            if (!used[k]) return null;
            const c = document.createElement("canvas");
            c.width = Math.ceil(w * d); c.height = Math.ceil(h * d);
            const g = c.getContext("2d");
            g?.scale(c.width / w, c.height / h);
            return g;
          });
          if (buffers.every((g, k) => g !== null || !used[k])) {
            for (let i = 0; i < n; i++) {
              if (view.current.lit.nodes.has(i) || live.has(i)) continue;
              const g = buffers[layers[i]]!, R = sleepingRadius(i) * PLANE[layers[i]].halo;
              g.globalAlpha = sky[i].alpha;
              g.drawImage(sprite(i), homeX[i] - R, homeY[i] - R, R * 2, R * 2);
            }
            skies = buffers.map(g => g?.canvas ?? null);
          }
        }
        dirty = false;
      }
      // Project the planes once per frame, regardless of the number of stars.
      // The zoom pivot stays fixed because pan is applied last.
      const wake = view.current.lit.nodes;
      const blend = !isolated && wake.size && framing.current ? smooth(arrival.current) : 0;
      for (let k = 0; k < DEPTH.length; k++) {
        const layer = transforms[k], depth = DEPTH[k];
        const drift = project(isolated ? 0 : camera.phase, depth, w, h);
        layer.scale = drift.scale;
        layer.x = (1 - drift.scale) * w / 2 + drift.x * z.s + offset.x * depth;
        layer.y = (1 - drift.scale) * h / 2 + drift.y * z.s + offset.y * depth;
      }
      if (blend) {
        for (const i of wake) {
          const layer = transforms[layers[i]];
          px[i] = (homeX[i] * layer.scale + layer.x - w / 2) / z.s + w / 2;
          py[i] = (homeY[i] * layer.scale + layer.y - h / 2) / z.s + h / 2;
        }
        const goal = frameSky(px, py, wake, w, h);
        const magnify = 1 + (goal.scale - 1) * blend;
        for (const layer of transforms) {
          layer.x = (layer.x - w / 2) * magnify + w / 2 + goal.x * blend * z.s;
          layer.y = (layer.y - h / 2) * magnify + h / 2 + goal.y * blend * z.s;
          layer.scale *= magnify;
        }
      }
      transforms.forEach((layer, k) => {
        const ahead = dragGain(DEPTH[k]) - 1;
        layer.x += z.x + z.tx * ahead; layer.y += z.y + z.ty * ahead;
      });
      box.dataset.zoom = z.s.toFixed(2);
      // Keep the touch selection between the top controls and the sheet.
      // Offset the shared projection without changing the saved pan/zoom.
      const f = view.current.focus, p = preview.current;
      const sheet = p?.classList.contains("pinned");
      if (sheet && p && f !== null && f < n) {
        const layer = transforms[layers[f]];
        const x = homeX[f] * layer.scale + layer.x, y = homeY[f] * layer.scale + layer.y;
        const dx = Math.max(20, Math.min(x, w - 20)) - x;
        const dy = Math.min(p.offsetTop - 24, Math.max(74, y)) - y;
        for (const plane of transforms) { plane.x += dx; plane.y += dy; }
      }
      planes.current.forEach((plane, k) => {
        const m = transforms[k % DEPTH.length];
        if (plane) plane.style.transform = `translate(${m.x}px, ${m.y}px) scale(${m.scale})`;
      });
      for (let i = 0; i < n; i++) {
        const m = transforms[layers[i]];
        px[i] = homeX[i] * m.scale + m.x;
        py[i] = homeY[i] * m.scale + m.y;
      }
      if (p && !sheet && f !== null && f < n) {
        // Keep the whole card inside the picture: above the dot if it fits, else below, else as close as it can.
        const half = p.offsetWidth / 2 + 8, ph = p.offsetHeight, y = py[f];
        const above = y - GAP - ph, below = y + GAP;
        const side = above >= 8 ? "above" : below + ph <= h - 8 ? "below" : above >= h - 8 - (below + ph) ? "above" : "below";
        const top = side === "above" ? Math.max(8, above) : Math.min(below, Math.max(8, h - 8 - ph));
        p.style.left = `${Math.max(half, Math.min(w - half, px[f]))}px`;
        p.style.top = `${top}px`;
        p.dataset.side = side;
      }
    };

    const paint = () => {
      const { lit: wake, focus: f, near, pick } = view.current;
      const selected = f ?? pick;
      const visibleNode = (i: number) => !isolated || wake.nodes.has(i);
      const dotRadius = (i: number) => wake.nodes.has(i) ? (i === pick ? 7 : 5) : sleepingRadius(i);
      const taken = [
        { x: 0, y: 0, width: w, height: 51 },
        { x: 0, y: h - 51, width: w, height: 51 },
        ...Array.from(wake.nodes, i => ({ x: px[i] - 9, y: py[i] - 9, width: 18, height: 18 })),
      ];
      if (f !== null && preview.current?.classList.contains("pinned")) {
        const sheet = preview.current;
        taken.push({ x: 0, y: sheet.offsetTop, width: w, height: sheet.offsetHeight });
        taken.push({ x: px[f] - 20, y: py[f] - 20, width: 40, height: 40 });
      }
      const leaders = [];
      for (const i of wake.nodes) {
        const pin = pins.current.get(ids[i]);
        if (!pin) continue;
        const width = w >= 560 || i === pick ? 136 : 44;
        const slot = pinBox(px[i], py[i], w, h, width, taken);
        pin.hidden = !slot;
        if (!slot) continue;
        taken.push(slot);
        pin.style.transform = `translate(${slot.x}px, ${slot.y}px)`;
        pin.style.width = `${slot.width}px`;
        pin.classList.toggle("compact", slot.width === 44);
        leaders.push({ i, x: slot.x + slot.width / 2, y: slot.y + slot.height / 2 });
      }
      if (!ctx || !stars) return;
      const quiet = wake.nodes.size > 0 || selected >= 0;    // something is lit: the rest goes dim
      const bloom = Math.min(1, played.current / BLOOM_MS);
      const dusk = 1 - .46 * (selected >= 0 ? 1 : smooth(bloom * 1.6));
      const order = new Map(Array.from(wake.nodes, (i, place) => [i, waking(bloom, place, wake.nodes.size)]));
      const swells = new Map(Array.from(wake.nodes, (i, place) => [i, flare(played.current, place, wake.nodes.size)]));
      ctx.clearRect(0, 0, w, h);

      // The haze is the farthest plane of all. Only light, never a point. It has a
      // layer of its own behind the canvas, so moving it repaints nothing.
      const cloud = haze.current;
      if (cloud) {
        const z = zoom.current, far = project(camera.phase, HAZE_DEPTH, w, h), ahead = dragGain(HAZE_DEPTH) - 1;
        // It gathers as the memories do: a young sky has only a breath of it.
        const gathered = .4 + .6 * Math.min(1, n / 700);
        cloud.style.opacity = isolated ? "0" : (gathered * (quiet ? .35 + .65 * dusk : 1) / Math.max(1, Math.sqrt(z.s))).toFixed(3);
        cloud.style.transform = `translate(${z.x + z.tx * ahead + far.x + offset.x * HAZE_DEPTH}px, ${z.y + z.ty * ahead + far.y + offset.y * HAZE_DEPTH}px) scale(${far.scale * z.s})`;
      }

      // With Lines on, every shared cue and link shows as a faint thread at
      // rest (one path, so a few thousand cost one stroke). With Lines off (the
      // default) or a very dense sky, only the threads around what is selected
      // or awake draw, below. No line ever carries a name or label.
      const web = restLines(view.current.lines, isolated, links.length + real.length);
      box.dataset.lines = web ? "all" : "picked";
      if (web) {
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = `rgba(${CUE}, ${quiet ? .16 : .3})`;
        ctx.beginPath();
        for (const l of links) { ctx.moveTo(px[l.a], py[l.a]); ctx.lineTo(px[l.b], py[l.b]); }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.strokeStyle = `rgba(${LINK}, ${quiet ? .2 : .36})`;
        ctx.beginPath();
        for (const l of real) { ctx.moveTo(px[l.a], py[l.a]); ctx.lineTo(px[l.b], py[l.b]); }
        ctx.stroke();
      }
      // Brighter around the selection and between memories that woke together.
      ctx.setLineDash([2, 3]);
      if (selected >= 0 || wake.nodes.size) links.forEach((l, k) => {
        if (l.a !== selected && l.b !== selected && !(wake.nodes.has(l.a) && wake.nodes.has(l.b))) return;
        if (!visibleNode(l.a) || !visibleNode(l.b)) return;
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = wake.links.has(k) ? `rgba(${LIT}, .72)` : `rgba(${CUE}, .72)`;
        ctx.beginPath(); ctx.moveTo(px[l.a], py[l.a]); ctx.lineTo(px[l.b], py[l.b]); ctx.stroke();
      });
      ctx.setLineDash([]);

      // Real links: solid, over the cue lines; contradicts in red and dashed;
      // an arrow at the far end when the link has a direction.
      if (selected >= 0 || wake.nodes.size) for (const l of real) {
        const hot = wake.nodes.has(l.a) && wake.nodes.has(l.b);
        if (!hot && l.a !== selected && l.b !== selected) continue;
        if (!visibleNode(l.a) || !visibleNode(l.b)) continue;
        const rgb = l.type === "contradicts" ? CONTRA : hot ? LIT : LINK;
        ctx.strokeStyle = `rgba(${rgb}, .9)`;
        ctx.fillStyle = ctx.strokeStyle;
        ctx.lineWidth = 1.7;
        ctx.setLineDash(l.type === "contradicts" ? [5, 4] : []);
        ctx.beginPath(); ctx.moveTo(px[l.a], py[l.a]); ctx.lineTo(px[l.b], py[l.b]); ctx.stroke();
        ctx.setLineDash([]);
        if (l.directed) {
          const dx = px[l.b] - px[l.a], dy = py[l.b] - py[l.a], d = Math.hypot(dx, dy);
          if (d > 18) {
            const ux = dx / d, uy = dy / d, back = dotRadius(l.b) + 3;
            const tx = px[l.b] - ux * back, ty = py[l.b] - uy * back;
            ctx.beginPath();
            ctx.moveTo(tx, ty);
            ctx.lineTo(tx - ux * 7 - uy * 3.5, ty - uy * 7 + ux * 3.5);
            ctx.lineTo(tx - ux * 7 + uy * 3.5, ty - uy * 7 - ux * 3.5);
            ctx.closePath(); ctx.fill();
          }
        }
      }

      ctx.strokeStyle = "rgba(255,208,118,.66)"; ctx.lineWidth = 1;
      for (const p of leaders) {
        ctx.beginPath(); ctx.moveTo(px[p.i], py[p.i]); ctx.lineTo(p.x, p.y); ctx.stroke();
      }
      // A waking star throws one ring of light, flares, and settles into a warm
      // glow. Many at once share the light, so the sky and the numbers stay clear.
      const share = 1 / Math.sqrt(Math.max(1, order.size / 3));
      for (const [i, up] of order) {
        const swell = swells.get(i)!, R = Math.min(78, 46 + w * .03) * up * (1 + .7 * swell);
        ctx.globalAlpha = .3 * up + .42 * share * swell;
        ctx.drawImage(stars.awake, px[i] - R, py[i] - R, 2 * R, 2 * R);
        if (up > 0 && up < 1) {
          ctx.globalAlpha = .7 * (1 - up) ** 1.5;
          ctx.strokeStyle = `rgb(${LIT})`; ctx.lineWidth = 1 + 2 * (1 - up);
          ctx.beginPath(); ctx.arc(px[i], py[i], 6 + 52 * up, 0, Math.PI * 2); ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
      function drawDot(i: number) {
        if (!ctx || !stars || px[i] < -40 || py[i] < -40 || px[i] > w + 40 || py[i] > h + 40) return;
        const awake = wake.nodes.has(i), up = order.get(i) ?? 0;
        const r = awake ? dotRadius(i) * up * (1 + .8 * Math.sin(Math.PI * up)) * (1 + .22 * (swells.get(i) ?? 0)) : dotRadius(i);
        const dim = quiet && !awake && i !== selected && !near.has(i);
        if (!awake || up < 1) {
          const swell = live.has(i) ? breath(camera.phase, ids[i]) : 0;
          ctx.globalAlpha = (i === selected ? 1 : sky[i].alpha * (dim ? dusk : 1) * (.94 + .06 * swell)) * (1 - up);
          const R = sleepingRadius(i) * PLANE[layers[i]].halo * transforms[layers[i]].scale * (1 + .13 * swell);
          ctx.drawImage(sprite(i), px[i] - R, py[i] - R, 2 * R, 2 * R);
        }
        if (awake) {
          ctx.globalAlpha = Math.min(1, up * 1.5);
          ctx.drawImage(stars.awake, px[i] - r * 5, py[i] - r * 5, r * 10, r * 10);
        }
        ctx.globalAlpha = 1;
        if (i === view.current.pick) { ctx.strokeStyle = awake ? "#ffdb95" : PICK; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(px[i], py[i], Math.max(3, r) + 5, 0, Math.PI * 2); ctx.stroke(); }
        if (i === f) { ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(px[i], py[i], Math.max(3, r) + 3.5, 0, Math.PI * 2); ctx.stroke(); }
      }

      if (skies.length) {
        ctx.globalAlpha = quiet ? dusk : 1;
        skies.forEach((sky, i) => {
          if (!sky) return;
          const m = transforms[i];
          ctx.drawImage(sky, m.x, m.y, w * m.scale, h * m.scale);
        });
        ctx.globalAlpha = 1;
        const foreground = new Set([...live, ...near]);
        foreground.add(selected); foreground.add(pick);
        for (const i of foreground) if (i >= 0 && i < n && !wake.nodes.has(i)) drawDot(i);
      } else if (!isolated) {
        for (let i = 0; i < n; i++) if (!wake.nodes.has(i)) drawDot(i);
      }
      for (const i of wake.nodes) drawDot(i);
    };

    const render = (dt: number, flying: boolean) => {
      const coast = glide.current;
      if (!animate) coast.x = coast.y = 0;
      else if (coast.x || coast.y) {
        panBy(coast.x * dt, coast.y * dt);
        const slow = Math.exp(-dt / GLIDE);
        coast.x *= slow; coast.y *= slow;
        if (Math.hypot(coast.x, coast.y) < .012) coast.x = coast.y = 0;
      }
      // A wake always plays to its end, and is over at once where nothing may move.
      played.current = !animate || !view.current.lit.nodes.size ? FLARE_MS : Math.min(FLARE_MS, played.current + dt);
      if (animate && view.current.focus === null) {
        offset.x = approach(offset.x, targetX, dt || 16);
        offset.y = approach(offset.y, targetY, dt || 16);
      } else { targetX = offset.x; targetY = offset.y; }
      if (framing.current && !isolated && view.current.lit.nodes.size) {
        if (!animate && !held) arrival.current = 1;
        else if (animate && !exploring.current) arrival.current = Math.min(1, arrival.current + dt / 1050);
      }
      place();
      paint();
      return offset.x !== targetX || offset.y !== targetY || coast.x !== 0 || coast.y !== 0 || played.current < FLARE_MS ||
        (animate && !flying && framing.current && !exploring.current && !isolated && view.current.lit.nodes.size > 0 && arrival.current < 1);
    };
    const driver = driveSky(box, camera, animate && !isolated, render, () => {
      // A hover preview gives way when the sky moves on; an opened card stays until it's closed.
      if (view.current.focus !== null && !view.current.pinned && pointer.current !== "keyboard") hide();
    });
    hold.current = driver.hold;
    kick.current = (move = false) => {
      dirty ||= move;
      if (ctx) driver.kick();
      else render(0, false);
    };
    size();
    kick.current();

    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => { size(); kick.current(); }) : null;
    resize?.observe(box);
    // The wheel zooms the full-screen graph; on the page it needs Ctrl (or ⌘),
    // so scrolling past the graph still scrolls the page.
    const wheel = (e: WheelEvent) => {
      if (!box.closest(".mgraph.expanded") && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      exploring.current = true;
      const r = box.getBoundingClientRect();
      zoomAtRef.current(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.006), e.clientX - r.left, e.clientY - r.top);
    };
    box.addEventListener("wheel", wheel, { passive: false });
    return () => {
      if (held) driver.hold(); // give the reader 30 seconds after closing
      driver.stop();
      hold.current = () => {};
      aim.current = () => {};
      kick.current = () => {};
      resize?.disconnect();
      box.removeEventListener("wheel", wheel);
    };
  }, [memories, links, web, field, heaven, seed, real, isolated, ids, background, layers, motion.enabled, held]);

  const zoomAtRef = useRef(zoomAt);
  zoomAtRef.current = zoomAt;

  // A new set of memories can leave the preview pointing past the end.
  const spotted = useRef<string | null>(null);   // the memory last found for Show it in Memory Sky
  // Its card, once the owner closed it. It stays closed: a new set of memories
  // (another Sky size, a reload) never opens it again.
  const spotClosed = useRef<string | null>(null);
  const lastBackground = useRef(background);
  useEffect(() => {
    setFocus(null); setPinned(false); setActive(0);
    // A memory being found whose card is still open opens again in the new set.
    if (spotClosed.current !== spotted.current) spotted.current = null;
    if (lastBackground.current !== background) resetZoom();
    lastBackground.current = background;
  }, [background]); // eslint-disable-line react-hooks/exhaustive-deps

  // Show it in Memory Sky: once the memory is in the sky, bring the sky into
  // view and open its card, the same card a tap opens.
  useEffect(() => {
    if (!spot) { spotted.current = null; spotClosed.current = null; return; }
    const i = ids.indexOf(spot);
    if (i < 0 || spotted.current === spot) return;
    spotted.current = spot;
    spotClosed.current = null;
    if (onlyHits) setOnlyHits(false);
    resetZoom();
    setFocus(i); setActive(i); setPinned(true);
    wrap.current?.scrollIntoView?.({ block: "nearest" });
  }, [spot, ids]); // eslint-disable-line react-hooks/exhaustive-deps

  // Full screen: Esc closes it (after closing an open preview), the page
  // behind stops scrolling, and focus moves in and back out.
  useEffect(() => {
    if (!expanded) return;
    const was = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButton.current?.focus();
    const esc = (e: globalThis.KeyboardEvent) => {
      // Tab and Shift+Tab stay inside the full-screen Sky: the page behind is hidden from sight, so focus never goes there.
      if (e.key === "Tab" && root.current) {
        const all = [...root.current.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
          .filter(el => !(el as HTMLButtonElement).disabled && el.tabIndex >= 0 && !el.closest("[hidden], [inert]"));
        if (!all.length) return;
        const first = all[0], last = all[all.length - 1], at = document.activeElement;
        const inside = at instanceof Node && root.current.contains(at);
        if (e.shiftKey && (at === first || !inside)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (at === last || !inside)) { e.preventDefault(); first.focus(); }
        return;
      }
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (preview.current) hide(); else setExpanded(false);
    };
    document.addEventListener("keydown", esc);
    return () => {
      document.body.style.overflow = was;
      document.removeEventListener("keydown", esc);
      expandButton.current?.focus();
    };
  }, [expanded]);

  // Dragging the picture moves it; two fingers pinch to zoom. A press that
  // does not move closes an open preview, as before.
  const drag = useRef<{ pointers: Map<number, { x: number; y: number }>; moved: boolean; pinch: number }>({ pointers: new Map(), moved: false, pinch: 0 });
  const flick = useRef({ x: 0, y: 0 });
  const local = (e: { clientX: number; clientY: number }) => {
    const r = wrap.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  function down(e: PointerEvent<HTMLDivElement>) {
    exploring.current = true;
    pointer.current = e.pointerType;
    if (e.target !== canvas.current && !(e.target as Element).closest(".mgraph-dot")) return;
    // In full screen a finger moves the picture any way. On the page an up or
    // down swipe still scrolls (touch-action), and a sideways one turns the sky.
    glide.current.x = glide.current.y = 0;
    const d = drag.current;
    d.pointers.set(e.pointerId, local(e));
    if (d.pointers.size === 1) d.moved = false;
    if (d.pointers.size === 2) { const [a, b] = [...d.pointers.values()]; d.pinch = Math.hypot(a.x - b.x, a.y - b.y); }
    try { (e.target as HTMLElement).setPointerCapture?.(e.pointerId); } catch { /* not every browser */ }
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current, was = d.pointers.get(e.pointerId);
    if (!was) {
      if (!d.pointers.size && (e.pointerType !== "touch" || e.isPrimary)) {
        const { x, y } = local(e), { w, h } = zoom.current;
        aim.current(2 * x / w - 1, 2 * y / h - 1);
      }
      return;
    }
    const now = local(e);
    d.pointers.set(e.pointerId, now);
    if (d.pointers.size === 2) {
      const [a, b] = [...d.pointers.values()], dist = Math.hypot(a.x - b.x, a.y - b.y);
      // On the page two fingers zoom the page itself, as everywhere else.
      if (d.pinch > 0 && dist > 0 && (expanded || e.pointerType !== "touch")) zoomAt(dist / d.pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
      d.pinch = dist; d.moved = true;
      return;
    }
    const dx = now.x - was.x, dy = now.y - was.y;
    // Not a drag yet. On the page an up or down swipe is the page's to scroll, so
    // the sky waits for a sideways one and never twitches as the page starts to move.
    const page = e.pointerType === "touch" && !expanded && Math.abs(dy) >= Math.abs(dx);
    if (!d.moved && (page || Math.hypot(dx, dy) < 4)) { d.pointers.set(e.pointerId, was); return; }
    d.moved = true;
    const g = glide.current, dt = Math.max(4, e.timeStamp - g.at);
    if (motion.enabled) {
      // The speed of the last moments, so letting go mid-flick lets the sky coast.
      const keep = dt > 80 ? 0 : .7, top = (v: number) => Math.max(-2.2, Math.min(2.2, v));
      flick.current = { x: top(flick.current.x * keep + dx / dt * (1 - keep)), y: top(flick.current.y * keep + dy / dt * (1 - keep)) };
    }
    g.at = e.timeStamp;
    panBy(dx, dy);
  }
  function up(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    const held = d.pointers.delete(e.pointerId);
    if (!d.pointers.size && e.pointerType === "touch") aim.current(0, 0);
    if (!held) return;
    if (!d.pointers.size && d.moved && motion.enabled && e.type === "pointerup" && e.timeStamp - glide.current.at < 60) {
      Object.assign(glide.current, flick.current);
      kick.current();
    }
    flick.current = { x: 0, y: 0 };
    // A cancelled press was the page scrolling, not a tap beside the card.
    if (d.pointers.size === 0 && !d.moved && e.type === "pointerup" && e.target === canvas.current) hide();
    if (d.pointers.size < 2) d.pinch = 0;
  }

  function show(i: number) { exploring.current = true; setFocus(i); setActive(i); }
  function hide() {
    // Closing the card of the memory found for Show it in Memory Sky keeps it closed.
    if (spotted.current) spotClosed.current = spotted.current;
    setFocus(null); setPinned(false);
  }
  function openStar(i: number) {
    hide();
    setExpanded(false);
    onOpen(ids[i]);
  }
  function press(i: number) {
    // On a phone the first tap previews; a second tap on the same memory opens it.
    if (pointer.current === "touch" && !(pinned && focus === i)) { show(i); setPinned(true); return; }
    openStar(i);
  }
  function key(e: KeyboardEvent, i: number) {
    pointer.current = "keyboard";
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (step) {
      e.preventDefault();
      let next = i;
      do { next = (next + step + ids.length) % ids.length; } while (!shown(next));
      setActive(next); dots.current[next]?.focus();
    }
    if (e.key === "Escape" && focus !== null) { e.preventDefault(); hide(); }
  }

  // A phone may be scrolled partway past the sky. Bring the sheet and
  // selection into view above the fixed tab bar, without moving on hover.
  useLayoutEffect(() => {
    if (pinned) wrap.current?.scrollIntoView?.({ block: "nearest" });
  }, [pinned, focus, expanded]);

  const m = focus !== null && shown(focus) ? memories[focus] : null;
  const hit = m && hits?.find(x => x.id === m.id);
  const focusLinks = focus === null ? [] : real.filter(l => l.a === focus || l.b === focus);
  const tabStop = shown(active) && active < ids.length ? active : isolated ? [...lit.nodes][0] : 0;

  // Delegate interactions to the wrapper. A hover or selection should
  // change two attributes, not reconcile 10,000 buttons and ref callbacks.
  const targets = useMemo(() => {
    // A second set of planes keeps all awakened targets above sleeping ones.
    const groups = Array.from({ length: DEPTH.length * 2 }, () => [] as number[]);
    memories.forEach((_, i) => {
      if (!isolated || lit.nodes.has(i)) groups[layers[i] + (lit.nodes.has(i) ? DEPTH.length : 0)].push(i);
    });
    return groups.map((indices, k) => (
      <div className="sky-plane" key={k} ref={el => { planes.current[k] = el; }}>
        {indices.map(i => (
          <button key={ids[i]} type="button" className={`mgraph-dot${lit.nodes.has(i) ? " woken" : ""}`}
            ref={b => { dots.current[i] = b; }} data-index={i} tabIndex={-1} aria-label={memories[i].summary} />
        ))}
      </div>
    ));
  }, [memories, ids, layers, isolated, lit]);
  const dotIndex = (e: { target: EventTarget }) => Number((e.target as HTMLElement).dataset.index);
  /** The star meant by a pointer. Where stars crowd, their round targets overlap
   * and the top one is not always the closest: take the star that is, and give
   * bright ones a little more reach. Woken and already picked stars come first. */
  function starAt(e: { target: EventTarget; clientX: number; clientY: number }) {
    const on = dotIndex(e);
    if ((pinned && on === focus) || lit.nodes.has(on)) return on;
    const { x, y } = local(e), { px, py } = view.current.pos;
    const there = ids.map((_, i) => i).filter(i => shown(i) && dots.current[i]);
    return starNear(x, y, px, py, there, lit.nodes, layers) ?? on;
  }
  useLayoutEffect(() => {
    const stop = dots.current[tabStop];
    const current = focus === null ? null : dots.current[focus];
    if (stop) stop.tabIndex = 0;
    current?.setAttribute("aria-describedby", "mgraph-preview");
    return () => {
      if (stop) stop.tabIndex = -1;
      current?.removeAttribute("aria-describedby");
    };
  }, [targets, tabStop, focus]);

  /** The loaded memories as bare stars for the card: always the whole sky at
   * rest, without what is picked, awake, zoomed or joined by lines. */
  function cardStars(): CardStar[] {
    const n = background.length, tall = CARD.h - CARD.foot;
    const fitted = web && fit(web, CARD.w, tall, 46);
    const room = .62 + .95 * Math.min(1.3, Math.sqrt(CARD.w * tall / (Math.max(n, 1) * 2300)));
    return background.map((m, i) => {
      const look = starLook(m.id, layers[i], weight(m), strengthAlpha(m.strength));
      const at = fitted ? { x: fitted.px[i], y: fitted.py[i] } : onCard(field!.u[i], field!.v[i]);
      return { ...at, layer: layers[i], core: look.core * room, alpha: look.alpha, rgb: COLOR[m.type] };
    });
  }

  return (
    <div ref={root} className={`mgraph${expanded ? " expanded" : ""}`} data-testid="memory-graph"
      {...(expanded ? { role: "dialog", "aria-modal": true, "aria-label": t.graph.expanded } : {})}>
      {extra?.source === missing && extra.nodes.length < missing.length &&
        <p className="error" role="alert">{t.graph.missing}</p>}
      {linksError && <div className="error row-with-action" role="alert" data-testid="links-error">
        <span>{t.graph.linksError(linksError)}</span>
        <button type="button" className="btn small" onClick={() => setLinksTry(n => n + 1)}>{t.graph.linksRetry}</button>
      </div>}
      <div className="mgraph-stage" ref={wrap} role="group" aria-label={t.graph.label}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
        onPointerLeave={() => { if (!drag.current.pointers.size) aim.current(0, 0); }}>
        <div className="sky-haze" ref={haze} style={{ inset: `${-HAZE_MARGIN * 100}%` }} aria-hidden="true" />
        <canvas ref={canvas} aria-hidden="true" />
        <div className="mgraph-tools" data-testid="graph-tools">
          {lit.nodes.size > 0 && <button type="button" className="btn small" data-testid="graph-focus"
            aria-pressed={isolated} onClick={() => isolate(!isolated)}>{isolated ? t.graph.back : t.graph.focus}</button>}
          {expanded
            ? <button type="button" className="btn small" ref={closeButton} data-testid="graph-close" aria-label={t.graph.close} title={t.graph.close} onClick={() => setExpanded(false)}>✕</button>
            : <button type="button" className="btn small" ref={expandButton} data-testid="graph-expand" aria-label={t.graph.expand} title={t.graph.expand} onClick={() => setExpanded(true)}>⤢</button>}
        </div>
        <div className="seg small graph-size" role="group" aria-label={t.graph.sizeLabel} data-testid="graph-size">
          {GRAPH_SIZES.map(v => (
            <button key={v} aria-pressed={size === v} className={size === v ? "active" : ""} disabled={loading}
              onClick={() => onSize(v)}>{v === "all" ? t.graph.sizeAll : v}</button>
          ))}
        </div>
        <div className="sky-toggles">
        <button type="button" className="btn small sky-motion" data-testid="sky-motion"
          title={motion.reduced ? t.graph.reduced : t.graph.motion} aria-pressed={motion.enabled}
          disabled={motion.reduced} onClick={() => { zoom.current.resume = 0; motion.toggle(); }}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d={motion.enabled ? "M3 2h3v12H3zM10 2h3v12h-3z" : "M4 2l10 6-10 6z"} />
          </svg>
          <span className="sky-toggle-label">{t.graph.motion}</span>
        </button>
        <button type="button" className="btn small sky-lines" data-testid="sky-lines"
          title={lines.shown ? t.graph.linesHide : t.graph.linesShow} aria-pressed={lines.shown} onClick={lines.toggle}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M3 12L8 4l5 8" strokeDasharray={lines.shown ? undefined : "2 2"} />
          </svg>
          <span className="sky-toggle-label">{t.graph.lines}</span>
        </button>
        </div>
        <div className="mgraph-zoom">
          <button type="button" className="btn small" aria-label={t.graph.zoomOut} title={t.graph.zoomOut} onClick={() => zoomAt(1 / ZOOM_STEP)}>−</button>
          <button type="button" className="btn small" data-testid="graph-fit" onClick={fitAll}>{t.graph.zoomReset}</button>
          <button type="button" className="btn small" aria-label={t.graph.zoomIn} title={t.graph.zoomIn} onClick={() => zoomAt(ZOOM_STEP)}>+</button>
        </div>
        <div className="graph-targets"
          onPointerMove={e => { if (!pinned && e.pointerType === "mouse" && !drag.current.pointers.size) show(starAt(e)); }}
          onPointerOut={e => { if (e.pointerType === "mouse" && !pinned) hide(); }}
          onFocus={e => { if (pointer.current !== "touch") show(dotIndex(e)); }}
          onBlur={e => { if (!pinned && !preview.current?.contains(e.relatedTarget as Node)) hide(); }}
          onClick={e => { if (!e.detail) press(dotIndex(e)); else if (!drag.current.moved) press(starAt(e)); }}
          onKeyDown={e => key(e, dotIndex(e))}>
          {targets}
        </div>
        {hits?.map((hit, i) => ids.includes(hit.id) && (
          <button type="button" key={`pin-${hit.id}`} ref={b => { if (b) pins.current.set(hit.id, b); else pins.current.delete(hit.id); }}
            className="graph-pin" aria-pressed={hit.id === highlight} aria-label={`${t.recall.rank(i + 1)} · ${hit.summary}`}
            onClick={() => { hide(); onPick(hit.id); }}>
            <span><b>{i + 1}</b><span>{hit.matched_cue}</span></span>
          </button>
        ))}
        {m && (
          <div key={pinned ? m.id : "hover"} className={`mgraph-preview${pinned ? " pinned" : ""}`} ref={preview} id="mgraph-preview"
            role={pinned ? "group" : "tooltip"} aria-labelledby={pinned ? "sky-preview-title" : undefined}
            onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); hide(); } }}>
            <div className="sky-preview-details">
              <strong id="sky-preview-title">{m.summary}</strong>
              <span className="row-meta">{t.types[m.type]} · {t.detail.strength(Math.round(m.strength * 100))} · {t.graph.recalled(m.fire_count)} · {t.ago(m.last_fired_at ?? m.created_at)}</span>
              {hit && <span className="mgraph-lit small">{t.graph.wokenBy(hit.matched_cue)}</span>}
              <span className="chips">{userCues(m).slice(0, 6).map(c => <span className="chip" key={c}>{c}</span>)}</span>
              {degree[focus!] > 0 && <span className="row-meta">{t.graph.sharedWith(degree[focus!])}</span>}
              {focusLinks.length > 0 && <span className="mgraph-links small" data-testid="graph-links">
                {t.graph.linksOf}
                {focusLinks.slice(0, 4).map(l => {
                  const out = l.a === focus;
                  const other = memories[out ? l.b : l.a];
                  const type = l.type as keyof typeof t.links.out;
                  return <span key={l.id} className={`mgraph-link${l.type === "contradicts" ? " contra" : ""}`}>
                    {(out ? t.links.out : t.links.in)[type]} {short(other.summary, 40)}
                  </span>;
                })}
                {focusLinks.length > 4 && <span>{t.graph.moreLinks(focusLinks.length - 4)}</span>}
              </span>}
            </div>
            {pinned && <div className="sky-preview-actions">
              <button type="button" className="btn primary" onClick={() => openStar(focus!)}>{t.graph.open}</button>
              <button type="button" className="btn" onClick={hide} aria-label={t.graph.closePreview}>✕</button>
            </div>}
          </div>
        )}
      </div>
      <div className="graph-counts muted small" role="status">
        <span>{t.graph.inView} · {t.graph.stats(isolated ? lit.nodes.size : memories.length, cueCount)}{linkCount > 0 && ` · ${t.graph.linkStats(linkCount)}`}</span>{" "}
        {total > background.length
          ? <span>{t.graph.partial(background.length, total)}</span>
          : <span>{t.memories.count(total, background[0]?.status === "archived" ? "archived" : "active")}</span>}
        {outside.length > 0 && <span data-testid="woke-outside">{" "}{t.graph.wokeOutside(outside.length)}
          {size !== "all" && <> <button type="button" className="linklike" onClick={() => onSize("all")}>{t.graph.showAll}</button></>}</span>}
      </div>
      {scene === "active" && background.length > 0 &&
        <SkyShare stars={cardStars} heaven={heaven} count={t.graph.share.count(background.length, Math.max(total, background.length))} disabled={loading} t={t} />}
      {!isolated && memories.length > 1 && links.length === 0 && real.length === 0 && <p className="muted small">{t.graph.noLinks}</p>}
      {linesCapped(lines.shown, isolated, links.length + real.length) &&
        <p className="muted small" data-testid="lines-capped">{t.graph.linesCapped(links.length + real.length)}</p>}
      <div className="mgraph-foot">

        <ul className="mgraph-legend" aria-hidden="true">
          {(Object.keys(COLOR) as Memory["type"][]).map(k => <li key={k}><i style={{ background: `rgb(${COLOR[k]})` }} />{t.types[k]}</li>)}
          <li><i className="line cue" />{t.graph.legendCue}</li>
          <li><i className="line link" />{t.graph.legendLink}</li>
          <li><i className="line contra" />{t.graph.legendContradicts}</li>
        </ul>
        <p className="muted small">{t.graph.hint} {expanded && t.graph.zoomHint}</p>
      </div>
    </div>
  );
});
