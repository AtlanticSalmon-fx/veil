<script setup lang="ts">
import { containsRecoveryPhrase } from "../../src/shared/recovery.js";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import NoticeDialog from "./NoticeDialog.vue";
import { draftOf, flushDrafts, forwardable, setDraft, avatarOf, askAiInRoom, cancelAi, dismissAiRun, dismissUnread, dmPeer, hiddenFrom, isBlocked, setBlocked, summarizable, unreadWhenOpened, guard, isFavorite, markRead, mentionsMe, nameOf, senderOf, room, setFavorite, systemText, toast, trustOf, ui } from "../session.js";
import { shorten, type Quote } from "../../src/shared/chat.js";
import { plainOf } from "../../src/shared/markdown.js";
import { isAiMention } from "../../src/client/ai.js";
import MembersPanel from "./MembersPanel.vue";
import FileBubble from "./FileBubble.vue";
import AiConfirm from "./AiConfirm.vue";
import AiSettings from "./AiSettings.vue";
import Avatar from "./Avatar.vue";
import SummaryDialog from "./SummaryDialog.vue";
import TasksPanel from "./TasksPanel.vue";
import { ArrowUp, Ban, Copy, Bot, Webhook, Flag, CheckCheck, Forward, ListPlus, LockKeyhole, Megaphone, MessagesSquare, Mic, Sparkles, Paperclip, Pencil, Pin, PinOff, Reply, ShieldAlert, SmilePlus, Star, Timer, MessageSquareX, Users, X } from "@lucide/vue";
import ThreadPanel from "./ThreadPanel.vue";
import PollCard from "./PollCard.vue";
import HookCard from "./HookCard.vue";
import PollDialog from "./PollDialog.vue";
import ForwardDialog from "./ForwardDialog.vue";
import ReportDialog from "./ReportDialog.vue";
import PinBar from "./PinBar.vue";
import RoomHeader from "./RoomHeader.vue";
import SearchPanel from "./SearchPanel.vue";
import FilesPanel from "./FilesPanel.vue";
import VoiceBubble from "./VoiceBubble.vue";
import VoiceRecorder from "./VoiceRecorder.vue";
import { isVoice } from "../../src/client/files.js";
import { hasAllTag, previewText, timerText } from "../../src/client/veil.js";
import MessageText from "./MessageText.vue";
import { useFormatKeys } from "../room/formatKeys.js";
import { backCloses } from "../nav.js";
import { enterSends } from "../viewport.js";
import { $t, listJoin } from "../i18n/index.js";
import T from "../i18n/T.vue";
import MessageActions, { type Action } from "./MessageActions.vue";
import { onHold, sheetMode } from "../longpress.js";
import { isPhone } from "../layout.js";
import { clock, dayLabel as dayLine, time, until } from "../room/format.js";
import { useMentions } from "../room/mentions.js";
import { REACTIONS, useReactions } from "../room/reactions.js";
import { useReceipts } from "../room/receipts.js";
import { useStickyBottom } from "../room/scroll.js";
import { useAttachments } from "../room/attachments.js";
import type { Msg } from "../room/types.js";

const props = defineProps<{ id: string }>();
const entry = computed(() => (void ui.tick, room(props.id)));
const c = computed(() => entry.value?.client);
// What I typed here and did not send is still there when I come back (session/drafts.ts).
const text = ref(draftOf(props.id));
/** The draft, put aside while the input holds a message being edited. */
let draftAside = "";
watch(text, (v) => !editing.value && setDraft(props.id, v));
onBeforeUnmount(flushDrafts);
// Opened straight from a link while this device's drafts were still being read.
watch(() => ui.drafts[props.id], (d) => d && !text.value && !editing.value && (text.value = d));
// A reply typed into a notification that could not be sent there (appFeatures.ts).
watch(() => ui.draft, (d) => {
  if (d?.room !== props.id) return;
  text.value = text.value ? `${text.value}\n${d.text}` : d.text;
  ui.draft = null;
}, { immediate: true });
const showMembers = ref(false);
/** The open thread: id of the message it hangs off. */
const thread = ref("");
function openThread(id: string) {
  showMembers.value = false;
  thread.value = id;
  tapped.value = "";
}
/** The thread a message leads to: its own, or (for a stand-in first reply) the one it belongs to. */
const threadId = (m: Msg) => m.th?.id ?? m.id;
function threadInfo(m: Msg) {
  const all = threads.value.get(threadId(m)) ?? [];
  // A stand-in is itself the first reply: the chip counts the ones after it.
  const list = m.th ? all.slice(1) : all;
  if (!list.length) return null;
  const last = list[list.length - 1];
  const seen = ui.threadSeen[`${props.id}:${threadId(m)}`] ?? 0;
  return { n: list.length, last, fresh: list.some((x) => x.seq > seen && x.sender !== ui.me?.name) };
}
const pinned = computed(() => (void ui.tick, new Set((c.value?.pins ?? []).map((p) => p.id))));
const togglePin = guard(async (m: Msg) => {
  tapped.value = "";
  await c.value!.pin(m.id, !pinned.value.has(m.id));
});
const toggleFav = guard(async (m: Msg) => {
  tapped.value = "";
  const on = !isFavorite(props.id, m.id);
  await setFavorite(props.id, m.id, on);
  toast(on ? $t("已收藏：只有你自己的设备看得到") : $t("已取消收藏"));
});
/** Scroll to a message; one inside a thread opens the thread. */
async function goTo(id: string) {
  await reveal([id]);
  const m = byId.value.get(id);
  if (!m) return toast($t("原消息不在这台设备上：它可能已经消失，或者早于你加入"));
  if (m.th && !mainList.value.includes(m)) return openThread(m.th.id);
  showShared([id]);
}
const scroller = ref<HTMLElement>();
const logEl = ref<HTMLElement>();
// The input grows with its text, up to a few lines (watch below).
const input = ref<HTMLTextAreaElement>();

/** Everything in the room, thread replies included; not from people I blocked (session/blocks.ts). */
const allMessages = computed(() => (void ui.tick, (c.value?.messages ?? []).filter((m) => !hiddenFrom(m))));
/** Replies of each thread, by the id of the message it hangs off. */
const threads = computed(() => {
  const t = new Map<string, typeof allMessages.value>();
  for (const m of allMessages.value) {
    if (!m.th || m.kind === "system") continue;
    const list = t.get(m.th.id);
    if (list) list.push(m);
    else t.set(m.th.id, [m]);
  }
  return t;
});
/**
 * The main chat: thread replies stay in their thread. When the message a
 * thread hangs off is not on this device (I joined later), its first reply
 * stands in for it here, so the thread can still be found.
 */
