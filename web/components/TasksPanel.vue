<script setup lang="ts">
// The group's to-dos: create one (from a message, or typed here), give it to
// a member, tick it off. Kept in sync between members inside MLS messages.
import { plainOf } from "../../src/shared/markdown.js";
import { previewText } from "../../src/client/veil.js";
import { computed, nextTick, onMounted, ref } from "vue";
import { shorten } from "../../src/shared/chat.js";
import { TASK_TEXT_MAX } from "../../src/shared/tasks.js";
import { timerText, type ChatMessage, type Task } from "../../src/client/veil.js";
import { avatarOf, guard, jumpTo, nameOf, room, ui } from "../session.js";
import Avatar from "./Avatar.vue";
import { Check, ListTodo, LockKeyhole, MessageSquareText, Timer, Trash2, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";

/** `from`: the chat message being turned into a to-do. */
const props = defineProps<{ roomId: string; from?: ChatMessage }>();
const emit = defineEmits<{ close: [] }>();

const c = computed(() => (void ui.tick, room(props.roomId)?.client));
const me = computed(() => ui.me?.name ?? "");
const tasks = computed(() => (void ui.tick, c.value?.taskList ?? []));
const filter = ref<"all" | "mine">("all");
const shown = computed(() => tasks.value.filter((t) => filter.value === "all" || t.to === me.value));
const open = computed(() => shown.value.filter((t) => !t.done));
const done = computed(() => shown.value.filter((t) => t.done));
const mineOpen = computed(() => tasks.value.filter((t) => !t.done && t.to === me.value).length);
const showDone = ref(false);
const canWrite = computed(() => (void ui.tick, !!c.value?.state && !c.value.removed && c.value.connected));
const members = computed(() => (void ui.tick, c.value?.members ?? []));
const who = (u: string) => (u === me.value ? $t("我") : c.value ? nameOf(c.value, u) : u);

const text = ref(props.from ? [...(props.from.kind === "file" ? $t("[附件] {text}", { text: props.from.text }) : plainOf(props.from.text)).trim()].slice(0, TASK_TEXT_MAX).join("") : "");
const to = ref("");
const src = ref(props.from?.id ?? "");
const input = ref<HTMLTextAreaElement>();
onMounted(() => props.from && nextTick(() => input.value?.focus()));

const add = guard(async () => {
  const v = text.value.trim();
  if (!v || !c.value) return;
  await c.value.addTask(v, { to: to.value || undefined, src: src.value || undefined });
  text.value = "";
  src.value = "";
  to.value = "";
});
const toggle = guard(async (t: Task) => c.value!.setTask(t.id, { done: !t.done }));
const assign = guard(async (t: Task, u: string) => c.value!.setTask(t.id, { to: u || null }));
const remove = guard(async (t: Task) => c.value!.delTask(t.id));
const canRemove = (t: Task) => t.by === me.value || !!c.value?.canManage;
const hasSrc = (t: Task) => !!t.src && !!c.value?.has(t.src);

function openSrc(t: Task) {
  jumpTo(props.roomId, t.src!);
  emit("close");
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    add();
  }
}
const day = (ts: number) => new Date(ts).toLocaleDateString(locale(), { month: "numeric", day: "numeric" });
</script>

