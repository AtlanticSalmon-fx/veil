<script setup lang="ts">
// The room's title bar: back (phones), avatar and name, member count and
// state, to-dos, and the less-used actions (AI summary, search, files, mute),
// which fold into a "more" menu on a phone. The panels they open belong to
// RoomView; this only says which one was asked for.
import { computed, ref } from "vue";
import { Bell, BellOff, ChevronLeft, Ellipsis, FileDown, FolderOpen, ListTodo, Search, Sparkles, Timer, Users, Vote } from "@lucide/vue";
import Avatar from "./Avatar.vue";
import { dmPeer, guard, room, roomAvatar, roomTitle, select, ui } from "../session.js";
import { notifyUi, setMuted } from "../notify.js";
import { timerText } from "../../src/client/messages.js";
import { $t } from "../i18n/index.js";

const props = defineProps<{ id: string; membersOpen: boolean }>();
const emit = defineEmits<{ tasks: []; summary: []; search: []; files: []; members: []; poll: []; export: [] }>();
/** Starting a poll needs a group this device is in, and that I am still in. */
const canPoll = computed(() => (void ui.tick, !!c.value?.state && !gone.value));

const entry = computed(() => (void ui.tick, room(props.id)));
const c = computed(() => entry.value?.client);
/** The other person, when this is a one-to-one chat. */
const peer = computed(() => (void ui.tick, dmPeer(entry.value)));
const gone = computed(() => (void ui.tick, !!c.value && (c.value.removed || !entry.value?.info)));
const memberCount = computed(() => (void ui.tick, c.value?.members.length ?? 0));
const timer = computed(() => (void ui.tick, c.value?.timer ?? 0));
const aiOn = computed(() => (void ui.tick, !!c.value?.aiEnabled));
const openTasks = computed(() => (void ui.tick, c.value?.taskList.filter((t) => !t.done) ?? []));
const myTasks = computed(() => openTasks.value.filter((t) => t.to === ui.me?.name).length);
const muted = computed(() => notifyUi.muted.includes(props.id));
const toggleMute = guard(async () => setMuted(props.id, !muted.value));
/** Phones: the strip of less-used header buttons is open. */
const showMore = ref(false);
</script>

<template>
  <header class="head row">
    <button class="icon-btn back" :title="$t('返回')" @click="select('')"><ChevronLeft /></button>
    <Avatar v-if="entry && peer" :id="peer" :name="roomTitle(entry)" :img="roomAvatar(entry)" :size="38" />
    <Avatar v-else-if="entry" :id="id" :name="roomTitle(entry)" :img="roomAvatar(entry)" :size="38" square />
    <div class="grow">
      <div class="name" id="roomTitle">{{ entry ? roomTitle(entry) : "" }}</div>
      <div class="muted meta">
        <template v-if="peer">{{ $t('私聊') }}</template><template v-else>{{ $t('{memberCount} 人', { memberCount }) }}</template>
        <span v-if="!c?.connected && !gone"> {{ $t('· 连接中…') }}</span>
        <span v-if="peer && c?.state && !c?.members.includes(peer)"> {{ $t('· 等对方上线') }}</span>
        <span v-else-if="peer"></span>
        <span v-else-if="c?.role === 'owner'"> {{ $t('· 你是群主') }}</span>
        <span v-else-if="c?.role === 'admin'"> {{ $t('· 你是管理员') }}</span>
        <span v-if="timer" id="timerBadge" class="timer-badge" :title="$t('新消息送达 {timer}后从所有设备上删除', { timer: timerText(timer) })"> · <Timer :size="12" />{{ $t('{timer}后消失', { timer: timerText(timer) }) }}</span>
      </div>
    </div>
    <button id="openTasks" class="icon-btn tasks-btn" :title="openTasks.length ? (myTasks ? $t('待办：{n} 条没完成，其中 {mine} 条交给你', { n: openTasks.length, mine: myTasks }) : $t('待办：{n} 条没完成', { n: openTasks.length })) : $t('待办')" @click="emit('tasks')">
      <ListTodo /><span class="sr-only">{{ $t('待办') }}</span><span v-if="openTasks.length" class="dot" :class="{ mine: myTasks }">{{ myTasks || openTasks.length }}</span>
    </button>
    <!-- Phones: the less-used buttons fold into a menu under this one, each with its name. -->
    <button id="moreBtn" type="button" class="icon-btn more-btn" :class="{ on: showMore }" :title="$t('更多')" aria-haspopup="menu" :aria-expanded="showMore" @click.stop="showMore = !showMore"><Ellipsis /><span class="sr-only">{{ $t('更多') }}</span></button>
    <div v-if="showMore" class="more-shade" @click="showMore = false"></div>
    <div id="moreMenu" class="more" :class="{ open: showMore }" @click="showMore = false">
      <button v-if="aiOn" id="summarize" class="icon-btn" :title="$t('AI 摘要：让 AI 总结没读的消息（会先让你确认）')" @click="emit('summary')"><Sparkles /><span class="lbl">{{ $t('AI 摘要') }}</span></button>
      <button v-if="canPoll" id="newPoll" class="icon-btn" :title="$t('发起投票')" @click="emit('poll')"><Vote /><span class="lbl">{{ $t('发起投票') }}</span></button>
      <button id="searchRoom" class="icon-btn" :title="$t('在这个群里搜索聊天记录（只在本机搜索）')" @click="emit('search')"><Search /><span class="lbl">{{ $t('搜索聊天记录') }}</span></button>
      <button id="openFiles" class="icon-btn" :title="$t('图片、文件和链接（只看本机已解密的记录）')" @click="emit('files')"><FolderOpen /><span class="lbl">{{ $t('图片、文件和链接') }}</span></button>
      <button id="exportRoom" class="icon-btn" :title="$t('导出聊天记录（在本机解密后保存）')" @click="emit('export')"><FileDown /><span class="lbl">{{ $t('导出聊天记录') }}</span></button>
      <button id="muteRoom" class="icon-btn" :class="{ on: muted }" :title="muted ? $t('已免打扰：这个群的新消息不通知。点一下恢复') : $t('免打扰：这个群的新消息不通知')" @click="toggleMute">
        <BellOff v-if="muted" /><Bell v-else /><span class="lbl">{{ muted ? $t('取消免打扰') : $t('免打扰@@动作') }}</span>
      </button>
    </div>
    <button id="toggleMembers" class="icon-btn" :class="{ on: membersOpen }" :title="peer ? $t('聊天设置') : $t('成员和群设置')" @click="emit('members')"><Users /><span class="sr-only">{{ $t('成员') }}</span></button>
  </header>