const mainList = computed(() => {
  const all = allMessages.value;
  // (A recalled message is no longer there to hang a thread off.)
  const ids = new Set(all.filter((m) => m.kind !== "system").map((m) => m.id));
  const dm = !!dmPeer(entry.value);
  return all.filter((m) => {
    if (m.th) return !ids.has(m.th.id) && threads.value.get(m.th.id)?.[0] === m;
    // A one-to-one chat has no "X invited Y to the group" to tell.
    return !(dm && m.kind === "system" && /邀请 .+ 加入了群聊$| invited .+ to the group$/.test(m.text));
  });
});
/**
 * What is drawn: the newest part of the main chat. Scrolling to the top
 * draws more, reading older messages from the device when all in memory
 * are drawn (loadOlder). Drawing thousands at once made opening a long
 * chat, and every new message in it, take seconds on a phone
 * (scripts/history-bench.ts).
 */
const SHOW_STEP = 60;
const shown = ref(SHOW_STEP);
const messages = computed(() => mainList.value.slice(-shown.value));
/** Older ones to draw: in memory, or still to be read. */
const moreAbove = computed(() => (void ui.tick, mainList.value.length > shown.value || !!c.value?.hasOlder));
const loadingOlder = ref(false);
// New messages at the bottom. Reading further up: the ones on screen stay
// drawn (what is being read must not move). At the bottom: the oldest drawn
// make way, so a long session does not draw ever more.
watch(
  () => [mainList.value.length, mainList.value.at(-1)?.id] as const,
  ([n, last], before) => {
    const el = scroller.value;
    const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (before && last !== before[1] && n > before[0] && !atBottom) shown.value += n - before[0];
  },
);
/** Draw more above, keeping what is on screen where it is. */
async function showMore() {
  const el = scroller.value;
  if (loadingOlder.value || !el || !moreAbove.value) return;
  loadingOlder.value = true;
  try {
    if (mainList.value.length <= shown.value) await c.value?.loadOlder();
    const fromBottom = el.scrollHeight - el.scrollTop;
    shown.value += SHOW_STEP;
    await nextTick();
    el.scrollTop = el.scrollHeight - fromBottom;
  } catch (e) {
    console.warn("older messages", e);
  } finally {
    loadingOlder.value = false;
  }
}
function onScroll() {
  if (scroller.value && scroller.value.scrollTop < 400) void showMore();
}
/** Make sure these messages are read and drawn (a quote, a search result, a pin...). */
async function reveal(ids: string[]) {
  const cl = c.value;
  if (!cl) return;
  for (const id of ids) if (!cl.messages.some((m) => m.id === id) && cl.has(id)) await cl.loadBack(id).catch((e) => console.warn("older messages", e));
  await nextTick();
  const list = mainList.value;
  let first = list.length;
  for (const id of ids) {
    const i = list.findIndex((m) => m.id === id);
    if (i >= 0 && i < first) first = i;
  }
  // A few above it too, for context.
  if (first < list.length - shown.value) shown.value = list.length - first + 10;
  await nextTick();
}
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
// AI summary and to-dos.
const showSummary = ref(false);
// A phone has room for a short hint only in the message box.
const narrow = isPhone();
/** Messages that were unread when this room was opened (what the summary offers first). */
const unreadCount = computed(() => (void ui.tick, unreadWhenOpened(props.id).filter((m) => summarizable(m) && m.sender !== ui.me?.name).length));
const showTasks = ref(false);
/** The message being turned into a to-do. */
const taskFrom = ref<Msg>();
function toTask(m: Msg) {
  tapped.value = "";
  taskFrom.value = m;
  showTasks.value = true;
}
function closeTasks() {
  showTasks.value = false;
  taskFrom.value = undefined;
}
/** The other person, when this is a one-to-one chat. */
const peer = computed(() => (void ui.tick, dmPeer(entry.value)));


const { picking, reactionsOf, react, openPicker } = useReactions(c);

const timer = computed(() => (void ui.tick, c.value?.timer ?? 0));


// Consecutive messages from one sender (within a few minutes) form a group:
// the name and avatar show once, and the bubbles sit closer together.
const sameGroup = (a: Msg | undefined, b: Msg | undefined) =>
  !!a && !!b && a.kind !== "system" && b.kind !== "system" && a.kind !== "ai" && b.kind !== "ai" && a.sender === b.sender && a.hook?.id === b.hook?.id &&
  Math.abs(b.ts - a.ts) < 5 * 60_000 && new Date(a.ts).toDateString() === new Date(b.ts).toDateString();
const groupFirst = (i: number) => !sameGroup(messages.value[i - 1], messages.value[i]);
const groupLast = (i: number) => !sameGroup(messages.value[i], messages.value[i + 1]);
const isMine = (m: Msg) => m.kind !== "system" && m.kind !== "ai" && m.sender === ui.me?.name;
// Screen readers: read out a message from someone else as it arrives (not what is already there
// when a room opens, nor older history loading above).
const announce = ref("");
watch(
  () => [props.id, messages.value.at(-1)?.id] as const,
  ([room, last], before) => {
    const m = messages.value.at(-1);
    if (!before || room !== before[0] || !before[1] || last === before[1] || !m || m.kind === "system" || (m.kind !== "ai" && m.sender === ui.me?.name) || !c.value) return;
    announce.value = $t("{who}：{text}", { who: m.kind === "ai" ? "AI" : senderOf(c.value, m), text: previewText(m) });
  },
);
const showSender = (i: number) => {
  const m = messages.value[i];
  return m.kind !== "system" && !isMine(m) && groupFirst(i);
};

/** A date line above the first message of each day. */
const dayLabel = (i: number) => dayLine(messages.value[i].ts, messages.value[i - 1]?.ts);

watch(() => allMessages.value.length + outbox.value.length, () => {
  scrollDown();
  markRead(props.id);
});
onMounted(() => (ui.jump ? jump() : scrollDown(true)));
const { scrollDown } = useStickyBottom(scroller, logEl, !ui.jump);
// My question to the AI went out: show the answer as it starts, wherever I was.
watch(() => !!aiRun.value, (on) => on && scrollDown(true));
// A search result in this room was picked.
watch(() => ui.jump, (id) => id && jump());
async function jump() {
  const id = ui.jump;
  ui.jump = "";
  await reveal([id]);
  const m = byId.value.get(id);
  if (m?.th && !mainList.value.includes(m)) return openThread(m.th.id);
  if (!document.querySelector(`#log li[data-id="${CSS.escape(id)}"]`)) return scrollDown(true);
  showShared([id]);
}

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
    if (!aiOn.value) throw new Error(c.value.role === "owner" ? $t("本群还没开启 @AI：在「成员」里打开") : $t("群主没有开启本群的 @AI"));
    asking.value = v; // confirm first: this leaves the encryption
    return;
  }
  // Members picked from the @ list whose "@name" is still in the text.
  const at = mentionedIn(v);
  const re = replyTo.value;
  text.value = "";
  replyTo.value = "";
  mentioned.clear();
  scrollDown(true);
  // "@所有人" from the owner or an admin reaches everyone (others' is plain text).
  const all = c.value.canManage && !peer.value && hasAllTag(v);
  await c.value.sendText(v, { re: re || undefined, at, all });
});

// ---- edit and recall ------------------------------------------------------------------

