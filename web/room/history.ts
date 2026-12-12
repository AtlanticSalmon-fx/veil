// What the chat shows of the room's messages: thread replies kept in their
// threads, blocked people left out, and only the newest part drawn, with
// more drawn (and read from the device) when scrolling up.
import { computed, nextTick, ref, watch, type ComputedRef, type Ref } from "vue";
import { dmPeer, hiddenFrom, ui, type RoomEntry } from "../session.js";
import type { ClientRef } from "./types.js";

export function useHistory(c: ClientRef, entry: ComputedRef<RoomEntry | undefined>, scroller: Ref<HTMLElement | undefined>) {
  /** Everything in the room, thread replies included; not from people I blocked (session/blocks.ts). */
  const allMessages = computed(() => (void ui.tick, (c.value?.messages ?? []).filter((m) => !hiddenFrom(m))));
  /** Replies of each thread, by the id of the message it hangs off. */
  const threads = computed(() => {
    const t = new Map<string, typeof allMessages.value>();
    for (const m of allMessages.value) {
      if (!m.th || m.kind === "system") continue;
      const list = t.get(m.th.id);
      if (list) list.push(m);
      else t.set(m.th.id, [m]);
    }
    return t;
  });
  /**
   * The main chat: thread replies stay in their thread. When the message a
   * thread hangs off is not on this device (I joined later), its first reply
   * stands in for it here, so the thread can still be found.
   */
  const mainList = computed(() => {
    const all = allMessages.value;
    // (A recalled message is no longer there to hang a thread off.)
    const ids = new Set(all.filter((m) => m.kind !== "system").map((m) => m.id));
    const dm = !!dmPeer(entry.value);
    return all.filter((m) => {
      if (m.th) return !ids.has(m.th.id) && threads.value.get(m.th.id)?.[0] === m;
      // A one-to-one chat has no "X invited Y to the group" to tell.
      return !(dm && m.kind === "system" && /邀请 .+ 加入了群聊$| invited .+ to the group$/.test(m.text));
    });
  });
  /**
   * What is drawn: the newest part of the main chat. Scrolling to the top
   * draws more, reading older messages from the device when all in memory
   * are drawn (loadOlder). Drawing thousands at once made opening a long
   * chat, and every new message in it, take seconds on a phone
   * (scripts/history-bench.ts).
   */
  const SHOW_STEP = 60;
  const shown = ref(SHOW_STEP);
  const messages = computed(() => mainList.value.slice(-shown.value));
  /** Older ones to draw: in memory, or still to be read. */
  const moreAbove = computed(() => (void ui.tick, mainList.value.length > shown.value || !!c.value?.hasOlder));
  const loadingOlder = ref(false);
  // New messages at the bottom. Reading further up: the ones on screen stay
  // drawn (what is being read must not move). At the bottom: the oldest drawn
  // make way, so a long session does not draw ever more.
  watch(
    () => [mainList.value.length, mainList.value.at(-1)?.id] as const,
    ([n, last], before) => {
      const el = scroller.value;
      const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      if (before && last !== before[1] && n > before[0] && !atBottom) shown.value += n - before[0];
    },
  );
  /** Draw more above, keeping what is on screen where it is. */
  async function showMore() {
    const el = scroller.value;
    if (loadingOlder.value || !el || !moreAbove.value) return;
    loadingOlder.value = true;
    try {
      if (mainList.value.length <= shown.value) await c.value?.loadOlder();
      const fromBottom = el.scrollHeight - el.scrollTop;
      shown.value += SHOW_STEP;
      await nextTick();
      el.scrollTop = el.scrollHeight - fromBottom;
    } catch (e) {
      console.warn("older messages", e);
    } finally {
      loadingOlder.value = false;
    }
  }
  function onScroll() {
    if (scroller.value && scroller.value.scrollTop < 400) void showMore();
  }
  /** Make sure these messages are read and drawn (a quote, a search result, a pin...). */
  async function reveal(ids: string[]) {
    const cl = c.value;
    if (!cl) return;
    for (const id of ids) if (!cl.messages.some((m) => m.id === id) && cl.has(id)) await cl.loadBack(id).catch((e) => console.warn("older messages", e));
    await nextTick();
    const list = mainList.value;
    let first = list.length;
    for (const id of ids) {
      const i = list.findIndex((m) => m.id === id);
      if (i >= 0 && i < first) first = i;
    }
    // A few above it too, for context.
    if (first < list.length - shown.value) shown.value = list.length - first + 10;
    await nextTick();
  }
  return { allMessages, threads, mainList, messages, onScroll, reveal };
}
