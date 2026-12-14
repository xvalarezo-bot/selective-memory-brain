import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from "react";
import { api, type Hit, type Memory, type MemoryLink } from "./api";
import { cueLinks, degrees, fit, layoutEdges, realLinks, settle, startLayout, stepLayout, strengthAlpha, woken } from "./graphLayout";
import type { Strings } from "./i18n";

// The Memories screen as a web: each dot is one of your memories, a faint line
// joins two memories that share a cue, and a solid line is a link someone made
// (red and dashed when one contradicts the other, with an arrow when the link
// has a direction). Point at a dot (or tap it) to preview the
// memory, click it to open it. Type a message and the memories it would wake
// light up, with the cue links that carry the matching cue.
//
// Fast on purpose: one 2D canvas, a small force layout that settles in about a
// second and then stops drawing, and frames only while something moves (the
// layout settling, or the glow of woken memories while it is on screen). Each
// dot also has a real, invisible button on top, so it works with a keyboard and
// a screen reader. Nothing is loaded from elsewhere: the page's
// Content-Security-Policy allows only this server's own scripts.

// Sleeping memories keep a quiet colour by type; waking is the only gold on the stage (styles.css --glow).
const COLOR: Record<Memory["type"], string> = { semantic: "147, 197, 253", episodic: "134, 214, 176", procedural: "196, 181, 253" };
const LIT = "255, 196, 92";
const LINK = "226, 232, 240";
const CONTRA = "248, 113, 113";
const PICK = "#a898ff";   // the selection colour, bright enough on the night sky
const PAD = 26;
const GAP = 16;     // space between a dot and its preview card
const userCues = (m: Memory) => m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text);
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const short = (s: string, n = 34) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const radius = (m: Memory) => 2.6 + 3.2 * m.salience + Math.min(2, Math.log2(1 + m.fire_count) * 0.6);
const ZOOM_MIN = 0.5, ZOOM_MAX = 8, ZOOM_STEP = 1.4;
/** Layout steps per frame: fewer on big graphs, so a frame stays short. */
const stepsPerFrame = (n: number) => (n > 1500 ? 1 : n > 600 ? 2 : 4);