/** Id of my message being edited: its text is in the input until sent or cancelled. */
const editing = ref("");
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
const recall = guard(async (m: Msg) => {
  tapped.value = "";
  await c.value!.recall(m.id);
});
/** Checked when drawn: the time limit runs out without anything else changing. */
const can = (what: "edit" | "recall", m: Msg) => canSend.value && !!c.value?.can(what, m);

// ---- announcement ---------------------------------------------------------------------

const notice = computed(() => (void ui.tick, peer.value ? null : c.value?.notice?.text ? c.value.notice : null));
const showNotice = ref(false);

// ---- replies ------------------------------------------------------------------------

/** Id of the message being answered (shown above the input until sent or dismissed). */
const replyTo = ref("");
/** The message whose actions show (touch screens have no hover): tapped last. */
const tapped = ref("");
const byId = computed(() => new Map(allMessages.value.map((m) => [m.id, m])));
// System lines are written for groups; a private chat is not one.
const sysText = (text: string) => {
  const s = systemText(c.value!, text);
  return peer.value ? s.replace(/群聊/g, "聊天").replace(/\bthe group\b/g, "the chat") : s; // i18n-ignore
};
const whoOf = (sender: string, ai?: boolean) => (ai ? "AI" : sender === ui.me?.name ? $t("你") : nameOf(c.value!, sender));
/** A webhook's notification: no member wrote it, so it cannot be pinned, starred, made a task or reported. */
const isHook = (m: Msg) => m.kind === "hook";
/** What a quote shows: the original if this device has it, else what the replier attached. */
function quoteOf(q: Quote) {
  const o = byId.value.get(q.id);
  if (o?.recalled) return { who: whoOf(o.sender), text: $t("消息已撤回"), here: true };
  if (o && o.kind !== "system") return { who: o.kind === "hook" ? senderOf(c.value!, o) : whoOf(o.sender, o.kind === "ai"), text: shorten(previewText(o), 140), here: true };
  // Further back than what has been read so far: still here, a tap away.
  const here = !!c.value?.has(q.id);
  return { who: whoOf(q.sender, q.ai), text: q.text ?? (here ? "…" : $t("原消息不在这台设备上")), here };
}
const replying = computed(() => {
  const m = replyTo.value && byId.value.get(replyTo.value);
  return m && m.kind !== "system" ? quoteOf({ id: m.id, sender: m.sender }) : null;
});
// The message being edited was recalled or disappeared meanwhile.
watch(() => !editing.value || byId.value.get(editing.value)?.kind === "text", (ok) => !ok && cancelEdit());
// The answered message disappeared (timer) before the reply was sent.
watch(replying, (r) => !r && (replyTo.value = ""));
function reply(m: Msg) {
  replyTo.value = m.id;
  tapped.value = "";
  input.value?.focus();
}
const openQuote = (q: Quote) => goTo(q.id);

// ---- actions on a phone ---------------------------------------------------------------

// Holding a message brings its actions up in a sheet from the bottom
// (MessageActions.vue). On a wide screen with a mouse they sit beside the
// bubble instead, shown on hover.
/** Id of the message whose sheet is open. */
const sheet = ref("");
const sheetMsg = computed(() => {
  const m = sheet.value ? byId.value.get(sheet.value) : undefined;
  return m && m.kind !== "system" ? m : undefined;
});
// Recalled or disappeared while the sheet was open.
watch(sheetMsg, (m) => !m && (sheet.value = ""));
onHold(logEl, "li[data-id] .bubble", (el) => {
  input.value?.blur(); // the keyboard would cover half the sheet
  sheet.value = el.closest<HTMLElement>("li[data-id]")?.dataset.id ?? "";
});
function tapBubble(m: Msg) {
  // A narrow window with a mouse: there is nothing to hold with, a click opens the sheet.
  if (sheetMode()) return void (!window.matchMedia("(pointer: coarse)").matches && (sheet.value = m.id));
  tapped.value = tapped.value === m.id ? "" : m.id;
}
const sheetActions = computed<Action[]>(() => {
  void ui.tick;
  const m = sheetMsg.value;
  if (!m) return [];
  const out: Action[] = [];
  const person = m.kind !== "ai"; // an AI answer can be copied, reacted to and unsent
  const member = person && !isHook(m); // a notification can be answered, discussed, copied and unsent
  if (person && canSend.value) out.push({ key: "reply", label: $t("回复"), icon: Reply });
  if (person && (canSend.value || threadInfo(m))) out.push({ key: "thread", label: $t("话题"), icon: MessagesSquare });
  if (m.kind !== "file" && m.text) out.push({ key: "copy", label: $t("复制"), icon: Copy });
  if (forwardable(m)) out.push({ key: "forward", label: $t("转发"), icon: Forward });
  if (member && canSend.value) out.push(pinned.value.has(m.id) ? { key: "pin", label: $t("取消置顶"), icon: PinOff, on: true } : { key: "pin", label: $t("置顶@@操作"), icon: Pin });
  if (member) out.push(isFavorite(props.id, m.id) ? { key: "fav", label: $t("取消收藏"), icon: Star, on: true } : { key: "fav", label: $t("收藏@@操作"), icon: Star });
  if (member && canSend.value) out.push({ key: "task", label: $t("转为待办"), icon: ListPlus });
  if (person && can("edit", m)) out.push({ key: "edit", label: $t("编辑"), icon: Pencil });
  if (can("recall", m)) out.push({ key: "recall", label: $t("撤回"), icon: MessageSquareX, danger: true });
  if (reportable(m)) out.push({ key: "report", label: $t("举报"), icon: Flag, danger: true });
  return out;
});
function sheetPick(key: string) {
  const m = sheetMsg.value;
  sheet.value = "";
  if (!m) return;
  if (key === "reply") reply(m);
  else if (key === "thread") openThread(threadId(m));
  else if (key === "copy") copyText(m);
  else if (key === "forward") forward(m);
  else if (key === "pin") togglePin(m);
  else if (key === "fav") toggleFav(m);
  else if (key === "task") toTask(m);
  else if (key === "edit") startEdit(m);
  else if (key === "recall") recall(m);
  else if (key === "report") report(m);
}
function sheetReact(emoji: string) {
  const m = sheetMsg.value;
  sheet.value = "";
  if (m) react(m, emoji);
}
// ---- forward and polls --------------------------------------------------------------

/** The message being forwarded (ForwardDialog.vue). */
const forwarding = ref<Msg>();
function forward(m: Msg) {
  tapped.value = "";
  forwarding.value = m;
}
const showPoll = ref(false);

// ---- report and block (src/server/moderation.ts) --------------------------------------

