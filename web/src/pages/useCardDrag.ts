import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

/** Only the grip captures touch. The card body still scrolls the page.
 * Preview with transforms so the captured button stays mounted until drop. */
export function useCardDrag(order: string[], enabled: boolean, move: (from: number, to: number) => void) {
  const cancel = useRef<(() => void) | null>(null);
  const dragged = useRef(false);
  useEffect(() => () => cancel.current?.(), [order, enabled]);

  function start(e: ReactPointerEvent<HTMLButtonElement>, from: number) {
    if (!enabled || !e.isPrimary || e.button !== 0 || cancel.current) return;
    const grip: HTMLButtonElement = e.currentTarget;
    const cards = Array.from(grip.closest(".todo-stack")!.children) as HTMLElement[];
    const card = cards[from];
    const boxes = cards.map(el => el.getBoundingClientRect());
    const stride = boxes[from].height + boxes[1].top - boxes[0].bottom;
    const min = boxes[0].top - boxes[from].top, max = boxes[boxes.length - 1].bottom - boxes[from].bottom;
    const startY = e.clientY, scroll = window.scrollY, pointer = e.pointerId;
    let y = startY, target = from, frame = 0;
    dragged.current = false;
    grip.setPointerCapture(pointer);

    function preview() {
      const offset = y - startY + window.scrollY - scroll;
      // Keep the dragged card from growing the scrollable area at the bottom.
      card.style.transform = `translateY(${Math.max(min, Math.min(max, offset))}px)`;
      // Use the pointer, not the centre of a potentially very tall card.
      const point = startY + offset;
      let next = from;
      while (next > 0 && point <= boxes[next - 1].bottom - 12) next--;
      while (next < boxes.length - 1 && point >= boxes[next + 1].top + 12) next++;
      if (next === target) return;
      target = next;
      cards.forEach((el, i) => {
        if (i === from) return;
        const shift = i >= target && i < from ? stride : i > from && i <= target ? -stride : 0;
        el.style.transform = shift ? `translateY(${shift}px)` : "";
      });
    }

    function autoScroll() {
      const step = y < 90 ? -12 : y > window.innerHeight - 90 ? 12 : 0;
      if (step) {
        window.scrollBy(0, step);
        preview();
      }
      frame = requestAnimationFrame(autoScroll);
    }

    function track(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      y = event.clientY;
      if (!dragged.current) {
        if (Math.abs(y - startY) < 5) return;
        dragged.current = true;
        card.classList.add("dragging");
        frame = requestAnimationFrame(autoScroll);
      }
      preview();
    }

    const controller = new AbortController();
    const options = { signal: controller.signal };
    function stop() {
      controller.abort();
      cancelAnimationFrame(frame);
      cancel.current = null;
      card.classList.remove("dragging");
      cards.forEach(el => el.style.transform = "");
      if (grip.hasPointerCapture(pointer)) grip.releasePointerCapture(pointer);
    }
    cancel.current = stop;
    grip.addEventListener("pointermove", track, options);
    grip.addEventListener("pointerup", event => {
      if (event.pointerId !== pointer) return;
      track(event);
      stop();
      if (target !== from) move(from, target);
    }, options);
    grip.addEventListener("lostpointercapture", stop, options);
    grip.addEventListener("pointercancel", stop, options);
    window.addEventListener("keydown", event => { if (event.key === "Escape") stop(); }, options);
    window.addEventListener("blur", stop, options);
    window.addEventListener("resize", stop, options);
  }

  return { start, dragged };
}
