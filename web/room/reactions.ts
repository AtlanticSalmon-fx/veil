// Emoji reactions under a message. The emoji are the member's own content
// (like the text of a message); the button that opens the picker is a line
// icon like the rest.
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { guard, nameOf, ui } from "../session.js";
import { $t, listJoin } from "../i18n/index.js";
import type { ClientRef, Msg } from "./types.js";

export const REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "😢", "🙏", "👀", "✅", "🔥", "👏", "🤔", "😅", "🥳", "💯", "👌"];

export function useReactions(c: ClientRef) {
  /** Id of the message whose emoji picker is open. */
  const picking = ref("");
  const reactionsOf = (m: Msg) =>
    Object.entries(m.reactions ?? {}).map(([emoji, users]) => ({
      emoji,
      n: users.length,
      mine: users.includes(ui.me?.name ?? ""),
      who: listJoin(users.map((u) => (u === ui.me?.name ? $t("你") : nameOf(c.value!, u)))),
    }));
  const react = guard(async (m: Msg, emoji: string) => {
    picking.value = "";
    const mine = m.reactions?.[emoji]?.includes(ui.me?.name ?? "");
    await c.value!.react(m.id, emoji, !mine);
  });
  const closePicker = (e: Event) => {
    if (picking.value && !(e.target as HTMLElement).closest?.(".picker, .add-react")) picking.value = "";
  };
  onMounted(() => document.addEventListener("click", closePicker));
  onBeforeUnmount(() => document.removeEventListener("click", closePicker));
  async function openPicker(id: string) {
    picking.value = picking.value === id ? "" : id;
    await nextTick();
    document.querySelector(`#log li[data-id="${CSS.escape(id)}"] .picker`)?.scrollIntoView({ block: "nearest" });
  }
  return { picking, reactionsOf, react, openPicker };
}