/** Someone being reported, and the message it started from (if any). */
const reporting = ref<{ user: string; name: string; message?: { text: string; ts: number } } | null>(null);
/** Someone else's message, written by a person: it can be reported. */
const reportable = (m: Msg) => m.kind !== "system" && m.kind !== "ai" && m.kind !== "hook" && m.sender !== ui.me?.name;
function report(m: Msg) {
  tapped.value = "";
  reporting.value = { user: m.sender, name: nameOf(c.value!, m.sender), message: m.kind === "text" && m.text ? { text: m.text, ts: m.ts } : undefined };
}
const peerBlocked = computed(() => (void ui.tick, !!peer.value && isBlocked(peer.value)));
const unblockPeer = guard(async () => {
  await setBlocked(peer.value!, false);
  toast($t("已解除屏蔽"));
});

const copyText = guard(async (m: Msg) => {
  await navigator.clipboard.writeText(m.text);
  toast($t("已复制"));
});

// ---- @mentions ------------------------------------------------------------------------

const { mentioned, mentionedIn, pick, cands, updatePick, choose, mentionsOf } = useMentions({ c, text, input, aiOn, peer, editing });

// ---- read receipts ------------------------------------------------------------------------

const { others, readers, receiptAt, receiptText, receiptOpen } = useReceipts(c, messages, isMine);

// ---- attachments and voice messages ---------------------------------------------------

const { picker, dragging, recording, onPick, onPaste, onDrop, startRecording, stopRecording, sendVoice } = useAttachments(c, canSend, () => scrollDown(true));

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

async function showShared(ids: string[]) {
  await reveal(ids);
  highlight.value = ids;
  const first = ids.map((id) => document.querySelector(`#log li[data-id="${CSS.escape(id)}"]`)).find(Boolean);
  first?.scrollIntoView({ block: "center", behavior: "smooth" });
  setTimeout(() => (highlight.value = []), 2500);
}

const showFiles = ref(false);
// The back button closes these one at a time, the last opened first.
for (const [isOpen, close] of [
  [showMembers, () => (showMembers.value = false)],
  [thread, () => (thread.value = "")],
  [showAiSettings, () => (showAiSettings.value = false)],
  [showSearch, () => (showSearch.value = false)],
  [showSummary, () => (showSummary.value = false)],
  [showTasks, () => (showTasks.value = false)],
  [showNotice, () => (showNotice.value = false)],
  [showFiles, () => (showFiles.value = false)],
  [asking, () => (asking.value = "")],
  [sheet, () => (sheet.value = "")],
  [reporting, () => (reporting.value = null)],
  [forwarding, () => (forwarding.value = undefined)],
  [showPoll, () => (showPoll.value = false)],
] as const) backCloses(isOpen, close);
// Ctrl/Cmd+B, I, E around the selection (there is no toolbar: the syntax is typed).
const { formatKey } = useFormatKeys(text, input);
// The input grows with its text, up to a few lines.
watch(text, async () => {
  await nextTick();
  const el = input.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 160) + "px";
});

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
  if (formatKey(e)) return;
  if (e.key === "Escape" && replyTo.value) replyTo.value = "";
  if (e.key === "Escape" && editing.value) cancelEdit();
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && enterSends()) {
    e.preventDefault();
    send();
  }
}
</script>

