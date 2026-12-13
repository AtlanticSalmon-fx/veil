// The message box: its draft, sending, editing one of my messages in it,
// answering a message, and its keys (Enter, Esc, the @ list's arrows).
// RoomView.vue owns the state the message list shares with it (`editing`,
// `replyTo`, `tapped`); this is what acts on it.
import { nextTick, watch, onBeforeUnmount, type ComputedRef, type Ref } from "vue";
import { flushDrafts, guard, setDraft, ui } from "../session.js";
import { containsRecoveryPhrase } from "../../src/shared/recovery.js";
import { isAiMention } from "../../src/client/ai.js";
import { hasAllTag } from "../../src/client/veil.js";
import { enterSends } from "../viewport.js";
import { $t } from "../i18n/index.js";
import type { Cand } from "./mentions.js";
import type { ClientRef, Msg } from "./types.js";

export function useComposer(o: {
  id: string;
  c: ClientRef;
  text: Ref<string>;
  input: Ref<HTMLTextAreaElement | undefined>;
  /** Id of my message being edited: its text is in the input until sent or cancelled. */
  editing: Ref<string>;
  /** Id of the message being answered (shown above the input until sent or dismissed). */
  replyTo: Ref<string>;
  /** The message whose actions show on a touch screen. */
  tapped: Ref<string>;
  byId: ComputedRef<Map<string, Msg>>;
  aiOn: ComputedRef<boolean>;
  peer: ComputedRef<string>;
  /** The @AI text waiting for confirmation (AiConfirm.vue). */
  asking: Ref<string>;
  mentions: {
    mentioned: Map<string, string>;
    mentionedIn: (text: string) => string[];
    pick: Ref<{ start: number; query: string; index: number } | null>;
    cands: ComputedRef<Cand[]>;
    choose: (m: Cand) => void;
  };
  formatKey: (e: KeyboardEvent) => boolean;
  scrollDown: (force?: boolean) => void;
}) {
  const { id, c, text, input, editing, replyTo, tapped, byId } = o;
  const { mentioned, mentionedIn, pick, cands, choose } = o.mentions;

  // What I typed here and did not send is still there when I come back (session/drafts.ts).
  /** The draft, put aside while the input holds a message being edited. */
  let draftAside = "";
  watch(text, (v) => !editing.value && setDraft(id, v));
  onBeforeUnmount(flushDrafts);
  // Opened straight from a link while this device's drafts were still being read.
  watch(() => ui.drafts[id], (d) => d && !text.value && !editing.value && (text.value = d));
  // A reply typed into a notification that could not be sent there (appFeatures.ts).
  watch(() => ui.draft, (d) => {
    if (d?.room !== id) return;
    text.value = text.value ? `${text.value}\n${d.text}` : d.text;
    ui.draft = null;
  }, { immediate: true });

  // The input grows with its text, up to a few lines.
  watch(text, async () => {
    await nextTick();
    const el = input.value;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 160) + "px";
  });

  const send = guard(async () => {
    const v = text.value.trim();
    if (!v || !c.value) return;
    if (containsRecoveryPhrase(v)) throw new Error($t("这条消息里有一整串恢复密钥，已经拦下，没有发出。恢复密钥只抄在纸上，不要发给任何人。"));
    if (editing.value) {
      const m = byId.value.get(editing.value);
      const at = mentionedIn(v);
      const id = editing.value;
      cancelEdit();
      if (m && v !== m.text) await c.value.editText(id, v, at);
      return;
    }
    if (isAiMention(v)) {
      if (!o.aiOn.value) throw new Error(c.value.role === "owner" ? $t("本群还没开启 @AI：在「成员」里打开") : $t("群主没有开启本群的 @AI"));
      o.asking.value = v; // confirm first: this leaves the encryption
      return;
    }
    // Members picked from the @ list whose "@name" is still in the text.
    const at = mentionedIn(v);
    const re = replyTo.value;
    text.value = "";
    replyTo.value = "";
    mentioned.clear();
    o.scrollDown(true);
    // "@所有人" from the owner or an admin reaches everyone (others' is plain text).
    const all = c.value.canManage && !o.peer.value && hasAllTag(v);
    await c.value.sendText(v, { re: re || undefined, at, all });
  });

  function startEdit(m: Msg) {
    if (!editing.value) draftAside = text.value;
    editing.value = m.id;
    replyTo.value = "";
    tapped.value = "";
    text.value = m.text;
    mentioned.clear();
    for (const u of m.at ?? []) mentioned.set(u, c.value!.displayName(u));
    input.value?.focus();
  }
  function cancelEdit() {
    editing.value = "";
    text.value = draftAside;
    draftAside = "";
    mentioned.clear();
  }
  // The message being edited was recalled or disappeared meanwhile.
  watch(() => !editing.value || byId.value.get(editing.value)?.kind === "text", (ok) => !ok && cancelEdit());

  function reply(m: Msg) {
    replyTo.value = m.id;
    tapped.value = "";
    input.value?.focus();
  }

  function onKey(e: KeyboardEvent) {
    if (pick.value && cands.value.length && !e.isComposing) {
      const n = cands.value.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        pick.value.index = (pick.value.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        choose(cands.value[Math.min(pick.value.index, n - 1)]);
        return;
      }
      if (e.key === "Escape") {
        pick.value = null;
        return;
      }
    }
    if (o.formatKey(e)) return;
    if (e.key === "Escape" && replyTo.value) replyTo.value = "";
    if (e.key === "Escape" && editing.value) cancelEdit();
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && enterSends()) {
      e.preventDefault();
      send();
    }
  }

  return { send, startEdit, cancelEdit, reply, onKey };
}
