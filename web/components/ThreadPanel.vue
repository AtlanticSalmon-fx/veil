<script setup lang="ts">
// One thread, beside the chat: the message it hangs off, the replies, and
// its own input. A reply is an ordinary encrypted message that names the
// thread, so it reaches everyone but stays out of the main chat.
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { enterSends } from "../viewport.js";
import { containsRecoveryPhrase } from "../../src/shared/recovery.js";
import { avatarOf, guard, hiddenFrom, markThreadSeen, nameOf, senderOf, room, systemText, toast, ui } from "../session.js";
import { isAiMention } from "../../src/client/ai.js";
import Avatar from "./Avatar.vue";
import FileBubble from "./FileBubble.vue";
import MessageText from "./MessageText.vue";
import HookCard from "./HookCard.vue";
import { plainOf } from "../../src/shared/markdown.js";
import { ArrowUp, Bot, Webhook, Copy, CornerUpLeft, MessageSquareX, MessagesSquare, X } from "@lucide/vue";
import MessageActions, { type Action } from "./MessageActions.vue";
import { onHold } from "../longpress.js";
import { backCloses } from "../nav.js";
import { shorten } from "../../src/shared/chat.js";
import { $t, locale } from "../i18n/index.js";

const props = defineProps<{ id: string; root: string }>();
const emit = defineEmits<{ close: []; open: [id: string] }>();
const c = computed(() => (void ui.tick, room(props.id)?.client));
// Not from people I blocked (session/blocks.ts).
const all = computed(() => (void ui.tick, (c.value?.messages ?? []).filter((m) => !hiddenFrom(m))));
const rootMsg = computed(() => all.value.find((m) => m.id === props.root && m.kind !== "system"));
/** Replies, and a note where one was taken back. */
const replies = computed(() => all.value.filter((m) => m.th?.id === props.root));
const count = computed(() => replies.value.filter((m) => m.kind !== "system").length);
const recalled = computed(() => !!all.value.find((m) => m.id === props.root)?.recalled);
/** What the thread is about when the message itself is not here (I joined later). */
const stub = computed(() => replies.value[0]?.th);
const canSend = computed(() => (void ui.tick, !!c.value?.state && !c.value.removed && c.value.connected && !!room(props.id)?.info));
const who = (u: string) => (u === ui.me?.name ? $t("你") : nameOf(c.value!, u));
const time = (ts: number) => {
  const d = new Date(ts);
  return new Date().toDateString() === d.toDateString()
    ? d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", hour12: false })
    : d.toLocaleString(locale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
};

const text = ref("");
const input = ref<HTMLTextAreaElement>();
const scroller = ref<HTMLElement>();
async function bottom() {
  await nextTick();
  if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight;
}
onMounted(async () => {
  // The message it hangs off may be further back than read so far (the replies come after it).
  if (c.value && !c.value.messages.some((m) => m.id === props.root)) await c.value.loadBack(props.root).catch((e) => console.warn("older messages", e));
  bottom();
  markThreadSeen(props.id, props.root);
  if (!window.matchMedia("(hover: none)").matches) input.value?.focus();
});
watch(() => replies.value.length, () => {
  bottom();
  markThreadSeen(props.id, props.root);
});
// The message disappeared (timer) and took its thread with it.
watch(() => !rootMsg.value && !replies.value.length && !!c.value?.timer, (gone) => gone && emit("close"));
watch(text, async () => {
  await nextTick();
  const el = input.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 140) + "px";
});

