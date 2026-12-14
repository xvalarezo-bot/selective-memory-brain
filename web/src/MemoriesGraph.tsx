import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { api, type Hit, type Memory, type MemoryLink } from "./api";
import { cueLinks, degrees, fit, layoutEdges, realLinks, constellation, frameMatches, pinBox, strengthAlpha, woken } from "./graphLayout";
import { GRAPH_SIZES, linkBatches, type GraphSize } from "./memoryPages";
import type { Strings } from "./i18n";

// A static canvas for the web, accessible buttons over its dots and a small
// set of numbered pins for results. Only the pins pulse. No animation loop
// redraws the background or moves thousands of hit targets at rest.
// Sleeping memories keep a quiet colour by type; waking is the only gold on the stage (styles.css --glow).
const COLOR: Record<Memory["type"], string> = { semantic: "147, 197, 253", episodic: "134, 214, 176", procedural: "196, 181, 253" };
const LIT = "255, 196, 92";
const LINK = "226, 232, 240";
const CONTRA = "248, 113, 113";
const PICK = "#bbaaff";   // the selection colour, bright enough on the night sky
const PAD = 28;
const GAP = 16;     // space between a dot and its preview card
const userCues = (m: Memory) => m.cues.filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text);
const short = (s: string, n = 34) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const radius = (m: Memory) => 2.6 + 3.2 * m.salience + Math.min(2, Math.log2(1 + m.fire_count) * 0.6);
const ZOOM_MIN = 0.5, ZOOM_MAX = 8, ZOOM_STEP = 1.4;
interface Props {
  memories: Memory[]; total: number; t: Strings; onOpen: (id: string) => void;
  hits: Hit[] | null; highlight: string | null; onPick: (id: string) => void;
  size: GraphSize; onSize: (size: GraphSize) => void; loading: boolean;
}

