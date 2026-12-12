import { useEffect, useRef, useState } from "react";
import { buildWeb, pathBetween, sceneAt, type Pt } from "./memoryWeb";
import type { Strings } from "./i18n";

// The landing page's picture of the handoff: you tell one AI app something, it
// goes into a web of sleeping memories, and later a different app asks
// something that cues it. A signal runs through the web and wakes that one
// memory, in lamplight gold, while the rest stay asleep. It is a drawing with
// made-up examples, not live data.
//
// Kept light on purpose: one 2D canvas, about 60 dots and the lines between
// them worked out once, no libraries, nothing loaded from elsewhere (the page's
// Content-Security-Policy allows only this server's own scripts). It stops
// drawing when it is off screen or the tab is hidden, and shows a still picture
// (both messages, the memory awake) to people who ask for less motion.

// Where each example memory sits in the web; the words come from i18n.ts.
const SPOTS = [[-0.42, 0.2], [0.46, -0.2], [0.08, 0.04]] as const;

// Who was told and who was asked in each example. App names are the same in every language.
const APPS: [string, string][] = [["ChatGPT", "Claude"], ["Gemini", "Grok"], ["Muse", "ChatGPT"]];
const CYCLE = 8.0;            // seconds per example
const SAID = [0.2, 0.6];      // the first app's message appears
const SAVE = [0.9, 2.1];      // ...and runs into the web, where it falls asleep
const ASKED = [3.0, 3.4];     // the other app's message appears
const TRAVEL = [3.6, 4.8];    // the cue runs through the web
const LIT = [4.8, 7.2];       // the memory is awake
const OUT = [7.4, 7.9];       // both messages fade before the next example

// Night colours, shared with styles.css (--silk, --glow and --night-text).
const SILK = "141, 162, 192";
const GLOW = "255, 196, 92";
const CORE = "255, 214, 130";
const PALE = "232, 238, 247";

const nearest = (nodes: Pt[], x: number, y: number) =>
  nodes.reduce((best, p, i) => (Math.hypot(p.x - x, p.y - y) < Math.hypot(nodes[best].x - x, nodes[best].y - y) ? i : best), 0);
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const ease = (v: number) => v * v * (3 - 2 * v);
const ramp = (v: number, [a, b]: readonly number[]) => ease(clamp((v - a) / (b - a)));

type Plan = { target: number; path: number[] };
const plan = (edges: [number, number][], count: number, from: number, to: number): Plan =>
  ({ target: to, path: pathBetween(edges, count, from, to) });
type XY = { x: number; y: number };

