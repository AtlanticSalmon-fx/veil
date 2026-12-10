// Phones: a message's actions come up in a sheet from the bottom when the
// message is held (docs/mobile-audit.md, M5 and M19), instead of sitting in a
// row beside the bubble, where they squeezed it to half its width.
import { onBeforeUnmount, onMounted, type Ref } from "vue";

/** The same condition as the CSS that hides the row beside the bubble. */
const SHEET = "(max-width: 720px), (pointer: coarse)"; // includes a phone on its side (web/layout.ts)
/** Whether actions go in the bottom sheet here: a narrow window or a touch screen. */
export const sheetMode = () => window.matchMedia(SHEET).matches;

const HOLD_MS = 450;
/** A finger that moves further than this is scrolling, not holding. */
const SLOP = 10;

/**
 * Call `open` with the element matching `selector` that was held inside
 * `root`. Holding is a finger kept still for a moment; a right click, and the
 * context menu Android raises on its own long press, count too. Only where
 * `sheetMode()` holds: elsewhere the browser's own menu is left alone.
 */
export function onHold(root: Ref<HTMLElement | undefined>, selector: string, open: (el: HTMLElement) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let x = 0;
  let y = 0;
  /** The hold fired during this touch: the lift that ends it must not click. */
  let fired = false;
  const target = (e: Event) => {
    const t = e.target as HTMLElement | null;
    // Fields and players inside a message keep their own long press.
    if (!t?.closest || t.closest("input, textarea, audio, video")) return null;
    return t.closest<HTMLElement>(selector);
  };
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  function fire(el: HTMLElement) {
    clear();
    if (fired) return;
    fired = true;
    getSelection()?.removeAllRanges();
    try {
      navigator.vibrate?.(8);
    } catch {
      // not allowed before the page was touched, or not there at all
    }
    open(el);
  }
  function start(e: TouchEvent) {
    clear();
    fired = false;
    if (e.touches.length !== 1 || !sheetMode()) return;
    const el = target(e);
    if (!el) return;
    ({ clientX: x, clientY: y } = e.touches[0]);
    timer = setTimeout(() => fire(el), HOLD_MS);
  }
  function move(e: TouchEvent) {
    const t = e.touches[0];
    if (timer && (!t || Math.hypot(t.clientX - x, t.clientY - y) > SLOP)) clear();
  }
  function end(e: TouchEvent) {
    clear();
    // The sheet is now under the finger: without this the lift would become a
    // click on its backdrop and close it at once.
    if (fired && e.cancelable) e.preventDefault();
  }
  function menu(e: MouseEvent) {
    if (!sheetMode()) return;
    const el = target(e);
    if (!el) return;
    e.preventDefault();
    const touching = fired || !!timer;
    fire(el);
    // A right click has no lift to wait for.
    if (!touching) fired = false;
  }
  onMounted(() => {
    const el = root.value;
    if (!el) return;
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: true });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", clear);
    el.addEventListener("contextmenu", menu);
  });
  onBeforeUnmount(() => {
    clear();
    const el = root.value;
    if (!el) return;
    el.removeEventListener("touchstart", start);
    el.removeEventListener("touchmove", move);
    el.removeEventListener("touchend", end);
    el.removeEventListener("touchcancel", clear);
    el.removeEventListener("contextmenu", menu);
  });
}
