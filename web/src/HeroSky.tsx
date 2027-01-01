import { useEffect, useRef, useState } from "react";
import { HAZE_MARGIN, heavens, paintHaze, PLANE, scatter, skyLayers, starLook, starSprite } from "./memorySky";
import { useSkyMotion } from "./skyCamera";

// The night behind the pitch: the same kind of sky a signed-in brain gets, but
// every star here is made up from the numbers 0, 1, 2… Nothing is fetched and no
// account is looked at.
//
// It never stands in the way of the page: the words paint first over a plain
// night, and the stars come after, in idle moments, one plane at a time. Once
// painted they are only moved pictures, so drifting costs no script at all.

const SEED = 21;                                       // picked by eye: a calm corner where the words sit
const TINTS = ["147, 197, 253", "147, 197, 253", "134, 214, 176", "196, 181, 253"];
const PLANES = [[0, 1], [2], [3, 4]];                  // which depths share a picture, far to near
const BUDGET = 3_600_000;                              // pixels for all the pictures together, about 14 MiB

export function HeroSky() {
  const box = useRef<HTMLDivElement>(null);
  const motion = useSkyMotion();
  const [loaded, setLoaded] = useState(false);

  // The page paints first, over a plain night. Only once it has loaded, fonts
  // and all, and shown a frame do the layers for the stars join it.
  useEffect(() => {
    let wait = 0;
    const start = () => { wait = requestAnimationFrame(() => { wait = requestAnimationFrame(() => setLoaded(true)); }); };
    if (document.readyState === "complete") start(); else window.addEventListener("load", start, { once: true });
    return () => { cancelAnimationFrame(wait); window.removeEventListener("load", start); };
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!el || !loaded) return;
    const later = typeof requestIdleCallback === "function"
      ? { ask: (f: () => void) => requestIdleCallback(f, { timeout: 1500 }), drop: (id: number) => cancelIdleCallback(id) }
      : { ask: (f: () => void) => window.setTimeout(f, 120), drop: (id: number) => window.clearTimeout(id) };
    let job = 0, wide = 0, timer = 0;

    const paint = () => {
      later.drop(job);
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      wide = w;
      const n = Math.round(Math.max(420, Math.min(1500, w * h / 800)));
      const d = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(BUDGET / (PLANES.length * w * h)));
      const sky = heavens(SEED);
      const ids = Array.from({ length: n }, (_, i) => `made-up star ${i}`);
      let at: ReturnType<typeof scatter>, layers: number[];
      const canvases = [...el.querySelectorAll("canvas")];
      const steps = [
        () => { at = scatter(ids, [], sky, SEED); layers = skyLayers(ids); },
        () => {
          const cloud = paintHaze(sky), haze = el.querySelector<HTMLElement>(".hero-haze")!;
          if (cloud) { haze.style.backgroundImage = `url(${cloud})`; haze.classList.add("lit"); }
        },
        ...PLANES.map((plane, k) => () => {
          const c = canvases[k];
          c.width = Math.round(w * d); c.height = Math.round(h * d);
          const g = c.getContext("2d");
          if (!g) return;
          g.scale(d, d);
          const sprites = new Map<string, HTMLCanvasElement>();
          for (let i = 0; i < n; i++) {
            if (!plane.includes(layers[i])) continue;
            const look = starLook(ids[i], layers[i], .5, .8), { halo } = PLANE[layers[i]], kind = halo > 5 ? "near" : "far";
            const rgb = TINTS[i % TINTS.length], R = look.core * halo * 1.15;
            if (!sprites.has(kind + rgb)) sprites.set(kind + rgb, starSprite(rgb, kind));
            g.globalAlpha = look.alpha;
            g.drawImage(sprites.get(kind + rgb)!, at.u[i] * w - R, at.v[i] * h - R, R * 2, R * 2);
          }
          c.classList.add("lit");
        }),
      ];
      const next = () => { steps.shift()!(); if (steps.length) job = later.ask(next); };
      job = later.ask(next);
    };
    paint();

    // A turned phone or a resized window gets a new sky; a phone hiding its address bar does not.
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      if (!wide || Math.abs(el.clientWidth - wide) < 2) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(paint, 200);
    }) : null;
    resize?.observe(el);
    return () => { later.drop(job); window.clearTimeout(timer); resize?.disconnect(); };
  }, [loaded]);

  // Depth: near stars follow the pointer and the scroll more than far ones.
  // Two numbers on the box; the stylesheet does the rest.
  useEffect(() => {
    const el = box.current;
    if (!el || !motion.enabled) return;
    let frame = 0, x = 0, y = 0;
    const set = () => {
      frame = 0;
      el.style.setProperty("--x", x.toFixed(3));
      el.style.setProperty("--y", y.toFixed(3));
      el.style.setProperty("--down", String(Math.min(window.scrollY, 1200)));
    };
    const ask = () => { frame ||= requestAnimationFrame(set); };
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      x = 1 - 2 * e.clientX / innerWidth; y = 1 - 2 * e.clientY / innerHeight;
      ask();
    };
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("scroll", ask, { passive: true });
    // Off screen it stands still. (A hidden tab draws nothing by itself.)
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver(([e]) => el.classList.toggle("away", !e.isIntersecting)) : null;
    io?.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("scroll", ask);
      io?.disconnect();
      for (const name of ["--x", "--y", "--down"]) el.style.removeProperty(name);
    };
  }, [motion.enabled]);

  return (
    <div className={`hero-sky${motion.enabled ? "" : " still"}`} ref={box} aria-hidden="true" data-testid="hero-sky">
      {loaded && <>
        <div className="hero-haze" style={{ inset: `${-HAZE_MARGIN * 100}%` }} />
        {PLANES.map((_, k) => <canvas key={k} className={`hero-stars p${k}`} />)}
      </>}
    </div>
  );
}