<template>
  <section v-if="c" class="room" :class="{ 'with-members': showMembers || !!thread }">
    <div
      class="main glass"
      :class="{ dragging }"
      :data-drop="$t('松开，加密后发送')"
      @dragover.prevent="dragging = canSend"
      @dragleave.self="dragging = false"
      @drop.prevent="onDrop"
    >
      <RoomHeader
        :id="id"
        :members-open="showMembers"
        @tasks="showTasks = true"
        @summary="showSummary = true"
        @search="showSearch = true"
        @files="showFiles = true"
        @poll="showPoll = true"
        @members="(showMembers = !showMembers), (thread = '')"
      />
      <PinBar :id="id" :can-unpin="canSend" @open="goTo" />

      <button v-if="notice" type="button" id="noticeBar" class="notice-bar" :title="$t('查看群公告')" @click="showNotice = true">
        <Megaphone :size="15" /><b>{{ $t('群公告') }}</b><span>{{ notice.text }}</span>
      </button>
      <div class="pill-wrap">
        <div v-if="aiOn && unreadCount >= 5 && !showSummary" id="unreadPill" class="pill">
          <button type="button" class="go" @click="showSummary = true"><Sparkles :size="14" />{{ $t('{unreadCount} 条未读 · AI 摘要', { unreadCount }) }}</button>
          <button type="button" class="x" :title="$t('不用了')" @click="dismissUnread(id)"><X :size="14" /><span class="sr-only">{{ $t('不用了') }}</span></button>
        </div>
      </div>
      <div ref="scroller" class="scroll" @scroll.passive="onScroll">
        <div class="notice" id="preJoinNotice">
          <LockKeyhole class="lead" :size="14" /><span><T msg="消息在成员的设备上加密，服务器只转发密文。{s1}，那些消息不是加密给它们的。"><template #s1><b>{{ $t('新成员和新设备看不到加入之前的消息') }}</b></template></T></span>
        </div>
        <div v-if="keyChanged.length" id="keyChangedBanner" class="notice danger">
          <ShieldAlert class="lead" :size="14" /><span><b>{{ $t('{names} 的身份密钥出现了另一个版本', { names: listJoin(keyChanged.map((u) => nameOf(c!, u))) }) }}</b>{{ $t('，可能有人在冒充。') }}
          <a href="#" @click.prevent="ui.verify = { user: keyChanged[0] }">{{ $t('查看并核对安全码') }}</a></span>
        </div>
        <div v-if="peerBlocked" id="blockedNotice" class="notice danger">
          <Ban class="lead" :size="14" /><span>{{ $t('你屏蔽了 TA：TA 的消息不会显示，也不会提醒你。') }} <a href="#" @click.prevent="unblockPeer">{{ $t('解除屏蔽') }}</a></span>
        </div>
        <div v-if="timer" id="timerNotice" class="notice">
          <Timer class="lead" :size="14" /><span>{{ $t('本群开启了消息定时消失：新消息送达 {timer}后，从所有成员的设备上删除。对方仍然可以截图或用改过的客户端保存，这一点防不住。', { timer: timerText(timer) }) }}</span>
        </div>
        <div v-if="!c.state && !gone" class="notice">
          <span>{{ $t('正在等待把这台设备加进群：群里任何一台设备（包括你自己的其他设备）在线时会自动完成。加入之前的消息在这台设备上看不到。') }}</span>
        </div>
        <div id="announce" class="sr-only" aria-live="polite">{{ announce }}</div>
        <ul id="log" ref="logEl" class="log">
          <li
            v-for="(m, i) in messages"
            :key="m.id"
            :data-id="m.id"
            :class="[m.kind, { 'poll-msg': !!m.poll, mine: isMine(m), flash: highlight.includes(m.id), first: groupFirst(i), last: groupLast(i), tapped: tapped === m.id, 'at-me': mentionsMe(m) }]"
          >
            <div v-if="dayLabel(i)" class="day">{{ dayLabel(i) }}</div>
            <template v-if="m.kind === 'system'"><span class="sys">{{ sysText(m.text) }}</span></template>
            <template v-else>
              <template v-if="m.kind === 'ai' && m.ai">
                <span class="who ai-avatar"><Bot /></span>
                <div class="sender ai-label"><b>AI</b><span class="model">{{ m.ai.model }}</span> {{ $t('· {who} 问的', { who: m.sender === ui.me?.name ? $t('你') : nameOf(c, m.sender) }) }}</div>
                <div class="bubble ai-bubble" :title="time(m.ts)">
                  <div v-if="m.ai.question" class="quote small">{{ m.ai.question }}</div>
                  <MessageText :text="m.text" />
                  <div class="ai-foot">
                    <span v-if="m.ai.shared.length"><T msg="{who} 把提问和 {s1} 发给了 AI（离开了加密范围）" :p="{ who: m.sender === ui.me?.name ? $t('你') : nameOf(c, m.sender) }"><template #s1><a href="#" class="shared-link" @click.prevent="showShared(m.ai.shared)">{{ $t('{n} 条消息', { n: m.ai.shared.length }) }}</a></template></T></span>
                    <span v-else>{{ $t('{who} 把提问发给了 AI（离开了加密范围）', { who: m.sender === ui.me?.name ? $t('你') : nameOf(c, m.sender) }) }}</span>
                    <button v-if="can('recall', m)" type="button" class="link recall-btn" @click="recall(m)">{{ $t('撤回') }}</button>
                    <span class="ts"><Timer v-if="m.expiresAt" class="vanish" :size="11" :title="$t('{until} 消失', { until: until(m.expiresAt) })" />{{ clock(m.ts) }}</span>
                  </div>
                  <button v-if="canSend && !m.reactions" type="button" class="add-react corner" :title="$t('回应一个表情')" @click="openPicker(m.id)"><SmilePlus /><span class="sr-only">{{ $t('加表情') }}</span></button>
                </div>
              </template>
              <template v-else>
                <template v-if="isHook(m)">
                  <span v-if="groupLast(i)" class="who hook-avatar"><Webhook /></span>
                  <div v-if="showSender(i)" class="sender hook-label">
                    <b>{{ senderOf(c, m) }}</b><span class="tag">Webhook</span><span v-if="m.hook && c.hooks.get(m.hook.id)?.srv" class="tag srv" :title="$t('这个 Webhook 的通知由本站服务器加密发出（部署者把它设成了报警地址）')">{{ $t('本站服务器发出') }}</span>
                  </div>
                </template>
                <template v-else>
                  <Avatar v-if="!isMine(m) && groupLast(i)" class="who" :id="m.sender" :name="nameOf(c, m.sender)" :img="avatarOf(c, m.sender)" :size="30" />
                  <div v-if="showSender(i)" class="sender" :title="$t('ID：{id}', { id: m.sender })">{{ nameOf(c, m.sender) }}</div>
                </template>
                <div class="brow">
                  <div class="bubble" :title="time(m.ts)" @click="tapBubble(m)">
                    <a v-if="m.th" href="#" class="re th" :title="$t('打开话题')" @click.prevent.stop="openThread(m.th.id)">
                      <b>{{ $t('话题 · {who}', { who: whoOf(m.th.sender, m.th.ai) }) }}</b><span>{{ byId.get(m.th.id)?.recalled ? $t('消息已撤回') : m.th.text ?? $t('原消息不在这台设备上') }}</span>
                    </a>
                    <a v-if="m.re" href="#" class="re" :class="{ missing: !quoteOf(m.re).here }" :title="$t('跳到原消息')" @click.prevent.stop="openQuote(m.re)">
                      <b>{{ quoteOf(m.re).who }}</b><span>{{ quoteOf(m.re).text }}</span>
                    </a>
                    <div v-if="m.fwd" class="fwd" :title="$t('原消息发于 {time}', { time: time(m.fwd.ts) })"><Forward :size="13" />{{ $t('转发自 {who}', { who: m.fwd.from }) }}</div>
                    <PollCard v-if="m.poll" :client="c" :m="m" :can-send="canSend" />
                    <HookCard v-else-if="isHook(m) && m.hook" :client="c" :m="m" />
                    <VoiceBubble v-else-if="m.kind === 'file' && m.file && isVoice(m.file)" :client="c" :file="m.file" />
                    <FileBubble v-else-if="m.kind === 'file' && m.file" :client="c" :file="m.file" />
                    <MessageText v-else :text="m.text" :mentions="mentionsOf(m)" :me="ui.me?.name" :mine="isMine(m)" />
                    <span class="ts" :title="m.expiresAt ? $t('{until} 消失', { until: until(m.expiresAt) }) : undefined"><Timer v-if="m.expiresAt" class="vanish" :size="11" /><span v-if="m.edited" class="edited" :title="$t('{time} 编辑过', { time: time(m.edited) })">{{ $t('已编辑 ·') }} </span>{{ clock(m.ts) }}</span>
                    <button v-if="canSend && !m.reactions" type="button" class="add-react corner" :title="$t('回应一个表情')" @click="openPicker(m.id)"><SmilePlus /><span class="sr-only">{{ $t('加表情') }}</span></button>
                  </div>
                  <span class="acts">
                    <button v-if="canSend" type="button" class="icon-btn act reply-btn" :title="$t('回复')" @click="reply(m)"><Reply /><span class="sr-only">{{ $t('回复') }}</span></button>
                    <button v-if="canSend || threadInfo(m)" type="button" class="icon-btn act thread-btn" :title="$t('话题：在旁边展开讨论，不刷屏')" @click="openThread(threadId(m))"><MessagesSquare /><span class="sr-only">{{ $t('话题') }}</span></button>
                    <button v-if="forwardable(m)" type="button" class="icon-btn act fwd-btn" :title="$t('转发到其他群或私聊')" @click="forward(m)"><Forward /><span class="sr-only">{{ $t('转发') }}</span></button>
                    <button v-if="canSend && !isHook(m)" type="button" class="icon-btn act pin-btn" :class="{ on: pinned.has(m.id) }" :title="pinned.has(m.id) ? $t('取消置顶') : $t('置顶：群里所有人都能在顶部看到')" @click="togglePin(m)"><PinOff v-if="pinned.has(m.id)" /><Pin v-else /><span class="sr-only">{{ pinned.has(m.id) ? $t('取消置顶') : $t('置顶') }}</span></button>
                    <button v-if="!isHook(m)" type="button" class="icon-btn act fav-btn" :class="{ on: isFavorite(id, m.id) }" :title="isFavorite(id, m.id) ? $t('取消收藏') : $t('收藏：只有你自己看得到')" @click="toggleFav(m)"><Star /><span class="sr-only">{{ isFavorite(id, m.id) ? $t('取消收藏') : $t('收藏') }}</span></button>
                    <button v-if="canSend && !isHook(m)" type="button" class="icon-btn act task-btn" :title="$t('转为待办')" @click="toTask(m)"><ListPlus /><span class="sr-only">{{ $t('转为待办') }}</span></button>
                    <button v-if="can('edit', m)" type="button" class="icon-btn act edit-btn" :title="$t('编辑')" @click="startEdit(m)"><Pencil /><span class="sr-only">{{ $t('编辑') }}</span></button>
                    <button v-if="can('recall', m)" type="button" class="icon-btn act recall-btn" :title="isMine(m) ? $t('撤回') : $t('撤回这条消息（群主和管理员可以）')" @click="recall(m)"><MessageSquareX /><span class="sr-only">{{ $t('撤回') }}</span></button>
                    <button v-if="reportable(m)" type="button" class="icon-btn act report-btn" :title="$t('举报给本站管理员')" @click="report(m)"><Flag /><span class="sr-only">{{ $t('举报') }}</span></button>
                  </span>
                </div>
                <button v-if="threadInfo(m)" type="button" class="thread-chip" :class="{ fresh: threadInfo(m)!.fresh }" :data-thread="threadId(m)" @click="openThread(threadId(m))">
                  <MessagesSquare :size="13" /><b>{{ $t('{n} 条回复', { n: threadInfo(m)!.n }) }}</b><span class="muted">{{ whoOf(threadInfo(m)!.last.sender) }} · {{ time(threadInfo(m)!.last.ts) }}</span>
                </button>
                <button
                  v-if="receiptAt.has(m.id)"
                  type="button"
                  class="receipt"
                  :title="listJoin(readers(m).map((u) => nameOf(c!, u)))"
                  @click="receiptOpen = receiptOpen === m.id ? '' : m.id"
                ><CheckCheck :size="12" />{{ receiptText(m) }}<template v-if="receiptOpen === m.id && others > 1">{{ $t('：{names}', { names: listJoin(readers(m).map((u) => nameOf(c!, u))) }) }}</template></button>
                <div v-if="sharedWithAi.has(m.id)" class="shared-tag"><Bot :size="11" />{{ $t('已发给 AI') }}</div>
              </template>
              <div v-if="m.reactions" class="reacts">
                <button
                  v-for="r in reactionsOf(m)"
                  :key="r.emoji"
                  type="button"
                  class="chip"
                  :class="{ on: r.mine }"
                  :data-emoji="r.emoji"
                  :title="`${r.who}${r.mine ? $t('（点一下取消）') : ''}`"
                  :disabled="!canSend"
                  @click="react(m, r.emoji)"
                ><span class="emoji">{{ r.emoji }}</span><span class="n">{{ r.n }}</span></button>
                <button v-if="canSend" type="button" class="add-react chip" :title="$t('回应一个表情')" @click="openPicker(m.id)"><SmilePlus /><span class="sr-only">{{ $t('加表情') }}</span></button>
              </div>
              <div v-if="picking === m.id" class="picker" role="menu">
                <button v-for="e in REACTIONS" :key="e" type="button" class="pick" :class="{ on: m.reactions?.[e]?.includes(ui.me?.name ?? '') }" :data-emoji="e" @click="react(m, e)">{{ e }}</button>
              </div>
            </template>
          </li>
          <li v-for="(t, i) in outbox" :key="'out' + i" class="mine sending first last" :class="t.kind">
            <div class="bubble">
              <span class="text"><Paperclip v-if="t.kind === 'file'" class="lead" /><Bot v-else-if="t.kind === 'ai'" class="lead" />{{ t.text }}</span>
              <span class="ts">{{ t.uploading ? $t('加密上传中') : $t('发送中') }}</span>
            </div>
          </li>
          <li v-if="aiRun" id="aiRun" class="ai first last">
            <span class="who ai-avatar"><Bot /></span>
            <div class="sender ai-label"><b>AI</b><span class="model">{{ aiRun.model }}</span> {{ $t('· 只有你看得到，完成后加密发到群里') }}</div>
            <div class="bubble ai-bubble">
              <div v-if="aiRun.question" class="quote small">{{ aiRun.question }}</div>
              <span v-if="aiRun.error" class="err">{{ aiRun.error }}</span>
              <MessageText v-else-if="aiRun.text" :text="aiRun.text" live />
              <span v-else class="text">{{ $t('思考中…') }}</span>
              <div class="ai-foot">
                <button v-if="!aiRun.error" type="button" id="aiStop" class="link" @click="cancelAi(id)">{{ $t('停止') }}</button>
                <button v-else type="button" class="link" @click="dismissAiRun(id)">{{ $t('关闭') }}</button>
              </div>
            </div>
          </li>
        </ul>
      </div>

      <footer class="composer">
        <div v-if="gone" class="muted small gone-note">{{ $t('你已经不在这个群里了，只能查看以前的记录。') }}</div>
        <ul v-if="!gone && pick && cands.length" id="mentionList" class="mentions">
          <li v-for="(m, k) in cands" :key="m.user || (m.ai ? 'ai' : 'all')" :class="{ on: k === pick.index }" @mousedown.prevent="choose(m)" @mousemove="pick.index = k">
            <span v-if="m.ai" class="ai-dot"><Bot /></span>
            <span v-else-if="m.all" class="ai-dot"><Users /></span>
            <Avatar v-else :id="m.user" :name="m.name" :img="avatarOf(c, m.user)" :size="24" />
            <b>{{ m.name }}</b>
            <span v-if="m.ai" class="muted small">{{ $t('向 AI 提问') }}</span>
            <span v-else-if="m.all" class="muted small">{{ $t('提醒群里每个人，免打扰的也会收到') }}</span>
            <span v-else-if="m.name !== m.user" class="muted small id">{{ m.user }}</span>
          </li>
        </ul>
        <div v-if="!gone && replying" id="replyBar" class="reply-bar">
          <Reply :size="15" />
          <span class="grow"><b>{{ $t('回复 {who}', { who: replying.who }) }}</b><span class="muted">{{ replying.text }}</span></span>
          <button type="button" class="icon-btn" :title="$t('取消回复')" @click="replyTo = ''"><X /><span class="sr-only">{{ $t('取消回复') }}</span></button>
        </div>
        <div v-if="!gone && editing" id="editBar" class="reply-bar">
          <Pencil :size="15" />
          <span class="grow"><b>{{ $t('编辑消息') }}</b><span class="muted">{{ plainOf(byId.get(editing)?.text ?? '') }}</span></span>
          <button type="button" class="icon-btn" :title="$t('取消编辑（Esc）')" @click="cancelEdit"><X /><span class="sr-only">{{ $t('取消编辑') }}</span></button>
        </div>
        <VoiceRecorder v-if="!gone && recording" @send="sendVoice" @cancel="stopRecording" />
        <form v-if="!gone" v-show="!recording" id="form" class="box" @submit.prevent="send">
          <input id="filePicker" ref="picker" type="file" multiple hidden @change="onPick" />
          <button
            type="button"
            id="mentionAi"
            class="icon-btn"
            :title="aiOn ? $t('问 AI（会先让你确认要发出去的内容）') : $t('群主没有开启本群的 @AI')"
            :disabled="!canSend || !aiOn"
            @click="mentionAi"
          ><Bot /></button>
          <button type="button" id="attach" class="icon-btn" :title="$t('发送文件或图片（加密后上传）')" :disabled="!canSend" @click="picker?.click()"><Paperclip /></button>
          <textarea
            id="text"
            ref="input"
            v-model="text"
            class="grow"
            rows="1"
            :placeholder="canSend ? (narrow ? $t('发消息') : aiOn ? $t('发消息，@ 成员或 @AI') : $t('发消息，@ 提到成员')) : $t('连接中…')"
            :title="aiOn ? $t('Enter 发送，Shift+Enter 换行，@ 提到成员，@AI 提问') : $t('Enter 发送，Shift+Enter 换行，@ 提到成员')"
            enterkeyhint="enter"
            :disabled="!c.state"
            @keydown="onKey"
            @input="updatePick"
            @keyup="(e) => ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) && updatePick()"
            @click="updatePick"
            @blur="pick = null"
            @paste="onPaste"
          ></textarea>
          <button v-if="!text.trim()" type="button" id="record" class="icon-btn" :title="$t('录一条语音消息（加密后发送）')" :disabled="!canSend" @click="startRecording"><Mic /><span class="sr-only">{{ $t('语音消息') }}</span></button>
          <button id="send" class="primary send" :title="$t('发送（Enter）')" :disabled="!canSend || !text.trim()"><ArrowUp /><span class="sr-only">{{ $t('发送') }}</span></button>
        </form>
      </footer>
    </div>
    <MembersPanel v-if="showMembers" :id="id" @close="showMembers = false" @notice="showNotice = true" />
    <ThreadPanel v-else-if="thread" :key="thread" :id="id" :root="thread" @close="thread = ''" @open="goTo" />
    <NoticeDialog v-if="showNotice" :id="id" @close="showNotice = false" />
    <AiConfirm v-if="asking" :room-id="id" :typed="asking" :messages="mainList" @close="asking = ''" @confirm="askAi" @settings="openAiSettings" />
    <AiSettings v-if="showAiSettings" @close="showAiSettings = false" />
    <SearchPanel v-if="showSearch" :room="id" @close="showSearch = false" />
    <SummaryDialog v-if="showSummary" :room-id="id" :messages="mainList" @close="showSummary = false" @settings="((showSummary = false), (showAiSettings = true))" />
    <TasksPanel v-if="showTasks" :room-id="id" :from="taskFrom" @close="closeTasks" />
    <FilesPanel v-if="showFiles" :room="id" @close="showFiles = false" />
    <ForwardDialog v-if="forwarding" :room-id="id" :m="forwarding" @close="forwarding = undefined" />
    <PollDialog v-if="showPoll" :room-id="id" @close="showPoll = false" @sent="scrollDown(true)" />
    <ReportDialog v-if="reporting" :user="reporting.user" :name="reporting.name" :message="reporting.message" @close="reporting = null" />
    <MessageActions
      v-if="sheetMsg"
      :who="whoOf(sheetMsg.sender, sheetMsg.kind === 'ai')"
      :preview="shorten(previewText(sheetMsg), 80)"
      :actions="sheetActions"
      :emojis="canSend ? REACTIONS : []"
      :mine="reactionsOf(sheetMsg).filter((r) => r.mine).map((r) => r.emoji)"
      @pick="sheetPick"
      @react="sheetReact"
      @close="sheet = ''"
    />
  </section>