const recall = guard(async (id: string) => {
  await c.value!.recall(id);
});
// Phones: holding a reply brings up its actions in a sheet (as in the chat).
const logEl = ref<HTMLElement>();
const sheet = ref("");
const sheetMsg = computed(() => replies.value.find((m) => m.id === sheet.value && m.kind !== "system"));
watch(sheetMsg, (m) => !m && (sheet.value = ""));
backCloses(sheet, () => (sheet.value = ""));
onHold(logEl, "li[data-id]:not(.note)", (el) => {
  input.value?.blur();
  sheet.value = el.dataset.id ?? "";
});
const sheetActions = computed<Action[]>(() => {
  void ui.tick;
  const m = sheetMsg.value;
  if (!m) return [];
  const out: Action[] = [{ key: "copy", label: $t("复制"), icon: Copy }];
  if (canSend.value && c.value?.can("recall", m)) out.push({ key: "recall", label: $t("撤回"), icon: MessageSquareX, danger: true });
  return out;
});
const copyText = guard(async (text: string) => {
  await navigator.clipboard.writeText(text);
  toast($t("已复制"));
});
function sheetPick(key: string) {
  const m = sheetMsg.value;
  sheet.value = "";
  if (!m) return;
  if (key === "copy") copyText(m.text);
  else if (key === "recall") recall(m.id);
}
const send = guard(async () => {
  const v = text.value.trim();
  if (!v || !c.value) return;
  if (containsRecoveryPhrase(v)) throw new Error($t("这条消息里有一整串恢复密钥，已经拦下，没有发出。恢复密钥只抄在纸上，不要发给任何人。"));
  if (isAiMention(v)) throw new Error($t("@AI 请在主聊天里问：话题里还不支持"));
  text.value = "";
  await c.value.sendText(v, { th: props.root });
});
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") emit("close");
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && enterSends()) {
    e.preventDefault();
    send();
  }
}
</script>

<template>
  <aside v-if="c" id="threadPanel" class="panel glass">
    <header class="row">
      <b class="grow heading row"><MessagesSquare :size="17" />{{ $t('话题') }}<span class="muted n">{{ $t('{count} 条回复', { count }) }}</span></b>
      <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
    </header>
    <div ref="scroller" class="scroll">
      <div v-if="rootMsg" class="root" :title="$t('在聊天里找到这条消息')" tabindex="0" @click="emit('open', rootMsg.id)" @keydown.enter.prevent="emit('open', rootMsg.id)">
        <div class="by row">
          <span v-if="rootMsg.kind === 'ai'" class="ai-dot"><Bot /></span>
          <span v-else-if="rootMsg.kind === 'hook'" class="hook-dot"><Webhook /></span>
          <Avatar v-else :id="rootMsg.sender" :name="nameOf(c, rootMsg.sender)" :img="avatarOf(c, rootMsg.sender)" :size="26" />
          <b>{{ rootMsg.kind === "ai" ? "AI" : rootMsg.kind === "hook" ? senderOf(c, rootMsg) : who(rootMsg.sender) }}</b><span class="muted small">{{ time(rootMsg.ts) }}</span>
        </div>
        <FileBubble v-if="rootMsg.kind === 'file' && rootMsg.file" :client="c" :file="rootMsg.file" @click.stop />
        <HookCard v-else-if="rootMsg.kind === 'hook' && rootMsg.hook" :client="c" :m="rootMsg" />
        <MessageText v-else :text="rootMsg.text" />
      </div>
      <div v-else-if="recalled" class="root missing"><div class="muted small">{{ $t('原消息已撤回。') }}</div></div>
      <div v-else-if="stub" class="root missing">
        <div class="by row"><b>{{ stub.ai ? "AI" : who(stub.sender) }}</b></div>
        <div class="text">{{ stub.text ?? $t('原消息不在这台设备上') }}</div>
        <div class="muted small">{{ $t('这条消息早于你加入，这里只有它的开头。') }}</div>
      </div>
      <div v-else class="root missing"><div class="muted small">{{ $t('原消息已经不在这台设备上。') }}</div></div>

      <ul id="threadLog" ref="logEl" class="replies">
        <li v-for="m in replies" :key="m.id" :data-id="m.id" :class="{ mine: m.sender === ui.me?.name, note: m.kind === 'system' }">
          <span v-if="m.kind === 'system'" class="muted small">{{ systemText(c, m.text) }}</span>
          <template v-else>
          <Avatar :id="m.sender" :name="nameOf(c, m.sender)" :img="avatarOf(c, m.sender)" :size="26" />
          <div class="grow">
            <div class="by row">
              <b>{{ who(m.sender) }}</b><span class="muted small grow">{{ time(m.ts) }}</span>
              <button v-if="canSend && c.can('recall', m)" type="button" class="icon-btn recall-btn" :title="$t('撤回')" @click="recall(m.id)"><MessageSquareX /><span class="sr-only">{{ $t('撤回') }}</span></button>
            </div>
            <div v-if="m.re && m.re.id !== root" class="re"><CornerUpLeft :size="12" />{{ m.re.text ?? $t('回复了一条消息') }}</div>
            <MessageText :text="m.text" /><span v-if="m.edited" class="muted small"> {{ $t('（已编辑）') }}</span>
          </div>
          </template>
        </li>
      </ul>
      <p v-if="!count" class="muted small empty">{{ $t('还没有回复。在这里回复不会刷屏主聊天，群里所有人都能看到并参与。') }}</p>
    </div>
    <form id="threadForm" class="box" @submit.prevent="send">
      <textarea id="threadText" enterkeyhint="enter" ref="input" v-model="text" class="grow" rows="1" :placeholder="canSend ? $t('回复话题') : $t('连接中…')" :disabled="!canSend" :title="$t('Enter 发送，Shift+Enter 换行')" @keydown="onKey"></textarea>
      <button id="threadSend" class="primary send" :title="$t('发送（Enter）')" :disabled="!canSend || !text.trim()"><ArrowUp /><span class="sr-only">{{ $t('发送') }}</span></button>
    </form>
    <!-- Outside the panel: its frosted background would otherwise keep the sheet inside it. -->
    <Teleport to="body">
      <MessageActions v-if="sheetMsg" :who="who(sheetMsg.sender)" :preview="shorten(plainOf(sheetMsg.text), 80)" :actions="sheetActions" @pick="sheetPick" @close="sheet = ''" />
    </Teleport>
  </aside>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; min-height: 0; padding-top: env(safe-area-inset-top); }
