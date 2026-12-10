// Read receipts under my own messages.
import { computed, ref, type ComputedRef } from "vue";
import { readersOf, ui } from "../session.js";
import { $t } from "../i18n/index.js";
import type { ClientRef, Msg } from "./types.js";

export function useReceipts(c: ClientRef, messages: ComputedRef<Msg[]>, isMine: (m: Msg) => boolean) {
  const others = computed(() => (void ui.tick, (c.value?.members.length ?? 1) - 1));
  const readers = (m: Msg) => (void ui.tick, c.value ? readersOf(c.value, m) : []);
  /**
   * Which of my messages show a receipt line: the newest one anyone has read,
   * and older ones only where more people have read them than the next.
   */
  const receiptAt = computed(() => {
    void ui.tick;
    const show = new Set<string>();
    let later = 0; // readers of my next (newer) message
    for (let i = messages.value.length; i-- > 0; ) {
      const m = messages.value[i];
      if (!isMine(m)) continue;
      const n = readers(m).length;
      if (n > later) show.add(m.id);
      later = n;
    }
    return show;
  });
  function receiptText(m: Msg) {
    const n = readers(m).length;
    return others.value <= 1 ? $t("已读") : n >= others.value ? $t("全部已读") : $t("{n} 人已读", { n });
  }
  /** The receipt opened to list who read it. */
  const receiptOpen = ref("");
  return { others, readers, receiptAt, receiptText, receiptOpen };
}
