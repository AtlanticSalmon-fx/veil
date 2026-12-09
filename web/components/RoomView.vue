<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { askAiInRoom, cancelAi, dismissAiRun, guard, markRead, nameOf, room, roomTitle, select, systemText, ui } from "../session.js";
import { isAiMention } from "../../src/client/ai.js";
import MembersPanel from "./MembersPanel.vue";
import FileBubble from "./FileBubble.vue";
import AiConfirm from "./AiConfirm.vue";
import AiSettings from "./AiSettings.vue";
import { Bell, BellOff, Bot, ChevronLeft, LockKeyhole, Paperclip, Search, Timer } from "@lucide/vue";
import SearchPanel from "./SearchPanel.vue";
import { notifyUi, setMuted } from "../notify.js";
import { timerText } from "../../src/client/veil.js";

const props = defineProps<{ id: string }>();
const entry = computed(() => (void ui.tick, room(props.id)));
const c = computed(() => entry.value?.client);
const text = ref("");
const showMembers = ref(false);
const scroller = ref<HTMLElement>();
const picker = ref<HTMLInputElement>();
const dragging = ref(false);
/** Matches the server's default FILE_MAX_MB; the server has the final say. */
const MAX_MB = 25;

const messages = computed(() => (void ui.tick, c.value?.messages ?? []));
const outbox = computed(() => (void ui.tick, c.value?.outbox ?? []));
const gone = computed(() => (void ui.tick, !!c.value && (c.value.removed || !entry.value?.info)));
const canSend = computed(() => (void ui.tick, !!c.value?.state && !gone.value && c.value.connected));
const aiOn = computed(() => (void ui.tick, !!c.value?.aiEnabled));
const aiRun = computed(() => ui.aiRuns[props.id]);
/** Ids of messages someone has shared with an AI (marked in the log). */
const sharedWithAi = computed(() => {
  void ui.tick; // the message array is mutated in place
  const s = new Set<string>();
  for (const m of messages.value) if (m.kind === "ai") m.ai?.shared.forEach((id) => s.add(id));
  return s;
});
const asking = ref(""); // the @AI text waiting for confirmation
const showAiSettings = ref(false);
const highlight = ref<string[]>([]);
const showSearch = ref(false);
const muted = computed(() => notifyUi.muted.includes(props.id));
const toggleMute = guard(async () => setMuted(props.id, !muted.value));
const memberCount = computed(() => (void ui.tick, c.value?.members.length ?? 0));
const timer = computed(() => (void ui.tick, c.value?.timer ?? 0));
const until = (ts: number) => {
  const d = new Date(ts);
  return new Date().toDateString() === d.toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

const time = (ts: number) => {
  if (!ts) return "";
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

// Show the sender's name only when it changes.
const showSender = (i: number) => {
  const m = messages.value[i];
  const prev = messages.value[i - 1];
  return m.kind !== "system" && m.sender !== ui.me?.name && (!prev || prev.kind === "system" || prev.sender !== m.sender);
};

function atBottom() {
  const el = scroller.value;
  return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}
async function scrollDown(force = false) {
  const stick = force || atBottom();
  await nextTick();
  if (stick && scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight;
}
watch(() => messages.value.length + outbox.value.length, () => {
  scrollDown();
  markRead(props.id);
});
onMounted(() => (ui.jump ? jump() : scrollDown(true)));
// A search result in this room was picked.
watch(() => ui.jump, (id) => id && jump());
async function jump() {
  const id = ui.jump;
  ui.jump = "";
  await nextTick();
  if (!document.querySelector(`#log li[data-id="${CSS.escape(id)}"]`)) return scrollDown(true);
  showShared([id]);
}

const send = guard(async () => {
  const v = text.value.trim();
  if (!v || !c.value) return;
  if (isAiMention(v)) {
    if (!aiOn.value) throw new Error(c.value.role === "owner" ? "本群还没开启 @AI：在「成员」里打开" : "群主没有开启本群的 @AI");
    asking.value = v; // confirm first: this leaves the encryption
    return;
  }
  text.value = "";
  scrollDown(true);
  await c.value.sendText(v);
});

const askAi = guard(async (shared: string[]) => {
  const v = asking.value;
  asking.value = "";
  if (!v) return;
  text.value = "";
  scrollDown(true);
  await askAiInRoom(props.id, v, shared);
});

function openAiSettings() {
  asking.value = "";
  showAiSettings.value = true;
}

function mentionAi() {
  if (!/^\s*[@＠]ai\b/i.test(text.value)) text.value = "@AI " + text.value;
  document.getElementById("text")?.focus();
}

function showShared(ids: string[]) {
  highlight.value = ids;
  const first = ids.map((id) => document.querySelector(`#log li[data-id="${CSS.escape(id)}"]`)).find(Boolean);
  first?.scrollIntoView({ block: "center", behavior: "smooth" });
  setTimeout(() => (highlight.value = []), 2500);
}

// Attachments: picked, pasted or dropped. Each is encrypted in this browser
// before it is uploaded; the key goes to the group inside an MLS message.
const sendFiles = guard(async (list: File[]) => {
  if (!c.value) return;
  const tooBig = list.filter((f) => f.size > MAX_MB * 1024 * 1024);
  if (tooBig.length) throw new Error(`${tooBig.map((f) => f.name).join("、")} 超过 ${MAX_MB} MB，没有发送`);
  scrollDown(true);
  for (const f of list) await c.value.sendFile(new Uint8Array(await f.arrayBuffer()), f.name || "image.png", f.type);
});

function onPick() {
  const files = [...(picker.value?.files ?? [])];
  if (picker.value) picker.value.value = "";
  if (files.length) sendFiles(files);
}

function onPaste(e: ClipboardEvent) {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.length || !canSend.value) return;
  e.preventDefault();
  sendFiles(files);
}

function onDrop(e: DragEvent) {
  dragging.value = false;
  const files = [...(e.dataTransfer?.files ?? [])];
  if (files.length && canSend.value) sendFiles(files);
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
}
</script>

<template>
  <section v-if="c" class="room" :class="{ 'with-members': showMembers }">
    <div
      class="main"
      :class="{ dragging }"
      @dragover.prevent="dragging = canSend"
      @dragleave.self="dragging = false"
      @drop.prevent="onDrop"
    >
      <header class="head row">
        <button class="link back" title="返回" @click="select('')"><ChevronLeft /></button>
        <div class="grow">
          <div class="name" id="roomTitle">{{ entry ? roomTitle(entry) : "" }}</div>
          <div class="muted small">
            {{ memberCount }} 人
            <span v-if="!c.connected && !gone"> · 连接中…</span>
            <span v-if="c.role === 'owner'"> · 你是群主</span>
            <span v-else-if="c.role === 'admin'"> · 你是管理员</span>
            <span v-if="timer" id="timerBadge" class="timer-badge" :title="`新消息送达 ${timerText(timer)}后从所有设备上删除`"> · <Timer :size="12" />{{ timerText(timer) }}后消失</span>
          </div>
        </div>
        <button id="searchRoom" class="link ico-btn" title="在这个群里搜索聊天记录（只在本机搜索）" @click="showSearch = true"><Search /></button>
        <button id="muteRoom" class="link ico-btn" :class="{ on: muted }" :title="muted ? '已免打扰：这个群的新消息不通知。点一下恢复' : '免打扰：这个群的新消息不通知'" @click="toggleMute">
          <BellOff v-if="muted" /><Bell v-else />
        </button>
        <button id="toggleMembers" @click="showMembers = !showMembers">成员</button>
      </header>

      <div ref="scroller" class="scroll">
        <div class="notice small" id="preJoinNotice">
          <LockKeyhole class="lead" />消息在成员的设备上加密，服务器只转发密文。<b>新成员和新设备看不到加入之前的消息</b>，那些消息不是加密给它们的。
        </div>
        <div v-if="timer" id="timerNotice" class="notice small">
          <Timer class="lead" :size="14" />本群开启了消息定时消失：新消息送达 {{ timerText(timer) }}后，从所有成员的设备上删除。
          对方仍然可以截图或用改过的客户端保存，这一点防不住。
        </div>
        <div v-if="!c.state && !gone" class="notice small">
          正在等待把这台设备加进群：群里任何一台设备（包括你自己的其他设备）在线时会自动完成。加入之前的消息在这台设备上看不到。
        </div>
        <ul id="log" class="log">
          <li
            v-for="(m, i) in messages"
            :key="m.id"
            :data-id="m.id"
            :class="[m.kind, { mine: m.kind !== 'system' && m.kind !== 'ai' && m.sender === ui.me?.name, flash: highlight.includes(m.id) }]"
          >
            <template v-if="m.kind === 'system'">{{ systemText(c, m.text) }}</template>
            <template v-else>
              <template v-if="m.kind === 'ai' && m.ai">
                <div class="sender small muted ai-label"><Bot />{{ m.ai.model }} · {{ m.sender === ui.me?.name ? "你" : nameOf(c, m.sender) }} 问的</div>
                <div class="bubble ai-bubble" :title="time(m.ts)">
                  <div v-if="m.ai.question" class="quote small">{{ m.ai.question }}</div>
                  <span class="text">{{ m.text }}</span>
                  <div class="ai-foot small">
                    <span>{{ m.sender === ui.me?.name ? "你" : nameOf(c, m.sender) }} 把提问<template v-if="m.ai.shared.length">和 </template></span>
                    <a v-if="m.ai.shared.length" href="#" class="shared-link" @click.prevent="showShared(m.ai.shared)">{{ m.ai.shared.length }} 条消息</a>
                    <span>发给了 AI（离开了加密范围）</span>
                    <span class="ts"><Timer v-if="m.expiresAt" class="vanish" :size="11" :title="`${until(m.expiresAt)} 消失`" />{{ time(m.ts) }}</span>
                  </div>
                </div>
              </template>
              <template v-else>
                <div v-if="showSender(i)" class="sender small muted" :title="`ID：${m.sender}`">{{ nameOf(c, m.sender) }}</div>
                <div class="bubble" :title="time(m.ts)">
                  <FileBubble v-if="m.kind === 'file' && m.file" :client="c" :file="m.file" />
                  <span v-else class="text">{{ m.text }}</span>
                  <span class="ts" :title="m.expiresAt ? `${until(m.expiresAt)} 消失` : undefined"><Timer v-if="m.expiresAt" class="vanish" :size="11" />{{ time(m.ts) }}</span>
                </div>
                <div v-if="sharedWithAi.has(m.id)" class="shared-tag small muted">已发给 AI</div>
              </template>
            </template>
          </li>
          <li v-for="(t, i) in outbox" :key="'out' + i" class="mine sending" :class="t.kind">
            <div class="bubble">
              <span class="text"><Paperclip v-if="t.kind === 'file'" class="lead" /><Bot v-else-if="t.kind === 'ai'" class="lead" />{{ t.text }}</span>
              <span class="ts">{{ t.uploading ? "加密上传中" : "发送中" }}</span>
            </div>
          </li>
          <li v-if="aiRun" id="aiRun" class="ai">
            <div class="sender small muted ai-label"><Bot />{{ aiRun.model }} · 只有你看得到，完成后加密发到群里</div>
            <div class="bubble ai-bubble">
              <div v-if="aiRun.question" class="quote small">{{ aiRun.question }}</div>
              <span v-if="aiRun.error" class="err">{{ aiRun.error }}</span>
              <span v-else class="text">{{ aiRun.text || "思考中…" }}</span>
              <div class="ai-foot small">
                <button v-if="!aiRun.error" type="button" id="aiStop" class="link" @click="cancelAi(id)">停止</button>
                <button v-else type="button" class="link" @click="dismissAiRun(id)">关闭</button>
              </div>
            </div>
          </li>
        </ul>
      </div>

      <footer class="composer">
        <div v-if="gone" class="muted small">你已经不在这个群里了，只能查看以前的记录。</div>
        <form v-else id="form" class="row" @submit.prevent="send">
          <input id="filePicker" ref="picker" type="file" multiple hidden @change="onPick" />
          <button
            type="button"
            id="mentionAi"
            class="attach"
            :title="aiOn ? '问 AI（会先让你确认要发出去的内容）' : '群主没有开启本群的 @AI'"
            :disabled="!canSend || !aiOn"
            @click="mentionAi"
          ><Bot /></button>
          <button type="button" id="attach" class="attach" title="发送文件或图片（加密后上传）" :disabled="!canSend" @click="picker?.click()"><Paperclip /></button>
          <textarea
            id="text"
            v-model="text"
            class="grow"
            rows="1"
            :placeholder="canSend ? `说点什么（Enter 发送，Shift+Enter 换行${aiOn ? '，@AI 提问' : ''}）` : '连接中…'"
            :disabled="!c.state"
            @keydown="onKey"
            @paste="onPaste"
          ></textarea>
          <button id="send" class="primary" :disabled="!canSend || !text.trim()">发送</button>
        </form>
      </footer>
    </div>
    <MembersPanel v-if="showMembers" :id="id" @close="showMembers = false" />
    <AiConfirm v-if="asking" :room-id="id" :typed="asking" :messages="messages" @close="asking = ''" @confirm="askAi" @settings="openAiSettings" />
    <AiSettings v-if="showAiSettings" @close="showAiSettings = false" />
    <SearchPanel v-if="showSearch" :room="id" @close="showSearch = false" />
  </section>
</template>

<style scoped>
.room { display: grid; grid-template-columns: 1fr; min-height: 0; height: 100%; }
.room.with-members { grid-template-columns: 1fr 300px; }
.main { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
.head { padding: .7rem 1rem; border-bottom: 1px solid var(--line); background: var(--panel); }
#muteRoom, #searchRoom { color: var(--muted); }
#muteRoom.on { color: var(--accent); }
.name { font-weight: 600; }
.back { display: none; font-size: 22px; padding: 0 .2rem; }
.scroll { flex: 1; overflow-y: auto; padding: 1rem; }
.notice { background: var(--accent-soft); border-radius: 8px; padding: .5rem .8rem; margin: 0 auto .6rem; max-width: 560px; text-align: center; }
.log { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .25rem; }
.log li.system { align-self: center; color: var(--muted); font-size: 12px; margin: .4rem 0; text-align: center; }
.log li.text, .log li.file { align-self: flex-start; max-width: 75%; }
.log li.file .bubble { padding: .45rem; }
.log li.file .ts { margin-right: .3rem; }
.attach { font-size: 18px; padding: 0 .5rem; display: inline-flex; align-items: center; color: var(--muted); }
.attach:hover:not(:disabled) { color: var(--accent); }
.lead { margin-right: .3rem; }
.ai-label { display: flex; align-items: center; gap: .3rem; }
.main.dragging { outline: 2px dashed var(--mine); outline-offset: -6px; }
.log li.mine { align-self: flex-end; }
.log li.ai { align-self: flex-start; max-width: 85%; }
.bubble.ai-bubble { background: var(--accent-soft); border-color: var(--accent-soft); }
.quote { border-left: 3px solid var(--accent); padding-left: .5rem; margin-bottom: .35rem; opacity: .8; white-space: pre-wrap; }
.ai-foot { display: flex; flex-wrap: wrap; gap: .25rem; align-items: baseline; margin-top: .35rem; color: var(--muted); }
.ai-foot .ts { margin-left: auto; }
.shared-tag { font-size: 11px; margin: .05rem .4rem 0; }
.log li.mine .shared-tag { text-align: right; }
.log li.flash .bubble { outline: 2px solid #f5a623; outline-offset: 2px; }
.sender { margin: .4rem 0 .1rem .3rem; }
.bubble { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: .4rem .75rem; white-space: pre-wrap; word-break: break-word; }
.mine .bubble { background: var(--mine); color: #fff; border-color: var(--mine); }
.sending .bubble { opacity: .6; }
.ts { font-size: 11px; opacity: .6; margin-left: .6rem; float: right; margin-top: .3rem; }
.composer { border-top: 1px solid var(--line); padding: .7rem 1rem; background: var(--panel); }
.timer-badge { white-space: nowrap; }
.timer-badge svg { vertical-align: -1px; margin-right: .15rem; }
.ts .vanish { vertical-align: -1px; margin-right: .2rem; }

.composer textarea { resize: none; max-height: 8rem; }
@media (max-width: 720px) {
  .back { display: inline-flex; align-items: center; }
  .room.with-members { grid-template-columns: 1fr; }
  .room.with-members .main { display: none; }
}
</style>
