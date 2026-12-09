<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { guard, markRead, room, roomTitle, select, ui } from "../session.js";
import MembersPanel from "./MembersPanel.vue";
import FileBubble from "./FileBubble.vue";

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
const memberCount = computed(() => (void ui.tick, c.value?.members.length ?? 0));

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
onMounted(() => scrollDown(true));

const send = guard(async () => {
  const v = text.value.trim();
  if (!v || !c.value) return;
  text.value = "";
  scrollDown(true);
  await c.value.sendText(v);
});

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
        <button class="link back" @click="select('')">‹</button>
        <div class="grow">
          <div class="name" id="roomTitle">{{ entry ? roomTitle(entry) : "" }}</div>
          <div class="muted small">
            {{ memberCount }} 人
            <span v-if="!c.connected && !gone"> · 连接中…</span>
            <span v-if="c.role === 'owner'"> · 你是群主</span>
            <span v-else-if="c.role === 'admin'"> · 你是管理员</span>
          </div>
        </div>
        <button id="toggleMembers" @click="showMembers = !showMembers">成员</button>
      </header>

      <div ref="scroller" class="scroll">
        <div class="notice small" id="preJoinNotice">
          🔒 消息在成员的设备上加密，服务器只转发密文。<b>新成员看不到入群之前的消息</b>，那些消息不是加密给他们的。
        </div>
        <div v-if="!c.state && !gone" class="notice small">
          正在等待加入这个群…如果一直停在这里，可能是你换过浏览器：请群主或管理员把你移出再重新邀请。
        </div>
        <ul id="log" class="log">
          <li v-for="(m, i) in messages" :key="m.id" :class="[m.kind, { mine: m.kind !== 'system' && m.sender === ui.me?.name }]">
            <template v-if="m.kind === 'system'">{{ m.text }}</template>
            <template v-else>
              <div v-if="showSender(i)" class="sender small muted">{{ m.sender }}</div>
              <div class="bubble" :title="time(m.ts)">
                <FileBubble v-if="m.kind === 'file' && m.file" :client="c" :file="m.file" />
                <span v-else class="text">{{ m.text }}</span>
                <span class="ts">{{ time(m.ts) }}</span>
              </div>
            </template>
          </li>
          <li v-for="(t, i) in outbox" :key="'out' + i" class="mine sending" :class="t.kind">
            <div class="bubble">
              <span class="text">{{ t.kind === "file" ? "📎 " + t.text : t.text }}</span>
              <span class="ts">{{ t.uploading ? "加密上传中" : "发送中" }}</span>
            </div>
          </li>
        </ul>
      </div>

      <footer class="composer">
        <div v-if="gone" class="muted small">你已经不在这个群里了，只能查看以前的记录。</div>
        <form v-else id="form" class="row" @submit.prevent="send">
          <input id="filePicker" ref="picker" type="file" multiple hidden @change="onPick" />
          <button type="button" id="attach" class="attach" title="发送文件或图片（加密后上传）" :disabled="!canSend" @click="picker?.click()">📎</button>
          <textarea
            id="text"
            v-model="text"
            class="grow"
            rows="1"
            :placeholder="canSend ? '说点什么（Enter 发送，Shift+Enter 换行）' : '连接中…'"
            :disabled="!c.state"
            @keydown="onKey"
            @paste="onPaste"
          ></textarea>
          <button id="send" class="primary" :disabled="!canSend || !text.trim()">发送</button>
        </form>
      </footer>
    </div>
    <MembersPanel v-if="showMembers" :id="id" @close="showMembers = false" />
  </section>
</template>

<style scoped>
.room { display: grid; grid-template-columns: 1fr; min-height: 0; height: 100%; }
.room.with-members { grid-template-columns: 1fr 300px; }
.main { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
.head { padding: .7rem 1rem; border-bottom: 1px solid var(--line); background: var(--panel); }
.name { font-weight: 600; }
.back { display: none; font-size: 22px; }
.scroll { flex: 1; overflow-y: auto; padding: 1rem; }
.notice { background: var(--accent-soft); border-radius: 8px; padding: .5rem .8rem; margin: 0 auto .6rem; max-width: 560px; text-align: center; }
.log { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .25rem; }
.log li.system { align-self: center; color: var(--muted); font-size: 12px; margin: .4rem 0; text-align: center; }
.log li.text, .log li.file { align-self: flex-start; max-width: 75%; }
.log li.file .bubble { padding: .45rem; }
.log li.file .ts { margin-right: .3rem; }
.attach { font-size: 18px; padding: 0 .5rem; }
.main.dragging { outline: 2px dashed var(--mine); outline-offset: -6px; }
.log li.mine { align-self: flex-end; }
.sender { margin: .4rem 0 .1rem .3rem; }
.bubble { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: .4rem .75rem; white-space: pre-wrap; word-break: break-word; }
.mine .bubble { background: var(--mine); color: #fff; border-color: var(--mine); }
.sending .bubble { opacity: .6; }
.ts { font-size: 11px; opacity: .6; margin-left: .6rem; float: right; margin-top: .3rem; }
.composer { border-top: 1px solid var(--line); padding: .7rem 1rem; background: var(--panel); }
.composer textarea { resize: none; max-height: 8rem; }
@media (max-width: 720px) {
  .back { display: inline; }
  .room.with-members { grid-template-columns: 1fr; }
  .room.with-members .main { display: none; }
}
</style>
