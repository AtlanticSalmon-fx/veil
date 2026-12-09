<script setup lang="ts">
import { containsRecoveryPhrase } from "../../src/shared/recovery.js";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { askAiInRoom, cancelAi, dismissAiRun, dmPeer, guard, markRead, nameOf, room, roomTitle, select, systemText, trustOf, ui } from "../session.js";
import { isAiMention } from "../../src/client/ai.js";
import MembersPanel from "./MembersPanel.vue";
import FileBubble from "./FileBubble.vue";
import AiConfirm from "./AiConfirm.vue";
import AiSettings from "./AiSettings.vue";
import Avatar from "./Avatar.vue";
import { ArrowUp, Bell, BellOff, Bot, ChevronLeft, LockKeyhole, Paperclip, Search, ShieldAlert, SmilePlus, Timer, Users } from "@lucide/vue";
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

const messages = computed(() => {
  void ui.tick;
  const all = c.value?.messages ?? [];
  // A one-to-one chat has no "X invited Y to the group" to tell.
  return dmPeer(entry.value) ? all.filter((m) => !(m.kind === "system" && /邀请 .+ 加入了群聊$/.test(m.text))) : all;
});
/** Members whose identity key showed up in another version (see SafetyDialog). */
const keyChanged = computed(() => (void ui.tick, (c.value?.members ?? []).filter((u) => trustOf(u) === "changed")));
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
/** The other person, when this is a one-to-one chat. */
const peer = computed(() => (void ui.tick, dmPeer(entry.value)));

