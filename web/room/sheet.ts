// Actions on a phone: holding a message brings its actions up in a sheet
// from the bottom (MessageActions.vue). On a wide screen with a mouse they
// sit beside the bubble instead, shown on hover; a tap there marks the
// message (`tapped`) so they show on touch screens too.
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { onHold, sheetMode } from "../longpress.js";
import type { Msg } from "./types.js";

export function useActionSheet(o: {
  byId: ComputedRef<Map<string, Msg>>;
  /** The message list (template ref). */
  logEl: Ref<HTMLElement | undefined>;
  input: Ref<HTMLTextAreaElement | undefined>;
  tapped: Ref<string>;
  /** What each action of the sheet (MessageActions.vue `key`) does. */
  actions: Record<string, (m: Msg) => unknown>;
  react: (m: Msg, emoji: string) => unknown;
}) {
  /** Id of the message whose sheet is open. */
  const sheet = ref("");
  const sheetMsg = computed(() => {
    const m = sheet.value ? o.byId.value.get(sheet.value) : undefined;
    return m && m.kind !== "system" ? m : undefined;
  });
  // Recalled or disappeared while the sheet was open.
  watch(sheetMsg, (m) => !m && (sheet.value = ""));
  onHold(o.logEl, "li[data-id] .bubble", (el) => {
    o.input.value?.blur(); // the keyboard would cover half the sheet
    sheet.value = el.closest<HTMLElement>("li[data-id]")?.dataset.id ?? "";
  });
  function tapBubble(m: Msg) {
    // A narrow window with a mouse: there is nothing to hold with, a click opens the sheet.
    if (sheetMode()) return void (!window.matchMedia("(pointer: coarse)").matches && (sheet.value = m.id));
    o.tapped.value = o.tapped.value === m.id ? "" : m.id;
  }
  function sheetPick(key: string) {
    const m = sheetMsg.value;
    sheet.value = "";
    if (m) o.actions[key]?.(m);
  }
  function sheetReact(emoji: string) {
    const m = sheetMsg.value;
    sheet.value = "";
    if (m) o.react(m, emoji);
  }
  return { sheet, sheetMsg, tapBubble, sheetPick, sheetReact };
}