<template>
  <div class="overlay" @click.self="emit('close')" @keydown.esc="emit('close')">
    <section id="tasksPanel" class="dialog">
      <header class="row">
        <h3 class="grow"><ListTodo :size="18" />{{ $t('待办') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>

      <form v-if="canWrite" id="taskForm" class="new" @submit.prevent="add">
        <div v-if="src" class="from small muted"><MessageSquareText :size="13" />{{ $t('来自消息：{text}', { text: shorten(props.from ? previewText(props.from) : "", 60) }) }}</div>
        <textarea id="taskText" ref="input" v-model="text" rows="2" :maxlength="TASK_TEXT_MAX" :placeholder="$t('要做的事，Enter 添加')" @keydown="onKey"></textarea>
        <div class="row">
          <label class="small muted" for="taskTo">{{ $t('交给') }}</label>
          <select id="taskTo" v-model="to" class="grow">
            <option value="">{{ $t('不指定') }}</option>
            <option v-for="u in members" :key="u" :value="u">{{ who(u) }}</option>
          </select>
          <button id="taskAdd" class="primary" :disabled="!text.trim()">{{ $t('添加') }}</button>
        </div>
        <div v-if="c?.timer" id="taskTimerNote" class="small muted row note"><Timer :size="13" />{{ $t('本群开启了消息定时消失：新建的待办也会在 {timer}后从所有设备上删除。', { timer: timerText(c.timer) }) }}</div>
      </form>

      <div class="row tabs small">
        <button type="button" class="link" :class="{ on: filter === 'all' }" @click="filter = 'all'">{{ $t('全部') }}</button>
        <button id="tasksMine" type="button" class="link" :class="{ on: filter === 'mine' }" @click="filter = 'mine'">{{ $t('交给我的') }}<span v-if="mineOpen" class="count">{{ mineOpen }}</span></button>
        <span class="grow"></span>
        <span class="muted row lock"><LockKeyhole :size="12" />{{ $t('端到端加密，服务器看不到') }}</span>
      </div>

      <ul id="taskList" class="list">
        <li v-for="t in open" :key="t.id" :data-id="t.id" class="task">
          <button type="button" class="tick" :title="$t('标为完成')" :disabled="!canWrite" @click="toggle(t)"><span class="sr-only">{{ $t('完成') }}</span></button>
          <div class="grow body">
            <div class="txt">{{ t.text }}</div>
            <div class="meta small muted row">
              <span class="row assignee" :class="{ me: t.to === me }">
                <Avatar v-if="t.to" :id="t.to" :name="who(t.to)" :img="avatarOf(c, t.to)" :size="18" />
                <select class="to" :value="t.to ?? ''" :disabled="!canWrite" :title="$t('改负责人')" @change="assign(t, ($event.target as HTMLSelectElement).value)">
                  <option value="">{{ $t('未指定') }}</option>
                  <option v-if="t.to && !members.includes(t.to)" :value="t.to">{{ who(t.to) }}</option>
                  <option v-for="u in members" :key="u" :value="u">{{ who(u) }}</option>
                </select>
              </span>
              <span>{{ $t('{who} 创建 · {day}', { who: who(t.by), day: day(t.ts) }) }}</span>
              <span v-if="t.expiresAt" class="row" :title="$t('{until} 消失', { until: new Date(t.expiresAt).toLocaleString(locale()) })"><Timer :size="12" /></span>
              <a v-if="hasSrc(t)" href="#" class="src" @click.prevent="openSrc(t)">{{ $t('原消息') }}</a>
            </div>
          </div>
          <button v-if="canWrite && canRemove(t)" type="button" class="icon-btn del" :title="$t('删除')" @click="remove(t)"><Trash2 /><span class="sr-only">{{ $t('删除') }}</span></button>
        </li>
        <li v-if="!open.length" id="tasksEmpty" class="muted small empty">
          {{ filter === "mine" ? $t('没有交给你的待办。') : $t('还没有待办。在上面输入，或者在聊天里把鼠标移到一条消息上（手机上点一下消息），点「转为待办」。') }}
        </li>
      </ul>

      <template v-if="done.length">
        <button id="tasksDoneToggle" type="button" class="link small done-toggle" @click="showDone = !showDone">{{ showDone ? $t('收起已完成的 {n} 条', { n: done.length }) : $t('显示已完成的 {n} 条', { n: done.length }) }}</button>
        <ul v-if="showDone" id="taskDoneList" class="list">
          <li v-for="t in done" :key="t.id" :data-id="t.id" class="task done">
            <button type="button" class="tick on" :title="$t('重新打开')" :disabled="!canWrite" @click="toggle(t)"><Check /><span class="sr-only">{{ $t('重新打开') }}</span></button>
            <div class="grow body">
              <div class="txt">{{ t.text }}</div>
              <div class="meta small muted">{{ $t('{who} 完成 · {day}', { who: who(t.done!.by), day: day(t.done!.ts) }) }}<template v-if="t.to"> {{ $t('· 负责人 {who}', { who: who(t.to) }) }}</template></div>
            </div>
            <button v-if="canWrite && canRemove(t)" type="button" class="icon-btn del" :title="$t('删除')" @click="remove(t)"><Trash2 /><span class="sr-only">{{ $t('删除') }}</span></button>
          </li>
        </ul>
      </template>
    </section>
  </div>
</template>

<style scoped>
.overlay { align-items: flex-start; padding-top: 7vh; }
.dialog { max-width: 560px; max-height: 86vh; overflow: hidden; }
.new { display: flex; flex-direction: column; gap: .45rem; }
.new textarea { resize: none; }
.from { display: flex; gap: .3rem; align-items: center; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.note { gap: .3rem; }
.tabs { gap: .2rem; border-top: 1px solid var(--line); padding-top: .6rem; }
.tabs .link { color: var(--muted); display: inline-flex; align-items: center; gap: .35rem; }
.tabs .link.on { color: var(--accent); background: var(--accent-soft); }
.lock { gap: .25rem; font-size: 12px; }
.list { list-style: none; margin: 0; padding: 0; overflow-y: auto; min-height: 0; flex: 0 1 auto; }
.task { display: flex; gap: .6rem; align-items: flex-start; padding: .5rem .3rem; border-radius: 10px; }
.task:hover { background: var(--side-hover); }
.tick { flex: none; width: 22px; height: 22px; min-height: 0; padding: 0; margin-top: 2px; border-radius: 50%; border: 1.5px solid var(--faint); background: transparent; display: inline-flex; align-items: center; justify-content: center; }
.tick:hover:not(:disabled) { border-color: var(--accent); }
.tick.on { background: var(--fill); border-color: transparent; color: var(--on-accent); }
.tick svg { width: 14px; height: 14px; stroke-width: 2.5; }
.txt { white-space: pre-wrap; word-break: break-word; line-height: 1.45; }
.done .txt { color: var(--muted); text-decoration: line-through; }
.meta { gap: .65rem; flex-wrap: wrap; margin-top: .15rem; font-size: 12.5px; }
.assignee { gap: .25rem; }
.assignee.me .to { color: var(--accent); font-weight: 600; }
.to { border: none !important; background: transparent !important; box-shadow: none !important; padding: 0 1.1rem 0 0 !important; min-height: 0 !important; font-size: 12.5px; color: inherit; max-width: 11rem; width: auto; }
.del { width: 30px; height: 30px; min-height: 0; flex: none; opacity: 0; }
.del svg { width: 15px; height: 15px; }
.task:hover .del, .del:focus-visible { opacity: 1; }
@media (hover: none) { .del { opacity: .7; } }
.empty { padding: .8rem .3rem; }
@media (pointer: coarse) {
  .tick { width: 26px; height: 26px; margin-top: 0; }
  .del { width: 36px; height: 36px; margin: -5px -4px 0 0; }
  .del svg { width: 17px; height: 17px; }
  .task { padding: .6rem .3rem; }
}
.done-toggle { align-self: flex-start; }
</style>