export const MemoriesGraph = memo(function MemoriesGraph({ memories: background, total, t, onOpen, hits, highlight, onPick, size, onSize, loading }: Props) {
  // A match can predate the newest page. Load its actual details, never infer
  // a cue from the query. Keep the result list available if a read fails.
  const outside = useMemo(() => {
    const known = new Set(background.map(m => m.id));
    return hits?.filter(h => !known.has(h.id)) ?? [];
  }, [hits, background]);
  const [extra, setExtra] = useState<{ source: Hit[]; nodes: Memory[] } | null>(null);
  useEffect(() => {
    if (!outside.length) return;
    let live = true;
    Promise.all(outside.map(h => api<Memory>(`/memories/${h.id}`).catch(() => null))).then(rows => {
      if (live) setExtra({ source: outside, nodes: rows.filter((m): m is Memory => m?.status === "active") });
    });
    return () => { live = false; };
  }, [outside]);
  const memories = useMemo(() => extra?.source === outside ? background.concat(extra.nodes) : background, [background, outside, extra]);
  const ids = useMemo(() => memories.map(m => m.id), [memories]);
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
  const layout = useMemo(() => constellation(background.length,
    edges.filter(l => l.a < background.length && l.b < background.length)), [background, edges]);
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
  const pointer = useRef("mouse");
  const kick = useRef<(move?: boolean) => void>(() => {});
  // What the drawing needs from React, read on each frame.
  const view = useRef({ lit, focus: null as number | null, pick: -1, near: new Set<number>(), pos: { px: new Float64Array(0), py: new Float64Array(0) } as { px: Float64Array; py: Float64Array } });
  // Zoom and pan: s is the scale about the picture's middle, then (x, y) moves it.
  const zoom = useRef({ s: 1, x: 0, y: 0, w: 0, h: 0 });
  const previous = useRef({ s: 1, x: 0, y: 0 });
  function isolate(value: boolean) {
    hide();
    if (value) {
      const { s, x, y } = zoom.current;
      previous.current = { s, x, y };
      resetZoom();
    } else {
      Object.assign(zoom.current, previous.current);
      zoomAt(1);
    }
    setOnlyHits(value);
  }
  const expandButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  /** Zooms by `factor` keeping the point (cx, cy) of the picture still. */
  function zoomAt(factor: number, cx?: number, cy?: number) {
    const z = zoom.current;
    const s = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z.s * factor));
    const ox = (cx ?? z.w / 2) - z.w / 2, oy = (cy ?? z.h / 2) - z.h / 2;
    z.x = ox - (ox - z.x) * (s / z.s); z.y = oy - (oy - z.y) * (s / z.s); z.s = s;
    kick.current(true);
  }
  function panBy(dx: number, dy: number) {
    const z = zoom.current;
    z.x += dx; z.y += dy;
    kick.current(true);
  }
  function resetZoom() { Object.assign(zoom.current, { s: 1, x: 0, y: 0 }); kick.current(true); }

  useEffect(() => {
    const near = new Set<number>();
    if (focus !== null) for (const l of edges) { if (l.a === focus) near.add(l.b); if (l.b === focus) near.add(l.a); }
    view.current.focus = focus;
    view.current.near = near;
    kick.current();
  }, [focus, pinned, edges]);
  useEffect(() => {
    view.current.pick = highlight ? ids.indexOf(highlight) : -1;
    const { pick, pos } = view.current;
    const { w, h } = zoom.current;
    if (pick >= 0 && (pos.px[pick] < 0 || pos.px[pick] > w || pos.py[pick] < 0 || pos.py[pick] > h)) resetZoom();
    view.current.lit = lit;
    kick.current();
  }, [highlight, lit, ids]);

  useEffect(() => {
    if (onlyHits) isolate(false);
    else if (hits?.length) resetZoom();
  }, [hits]);

  useEffect(() => {
    const el = canvas.current, box = wrap.current;
    if (!el || !box) return;
    const ctx = (() => { try { return el.getContext("2d"); } catch { return null; } })();
    const n = memories.length;
    // Additional results occupy their own positions. Their presence must
    // never change the scale or placement of the background.
    const base = background.length;
    let w = 0, h = 0, frame = 0, visible = true;
    let dirty = true;
    const size = () => {
      const r = box.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2);
      w = Math.max(1, r.width); h = Math.max(1, r.height); dirty = true;
      zoom.current.w = w; zoom.current.h = h;
      if (ctx) { el.width = Math.round(w * d); el.height = Math.round(h * d); ctx.setTransform(d, 0, 0, d, 0, 0); }
    };

    // Move the invisible buttons (and an open preview) onto their dots.
    const place = () => {
      const z = zoom.current;
      if (dirty) {
        const field = fit(layout, w, h - 86, PAD);
        const px = new Float64Array(n), py = new Float64Array(n);
        px.set(field.px); py.set(field.py);
        for (let i = base; i < n; i++) {
          const a = (i - base) * 2.399963;
          px[i] = w * (.5 + .29 * Math.cos(a));
          py[i] = (h - 86) * (.5 + .3 * Math.sin(a));
        }
        if (isolated) frameMatches({ px, py }, view.current.lit.nodes, w, h - 86);
        for (let i = 0; i < n; i++) {
          px[i] = (px[i] - w / 2) * z.s + w / 2 + z.x;
          py[i] = (py[i] - (h - 86) / 2) * z.s + h / 2 + z.y;
          const b = dots.current[i];
          if (b) b.style.transform = `translate(${px[i]}px, ${py[i]}px)`;
        }
        view.current.pos = { px, py };
        dirty = false;
      }
      const pos = view.current.pos;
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

    const paint = () => {
      const { px, py } = view.current.pos;
      const { lit: wake, focus: f, near, pick } = view.current;
      const visibleNode = (i: number) => !isolated || wake.nodes.has(i);
      const density = Math.min(1, Math.sqrt(w * h / (Math.max(n, 1) * 2300)) * zoom.current.s);
      const dotRadius = (i: number) => wake.nodes.has(i) ? (i === pick ? 7 : 5) : Math.max(.8, radius(memories[i]) * density);
      const taken = [
        { x: 0, y: 0, width: w, height: 51 },
        { x: 0, y: h - 51, width: w, height: 51 },
        ...Array.from(wake.nodes, i => ({ x: px[i] - 9, y: py[i] - 9, width: 18, height: 18 })),
      ];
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
      if (!ctx) return;
      const quiet = wake.nodes.size > 0 || f !== null;    // something is lit: the rest goes dim
      ctx.clearRect(0, 0, w, h);

      ctx.setLineDash([2, 3]);
      links.forEach((l, k) => {
        if (!visibleNode(l.a) || !visibleNode(l.b)) return;
        const hot = wake.links.has(k);
        const touched = f !== null && (l.a === f || l.b === f);
        ctx.lineWidth = hot ? 1.8 : touched ? 1.4 : 1;
        ctx.strokeStyle = hot ? `rgba(${LIT}, 0.9)`
          : touched ? "rgba(214, 224, 255, 0.75)"
          : `rgba(100, 141, 165, ${quiet ? 0.31 : 0.48})`;
        ctx.beginPath(); ctx.moveTo(px[l.a], py[l.a]); ctx.lineTo(px[l.b], py[l.b]); ctx.stroke();
      });
      ctx.setLineDash([]);

      // Real links: solid, over the cue lines; contradicts in red and dashed;
      // an arrow at the far end when the link has a direction.
      for (const l of real) {
        const touched = f !== null && (l.a === f || l.b === f);
        if (!visibleNode(l.a) || !visibleNode(l.b)) continue;
        const hot = wake.nodes.has(l.a) && wake.nodes.has(l.b);
        const rgb = l.type === "contradicts" ? CONTRA : hot ? LIT : LINK;
        const alpha = touched || hot ? 0.95 : quiet ? 0.35 : 0.7;
        ctx.strokeStyle = `rgba(${rgb}, ${alpha})`;
        ctx.fillStyle = ctx.strokeStyle;
        ctx.lineWidth = touched ? 2.2 : 1.6;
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
      function drawDot(i: number) {
        if (!ctx || px[i] < -40 || py[i] < -40 || px[i] > w + 40 || py[i] > h + 40) return;
        const m = memories[i];
        const r = dotRadius(i);
        const awake = wake.nodes.has(i);
        if (awake) {
          const R = r * 5;
          const halo = ctx.createRadialGradient(px[i], py[i], 0, px[i], py[i], R);
          halo.addColorStop(0, `rgba(${LIT}, 0.5)`);
          halo.addColorStop(1, `rgba(${LIT}, 0)`);
          ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(px[i], py[i], R, 0, Math.PI * 2); ctx.fill();
        }
        const dim = quiet && !awake && i !== f && !near.has(i);
        // Strength shows as brightness: strong memories glow, fading ones dim.
        const bright = strengthAlpha(m.strength);
        if (!awake && m.strength >= 0.7) {
          ctx.fillStyle = `rgba(${COLOR[m.type]}, 0.11)`;
          ctx.beginPath(); ctx.arc(px[i], py[i], r * 2, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = awake ? `rgba(255, 214, 130, 1)` : `rgba(${COLOR[m.type]}, ${dim ? 0.75 * bright : bright})`;
        ctx.beginPath(); ctx.arc(px[i], py[i], awake ? r + 1.5 : r, 0, Math.PI * 2); ctx.fill();
        if (awake) {
          ctx.fillStyle = "#fff7d9"; ctx.beginPath(); ctx.arc(px[i], py[i], r * .54, 0, Math.PI * 2); ctx.fill();
        }
        if (i === view.current.pick) { ctx.strokeStyle = awake ? "#ffdb95" : PICK; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(px[i], py[i], r + 5, 0, Math.PI * 2); ctx.stroke(); }
        if (i === f) { ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(px[i], py[i], r + 3.5, 0, Math.PI * 2); ctx.stroke(); }
      }

      if (!isolated) for (let i = 0; i < n; i++) if (!wake.nodes.has(i)) drawDot(i);
      for (const i of wake.nodes) drawDot(i);
    };

    const render = () => {
      frame = 0;
      place();
      paint();
    };
    kick.current = (move = false) => {
      dirty ||= move;
      if (!frame && visible) {
        if (ctx) frame = requestAnimationFrame(render);
        else render();
      }
    };

    size();
    render();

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
  }, [memories, links, layout, real, isolated, ids, background]);

  const zoomAtRef = useRef(zoomAt);
  zoomAtRef.current = zoomAt;

  // A new set of memories can leave the preview pointing past the end.
  useEffect(() => { setFocus(null); setPinned(false); setActive(0); resetZoom(); }, [background]); // eslint-disable-line react-hooks/exhaustive-deps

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

  // Dragging the picture moves it; two fingers pinch to zoom. A press that
  // does not move closes an open preview, as before.
  const drag = useRef<{ pointers: Map<number, { x: number; y: number }>; moved: boolean; pinch: number }>({ pointers: new Map(), moved: false, pinch: 0 });
  const local = (e: { clientX: number; clientY: number }) => {
    const r = wrap.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  function down(e: PointerEvent<HTMLDivElement>) {
    pointer.current = e.pointerType;
    if (e.target !== canvas.current && !(e.target as Element).closest(".mgraph-dot")) return;
    // On the page a finger scrolls; in full screen it moves the picture.
    if (e.pointerType === "touch" && !expanded) {
      drag.current.moved = false;
      if (e.target === canvas.current) hide();
      return;
    }
    const d = drag.current;
    d.pointers.set(e.pointerId, local(e));
    if (d.pointers.size === 1) d.moved = false;
    if (d.pointers.size === 2) { const [a, b] = [...d.pointers.values()]; d.pinch = Math.hypot(a.x - b.x, a.y - b.y); }
    try { (e.target as HTMLElement).setPointerCapture?.(e.pointerId); } catch { /* not every browser */ }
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
    if (d.pointers.size === 0 && !d.moved && e.target === canvas.current) hide();
    if (d.pointers.size < 2) d.pinch = 0;
  }

  function show(i: number) { setFocus(i); setActive(i); }
  function hide() { setFocus(null); setPinned(false); }
  function press(i: number) {
    // On a phone the first tap previews; a second tap on the same memory opens it.
    if (pointer.current === "touch" && !(pinned && focus === i)) { show(i); setPinned(true); return; }
    if (expanded) setExpanded(false);
    onOpen(ids[i]);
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

  const m = focus !== null && shown(focus) ? memories[focus] : null;
  const hit = m && hits?.find(x => x.id === m.id);
  const focusLinks = focus === null ? [] : real.filter(l => l.a === focus || l.b === focus);
  const tabStop = shown(active) && active < ids.length ? active : isolated ? [...lit.nodes][0] : 0;

  // Delegate interactions to the wrapper. A hover or selection should
  // change two attributes, not reconcile 10,000 buttons and ref callbacks.
  const targets = useMemo(() => memories.map((mem, i) => (!isolated || lit.nodes.has(i)) && (
    <button key={mem.id} type="button" className={`mgraph-dot${lit.nodes.has(i) ? " woken" : ""}`}
      ref={b => { dots.current[i] = b; }} data-index={i} tabIndex={-1} aria-label={mem.summary} />
  )), [memories, isolated, lit]);
  const dotIndex = (e: { target: EventTarget }) => Number((e.target as HTMLElement).dataset.index);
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

  return (
    <div className={`mgraph${expanded ? " expanded" : ""}`} data-testid="memory-graph"
      {...(expanded ? { role: "dialog", "aria-modal": true, "aria-label": t.graph.expanded } : {})}>
      {extra?.source === outside && extra.nodes.length < outside.length &&
        <p className="error" role="alert">{t.graph.missing}</p>}
      {linksError && <div className="error row-with-action" role="alert" data-testid="links-error">
        <span>{t.graph.linksError(linksError)}</span>
        <button type="button" className="btn small" onClick={() => setLinksTry(n => n + 1)}>{t.graph.linksRetry}</button>
      </div>}
      <div className="mgraph-stage" ref={wrap} role="group" aria-label={t.graph.label}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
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
        <div className="mgraph-zoom">
          <button type="button" className="btn small" aria-label={t.graph.zoomOut} title={t.graph.zoomOut} onClick={() => zoomAt(1 / ZOOM_STEP)}>−</button>
          <button type="button" className="btn small" onClick={resetZoom}>{t.graph.zoomReset}</button>
          <button type="button" className="btn small" aria-label={t.graph.zoomIn} title={t.graph.zoomIn} onClick={() => zoomAt(ZOOM_STEP)}>+</button>
        </div>
        <div className="graph-targets"
          onPointerOver={e => { if (e.pointerType === "mouse" && !drag.current.pointers.size) show(dotIndex(e)); }}
          onPointerOut={e => { if (e.pointerType === "mouse" && !pinned) hide(); }}
          onFocus={e => show(dotIndex(e))}
          onBlur={e => { if (!preview.current?.contains(e.relatedTarget as Node)) hide(); }}
          onClick={e => { if (!e.detail || !drag.current.moved) press(dotIndex(e)); }}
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
            {pinned && <button type="button" className="btn small primary" onClick={() => { setExpanded(false); onOpen(m.id); }}>{t.graph.open}</button>}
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
      {!isolated && memories.length > 1 && links.length === 0 && real.length === 0 && <p className="muted small">{t.graph.noLinks}</p>}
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
