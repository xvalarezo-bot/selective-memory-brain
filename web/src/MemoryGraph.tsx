import { useEffect, useRef, useState } from "react";
import { buildWeb, pathBetween, type Pt } from "./memoryWeb";

// The landing page's picture of how recall works: a web of sleeping memories,
// a cue arrives, a signal runs through the web and wakes the one memory it
// matches while the rest stay dim. It is a drawing with made-up examples, not
// live data.
//
// Kept light on purpose: one 2D canvas, about 60 dots and the lines between
// them worked out once, no libraries, nothing loaded from elsewhere (the page's
// Content-Security-Policy allows only this server's own scripts). It stops
// drawing when it is off screen or the tab is hidden, and shows a still picture
// to people who ask their system for less motion.

const SCENES = [
  { cue: "Is this sauce safe to eat?", memory: "Peanut allergy", at: [-0.42, 0.18] },
  { cue: "Book my flight home", memory: "Prefers aisle seats", at: [0.46, -0.22] },
  { cue: "What should I pack for Tokyo?", memory: "Tokyo trip in March", at: [0.06, 0.58] },
] as const;

const CYCLE = 5.2;            // seconds per cue
const TRAVEL = [0.6, 2.0];    // the signal runs through the web
const LIT = [2.0, 4.4];       // the memory is awake

const nearest = (nodes: Pt[], x: number, y: number) =>
  nodes.reduce((best, p, i) => (Math.hypot(p.x - x, p.y - y) < Math.hypot(nodes[best].x - x, nodes[best].y - y) ? i : best), 0);
const farthest = (nodes: Pt[], from: number) =>
  nodes.reduce((best, p, i) => (Math.hypot(p.x - nodes[from].x, p.y - nodes[from].y) > Math.hypot(nodes[best].x - nodes[from].x, nodes[best].y - nodes[from].y) ? i : best), 0);
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const ease = (v: number) => v * v * (3 - 2 * v);

export function MemoryGraph() {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState(0);

  useEffect(() => {
    const el = canvas.current, box = wrap.current;
    const ctx = (() => { try { return el?.getContext("2d") ?? null; } catch { return null; } })();
    if (!el || !box || !ctx) return;   // no canvas (old browser, test DOM): the caption still explains it

    const { nodes, edges } = buildWeb();
    const plans = SCENES.map(s => {
      const target = nearest(nodes, s.at[0], s.at[1]);
      const path = pathBetween(edges, nodes.length, farthest(nodes, target), target);
      const onPath = new Set<string>();
      for (let i = 1; i < path.length; i++) onPath.add(`${Math.min(path[i - 1], path[i])}-${Math.max(path[i - 1], path[i])}`);
      return { target, path, onPath };
    });

    const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    let w = 0, h = 0, frame = 0, start = performance.now(), shown = -1, visible = true;

    const size = () => {
      const r = box.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2);
      w = r.width; h = r.height;
      el.width = Math.round(w * d); el.height = Math.round(h * d);
      ctx.setTransform(d, 0, 0, d, 0, 0);
    };

    const draw = (now: number) => {
      const t = still ? LIT[0] + 0.8 : (now - start) / 1000;
      const which = still ? 0 : Math.floor(t / CYCLE) % SCENES.length;
      const local = still ? LIT[0] + 0.8 : t % CYCLE;
      if (which !== shown) { shown = which; setScene(which); }
      const plan = plans[which];
      const travel = clamp((local - TRAVEL[0]) / (TRAVEL[1] - TRAVEL[0]));
      const glow = ease(clamp((local - LIT[0]) / 0.4)) * (1 - ease(clamp((local - LIT[1]) / 0.6)));
      const dim = Math.max(glow, travel > 0 && travel < 1 ? 0.5 : 0);

      const cx = w / 2, cy = h / 2, rx = w * 0.44, ry = h * 0.4;
      const pos = nodes.map(p => ({
        x: cx + (p.x + (still ? 0 : Math.sin(t * 0.35 + p.phase) * 0.012)) * rx,
        y: cy + (p.y + (still ? 0 : Math.cos(t * 0.3 + p.phase) * 0.012)) * ry,
      }));

      ctx.clearRect(0, 0, w, h);
      ctx.lineWidth = 1;
      // The web. Lines on the signal's route light up as it passes.
      const reached = travel * (plan.path.length - 1);
      for (const [a, b] of edges) {
        const key = `${a}-${b}`;
        let hot = 0;
        if (plan.onPath.has(key)) {
          const step = Math.max(plan.path.indexOf(a), plan.path.indexOf(b));
          hot = Math.max(clamp(reached - step + 1), glow) * (local < LIT[1] + 0.6 ? 1 : 0);
        }
        ctx.strokeStyle = hot > 0
          ? `rgba(94, 234, 212, ${0.25 + 0.55 * hot})`
          : `rgba(100, 141, 165, ${0.28 - 0.18 * dim})`;
        ctx.beginPath(); ctx.moveTo(pos[a].x, pos[a].y); ctx.lineTo(pos[b].x, pos[b].y); ctx.stroke();
      }
      // The memories. One wakes; the rest stay asleep.
      pos.forEach((p, i) => {
        const isTarget = i === plan.target;
        ctx.fillStyle = isTarget && glow > 0
          ? `rgba(185, 255, 242, ${0.6 + 0.4 * glow})`
          : `rgba(120, 160, 185, ${0.75 - 0.5 * dim})`;
        ctx.beginPath(); ctx.arc(p.x, p.y, isTarget ? 2 + 3 * glow : 1.8, 0, Math.PI * 2); ctx.fill();
      });
      const tp = pos[plan.target];
      if (glow > 0) {
        const halo = ctx.createRadialGradient(tp.x, tp.y, 0, tp.x, tp.y, 28);
        halo.addColorStop(0, `rgba(94, 234, 212, ${0.55 * glow})`);
        halo.addColorStop(1, "rgba(94, 234, 212, 0)");
        ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(tp.x, tp.y, 28, 0, Math.PI * 2); ctx.fill();
      }
      // The signal itself, a bright dot running along the route.
      if (travel > 0 && travel < 1 && plan.path.length > 1) {
        const i = Math.min(Math.floor(reached), plan.path.length - 2), f = reached - i;
        const a = pos[plan.path[i]], b = pos[plan.path[i + 1]];
        ctx.fillStyle = "#e6fffa";
        ctx.beginPath(); ctx.arc(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, 2.6, 0, Math.PI * 2); ctx.fill();
      }
      if (label.current) {
        label.current.style.left = `${tp.x}px`;
        label.current.style.top = `${tp.y}px`;
        label.current.style.opacity = String(glow);
      }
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

  const s = SCENES[scene];
  return (
    <figure className="memory-graph">
      <div className="memory-graph-stage" ref={wrap}>
        <canvas ref={canvas} aria-hidden="true" />
        <div className="memory-graph-cue" aria-hidden="true" key={scene}>
          <span className="memory-graph-tag">cue</span> “{s.cue}”
        </div>
        <div className="memory-graph-label" ref={label} aria-hidden="true">{s.memory}</div>
      </div>
      <figcaption>A cue in the conversation wakes the one memory it matches. The rest stay asleep.</figcaption>
    </figure>
  );
}