</template>

<style scoped>
.room { display: grid; grid-template-columns: 1fr; gap: var(--gap); min-height: 0; height: 100%; }
.room.with-members { grid-template-columns: 1fr 360px; }
.main { display: flex; flex-direction: column; min-height: 0; min-width: 0; position: relative; background: var(--surface); }

.scroll { flex: 1; overflow-y: auto; padding: 1.1rem 1.25rem 1rem; }
/* 群公告：标题栏下面的一行，点开看全文 */
.notice-bar { display: flex; align-items: center; gap: .45rem; width: 100%; min-height: 0; padding: .45rem 1.1rem; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; background: var(--accent-soft); box-shadow: none; color: var(--text); font-size: 13px; font-weight: 400; line-height: 1.5; text-align: left; cursor: pointer; }
.notice-bar svg { flex: none; color: var(--accent); }
.notice-bar b { flex: none; font-weight: 600; color: var(--accent); }
.notice-bar span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.edited { opacity: .9; }
/* 转发：气泡最上面一行小字，注明原作者 */
.fwd { display: flex; align-items: center; gap: .3rem; margin: .05rem 0 .25rem; font-size: 12.5px; opacity: .75; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.fwd svg { flex: none; }
/* 投票：自己发的也用浅色气泡，选项和链接才看得清 */
.log li.poll-msg .bubble { padding: .55rem .7rem; }
.log li.poll-msg.mine .bubble { background: var(--bubble); color: var(--text); border-color: var(--glass-line); box-shadow: var(--shadow-1); }
.ai-foot .recall-btn { font-size: 12px; }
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
.log li:hover .add-react.corner, .log li:focus-within .add-react.corner, .add-react.corner:focus-visible { opacity: 1; }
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
.pill-wrap { position: relative; height: 0; z-index: 3; }
.pill { position: absolute; top: 10px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 999px; box-shadow: var(--shadow-1); white-space: nowrap; }
.pill button { border: none; background: none; min-height: 32px; display: inline-flex; align-items: center; gap: .35rem; font-size: 13px; }
.pill .go { color: var(--accent); font-weight: 600; padding: 0 .3rem 0 .85rem; border-radius: 999px 0 0 999px; }
.pill .x { color: var(--muted); padding: 0 .6rem 0 .3rem; border-radius: 0 999px 999px 0; }
/* 气泡和它旁边的操作（回复）排成一行；操作在悬停或点一下气泡时出现 */
.brow { display: flex; align-items: center; gap: .15rem; width: 100%; }
.mine .brow { flex-direction: row-reverse; }
.acts { display: flex; flex: none; }
.act { width: 30px; height: 30px; min-height: 0; flex: none; border-radius: 50%; color: var(--muted); opacity: 0; transition: opacity .12s; }
.act.on { color: var(--accent); }
.fav-btn.on svg { fill: currentColor; }
/* 话题：气泡下面一行「N 条回复」，点开在右边展开 */
.thread-chip { display: inline-flex; align-items: center; gap: .35rem; margin: 3px 2px 2px; padding: .12rem .6rem; min-height: 0; border-radius: 999px; border: 1px solid var(--line); background: var(--raised); box-shadow: none; font-size: 12.5px; font-weight: 400; line-height: 1.6; color: var(--accent); cursor: pointer; }
.thread-chip b { font-weight: 600; }
.thread-chip:hover { border-color: var(--line-strong); }
.thread-chip.fresh { border-color: var(--accent); background: var(--accent-soft); }
.thread-chip.fresh::after { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--fill); }
.act svg { width: 16px; height: 16px; }
.log li:hover .act, .log li.tapped .act, .log li:focus-within .act, .act:focus-visible { opacity: 1; }
/* 手机（窄屏或触屏）：操作不放在气泡旁边，长按消息从底部升起操作表（MessageActions.vue）。
   不靠 hover 判断：有些触屏手机会说自己支持悬停。 */
