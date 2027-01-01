import { createContext, useEffect, useState } from "react";
import { newCamera, advance, IDLE_MS, skyHash, type Camera } from "./memorySky";

// One set per signed-in session. Contains only camera coordinates and the number
// that shapes this account's own sky, no memory data.
export const newCameras = (account = "") => ({ seed: skyHash(account), active: newCamera(), archived: newCamera(), recall: newCamera() });
export const SkyCameras = createContext<ReturnType<typeof newCameras> | null>(null);

const KEY = "memorySkyMotion";
const preference = () => {
  try { return localStorage.getItem(KEY) !== "off"; } catch { return true; }
};

export function useSkyMotion() {
  const [enabled, setEnabled] = useState(preference);
  const [media] = useState(() => typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null);
  const [reduced, setReduced] = useState(() => !!media?.matches);
  useEffect(() => {
    const update = () => setReduced(!!media?.matches);
    const sync = (e: StorageEvent) => { if (!e.key || e.key === KEY) setEnabled(preference()); };
    update();
    media?.addEventListener?.("change", update);
    window.addEventListener("storage", sync);
    return () => {
      media?.removeEventListener?.("change", update);
      window.removeEventListener("storage", sync);
    };
  }, [media]);
  function toggle() {
    if (reduced) return;
    try { localStorage.setItem(KEY, enabled ? "off" : "on"); } catch { /* current view only */ }
    setEnabled(!enabled);
  }
  return { enabled: enabled && !reduced, reduced, toggle };
}

// Lines start off: the whole web of link lines draws only after the owner turns
// it on, and the choice is kept on this device. Stores only "on" or "off".
const LINES_KEY = "memorySkyLines";
const linesPreference = () => {
  try { return localStorage.getItem(LINES_KEY) === "on"; } catch { return false; }
};

export function useSkyLines() {
  const [shown, setShown] = useState(linesPreference);
  useEffect(() => {
    const sync = (e: StorageEvent) => { if (!e.key || e.key === LINES_KEY) setShown(linesPreference()); };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  function toggle() {
    try { localStorage.setItem(LINES_KEY, shown ? "off" : "on"); } catch { /* current view only */ }
    setShown(!shown);
  }
  return { shown, toggle };
}

/** Run frames only for visible motion or a requested repaint. While exploring
 * there is a single wake-up timer, never a 30-second polling loop. */
export function driveSky(box: HTMLElement, camera: Camera, enabled: boolean,
  draw: (dt: number, flying: boolean) => boolean, resume: () => void) {
  let frame = 0, timer = 0, last = 0;
  let onScreen = true, visible = !document.hidden;
  const pointers = new Set<number>();
  const blocked = () => pointers.size > 0 || !enabled;
  let waiting = false;
  function tick(now: number) {
    frame = 0;
    if (!visible || document.hidden) return;
    const dt = last ? Math.min(60, now - last) : 0;
    last = now;
    const flying = !blocked() && !waiting;
    if (flying) advance(camera, now, dt);
    const more = draw(dt, flying);
    if (more || flying) kick();
    else last = 0;
  }
  function kick() {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(tick);
  }
  function schedule() {
    window.clearTimeout(timer);
    if (!visible || blocked()) return;
    const delay = camera.resume - performance.now();
    waiting = delay > 0;
    if (waiting) timer = window.setTimeout(schedule, Math.ceil(delay));
    else {
      resume();
      kick();
    }
  }
  function hold() {
    waiting = true;
    camera.resume = performance.now() + IDLE_MS;
    schedule();
  }
  function activity(e: Event) {
    if (e.type === "blur") {
      if (!pointers.size) return;
      pointers.clear();
    }
    if (e.type === "pointerdown") pointers.add((e as PointerEvent).pointerId);
    if (e.type === "pointerup" || e.type === "pointercancel") pointers.delete((e as PointerEvent).pointerId);
    hold();
  }
  function update() {
    visible = onScreen && !document.hidden;
    last = 0;
    if (!visible) {
      cancelAnimationFrame(frame); frame = 0;
      window.clearTimeout(timer);
      pointers.clear();
    } else { kick(); schedule(); }
  }
  const io = typeof IntersectionObserver === "function" ? new IntersectionObserver(([e]) => {
    onScreen = e.isIntersecting;
    update();
  }) : null;
  io?.observe(box);
  document.addEventListener("visibilitychange", update);
  const events = ["pointerdown", "pointerup", "pointercancel", "keydown", "input", "wheel"];
  if (enabled) {
    for (const name of events) document.addEventListener(name, activity, { capture: true, passive: true });
    window.addEventListener("blur", activity);
    box.addEventListener("pointermove", activity, { passive: true });
    schedule();
  }
  return { kick, hold, stop() {
    visible = false;
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    io?.disconnect();
    document.removeEventListener("visibilitychange", update);
    for (const name of events) document.removeEventListener(name, activity, true);
    window.removeEventListener("blur", activity);
    box.removeEventListener("pointermove", activity);
  } };
}