export function MemoryGraph({ t: words }: { t: Strings }) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const said = useRef<HTMLDivElement>(null);
  const asked = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState(0);

  useEffect(() => {
    const el = canvas.current, box = wrap.current;
    const ctx = (() => { try { return el?.getContext("2d") ?? null; } catch { return null; } })();
    if (!el || !box || !ctx) return;   // no canvas (old browser, test DOM): the messages and caption still tell it

    const { nodes, edges } = buildWeb();
    const fromSaid = nearest(nodes, -0.85, -0.85), fromAsked = nearest(nodes, 0.85, 0.85);
    const plans = SPOTS.map(([x, y]) => {
      const target = nearest(nodes, x, y);
      return { save: plan(edges, nodes.length, fromSaid, target), wake: plan(edges, nodes.length, fromAsked, target) };
    });

    const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    let w = 0, h = 0, frame = 0, start = performance.now(), shown = -1, visible = true;
    // Where each message's thread meets the web, in canvas pixels.
    let saidAt: XY = { x: 0, y: 0 }, askedAt: XY = { x: 0, y: 0 };

    const size = () => {
      const r = box.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2);
      w = r.width; h = r.height;
      el.width = Math.round(w * d); el.height = Math.round(h * d);
      ctx.setTransform(d, 0, 0, d, 0, 0);
      const s = said.current?.getBoundingClientRect(), a = asked.current?.getBoundingClientRect();
      saidAt = s && s.width ? { x: s.left - r.left + Math.min(s.width / 2, 48), y: s.bottom - r.top } : { x: w * 0.15, y: h * 0.2 };
      askedAt = a && a.width ? { x: a.right - r.left - Math.min(a.width / 2, 48), y: a.top - r.top } : { x: w * 0.85, y: h * 0.8 };
    };

    // One run along a route: a line from the message into the web, then dot to dot.
    const route = (pos: XY[], p: Plan, from: XY, done: number, rgb: string, fade: number) => {
      const pts = [from, ...p.path.map(i => pos[i])];
      const reached = done * (pts.length - 1);
      ctx.strokeStyle = `rgba(${rgb}, ${0.75 * fade})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length && i - 1 < reached; i++) {
        const f = Math.min(1, reached - (i - 1));
        ctx.lineTo(pts[i - 1].x + (pts[i].x - pts[i - 1].x) * f, pts[i - 1].y + (pts[i].y - pts[i - 1].y) * f);
      }
      ctx.stroke();
      if (done > 0 && done < 1) {
        const i = Math.min(Math.floor(reached), pts.length - 2), f = reached - i;
        ctx.fillStyle = `rgba(${rgb}, 1)`;
        ctx.beginPath(); ctx.arc(pts[i].x + (pts[i + 1].x - pts[i].x) * f, pts[i].y + (pts[i + 1].y - pts[i].y) * f, 3, 0, Math.PI * 2); ctx.fill();
      }
    };

    const draw = (now: number) => {
      const t = still ? LIT[0] + 0.8 : Math.max(0, (now - start) / 1000);
      const { which, local } = still ? { which: 0, local: LIT[0] + 0.8 } : sceneAt(t, SPOTS.length, CYCLE);
      if (which !== shown) { shown = which; setScene(which); }
      const { save, wake } = plans[which];
      const out = still ? 0 : ramp(local, OUT);
      const saidIn = still ? 1 : ramp(local, SAID) * (1 - out);
      const askedIn = still ? 1 : ramp(local, ASKED) * (1 - out);
      const saving = still ? 1 : clamp((local - SAVE[0]) / (SAVE[1] - SAVE[0]));
      const stored = still ? 0 : (local > SAVE[1] ? 1 - ramp(local, [SAVE[1], SAVE[1] + 0.9]) : 0);
      const travel = still ? 1 : clamp((local - TRAVEL[0]) / (TRAVEL[1] - TRAVEL[0]));
      const glow = ramp(local, [LIT[0], LIT[0] + 0.4]) * (1 - ramp(local, [LIT[1], LIT[1] + 0.6]));
      const busy = Math.max(glow, (saving > 0 && saving < 1) || (travel > 0 && travel < 1) ? 0.5 : 0);

      const cx = w / 2, cy = h / 2, rx = w * 0.4, ry = h * 0.36;
      const pos = nodes.map(p => ({
        x: cx + (p.x + (still ? 0 : Math.sin(t * 0.35 + p.phase) * 0.012)) * rx,
        y: cy + (p.y + (still ? 0 : Math.cos(t * 0.3 + p.phase) * 0.012)) * ry,
      }));

      ctx.clearRect(0, 0, w, h);
      // The web, quieter while something moves through it.
      ctx.lineWidth = 1;
      ctx.strokeStyle = `rgba(${SILK}, ${0.26 - 0.12 * busy})`;
      ctx.beginPath();
      for (const [a, b] of edges) { ctx.moveTo(pos[a].x, pos[a].y); ctx.lineTo(pos[b].x, pos[b].y); }
      ctx.stroke();
      ctx.fillStyle = `rgba(${SILK}, ${0.7 - 0.4 * busy})`;
      pos.forEach((p, i) => {
        if (i === save.target) return;
        ctx.beginPath(); ctx.arc(p.x, p.y, 1.8, 0, Math.PI * 2); ctx.fill();
      });

      // Saying it: a pale thread from the first message to where the memory sleeps.
      if (!still && saving > 0 && local < SAVE[1] + 0.9) route(pos, save, saidAt, saving, PALE, saving < 1 ? 1 : 1 - ramp(local, [SAVE[1], SAVE[1] + 0.9]));
      // Asking later: the cue runs from the other app's message, and the memory wakes gold.
      if (travel > 0 && local < LIT[1] + 0.6) route(pos, wake, askedAt, travel, GLOW, travel < 1 ? 1 : 0.35 + 0.55 * glow);

      // The memory itself.
      const tp = pos[save.target];
      if (glow > 0) {
        const halo = ctx.createRadialGradient(tp.x, tp.y, 0, tp.x, tp.y, 32);
        halo.addColorStop(0, `rgba(${GLOW}, ${0.6 * glow})`);
        halo.addColorStop(1, `rgba(${GLOW}, 0)`);
        ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(tp.x, tp.y, 32, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = glow > 0 ? `rgba(${CORE}, ${0.6 + 0.4 * glow})`
        : stored > 0 ? `rgba(${PALE}, ${0.5 + 0.5 * stored})` : `rgba(${SILK}, 0.8)`;
      ctx.beginPath(); ctx.arc(tp.x, tp.y, 2.2 + 3.2 * Math.max(glow, stored * 0.5), 0, Math.PI * 2); ctx.fill();

      if (label.current) {
        label.current.style.left = `${tp.x}px`;
        label.current.style.top = `${tp.y}px`;
        label.current.style.opacity = String(glow);
      }
      if (said.current) said.current.style.opacity = String(saidIn);
      if (asked.current) { asked.current.style.opacity = String(askedIn); asked.current.style.setProperty("--lit", String(glow)); }
      if (!still && visible) frame = requestAnimationFrame(draw);
    };

    const run = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(draw); };
    const stop = () => cancelAnimationFrame(frame);
    size();
    run();

    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => { size(); if (still || !visible) draw(performance.now()); }) : null;
    resize?.observe(box);
    // Only animate while someone can see it.
    let onScreen = true;
    const update = () => { const v = onScreen && !document.hidden; if (v !== visible) { visible = v; v ? run() : stop(); } };
    const io = typeof IntersectionObserver === "function"
      ? new IntersectionObserver(([e]) => { onScreen = e.isIntersecting; update(); }) : null;
    io?.observe(box);
    document.addEventListener("visibilitychange", update);
    return () => { stop(); resize?.disconnect(); io?.disconnect(); document.removeEventListener("visibilitychange", update); };
  }, []);

  const s = words.scenes[scene];
  const first = words.scenes[0];
  return (
    <figure className="memory-graph">
      <div className="memory-graph-stage" ref={wrap}>
        <canvas ref={canvas} aria-hidden="true" />
        <div className="handoff said" ref={said} aria-hidden="true">
          <span className="handoff-who">{words.told(APPS[scene][0], s.where)}</span>
          <span className="handoff-text">“{s.said}”</span>
        </div>
        <div className="handoff asked" ref={asked} aria-hidden="true">
          <span className="handoff-who">{words.asked(APPS[scene][1], s.when)}</span>
          <span className="handoff-text">“{s.cue}”</span>
        </div>
        <div className="memory-graph-label" ref={label} aria-hidden="true">{s.memory}</div>
      </div>
      <figcaption>
        <span className="sr-only">{words.told(APPS[0][0], first.where)}: “{first.said}” {words.asked(APPS[0][1], first.when)}: “{first.cue}” {first.memory}. </span>
        {words.caption}
      </figcaption>
    </figure>
  );
}
