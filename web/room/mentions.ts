// @mentions in the message box: the list of members that pops up after "@",
// and saying whom a received message mentions (MessageText.vue draws them).
import { computed, nextTick, ref, type ComputedRef, type Ref } from "vue";
import { ui } from "../session.js";
import { mentionQuery } from "../../src/shared/chat.js";
import type { Mentions } from "../../src/shared/markdown.js";
import { ALL_TAGS, allTag } from "../../src/client/veil.js";
import type { ClientRef, Msg } from "./types.js";

export type Cand = { user: string; name: string; ai?: boolean; all?: boolean };
/** The `user` of the part of a message that is "@everyone". */
export const EVERYONE = "*";

export function useMentions(opts: {
  c: ClientRef;
  text: Ref<string>;
  input: Ref<HTMLTextAreaElement | undefined>;
  aiOn: ComputedRef<boolean>;
  /** The other person in a one-to-one chat ("" in a group). */
  peer: ComputedRef<string>;
  /** Id of the message being edited ("" when writing a new one). */
  editing: Ref<string>;
}) {
  const { c, text, input, aiOn, peer, editing } = opts;
  /** Members picked from the list for the message being typed: ID -> the name inserted. */
  const mentioned = new Map<string, string>();
  const pick = ref<{ start: number; query: string; index: number } | null>(null);
  const cands = computed<Cand[]>(() => {
    void ui.tick;
    const p = pick.value;
    if (!p || !c.value) return [];
    const q = p.query.toLowerCase();
    const out: Cand[] = [];
    // @AI only works at the start of a message.
    if (aiOn.value && p.start === 0 && "ai".startsWith(q)) out.push({ user: "", name: "AI", ai: true });
    // Everyone: the owner's and admins' to use.
    if (c.value.canManage && !peer.value && !editing.value && ("所有人".includes(q) || "all".startsWith(q) || "everyone".startsWith(q))) // i18n-ignore
      out.push({ user: "", name: allTag().slice(1), all: true });
    for (const u of c.value.members) {
      if (u === ui.me?.name) continue;
      const name = c.value.displayName(u);
      if (name.toLowerCase().includes(q) || u.startsWith(q)) out.push({ user: u, name });
    }
    return out.slice(0, 30);
  });
  function updatePick() {
    const el = input.value;
    const found = el && document.activeElement === el ? mentionQuery(el.value, el.selectionStart ?? el.value.length) : null;
    pick.value = found ? { ...found, index: 0 } : null;
  }
  async function choose(cand: Cand) {
    const p = pick.value;
    const el = input.value;
    if (!p || !el) return;
    const caret = el.selectionStart ?? text.value.length;
    const insert = `@${cand.name} `;
    text.value = text.value.slice(0, p.start) + insert + text.value.slice(caret);
    if (!cand.ai && !cand.all) mentioned.set(cand.user, cand.name);
    pick.value = null;
    await nextTick();
    el.focus();
    el.setSelectionRange(p.start + insert.length, p.start + insert.length);
  }
  /** Members picked from the @ list whose "@name" is still in `v`. */
  const mentionedIn = (v: string) => [...mentioned].filter(([, n]) => v.includes("@" + n)).map(([u]) => u);
  /** Whom a message mentions, and the names its text may have them under (most messages: nobody). */
  function mentionsOf(m: Msg): Mentions | undefined {
    if ((!m.at?.length && !m.all) || !c.value) return undefined;
    const who = (m.at ?? []).map((u) => ({ user: u, names: [c.value!.displayName(u), u] }));
    if (m.all) who.push({ user: EVERYONE, names: ALL_TAGS.map((tag) => tag.slice(1)) });
    return who;
  }
  return { mentioned, mentionedIn, pick, cands, updatePick, choose, mentionsOf };
}