</template>

<style scoped>
.head { padding: .6rem .75rem .6rem 1.1rem; border-bottom: 1px solid var(--line); background: var(--head); gap: .25rem; padding-top: calc(.6rem + env(safe-area-inset-top)); }
.head .avatar { margin-right: .5rem; }
.name { font-weight: 600; font-size: 16px; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta { font-size: 12.5px; line-height: 1.4; }
.back { display: none; margin-left: -.5rem; }
.timer-badge { white-space: nowrap; }
.timer-badge svg { vertical-align: -1px; margin-right: .15rem; }
.more { display: contents; }
.more-btn, .more-shade { display: none; }
/* 按钮的名字：电脑上只给读屏软件，手机的「更多」菜单里显示出来 */
.lbl { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.tasks-btn { position: relative; }
.tasks-btn .dot { position: absolute; top: 2px; right: 0; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px; background: var(--muted); color: var(--surface); font-size: 10.5px; font-weight: 600; line-height: 15px; text-align: center; }
.tasks-btn .dot.mine { background: var(--fill); color: var(--on-accent); }

@media (max-width: 720px), (max-height: 500px) and (pointer: coarse) {
  .head { position: relative; }
  .more-btn { display: inline-grid; }
  .more { display: none; }
  /* 「更多」：带文字的下拉菜单，点菜单外面收起 */
  .more-shade { display: block; position: fixed; inset: 0; z-index: 4; }
  .more.open { display: flex; flex-direction: column; position: absolute; z-index: 5; right: .5rem; top: calc(100% + 6px); min-width: 200px; max-width: calc(100vw - 1rem); padding: 5px; background: var(--sheet); border: 1px solid var(--glass-line); border-radius: 18px; box-shadow: var(--shadow-2); }
  .more.open .icon-btn { display: flex; align-items: center; justify-content: flex-start; gap: .8rem; width: 100%; height: auto; min-height: 46px; padding: 0 .9rem; border-radius: 13px; color: var(--text); font-size: 15.5px; font-weight: 400; background: none; }
  .more.open .icon-btn:active { background: var(--side-hover); }
  .more.open .icon-btn svg { width: 20px; height: 20px; color: var(--muted); }
  .more.open .icon-btn.on svg { color: var(--accent); }
  .more.open .lbl { position: static; width: auto; height: auto; overflow: visible; clip-path: none; }
  .head { gap: 0; }
  .back { display: inline-grid; }
  .head { padding-left: .75rem; }
}
/* 手机上最小的字是 12px */
@media (max-width: 720px), (pointer: coarse) {
  .tasks-btn .dot { font-size: 12px; min-width: 17px; height: 17px; line-height: 17px; }
}
</style>
