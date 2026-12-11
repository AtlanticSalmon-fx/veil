// Keeping the newest message in view. If it was in view, it stays in view
// when a message arrives, when the space for messages changes (the keyboard
// came up, a bar appeared) and when what is in the chat grows without a new
// message (an AI answer being written out, a picture that finished loading,
// the "sent to AI" marks under the messages an AI answer used).
import { nextTick, onBeforeUnmount, onMounted, type Ref } from "vue";

export function useStickyBottom(scroller: Ref<HTMLElement | undefined>, log: Ref<HTMLElement | undefined>, startAtBottom: boolean) {
  let nearBottom = startAtBottom;
  function atBottom(within = 80) {
    const el = scroller.value;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < within;
  }
  /** Scroll to the newest message if it was in view (or always, with `force`). */
  async function scrollDown(force = false) {
    const stick = force || nearBottom || atBottom();
    await nextTick();
    if (stick && scroller.value) {
      scroller.value.scrollTop = scroller.value.scrollHeight;
      nearBottom = true;
    }
  }
  let sizeWatch: ResizeObserver | undefined;
  onMounted(() => {
    const el = scroller.value;
    if (!el || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    // Only a move up lets go of the bottom. The browser also scrolls on its own:
    // when something above what is on screen grows (marks added under messages
    // sent to the AI), it moves down by that much to keep the screen still, and
    // what grew on screen pushes the newest message out of view. That scroll
    // event comes before the growth is seen below, so judging by the distance
    // alone would let go of the bottom then, and the answer would sit off screen.
    let top = el.scrollTop;
    el.addEventListener(
      "scroll",
      () => {
        const up = el.scrollTop < top;
        top = el.scrollTop;
        nearBottom = up ? atBottom() : nearBottom || atBottom();
      },
      { passive: true },
    );
    sizeWatch = new ResizeObserver(() => {
      // Only when the height changed: the first call, and a jump to an older message, are not that.
      if (el.clientHeight === height) return;
      height = el.clientHeight;
      if (nearBottom) el.scrollTop = el.scrollHeight;
    });
    sizeWatch.observe(el);
  });
  onBeforeUnmount(() => sizeWatch?.disconnect());
  let growWatch: ResizeObserver | undefined;
  onMounted(() => {
    const el = scroller.value;
    if (!el || !log.value || typeof ResizeObserver === "undefined") return;
    growWatch = new ResizeObserver(() => {
      if (nearBottom && !atBottom(1)) el.scrollTop = el.scrollHeight;
    });
    growWatch.observe(log.value);
  });
  onBeforeUnmount(() => growWatch?.disconnect());
  return { scrollDown };
}