// Emoji reactions. The emoji are the member's own content (like the text of
// a message); the button that opens the picker is a line icon like the rest.
const REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "😢", "🙏", "👀", "✅", "🔥", "👏", "🤔", "😅", "🥳", "💯", "👌"];
const picking = ref("");
const reactionsOf = (m: Msg) =>
  Object.entries(m.reactions ?? {}).map(([emoji, users]) => ({
    emoji,
    n: users.length,
    mine: users.includes(ui.me?.name ?? ""),
    who: users.map((u) => (u === ui.me?.name ? "你" : nameOf(c.value!, u))).join("、"),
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

// Consecutive messages from one sender (within a few minutes) form a group:
// the name and avatar show once, and the bubbles sit closer together.
type Msg = (typeof messages.value)[number];
const sameGroup = (a: Msg | undefined, b: Msg | undefined) =>
  !!a && !!b && a.kind !== "system" && b.kind !== "system" && a.kind !== "ai" && b.kind !== "ai" && a.sender === b.sender &&
  Math.abs(b.ts - a.ts) < 5 * 60_000 && new Date(a.ts).toDateString() === new Date(b.ts).toDateString();
const groupFirst = (i: number) => !sameGroup(messages.value[i - 1], messages.value[i]);
const groupLast = (i: number) => !sameGroup(messages.value[i], messages.value[i + 1]);
const isMine = (m: Msg) => m.kind !== "system" && m.kind !== "ai" && m.sender === ui.me?.name;
const showSender = (i: number) => {
  const m = messages.value[i];
  return m.kind !== "system" && !isMine(m) && groupFirst(i);
};
/** A date line above the first message of each day. */
function dayLabel(i: number) {
  const m = messages.value[i];
  const prev = messages.value[i - 1];
  if (!m.ts) return "";
  const d = new Date(m.ts);
  if (prev?.ts && new Date(prev.ts).toDateString() === d.toDateString()) return "";
  const now = new Date();
  if (now.toDateString() === d.toDateString()) return "今天";
  if (new Date(now.getTime() - 86400_000).toDateString() === d.toDateString()) return "昨天";
  return d.toLocaleDateString([], now.getFullYear() === d.getFullYear() ? { month: "long", day: "numeric", weekday: "short" } : { year: "numeric", month: "long", day: "numeric" });
}
/** Inside a bubble only the clock time: the date is on the day line. */
const clock = (ts: number) => (ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : "");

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
  if (containsRecoveryPhrase(v)) throw new Error("这条消息里有一整串恢复密钥，已经拦下，没有发出。恢复密钥只抄在纸上，不要发给任何人。");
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

// The input grows with its text, up to a few lines.
const input = ref<HTMLTextAreaElement>();
watch(text, async () => {
  await nextTick();
  const el = input.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 160) + "px";
});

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
      class="main glass"
      :class="{ dragging }"
      @dragover.prevent="dragging = canSend"
      @dragleave.self="dragging = false"
      @drop.prevent="onDrop"
    >
      <header class="head row">
        <button class="icon-btn back" title="返回" @click="select('')"><ChevronLeft /></button>
        <Avatar v-if="entry && peer" :id="peer" :name="roomTitle(entry)" :size="38" />
        <Avatar v-else-if="entry" :id="id" :name="roomTitle(entry)" :size="38" square />
        <div class="grow">
          <div class="name" id="roomTitle">{{ entry ? roomTitle(entry) : "" }}</div>
          <div class="muted meta">
            <template v-if="peer">私聊</template><template v-else>{{ memberCount }} 人</template>
            <span v-if="!c.connected && !gone"> · 连接中…</span>
            <span v-if="peer && c.state && !c.members.includes(peer)"> · 等对方上线</span>
            <span v-else-if="peer"></span>
            <span v-else-if="c.role === 'owner'"> · 你是群主</span>
            <span v-else-if="c.role === 'admin'"> · 你是管理员</span>
            <span v-if="timer" id="timerBadge" class="timer-badge" :title="`新消息送达 ${timerText(timer)}后从所有设备上删除`"> · <Timer :size="12" />{{ timerText(timer) }}后消失</span>
          </div>
        </div>
        <button id="searchRoom" class="icon-btn" title="在这个群里搜索聊天记录（只在本机搜索）" @click="showSearch = true"><Search /></button>
        <button id="muteRoom" class="icon-btn" :class="{ on: muted }" :title="muted ? '已免打扰：这个群的新消息不通知。点一下恢复' : '免打扰：这个群的新消息不通知'" @click="toggleMute">
          <BellOff v-if="muted" /><Bell v-else />
        </button>
        <button id="toggleMembers" class="icon-btn" :class="{ on: showMembers }" :title="peer ? '聊天设置' : '成员和群设置'" @click="showMembers = !showMembers"><Users /><span class="sr-only">成员</span></button>
      </header>

      <div ref="scroller" class="scroll">
        <div class="notice" id="preJoinNotice">
          <LockKeyhole class="lead" :size="14" /><span>消息在成员的设备上加密，服务器只转发密文。<b>新成员和新设备看不到加入之前的消息</b>，那些消息不是加密给它们的。</span>
        </div>
        <div v-if="keyChanged.length" id="keyChangedBanner" class="notice danger">
          <ShieldAlert class="lead" :size="14" /><span><b>{{ keyChanged.map((u) => nameOf(c!, u)).join("、") }} 的身份密钥出现了另一个版本</b>，可能有人在冒充。
          <a href="#" @click.prevent="ui.verify = { user: keyChanged[0] }">查看并核对安全码</a></span>
        </div>
        <div v-if="timer" id="timerNotice" class="notice">
          <Timer class="lead" :size="14" /><span>本群开启了消息定时消失：新消息送达 {{ timerText(timer) }}后，从所有成员的设备上删除。
          对方仍然可以截图或用改过的客户端保存，这一点防不住。</span>
        </div>
        <div v-if="!c.state && !gone" class="notice">
          <span>正在等待把这台设备加进群：群里任何一台设备（包括你自己的其他设备）在线时会自动完成。加入之前的消息在这台设备上看不到。</span>
        </div>
        <ul id="log" class="log">
          <li
            v-for="(m, i) in messages"
            :key="m.id"
            :data-id="m.id"
            :class="[m.kind, { mine: isMine(m), flash: highlight.includes(m.id), first: groupFirst(i), last: groupLast(i) }]"
          >
            <div v-if="dayLabel(i)" class="day">{{ dayLabel(i) }}</div>
            <template v-if="m.kind === 'system'"><span class="sys">{{ peer ? systemText(c, m.text).replace(/群聊/g, "聊天") : systemText(c, m.text) }}</span></template>
            <template v-else>
              <template v-if="m.kind === 'ai' && m.ai">
                <span class="who ai-avatar"><Bot /></span>
                <div class="sender ai-label"><b>AI</b><span class="model">{{ m.ai.model }}</span> · {{ m.sender === ui.me?.name ? "你" : nameOf(c, m.sender) }} 问的</div>
                <div class="bubble ai-bubble" :title="time(m.ts)">
                  <div v-if="m.ai.question" class="quote small">{{ m.ai.question }}</div>
                  <span class="text">{{ m.text }}</span>
                  <div class="ai-foot">
                    <span>{{ m.sender === ui.me?.name ? "你" : nameOf(c, m.sender) }} 把提问<template v-if="m.ai.shared.length">和 </template></span>
                    <a v-if="m.ai.shared.length" href="#" class="shared-link" @click.prevent="showShared(m.ai.shared)">{{ m.ai.shared.length }} 条消息</a>
                    <span>发给了 AI（离开了加密范围）</span>
                    <span class="ts"><Timer v-if="m.expiresAt" class="vanish" :size="11" :title="`${until(m.expiresAt)} 消失`" />{{ clock(m.ts) }}</span>
                  </div>
                  <button v-if="canSend && !m.reactions" type="button" class="add-react corner" title="回应一个表情" @click="openPicker(m.id)"><SmilePlus /><span class="sr-only">加表情</span></button>
                </div>
              </template>
              <template v-else>
                <Avatar v-if="!isMine(m) && groupLast(i)" class="who" :id="m.sender" :name="nameOf(c, m.sender)" :size="30" />
                <div v-if="showSender(i)" class="sender" :title="`ID：${m.sender}`">{{ nameOf(c, m.sender) }}</div>
                <div class="bubble" :title="time(m.ts)">
                  <FileBubble v-if="m.kind === 'file' && m.file" :client="c" :file="m.file" />
                  <span v-else class="text">{{ m.text }}</span>
                  <span class="ts" :title="m.expiresAt ? `${until(m.expiresAt)} 消失` : undefined"><Timer v-if="m.expiresAt" class="vanish" :size="11" />{{ clock(m.ts) }}</span>
                  <button v-if="canSend && !m.reactions" type="button" class="add-react corner" title="回应一个表情" @click="openPicker(m.id)"><SmilePlus /><span class="sr-only">加表情</span></button>
                </div>
                <div v-if="sharedWithAi.has(m.id)" class="shared-tag"><Bot :size="11" />已发给 AI</div>
              </template>
              <div v-if="m.reactions" class="reacts">
                <button
                  v-for="r in reactionsOf(m)"
                  :key="r.emoji"
                  type="button"
                  class="chip"
                  :class="{ on: r.mine }"
                  :data-emoji="r.emoji"
                  :title="`${r.who}${r.mine ? '（点一下取消）' : ''}`"
                  :disabled="!canSend"
                  @click="react(m, r.emoji)"
                ><span class="emoji">{{ r.emoji }}</span><span class="n">{{ r.n }}</span></button>
                <button v-if="canSend" type="button" class="add-react chip" title="回应一个表情" @click="openPicker(m.id)"><SmilePlus /><span class="sr-only">加表情</span></button>
              </div>
              <div v-if="picking === m.id" class="picker" role="menu">
                <button v-for="e in REACTIONS" :key="e" type="button" class="pick" :class="{ on: m.reactions?.[e]?.includes(ui.me?.name ?? '') }" :data-emoji="e" @click="react(m, e)">{{ e }}</button>
              </div>
            </template>
          </li>
          <li v-for="(t, i) in outbox" :key="'out' + i" class="mine sending first last" :class="t.kind">
            <div class="bubble">
              <span class="text"><Paperclip v-if="t.kind === 'file'" class="lead" /><Bot v-else-if="t.kind === 'ai'" class="lead" />{{ t.text }}</span>
              <span class="ts">{{ t.uploading ? "加密上传中" : "发送中" }}</span>
            </div>
          </li>
          <li v-if="aiRun" id="aiRun" class="ai first last">
            <span class="who ai-avatar"><Bot /></span>
            <div class="sender ai-label"><b>AI</b><span class="model">{{ aiRun.model }}</span> · 只有你看得到，完成后加密发到群里</div>
            <div class="bubble ai-bubble">
              <div v-if="aiRun.question" class="quote small">{{ aiRun.question }}</div>
              <span v-if="aiRun.error" class="err">{{ aiRun.error }}</span>
              <span v-else class="text">{{ aiRun.text || "思考中…" }}</span>
              <div class="ai-foot">
                <button v-if="!aiRun.error" type="button" id="aiStop" class="link" @click="cancelAi(id)">停止</button>
                <button v-else type="button" class="link" @click="dismissAiRun(id)">关闭</button>
              </div>
            </div>
          </li>
        </ul>
      </div>

      <footer class="composer">
        <div v-if="gone" class="muted small gone-note">你已经不在这个群里了，只能查看以前的记录。</div>
        <form v-else id="form" class="box" @submit.prevent="send">
          <input id="filePicker" ref="picker" type="file" multiple hidden @change="onPick" />
          <button
            type="button"
            id="mentionAi"
            class="icon-btn"
            :title="aiOn ? '问 AI（会先让你确认要发出去的内容）' : '群主没有开启本群的 @AI'"
            :disabled="!canSend || !aiOn"
            @click="mentionAi"
          ><Bot /></button>
          <button type="button" id="attach" class="icon-btn" title="发送文件或图片（加密后上传）" :disabled="!canSend" @click="picker?.click()"><Paperclip /></button>
          <textarea
            id="text"
            ref="input"
            v-model="text"
            class="grow"
            rows="1"
            :placeholder="canSend ? (aiOn ? '发消息，或输入 @AI 提问' : '发消息') : '连接中…'"
            :title="`Enter 发送，Shift+Enter 换行${aiOn ? '，@AI 提问' : ''}`"
            :disabled="!c.state"
            @keydown="onKey"
            @paste="onPaste"
          ></textarea>
          <button id="send" class="primary send" title="发送（Enter）" :disabled="!canSend || !text.trim()"><ArrowUp /><span class="sr-only">发送</span></button>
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
.room { display: grid; grid-template-columns: 1fr; gap: var(--gap); min-height: 0; height: 100%; }
.room.with-members { grid-template-columns: 1fr 340px; }
.main { display: flex; flex-direction: column; min-height: 0; min-width: 0; position: relative; background: var(--surface); }
.head { padding: .6rem .75rem .6rem 1.1rem; border-bottom: 1px solid var(--line); background: var(--head); gap: .25rem; padding-top: calc(.6rem + env(safe-area-inset-top)); }
.head .avatar { margin-right: .5rem; }
.name { font-weight: 600; font-size: 16px; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta { font-size: 12.5px; line-height: 1.4; }
.back { display: none; margin-left: -.5rem; }
.timer-badge { white-space: nowrap; }
.timer-badge svg { vertical-align: -1px; margin-right: .15rem; }

.scroll { flex: 1; overflow-y: auto; padding: 1.1rem 1.25rem 1rem; }
.notice {
  display: flex; gap: .45rem; align-items: flex-start; justify-content: center;
  max-width: 540px; margin: 0 auto .6rem; padding: .5rem .8rem;
  font-size: 12.5px; line-height: 1.5; color: var(--muted);
  background: var(--panel); border: 1px solid var(--glass-line); border-radius: 14px;
}
.notice b { color: var(--text); font-weight: 600; }
.notice .lead { margin-top: 2px; color: var(--accent); }
.notice.danger { background: var(--danger-soft); border-color: transparent; color: var(--text); }
.notice.danger .lead { color: var(--danger); }
.lead { margin-right: .3rem; }

.log { list-style: none; margin: 0 auto; padding: 0; max-width: 880px; display: flex; flex-direction: column; }
.log li { display: flex; flex-direction: column; align-items: flex-start; position: relative; padding-left: 40px; margin-top: 2px; }
.log li.first { margin-top: 12px; }
.log li.mine { align-items: flex-end; padding-left: 0; }
.log li.system { align-items: center; padding-left: 0; margin: 12px 0 2px; }
.sys { color: var(--muted); font-size: 12px; text-align: center; padding: .05rem .7rem; }
.day { align-self: center; margin: 6px 0 12px; margin-left: -40px; font-size: 12px; font-weight: 500; color: var(--muted); background: var(--panel); border: 1px solid var(--glass-line); border-radius: 999px; padding: .05rem .7rem; }
.mine .day, .system .day { margin-left: 0; }
.who { position: absolute; left: 0; bottom: 0; }
.log li:has(.shared-tag) .who { bottom: 20px; }
.log li:has(.reacts) .who { bottom: 32px; }
.log li:has(.shared-tag):has(.reacts) .who { bottom: 52px; }
.sender { font-size: 12.5px; font-weight: 500; color: var(--muted); margin: 0 0 3px 12px; }
.bubble {
  max-width: min(78%, 620px); background: var(--bubble); border: 1px solid var(--glass-line); border-radius: 20px;
  padding: .42rem .8rem; white-space: pre-wrap; word-break: break-word; box-shadow: var(--shadow-1);
}
.log li:not(.mine):not(.first) .bubble { border-top-left-radius: 7px; }
.log li:not(.mine):not(.last) .bubble { border-bottom-left-radius: 7px; }
.log li.mine:not(.first) .bubble { border-top-right-radius: 7px; }
.log li.mine:not(.last) .bubble { border-bottom-right-radius: 7px; }
.mine .bubble { background: var(--mine); color: var(--mine-text); border-color: transparent; box-shadow: 0 6px 18px var(--accent-glow); }
.sending .bubble { opacity: .6; }

/* 表情回应：气泡右下角的线条图标按钮，点开选表情；已有的回应排在气泡下面 */
.bubble { position: relative; }
.add-react { border: 1px solid var(--line); background: var(--raised); color: var(--muted); padding: 0; cursor: pointer; display: inline-grid; place-items: center; box-shadow: var(--shadow-1); }
.add-react:hover { color: var(--accent); border-color: var(--line-strong); }
.add-react svg { width: 15px; height: 15px; }
.add-react.corner { position: absolute; right: -9px; bottom: -9px; width: 26px; height: 26px; min-height: 0; border-radius: 50%; opacity: 0; transition: opacity .12s; z-index: 1; }
.log li:hover .add-react.corner, .add-react.corner:focus-visible { opacity: 1; }
.reacts { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 4px 2px; max-width: min(78%, 620px); }
.mine .reacts { justify-content: flex-end; }
.chip { display: inline-flex; align-items: center; gap: .3rem; height: 26px; min-height: 0; padding: 0 .5rem; border-radius: 999px; border: 1px solid var(--line); background: var(--raised); color: var(--text); font-size: 12.5px; font-weight: 500; line-height: 1; box-shadow: none; cursor: pointer; }
.chip .emoji { font-size: 15px; }
.chip .n { font-variant-numeric: tabular-nums; color: var(--muted); }
.chip.on { background: var(--accent-soft); border-color: var(--accent); }
.chip.on .n { color: var(--accent); }
.chip.add-react { padding: 0 .45rem; }
.picker { display: grid; grid-template-columns: repeat(8, 34px); gap: 2px; margin: 6px 0 2px; padding: 6px; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 16px; box-shadow: var(--shadow-2); z-index: 3; }
.pick { width: 34px; height: 34px; min-height: 0; padding: 0; border: 0; background: none; border-radius: 10px; font-size: 20px; line-height: 1; cursor: pointer; box-shadow: none; }
.pick:hover { background: var(--side-hover); }
.pick.on { background: var(--accent-soft); }
@media (hover: none) { .add-react.corner { opacity: .85; } }
.log li.file .bubble { padding: .45rem; }
.log li.file .ts { margin-right: .3rem; }
.ts { font-size: 11px; opacity: .62; margin-left: .7rem; float: right; margin-top: .42rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ts .vanish { vertical-align: -1px; margin-right: .2rem; }
.log li.flash .bubble { outline: 2px solid var(--flash); outline-offset: 2px; }
.shared-tag { font-size: 11px; color: var(--muted); margin: 3px 8px 0; display: flex; align-items: center; gap: .2rem; }

/* AI 的回答：和成员的气泡明显不同，一眼看得出不是人说的 */
.log li.ai { margin-top: 12px; }
.ai-avatar { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 50%; background: var(--fill); color: var(--on-accent); top: 0; bottom: auto; box-shadow: 0 4px 12px var(--accent-glow); }
.ai-avatar svg { width: 17px; height: 17px; }
.ai-label b { color: var(--accent); font-weight: 700; margin-right: .4rem; }
.ai-label .model { font-family: var(--mono); font-size: 11.5px; }
.bubble.ai-bubble { background: var(--panel); border-color: color-mix(in srgb, var(--fill) 30%, transparent); border-radius: 7px 20px 20px 20px; max-width: min(88%, 680px); padding: .65rem .9rem; box-shadow: 0 8px 30px color-mix(in srgb, var(--fill) 14%, transparent); }
.quote { border-left: 2px solid var(--fill); padding-left: .55rem; margin-bottom: .45rem; color: var(--muted); white-space: pre-wrap; }
.ai-foot { display: flex; flex-wrap: wrap; gap: .25rem; align-items: baseline; margin-top: .5rem; padding-top: .4rem; border-top: 1px solid var(--line); color: var(--muted); font-size: 12px; }
.ai-foot .ts { margin-left: auto; margin-top: 0; float: none; }

.main.dragging::after { content: "松开，加密后发送"; position: absolute; inset: 8px; display: grid; place-items: center; border: 2px dashed var(--accent); border-radius: 16px; background: var(--sheet); color: var(--accent); z-index: 2; font-weight: 600; pointer-events: none; }

.composer { padding: .2rem 1.25rem 1rem; padding-bottom: calc(1rem + env(safe-area-inset-bottom)); }
.box {
  display: flex; align-items: flex-end; gap: .1rem; max-width: 880px; margin: 0 auto; padding: 5px;
  background: var(--raised); border: 1px solid var(--glass-line); border-radius: 26px; box-shadow: 0 6px 24px rgba(30, 35, 90, .1);
  transition: border-color .12s, box-shadow .12s;
}
.box:focus-within { box-shadow: var(--ring), 0 6px 24px rgba(30, 35, 90, .1); }
.box .icon-btn { border-radius: 50%; }
.box textarea { resize: none; max-height: 160px; border: 0 !important; background: none; box-shadow: none !important; padding: .4rem .45rem; min-height: 36px; line-height: 1.45; }
.send { width: 36px; height: 36px; min-height: 0; padding: 0; border-radius: 50%; display: inline-grid; place-items: center; flex: none; }
.send svg { width: 19px; height: 19px; stroke-width: 2.25; }
.gone-note { text-align: center; padding: .6rem; }

@media (max-width: 720px) {
  .back { display: inline-grid; }
  .main { border-radius: 0; border: 0; }
  .head { padding-left: .75rem; }
  .scroll { padding: .9rem .7rem .8rem; }
  .composer { padding: .2rem .6rem .6rem; padding-bottom: calc(.6rem + env(safe-area-inset-bottom)); }
  .bubble { max-width: 86%; }
  .room.with-members { grid-template-columns: 1fr; }
  .room.with-members .main { display: none; }
}
</style>