export function MemoriesGraph({ memories, total, t, onOpen, onShowAll, hits: given, numbered = false, highlight = null }: {
  memories: Memory[]; total: number; t: Strings; onOpen: (id: string) => void;
  /** Shows every memory on the graph; offered when a recall wakes memories that are not on it. */
  onShowAll?: () => void;
  /** What woke, from a recall run outside the graph. Given, the graph has no Wake box of its own. */
  hits?: Hit[] | null;
  /** Names woken memories with their place in the results (1, 2, 3…), to match a results list. */
  numbered?: boolean;
  /** The memory open or picked elsewhere: ringed in the selection colour. */
  highlight?: string | null;
}) {
  const ids = useMemo(() => memories.map(m => m.id), [memories]);
  const links = useMemo(() => cueLinks(memories.map(m => ({ id: m.id, cues: userCues(m) }))), [memories]);
  const degree = useMemo(() => degrees(memories.length, links), [memories, links]);
  // Real links among the memories shown. They arrive after the dots, and the
  // layout settles again once they do.
  // A failure here has its own note, apart from Wake's, with a way to try again.
  const [rows, setRows] = useState<MemoryLink[]>([]);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [linksTry, setLinksTry] = useState(0);
  useEffect(() => {
    let live = true;
    setRows([]); setLinksError(null);
    if (ids.length < 2) return;
    api<{ links: MemoryLink[] }>("/links/among", { body: { ids } })
      .then(r => { if (live) setRows(r.links); })
      .catch(e => { if (live) setLinksError(e.message); });
    return () => { live = false; };
  }, [ids, linksTry]);
  const real = useMemo(() => realLinks(ids, rows), [ids, rows]);
  const edges = useMemo(() => layoutEdges(links, real), [links, real]);
  const [own, setHits] = useState<Hit[] | null>(null);
  const controlled = given !== undefined;
  const hits = controlled ? given : own;
  const lit = useMemo(() => woken(ids, links, hits ?? []), [ids, links, hits]);
  const [focus, setFocus] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);     // a tap on a phone keeps the preview open
  const [active, setActive] = useState(0);         // the one dot reachable with Tab
  const [message, setMessage] = useState("");
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [zoomed, setZoomed] = useState(false);     // the picture is zoomed or moved: Fit puts it back

  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const dots = useRef<(HTMLButtonElement | null)[]>([]);
  const pointer = useRef("mouse");
  const kick = useRef<() => void>(() => {});
  // What the drawing needs from React, read on each frame.
  const view = useRef({ lit, focus: null as number | null, pick: -1, rank: new Map<number, number>(), near: new Set<number>(), since: 0, pos: { px: new Float64Array(0), py: new Float64Array(0) } as { px: Float64Array; py: Float64Array } });
  // Zoom and pan: s is the scale about the picture's middle, then (x, y) moves it.
  const zoom = useRef({ s: 1, x: 0, y: 0, w: 0, h: 0 });
  const expandButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  /** Zooms by `factor` keeping the point (cx, cy) of the picture still. */
  function zoomAt(factor: number, cx?: number, cy?: number) {
    const z = zoom.current;
    const s = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z.s * factor));
    const ox = (cx ?? z.w / 2) - z.w / 2, oy = (cy ?? z.h / 2) - z.h / 2;
    z.x = ox - (ox - z.x) * (s / z.s); z.y = oy - (oy - z.y) * (s / z.s); z.s = s;
    setZoomed(Math.abs(z.s - 1) > 1e-3 || Math.abs(z.x) > 0.5 || Math.abs(z.y) > 0.5);
    kick.current();
  }
  function panBy(dx: number, dy: number) {
    const z = zoom.current;
    z.x += dx; z.y += dy;
    setZoomed(true);
    kick.current();
  }
  function resetZoom() { Object.assign(zoom.current, { s: 1, x: 0, y: 0 }); setZoomed(false); kick.current(); }

  useEffect(() => {
    const near = new Set<number>();
    if (focus !== null) for (const l of edges) { if (l.a === focus) near.add(l.b); if (l.b === focus) near.add(l.a); }
    view.current.focus = focus;
    view.current.near = near;
    kick.current();
  }, [focus, pinned, edges]);
  useEffect(() => {
    view.current.pick = highlight ? ids.indexOf(highlight) : -1;
    const rank = new Map<number, number>();
    if (numbered) (hits ?? []).forEach((h, k) => { const i = ids.indexOf(h.id); if (i >= 0) rank.set(i, k + 1); });
    view.current.rank = rank;
    kick.current();
  }, [highlight, numbered, hits, ids]);
  useEffect(() => {
    view.current.lit = lit;
    view.current.since = performance.now();
    kick.current();
  }, [lit]);

  useEffect(() => {
    const el = canvas.current, box = wrap.current;
    if (!el || !box) return;
    const ctx = (() => { try { return el.getContext("2d"); } catch { return null; } })();
    const n = memories.length;
    const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const layout = startLayout(n);
    if (still || !ctx) settle(layout, edges);
    let w = 0, h = 0, frame = 0, visible = true;

    const size = () => {
      const r = box.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2);
      w = r.width; h = r.height;
      zoom.current.w = w; zoom.current.h = h;
      if (ctx) { el.width = Math.round(w * d); el.height = Math.round(h * d); ctx.setTransform(d, 0, 0, d, 0, 0); }
    };

    // Move the invisible buttons (and an open preview) onto their dots.
    const place = () => {
      const pos = fit(layout, w, h, PAD);
      const z = zoom.current;
      if (z.s !== 1 || z.x !== 0 || z.y !== 0)
        for (let i = 0; i < n; i++) { pos.px[i] = (pos.px[i] - w / 2) * z.s + w / 2 + z.x; pos.py[i] = (pos.py[i] - h / 2) * z.s + h / 2 + z.y; }
      view.current.pos = pos;
      for (let i = 0; i < n; i++) {
        const b = dots.current[i];
        if (b) b.style.transform = `translate(${pos.px[i]}px, ${pos.py[i]}px)`;
      }
      const f = view.current.focus, p = preview.current;
      if (p && f !== null && f < n) {
        // Keep the whole card inside the picture: above the dot if it fits, else below, else as close as it can.
        const half = p.offsetWidth / 2 + 8, ph = p.offsetHeight, y = pos.py[f];
        const above = y - GAP - ph, below = y + GAP;
        const side = above >= 8 ? "above" : below + ph <= h - 8 ? "below" : above >= h - 8 - (below + ph) ? "above" : "below";
        const top = side === "above" ? Math.max(8, above) : Math.min(below, Math.max(8, h - 8 - ph));
        p.style.left = `${Math.max(half, Math.min(w - half, pos.px[f]))}px`;
        p.style.top = `${top}px`;
        p.dataset.side = side;
      }
    };

    const paint = (now: number) => {
      if (!ctx) return;
      const { px, py } = view.current.pos;
      const { lit: wake, focus: f, near, since } = view.current;
      const ramp = still ? 1 : clamp((now - since) / 900);
      const quiet = wake.nodes.size > 0 || f !== null;    // something is lit: the rest goes dim
      ctx.clearRect(0, 0, w, h);

      links.forEach((l, k) => {
        const hot = wake.links.has(k);
        const touched = f !== null && (l.a === f || l.b === f);
        ctx.lineWidth = hot ? 1.8 : touched ? 1.4 : 1;
        ctx.strokeStyle = hot ? `rgba(${LIT}, ${0.3 + 0.6 * ramp})`
          : touched ? "rgba(214, 224, 255, 0.75)"
          : `rgba(100, 141, 165, ${quiet ? 0.12 : 0.34})`;
        ctx.beginPath(); ctx.moveTo(px[l.a], py[l.a]); ctx.lineTo(px[l.b], py[l.b]); ctx.stroke();
        // While a recall lights up, a spark runs out from the woken memory along each lit link.
        if (hot && ramp < 1) {
          const [s, e] = wake.nodes.has(l.a) ? [l.a, l.b] : [l.b, l.a];
          ctx.fillStyle = "#ffe3a3";
          ctx.beginPath(); ctx.arc(px[s] + (px[e] - px[s]) * ramp, py[s] + (py[e] - py[s]) * ramp, 2.4, 0, Math.PI * 2); ctx.fill();
        }
      });

      // Real links: solid, over the cue lines; contradicts in red and dashed;
      // an arrow at the far end when the link has a direction.
      for (const l of real) {
        const touched = f !== null && (l.a === f || l.b === f);
        const rgb = l.type === "contradicts" ? CONTRA : LINK;
        const alpha = touched ? 0.95 : quiet ? 0.2 : 0.7;
        ctx.strokeStyle = `rgba(${rgb}, ${alpha})`;
        ctx.fillStyle = ctx.strokeStyle;
        ctx.lineWidth = touched ? 2.2 : 1.6;
        ctx.setLineDash(l.type === "contradicts" ? [5, 4] : []);
        ctx.beginPath(); ctx.moveTo(px[l.a], py[l.a]); ctx.lineTo(px[l.b], py[l.b]); ctx.stroke();
        ctx.setLineDash([]);
        if (l.directed) {
          const dx = px[l.b] - px[l.a], dy = py[l.b] - py[l.a], d = Math.hypot(dx, dy);
          if (d > 18) {
            const ux = dx / d, uy = dy / d, back = radius(memories[l.b]) + 3;
            const tx = px[l.b] - ux * back, ty = py[l.b] - uy * back;
            ctx.beginPath();
            ctx.moveTo(tx, ty);
            ctx.lineTo(tx - ux * 7 - uy * 3.5, ty - uy * 7 + ux * 3.5);
            ctx.lineTo(tx - ux * 7 + uy * 3.5, ty - uy * 7 - ux * 3.5);
            ctx.closePath(); ctx.fill();
          }
        }
      }

      for (let i = 0; i < n; i++) {
        const m = memories[i];
        const r = radius(m);
        const awake = wake.nodes.has(i);
        if (awake) {
          const pulse = still ? 1 : 0.85 + 0.15 * Math.sin(now / 420 + i);
          const R = r * 5 * pulse;
          const halo = ctx.createRadialGradient(px[i], py[i], 0, px[i], py[i], R);
          halo.addColorStop(0, `rgba(${LIT}, ${0.5 * ramp})`);
          halo.addColorStop(1, `rgba(${LIT}, 0)`);
          ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(px[i], py[i], R, 0, Math.PI * 2); ctx.fill();
        }
        const dim = quiet && !awake && i !== f && !near.has(i);
        // Strength shows as brightness: strong memories glow, fading ones dim.
        const bright = strengthAlpha(m.strength);
        if (!awake && !dim && m.strength >= 0.7) {
          ctx.fillStyle = `rgba(${COLOR[m.type]}, 0.18)`;
          ctx.beginPath(); ctx.arc(px[i], py[i], r + 3, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = awake ? `rgba(255, 214, 130, ${0.6 + 0.4 * ramp})` : `rgba(${COLOR[m.type]}, ${dim ? 0.22 * bright : bright})`;
        ctx.beginPath(); ctx.arc(px[i], py[i], awake ? r + 1.5 : r, 0, Math.PI * 2); ctx.fill();
        if (i === view.current.pick) { ctx.strokeStyle = PICK; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(px[i], py[i], r + 5, 0, Math.PI * 2); ctx.stroke(); }
        if (i === f) { ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(px[i], py[i], r + 3.5, 0, Math.PI * 2); ctx.stroke(); }
      }

      // Name the woken memories right on the web.
      if (wake.nodes.size) {
        ctx.font = '12px "Atkinson Hyperlegible Next", ui-sans-serif, system-ui, sans-serif';
        ctx.textAlign = "center";
        // Each name goes above its dot, or below it when that spot is taken or off the edge.
        const taken: number[][] = [];
        const clash = (a: number[]) => a[1] < 4 || a[1] + a[3] > h - 4 ||
          taken.some(b => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3]);
        for (const i of wake.nodes) {
          if (i === f) continue;
          const nth = view.current.rank.get(i);
          const text = nth ? `${nth}  ${short(memories[i].summary)}` : short(memories[i].summary);
          const tw = ctx.measureText(text).width;
          const x = Math.max(tw / 2 + 6, Math.min(w - tw / 2 - 6, px[i]));
          const spots = [py[i] - 14, py[i] + 26].map(y => [x - tw / 2 - 5, y - 13, tw + 10, 18]);
          const spot = spots.find(a => !clash(a)) ?? spots[0];
          taken.push(spot);
          const y = spot[1] + 13;
          ctx.fillStyle = `rgba(14, 25, 44, ${0.88 * ramp})`;
          ctx.fillRect(x - tw / 2 - 5, y - 13, tw + 10, 18);
          ctx.fillStyle = `rgba(255, 236, 196, ${ramp})`;
          ctx.fillText(text, x, y);
        }
      }
    };

    const render = (now: number) => {
      frame = 0;
      let moving = false;
      if (!still && ctx) for (let s = 0, k = stepsPerFrame(n); s < k; s++) moving = stepLayout(layout, edges) || moving;
      place();
      paint(now);
      const glowing = !still && view.current.lit.nodes.size > 0;
      if ((moving || glowing) && visible && ctx) frame = requestAnimationFrame(render);
    };
    kick.current = () => { if (!frame) { if (ctx && visible) frame = requestAnimationFrame(render); else render(performance.now()); } };

    size();
    render(performance.now());

    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => { size(); kick.current(); }) : null;
    resize?.observe(box);
    // The wheel zooms the full-screen graph; on the page it needs Ctrl (or ⌘),
    // so scrolling past the graph still scrolls the page.
    const wheel = (e: WheelEvent) => {
      if (!box.closest(".mgraph.expanded") && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = box.getBoundingClientRect();
      zoomAtRef.current(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.006), e.clientX - r.left, e.clientY - r.top);
    };
    box.addEventListener("wheel", wheel, { passive: false });
    let onScreen = true;
    const update = () => { const v = onScreen && !document.hidden; if (v !== visible) { visible = v; if (v) kick.current(); } };
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver(([e]) => { onScreen = e.isIntersecting; update(); }) : null;
    io?.observe(box);
    document.addEventListener("visibilitychange", update);
    return () => {
      cancelAnimationFrame(frame); frame = 1;   // nothing restarts it
      kick.current = () => {};
      resize?.disconnect(); io?.disconnect(); document.removeEventListener("visibilitychange", update);
      box.removeEventListener("wheel", wheel);
    };
  }, [memories, links, edges, real]);

  const zoomAtRef = useRef(zoomAt);
  zoomAtRef.current = zoomAt;

  // A new set of memories can leave the preview pointing past the end.
  useEffect(() => { setFocus(null); setPinned(false); setActive(0); resetZoom(); }, [memories]); // eslint-disable-line react-hooks/exhaustive-deps

  // Full screen: Esc closes it (after closing an open preview), the page
  // behind stops scrolling, and focus moves in and back out.
  useEffect(() => {
    if (!expanded) return;
    const was = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButton.current?.focus();
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); setExpanded(false); } };
    document.addEventListener("keydown", esc);
    return () => {
      document.body.style.overflow = was;
      document.removeEventListener("keydown", esc);
      expandButton.current?.focus();
    };
  }, [expanded]);

  async function wake(e: FormEvent) {
    e.preventDefault();
    if (!message.trim()) { setHits(null); return; }
    try { setHits((await api<{ hits: Hit[] }>("/sweep", { body: { message } })).hits); setWakeError(null); }
    catch (err: any) { setWakeError(err.message); }
  }

  // Dragging the picture moves it; two fingers pinch to zoom. A press that
  // does not move closes an open preview, as before.
  const drag = useRef<{ pointers: Map<number, { x: number; y: number }>; moved: boolean; pinch: number }>({ pointers: new Map(), moved: false, pinch: 0 });
  const local = (e: { clientX: number; clientY: number }) => {
    const r = wrap.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  function down(e: PointerEvent<HTMLDivElement>) {
    pointer.current = e.pointerType;
    if (e.target !== canvas.current) return;
    // On the page a finger scrolls; in full screen it moves the picture.
    if (e.pointerType === "touch" && !expanded) { hide(); return; }
    const d = drag.current;
    d.pointers.set(e.pointerId, local(e));
    if (d.pointers.size === 1) d.moved = false;
    if (d.pointers.size === 2) { const [a, b] = [...d.pointers.values()]; d.pinch = Math.hypot(a.x - b.x, a.y - b.y); }
    try { (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId); } catch { /* not every browser */ }
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current, was = d.pointers.get(e.pointerId);
    if (!was) return;
    const now = local(e);
    d.pointers.set(e.pointerId, now);
    if (d.pointers.size === 2) {
      const [a, b] = [...d.pointers.values()], dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (d.pinch > 0 && dist > 0) zoomAt(dist / d.pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
      d.pinch = dist; d.moved = true;
      return;
    }
    const dx = now.x - was.x, dy = now.y - was.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) { d.pointers.set(e.pointerId, was); return; }   // not a drag yet
    d.moved = true;
    panBy(dx, dy);
  }
  function up(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d.pointers.delete(e.pointerId)) return;
    if (d.pointers.size === 0 && !d.moved) hide();
    if (d.pointers.size < 2) d.pinch = 0;
  }

  function show(i: number) { setFocus(i); setActive(i); }
  function hide() { setFocus(null); setPinned(false); }
  function press(i: number) {
    // On a phone the first tap previews; a second tap on the same memory opens it.
    if (pointer.current === "touch" && !(pinned && focus === i)) { show(i); setPinned(true); return; }
    onOpen(ids[i]);
  }
  function key(e: KeyboardEvent, i: number) {
    pointer.current = "keyboard";
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (step) { e.preventDefault(); const next = (i + step + ids.length) % ids.length; setActive(next); dots.current[next]?.focus(); }
    if (e.key === "Escape" && focus !== null) { e.preventDefault(); hide(); }
  }

  const m = focus !== null ? memories[focus] : null;
  const hit = m && hits?.find(x => x.id === m.id);
  const focusLinks = focus === null ? [] : real.filter(l => l.a === focus || l.b === focus);
  const lead = hits === null ? null : hits.length ? t.graph.woke(hits.length) : t.graph.nothingWoke;
  // Woken memories that are not among those drawn: say so, rather than light nothing.
  const outside = hits === null ? 0 : hits.length - lit.nodes.size;

  return (
    <div className={`mgraph${expanded ? " expanded" : ""}`} data-testid="memory-graph"
      {...(expanded ? { role: "dialog", "aria-modal": true, "aria-label": t.graph.expanded } : {})}>
      {!controlled && <form onSubmit={wake} className="row-form">
        <input value={message} onChange={e => { setMessage(e.target.value); if (!e.target.value) setHits(null); }}
          placeholder={t.graph.tryPlaceholder} aria-label={t.graph.tryLabel} />
        <button className="btn" type="submit">{t.graph.wake}</button>
        {hits && <button className="btn ghost" type="button" onClick={() => { setHits(null); setMessage(""); }}>{t.graph.clear}</button>}
      </form>}
      {wakeError && <p className="error" role="alert" data-testid="wake-error">{t.graph.wakeError(wakeError)}</p>}
      {linksError && <div className="error row-with-action" role="alert" data-testid="links-error">
        <span>{t.graph.linksError(linksError)}</span>
        <button type="button" className="btn small" onClick={() => setLinksTry(n => n + 1)}>{t.graph.linksRetry}</button>
      </div>}
      <p className="muted small" role="status">
        {t.graph.stats(memories.length, links.length)}{real.length > 0 && ` · ${t.graph.linkStats(real.length)}`}{total > memories.length ? ` ${t.graph.partial(memories.length, total)}` : ""}
        {lead && !controlled && <> · <span className={hits?.length ? "mgraph-lit" : ""}>{lead}</span></>}
        {outside > 0 && <> <span data-testid="woke-outside">{t.graph.wokeOutside(outside)}</span>
          {onShowAll && <> <button type="button" className="linklike" onClick={onShowAll}>{t.graph.showAll}</button></>}</>}
      </p>
      <div className={`mgraph-stage${zoomed ? " zoomed" : ""}`} ref={wrap} role="group" aria-label={t.graph.label}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <canvas ref={canvas} aria-hidden="true" />
        <div className="mgraph-tools" data-testid="graph-tools">
          <button type="button" className="btn small" aria-label={t.graph.zoomIn} title={t.graph.zoomIn} onClick={() => zoomAt(ZOOM_STEP)}>+</button>
          <button type="button" className="btn small" aria-label={t.graph.zoomOut} title={t.graph.zoomOut} onClick={() => zoomAt(1 / ZOOM_STEP)}>−</button>
          {zoomed && <button type="button" className="btn small" onClick={resetZoom}>{t.graph.zoomReset}</button>}
          {expanded
            ? <button type="button" className="btn small" ref={closeButton} data-testid="graph-close" aria-label={t.graph.close} title={t.graph.close} onClick={() => setExpanded(false)}>✕</button>
            : <button type="button" className="btn small" ref={expandButton} data-testid="graph-expand" aria-label={t.graph.expand} title={t.graph.expand} onClick={() => setExpanded(true)}>⤢</button>}
        </div>
        {memories.map((mem, i) => (
          <button key={mem.id} type="button" className={`mgraph-dot${lit.nodes.has(i) ? " woken" : ""}`}
            ref={b => { dots.current[i] = b; }} tabIndex={i === active ? 0 : -1}
            aria-label={mem.summary} aria-describedby={focus === i ? "mgraph-preview" : undefined}
            onPointerEnter={e => { if (e.pointerType === "mouse") show(i); }}
            onPointerLeave={e => { if (e.pointerType === "mouse" && !pinned) hide(); }}
            onFocus={() => show(i)}
            onBlur={e => { if (!preview.current?.contains(e.relatedTarget as Node)) hide(); }}
            onClick={() => press(i)} onKeyDown={e => key(e, i)} />
        ))}
        {m && (
          <div className={`mgraph-preview${pinned ? " pinned" : ""}`} ref={preview} id="mgraph-preview" role="tooltip">
            <strong>{m.summary}</strong>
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
            {pinned && <button type="button" className="btn small primary" onClick={() => onOpen(m.id)}>{t.graph.open}</button>}
          </div>
        )}
      </div>
      {memories.length > 1 && links.length === 0 && real.length === 0 && <p className="muted small">{t.graph.noLinks}</p>}
      <div className="mgraph-foot">
        <p className="muted small">{t.graph.hint} {expanded && t.graph.zoomHint}</p>
        <ul className="mgraph-legend" aria-hidden="true">
          {(Object.keys(COLOR) as Memory["type"][]).map(k => <li key={k}><i style={{ background: `rgb(${COLOR[k]})` }} />{t.types[k]}</li>)}
          <li><i className="line cue" />{t.graph.legendCue}</li>
          <li><i className="line link" />{t.graph.legendLink}</li>
          <li><i className="line contra" />{t.graph.legendContradicts}</li>
        </ul>
      </div>
    </div>
  );
}