@media (max-width: 720px), (pointer: coarse) {
  .acts, .add-react.corner { display: none; }
}
/* 触屏：长按是打开操作表，不是选字或弹出系统菜单（复制在操作表里） */
@media (pointer: coarse) {
  .bubble { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
}
/* 引用的原消息：点一下跳过去 */
.re { display: flex; flex-direction: column; margin: .1rem 0 .35rem; padding: .2rem .55rem; border-left: 2px solid var(--fill); border-radius: 4px 8px 8px 4px; background: var(--accent-soft); color: inherit; text-decoration: none; font-size: 13px; line-height: 1.45; white-space: normal; }
.re b { font-weight: 600; color: var(--accent); }
.re span { opacity: .8; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.re.missing span { font-style: italic; }
.mine .re { border-left-color: rgba(255, 255, 255, .85); background: rgba(255, 255, 255, .18); }
.mine .re b { color: inherit; }
.log li.at-me .bubble { border-color: color-mix(in srgb, var(--fill) 45%, transparent); }
.receipt { display: inline-flex; align-items: center; gap: .2rem; margin: 3px 6px 0; padding: 0 .2rem; min-height: 0; border: 0; background: none; box-shadow: none; color: var(--muted); font-size: 11px; font-weight: 400; line-height: 1.5; border-radius: 6px; text-align: right; }
.receipt svg { color: var(--accent); flex: none; }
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
.hook-avatar { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 10px; background: var(--side-hover); color: var(--muted); border: 1px solid var(--line); }
.hook-avatar svg { width: 16px; height: 16px; }
.hook-label b { color: var(--text); font-weight: 600; margin-right: .4rem; }
.hook-label .tag { font-size: 11px; padding: 1px 6px; border-radius: 6px; background: var(--side-hover); margin-right: .3rem; }
.hook-label .tag.srv { background: var(--accent-soft); color: var(--accent); }
.log li.hook .bubble { padding: .6rem .8rem; max-width: min(88%, 640px); }
.ai-label b { color: var(--accent); font-weight: 700; margin-right: .4rem; }
.ai-label .model { font-family: var(--mono); font-size: 11.5px; }
.bubble.ai-bubble { background: var(--panel); border-color: color-mix(in srgb, var(--fill) 30%, transparent); border-radius: 7px 20px 20px 20px; max-width: min(88%, 680px); padding: .65rem .9rem; box-shadow: 0 8px 30px color-mix(in srgb, var(--fill) 14%, transparent); }
.quote { border-left: 2px solid var(--fill); padding-left: .55rem; margin-bottom: .45rem; color: var(--muted); white-space: pre-wrap; }
.ai-foot { display: flex; flex-wrap: wrap; gap: .25rem; align-items: baseline; margin-top: .5rem; padding-top: .4rem; border-top: 1px solid var(--line); color: var(--muted); font-size: 12px; }
.ai-foot .ts { margin-left: auto; margin-top: 0; float: none; }

.main.dragging::after { content: attr(data-drop); position: absolute; inset: 8px; display: grid; place-items: center; border: 2px dashed var(--accent); border-radius: 16px; background: var(--sheet); color: var(--accent); z-index: 2; font-weight: 600; pointer-events: none; }

.composer { padding: .2rem 1.25rem 1rem; padding-bottom: calc(1rem + env(safe-area-inset-bottom)); position: relative; }
.reply-bar { display: flex; align-items: center; gap: .5rem; max-width: 880px; margin: 0 auto 6px; padding: .3rem .4rem .3rem .8rem; background: var(--panel); border: 1px solid var(--glass-line); border-radius: 16px; font-size: 13px; color: var(--accent); }
.reply-bar .grow { min-width: 0; display: flex; gap: .5rem; overflow: hidden; white-space: nowrap; color: var(--text); }
.reply-bar .muted { overflow: hidden; text-overflow: ellipsis; }
.reply-bar .icon-btn { width: 28px; height: 28px; min-height: 0; flex: none; }
.mentions { list-style: none; margin: 0 auto 6px; padding: 5px; max-width: 880px; max-height: 240px; overflow-y: auto; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 16px; box-shadow: var(--shadow-1); }
.mentions li { display: flex; align-items: center; gap: .55rem; padding: .35rem .55rem; border-radius: 11px; cursor: pointer; }
.mentions li.on { background: var(--accent-soft); }
.mentions b { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mentions .id { font-family: var(--mono); font-size: 11.5px; }
.ai-dot { display: grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; background: var(--fill); color: var(--on-accent); flex: none; }
.ai-dot svg { width: 14px; height: 14px; }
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

@media (max-width: 720px), (max-height: 500px) and (pointer: coarse) {
  .main { border-radius: 0; border: 0; }
  .scroll { padding: .9rem .7rem .8rem; }
  .composer { padding: .2rem .6rem .6rem; padding-bottom: calc(.6rem + env(safe-area-inset-bottom)); }
  .bubble { max-width: 86%; }
  .room.with-members { grid-template-columns: 1fr; }
  .room.with-members .main { display: none; }
}
/* 触屏：聊天记录里的小东西（表情回应、话题条、已读）样子基本不变，高一点，
   再用 ::before 上下各多出几 px 的点击范围，合起来 40px 以上。不往旁边的消息上盖。 */
@media (pointer: coarse) {
  .chip, .thread-chip, .receipt { position: relative; }
  .chip::before, .thread-chip::before, .receipt::before { content: ""; position: absolute; inset: -6px -1px; }
  .chip { height: 32px; padding: 0 .65rem; }
  .chip .emoji { font-size: 17px; }
  .reacts { gap: 6px; margin-top: 6px; }
  .log li:has(.reacts) .who { bottom: 40px; }
  .log li:has(.shared-tag):has(.reacts) .who { bottom: 60px; }
  .thread-chip { min-height: 32px; padding: 0 .75rem; margin-top: 5px; }
  .receipt { min-height: 32px; margin-top: 1px; }
  .ai-foot .recall-btn { min-height: 32px; padding: 0 .5rem; }
  .ai-foot { align-items: center; }
  .notice-bar { min-height: 44px; }
  .mentions li { min-height: 44px; }
  .reply-bar .icon-btn { width: 36px; height: 36px; }
  .send { width: 44px; height: 44px; }
  .box textarea { min-height: 44px; padding-top: .62rem; padding-bottom: .62rem; }
  .box textarea::placeholder { white-space: nowrap; }
  .pill button { min-height: 40px; }
}
/* 手机上最小的字是 12px */
@media (max-width: 720px), (pointer: coarse) {
  .ts, .receipt, .shared-tag { font-size: 12px; }
  .ai-label .model, .mentions .id { font-size: 12px; }
}
</style>