.panel > header { min-height: 42px; padding: .6rem .65rem .5rem 1.1rem; border-bottom: 1px solid var(--line); }
.heading { font-size: 16px; gap: .4rem; }
.heading svg { color: var(--accent); }
.n { font-weight: 400; font-size: 12.5px; margin-left: .3rem; }
.scroll { flex: 1; overflow-y: auto; padding: .8rem 1.1rem .6rem; min-height: 0; }
.root { padding: .6rem .75rem; border-radius: 14px; background: var(--accent-soft); cursor: pointer; }
.root.missing { cursor: default; background: var(--side-hover); }
.by { gap: .45rem; margin-bottom: .2rem; font-size: 13px; }
.by b { font-weight: 600; }
.text { white-space: pre-wrap; word-break: break-word; line-height: 1.5; }
.replies { list-style: none; margin: .9rem 0 0; padding: 0; }
.replies li { display: flex; gap: .55rem; align-items: flex-start; padding: .4rem 0; }
.replies .avatar { margin-top: 2px; }
.replies li.note { justify-content: center; }
.recall-btn { width: 24px; height: 24px; min-height: 0; flex: none; color: var(--muted); opacity: 0; margin: -4px 0; }
.recall-btn svg { width: 14px; height: 14px; }
.replies li:hover .recall-btn, .recall-btn:focus-visible { opacity: 1; }
/* 手机：撤回在长按出来的操作表里 */
@media (max-width: 720px), (pointer: coarse) { .recall-btn { display: none; } }
@media (pointer: coarse) { .replies li { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; } }
.re { display: flex; gap: .3rem; align-items: center; font-size: 12.5px; color: var(--muted); border-left: 2px solid var(--line-strong); padding-left: .45rem; margin: .1rem 0 .2rem; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.re svg { flex: none; }
.empty { margin: 1rem 0; line-height: 1.6; }
.ai-dot { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: var(--fill); color: var(--on-accent); flex: none; }
.ai-dot svg { width: 15px; height: 15px; }
.hook-dot { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 9px; background: var(--side-hover); color: var(--muted); border: 1px solid var(--line); flex: none; }
.hook-dot svg { width: 14px; height: 14px; }
.box { display: flex; align-items: flex-end; gap: .1rem; margin: .3rem .8rem .9rem; margin-bottom: calc(.9rem + env(safe-area-inset-bottom)); padding: 5px; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 24px; }
.box:focus-within { box-shadow: var(--ring); }
.box textarea { resize: none; max-height: 140px; border: 0 !important; background: none; box-shadow: none !important; padding: .4rem .6rem; min-height: 36px; line-height: 1.45; }
.send { width: 36px; height: 36px; min-height: 0; padding: 0; border-radius: 50%; display: inline-grid; place-items: center; flex: none; }
.send svg { width: 19px; height: 19px; stroke-width: 2.25; }
@media (pointer: coarse) {
  .send { width: 44px; height: 44px; }
  .box textarea { min-height: 44px; padding-top: .62rem; padding-bottom: .62rem; }
}
</style>
