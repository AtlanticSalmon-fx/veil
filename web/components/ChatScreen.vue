<script setup lang="ts">
import { computed, nextTick, ref, watch, watchEffect } from "vue";
import { draftOf, roomAvatar, createRoom, dmPeer, guard, isArchived, isPinned, lastText, setArchived, setPinned, logout, senderOf, roomTitle, select, sortedRooms, systemText, ui, unread, unreadMention, unseenNotice, type RoomEntry } from "../session.js";
import { previewText } from "../../src/client/veil.js";
import { plainOf } from "../../src/shared/markdown.js";
import ScanDialog from "./ScanDialog.vue";
import RoomMenu from "./RoomMenu.vue";
import { onHold, sheetMode } from "../longpress.js";
import RoomView from "./RoomView.vue";
import AiSettings from "./AiSettings.vue";
import DevicesPanel from "./DevicesPanel.vue";
import ProfilePanel from "./ProfilePanel.vue";
import NotifyPanel from "./NotifyPanel.vue";
import SearchPanel from "./SearchPanel.vue";
import AdminPanel from "./AdminPanel.vue";
import FavoritesPanel from "./FavoritesPanel.vue";
import SettingsMenu from "./SettingsMenu.vue";
import AppPanel from "./AppPanel.vue";
import ShareDialog from "./ShareDialog.vue";
import { appUi, finishShare } from "../appFeatures.js";
import { inApp } from "../app.js";
import RoomInvites from "./RoomInvites.vue";
import NotifyHint from "./NotifyHint.vue";
import GuideCard from "./GuideCard.vue";
import { onboarding } from "../onboarding.js";
import { backCloses } from "../nav.js";
import { isPhone } from "../layout.js";
import { clearRoomNotifications, notifyUi, setBadge } from "../notify.js";
import InviteDialog from "./InviteDialog.vue";
import SafetyDialog from "./SafetyDialog.vue";
import VeilLogo from "./VeilLogo.vue";
import Avatar from "./Avatar.vue";
import { Archive, Bell, BellOff, Bot, ChevronLeft, ChevronRight, Ellipsis, LockKeyhole, Pin, LogOut, MonitorSmartphone, Plus, ScanLine, Search, Settings, ShieldCheck, Smartphone, Star, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";

const showAi = ref(false);
const showDevices = ref(false);
const showProfile = ref(false);
const showNotify = ref(false);
const showSearch = ref(false);
const showAdmin = ref(false);
const showFavorites = ref(false);
const showMenu = ref(false);
const showApp = ref(false);
// The back button (or back swipe) closes what is on top: a sheet, then on a phone the chat itself.
for (const show of [showAi, showDevices, showProfile, showNotify, showSearch, showAdmin, showFavorites, showMenu, showApp]) backCloses(show, () => (show.value = false));
backCloses(() => ui.scanning, () => (ui.scanning = false));
backCloses(() => ui.verify, () => (ui.verify = null));
backCloses(() => !!appUi.share, () => void finishShare());
backCloses(() => !!ui.activeId && isPhone(), () => select(""));
const notifyOn = computed(() => notifyUi.push || (notifyUi.permission === "granted" && !notifyUi.pushSupported));
/** "Sender: text" for the room list. */
function preview(r: RoomEntry) {
  const m = lastText(r)!;
  if (m.kind === "system") return systemText(r.client, m.text);
  const who = m.sender === ui.me?.name ? $t("我") : senderOf(r.client, m);
  return $t("{who}：{text}", { who, text: m.kind === "ai" ? `[AI] ${previewText(m)}` : previewText(m) });
}
/** Time of the last message, short: today "14:05", this year "12/3", else the date. */
function when(r: RoomEntry) {
  const ts = lastText(r)?.ts;
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  if (now.toDateString() === d.toDateString()) return d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", hour12: false });
  if (now.getFullYear() === d.getFullYear()) return d.toLocaleDateString(locale(), { month: "numeric", day: "numeric" });
  return d.toLocaleDateString(locale());
}
const waitingDevices = computed(() => ui.pendingLinks.filter((l) => l.status === "claimed").length);
// A new device is waiting for a yes / no: show the request right away instead
// of leaving it behind a small icon. Only where it can be approved.
watch(waitingDevices, (n, before) => {
  if (n > (before ?? 0) && ui.devices.canApprove) showDevices.value = true;
}, { immediate: true });

// The same for a device this one is asked to confirm the removal of.
const waitingRemovals = computed(() => ui.removals.filter((r) => r.canConfirm).length);
watch(waitingRemovals, (n, before) => {
  if (n > (before ?? 0)) showDevices.value = true;
}, { immediate: true });

const creating = ref(false);
const newName = ref("");
const busy = ref(false);
const all = computed(sortedRooms);
// Archived chats are out of the list, behind one line at its top.
const archived = computed(() => (void ui.tick, all.value.filter((r) => isArchived(r.id))));
const showArchived = ref(false);
backCloses(showArchived, () => (showArchived.value = false));
watch(() => archived.value.length, (n) => !n && (showArchived.value = false));
const list = computed(() => (showArchived.value ? archived.value : all.value.filter((r) => !isArchived(r.id))));
const archivedUnread = computed(() => archived.value.reduce((n, r) => n + unread(r), 0));
// Unread count on the installed app's icon.
watchEffect(() => setBadge(all.value.reduce((n, r) => n + unread(r), 0)));

// One chat's menu (pin, archive): hold the chat on a phone; on a computer,
// right-click it or use the button that shows on the line.
const roomList = ref<HTMLElement>();
const menu = ref<{ id: string; at?: { x: number; y: number } } | null>(null);
const menuRoom = computed(() => all.value.find((r) => r.id === menu.value?.id));
backCloses(() => !!menu.value, () => (menu.value = null));
onHold(roomList, "li[data-room]", (el) => (menu.value = { id: el.dataset.room! }));
function openMenu(e: MouseEvent, id: string, fromButton = false) {
  if (sheetMode()) return fromButton ? void (menu.value = { id }) : undefined; // held: onHold opens the sheet
  e.preventDefault();
  const b = fromButton ? (e.currentTarget as HTMLElement).getBoundingClientRect() : null;
  menu.value = { id, at: b ? { x: b.right - 176, y: b.bottom + 4 } : { x: e.clientX, y: e.clientY } };
}
function closeMenu() {
  const id = menu.value?.id;
  menu.value = null;
  // Back to the line the menu was about (if it is still in the list).
  if (id) void nextTick(() => roomList.value?.querySelector<HTMLElement>(`li[data-room="${id}"]`)?.focus());
}
function menuPickRoom(key: "pin" | "archive") {
  const id = menu.value?.id;
  if (!id) return;
  if (key === "pin") setPinned(id, !isPinned(id));
  else setArchived(id, !isArchived(id));
  closeMenu();
}
// The open room's notifications are read once it is on screen.
const clearShown = () => document.visibilityState === "visible" && void clearRoomNotifications(ui.activeId);
watch(() => ui.activeId, clearShown, { immediate: true });
document.addEventListener("visibilitychange", clearShown);

const create = guard(async () => {
  const name = newName.value.trim();
  if (!name) return;
  busy.value = true;
  try {
    await createRoom(name);
    newName.value = "";
    creating.value = false;
  } finally {
    busy.value = false;
  }
});
const out = guard(logout);
// Phones: the avatar opens a list of settings with names (SettingsMenu) in place of the row of icons.
const openMe = () => (isPhone() ? (showMenu.value = true) : (showProfile.value = true));
function menuPick(key: "profile" | "devices" | "notify" | "ai" | "admin" | "app" | "logout") {
  showMenu.value = false;
  if (key === "logout") return out();
  ({ profile: showProfile, devices: showDevices, notify: showNotify, ai: showAi, admin: showAdmin, app: showApp })[key].value = true;
}
</script>

<template>
  <div class="shell" :class="{ 'has-room': !!ui.activeId }">
    <aside class="side glass">
      <header class="top row">
        <VeilLogo class="logo" :size="28" />
        <b class="wordmark grow">Veil</b>
        <button id="searchAll" class="icon-btn" :title="$t('搜索所有群的聊天记录（只在本机搜索）')" @click="showSearch = true"><Search /></button>
        <button id="favoritesBtn" class="icon-btn" :title="$t('收藏：你存下的消息，只有你自己的设备看得到')" @click="showFavorites = true"><Star /></button>
        <button id="scanBtn" class="icon-btn" :title="$t('扫一扫：扫群邀请二维码进群')" @click="ui.scanning = true"><ScanLine /></button>
        <button id="newRoom" class="icon-btn" :class="{ on: creating }" :title="$t('新建群')" @click="creating = !creating"><Plus /></button>
      </header>
      <form v-if="creating" class="new row" @submit.prevent="create">
        <input id="newRoomName" v-model="newName" class="grow" :placeholder="$t('群名（只有成员能看到）')" maxlength="100" autofocus />
        <button id="createRoom" class="primary" :disabled="busy || !newName.trim()">{{ $t('创建') }}</button>
        <button type="button" class="icon-btn" :title="$t('取消')" @click="creating = false"><X /></button>
      </form>
      <NotifyHint :guide="!onboarding.guideDone" @open="showNotify = true" />
      <GuideCard v-if="!onboarding.guideDone" @open="(p) => (p === 'notify' ? (showNotify = true) : (showProfile = true))" />
      <RoomInvites />
      <div v-if="showArchived" class="arch-head row">
        <button id="archivedBack" type="button" class="icon-btn" :title="$t('返回聊天列表')" @click="showArchived = false"><ChevronLeft /><span class="sr-only">{{ $t('返回聊天列表') }}</span></button>
        <b class="grow">{{ $t('已归档的聊天') }}</b>
      </div>
      <ul id="rooms" ref="roomList" class="rooms">
        <li v-if="!showArchived && archived.length" class="arch-row">
          <button id="archivedRow" type="button" @click="showArchived = true">
            <span class="arch-ico"><Archive :size="18" /></span>
            <span class="grow">{{ $t('已归档的聊天') }}</span>
            <span v-if="archivedUnread" class="count unread">{{ archivedUnread }}</span>
            <span v-else class="arch-n">{{ archived.length }}</span>
            <ChevronRight :size="16" class="arch-go" />
          </button>
        </li>
        <li
          v-for="r in list"
          :key="r.id"
          :data-room="r.id"
          :class="{ active: r.id === ui.activeId, gone: r.client.removed || !r.info, pinned: isPinned(r.id), 'menu-open': menu?.id === r.id }"
          tabindex="0"
          :aria-current="r.id === ui.activeId ? 'true' : undefined"
          @click="select(r.id)"
          @keydown.enter.self.prevent="select(r.id)"
          @keydown.space.self.prevent="select(r.id)"
          @contextmenu="openMenu($event, r.id)"
        >
          <Avatar v-if="dmPeer(r)" :id="dmPeer(r)" :name="roomTitle(r)" :img="roomAvatar(r)" :size="42" />
          <Avatar v-else :id="r.id" :name="roomTitle(r)" :img="roomAvatar(r)" :size="42" square />
          <div class="grow">
            <div class="row line">
              <b class="grow title">{{ roomTitle(r) }}</b>
              <Pin v-if="isPinned(r.id)" class="pin" :size="13" :aria-label="$t('已置顶')" />
              <span class="when">{{ when(r) }}</span>
              <button type="button" class="row-more" :title="$t('置顶、归档')" aria-haspopup="menu" @click.stop="openMenu($event, r.id, true)"><Ellipsis :size="17" /><span class="sr-only">{{ $t('置顶、归档') }}</span></button>
            </div>
            <div class="row line">
              <span class="grow preview">
                <template v-if="r.client.removed || !r.info">{{ r.info?.dm ? $t('已不在这个聊天里') : $t('已不在这个群里') }}</template>
                <template v-else-if="!r.client.state">{{ $t('等待把这台设备加进群…') }}</template>
                <template v-else-if="draftOf(r.id) && r.id !== ui.activeId && !unreadMention(r)"><span class="draft">{{ $t('[草稿]') }}</span>{{ plainOf(draftOf(r.id)) }}</template>
                <template v-else-if="lastText(r)"><span v-if="unreadMention(r)" class="at-me">{{ unreadMention(r) === "all" ? $t('[@所有人]') : $t('[有人@我]') }}</span><span v-else-if="unseenNotice(r)" class="at-me">{{ $t('[群公告]') }}</span>{{ preview(r) }}</template>
                <template v-else>{{ $t('还没有消息') }}</template>
              </span>
              <BellOff v-if="notifyUi.muted.includes(r.id)" class="mute" :size="13" :title="$t('免打扰')" />
              <span v-if="unread(r)" class="count unread">{{ unread(r) }}</span>
            </div>
          </div>
        </li>
        <li v-if="!all.length" class="empty">
          <p>{{ $t('还没有群') }}</p>
          <p class="small">{{ $t('新建一个再生成邀请链接拉人，或者打开（扫）别人发来的群邀请。') }}</p>
          <button v-if="!creating" class="primary ico-btn" @click="creating = true"><Plus />{{ $t('新建群') }}</button>
        </li>
      </ul>
      <footer class="me row">
        <button id="profileBtn" class="grow who-btn row" :title="$t('个人资料：显示名、我的 ID、邀请链接')" @click="openMe">
          <Avatar :id="ui.me?.name ?? ''" :name="ui.displayName || ui.me?.name || ''" :img="ui.avatar" :size="34" />
          <span class="grow">
            <span id="who"><b>{{ ui.displayName || ui.me?.name }}</b></span>
            <span id="whoId" :class="{ id: !!ui.displayName }">{{ ui.displayName ? ui.me?.name : $t('端到端加密') }}</span>
          </span>
          <span class="gear"><Settings /><span class="sr-only">{{ $t('设置') }}</span><span v-if="waitingDevices || ui.me?.reports" class="count dot">{{ waitingDevices + (ui.me?.reports ?? 0) }}</span></span>
        </button>
        <button id="devicesBtn" class="icon-btn" :title="$t('我的设备：添加新设备、移除旧设备')" @click="showDevices = true">
          <MonitorSmartphone /><span v-if="waitingDevices" class="count dot">{{ waitingDevices }}</span>
        </button>
        <button id="notifyBtn" class="icon-btn" :title="$t('通知与安装到桌面')" @click="showNotify = true">
          <Bell v-if="notifyOn" /><BellOff v-else />
        </button>
        <button id="aiSettingsBtn" class="icon-btn" :title="$t('设置 @AI 用的模型和 API Key')" @click="showAi = true"><Bot /></button>
        <button v-if="inApp" id="appSettingsBtn" class="icon-btn" :title="$t('App 设置：应用锁、截屏、更新')" @click="showApp = true"><Smartphone /></button>
        <button v-if="ui.me?.admin" id="adminBtn" class="icon-btn" :title="ui.me.reports ? $t('管理：{n} 条举报待处理', { n: ui.me.reports }) : $t('管理：本站 AI、举报、停用账号')" @click="showAdmin = true"><ShieldCheck /><span v-if="ui.me.reports" class="count dot">{{ ui.me.reports }}</span></button>
        <button id="logout" class="icon-btn" :title="$t('退出登录')" @click="out"><LogOut /><span class="sr-only">{{ $t('退出') }}</span></button>
      </footer>
    </aside>
    <RoomView v-if="ui.activeId" :key="ui.activeId" :id="ui.activeId" />
    <section v-else class="placeholder glass">
      <VeilLogo class="mark" :size="56" />
      <p class="lead">{{ $t('选一个群开始聊天') }}</p>
      <p class="small muted"><LockKeyhole :size="13" /> {{ $t('消息在你的浏览器里加密，服务器只转发密文。') }}</p>
    </section>
    <AiSettings v-if="showAi" @close="showAi = false" />
    <DevicesPanel v-if="showDevices" @close="showDevices = false" />
    <ProfilePanel v-if="showProfile" @close="showProfile = false" />
    <NotifyPanel v-if="showNotify" @close="showNotify = false" />
    <SearchPanel v-if="showSearch" @close="showSearch = false" />
    <AdminPanel v-if="showAdmin" @close="showAdmin = false" />
    <FavoritesPanel v-if="showFavorites" @close="showFavorites = false" />
    <AppPanel v-if="showApp" @close="showApp = false" />
    <ShareDialog v-if="appUi.share" />
    <SettingsMenu v-if="showMenu" :notify-on="notifyOn" :waiting-devices="waitingDevices" @pick="menuPick" @close="showMenu = false" />
    <RoomMenu v-if="menu && menuRoom" :title="roomTitle(menuRoom)" :pinned="isPinned(menuRoom.id)" :archived="isArchived(menuRoom.id)" :at="menu.at" @pick="menuPickRoom" @close="closeMenu" />
    <InviteDialog v-if="ui.invite" />
    <ScanDialog v-if="ui.scanning" />
    <SafetyDialog v-if="ui.verify" :key="ui.verify.user + (ui.verify.scanned ?? '')" :user="ui.verify.user" :scanned="ui.verify.scanned" @close="ui.verify = null" />
    <div v-if="ui.toast" class="toast" role="status">{{ ui.toast }}</div>
    <div v-if="ui.error" id="authError" class="toast err" role="alert" @click="ui.error = ''">{{ ui.error }}</div>
  </div>
</template>

<style scoped>
.shell { display: grid; grid-template-columns: 332px 1fr; height: 100%; padding: var(--gap); gap: var(--gap); }
.side { display: flex; flex-direction: column; min-height: 0; }
.top { padding: .85rem .75rem .6rem 1rem; gap: .35rem; padding-top: calc(.85rem + env(safe-area-inset-top)); }
.top .logo { margin-right: .3rem; }
.wordmark { font-size: 19px; font-weight: 650; letter-spacing: -.02em; }
.new { padding: .15rem .75rem .6rem 1rem; gap: .4rem; }
.rooms { list-style: none; margin: 0; padding: .15rem .5rem .5rem; overflow-y: auto; flex: 1; }
.rooms li { display: flex; gap: .7rem; align-items: center; padding: .55rem .6rem; border-radius: 16px; cursor: pointer; transition: background .12s, box-shadow .12s; }
.rooms li:hover { background: var(--side-hover); }
.rooms li.active { background: var(--side-active); box-shadow: var(--shadow-1); }
.rooms li:focus-visible { outline: none; box-shadow: var(--ring); }
.rooms li.gone { opacity: .55; }
.rooms li.gone .title { text-decoration: line-through; }
.rooms li.empty { display: block; cursor: default; background: none; text-align: center; padding: 3rem 1.2rem; color: var(--muted); }
.rooms li.empty p { margin: 0 0 .35rem; }
.rooms li.empty p:first-child { color: var(--text); font-weight: 600; }
.rooms li.empty button { margin-top: .9rem; }
.rooms li.pinned:not(.active) { background: rgba(120, 130, 170, .08); }
.rooms li.pinned:not(.active):hover, .rooms li.pinned.menu-open:not(.active) { background: rgba(120, 130, 170, .15); }
.rooms li.menu-open:not(.active):not(.pinned) { background: var(--side-hover); }
.pin { color: var(--muted); flex: none; }
/* The menu button takes the time's place while the pointer (or the keyboard) is on the line. */
.row-more { display: none; flex: none; width: 26px; height: 22px; min-height: 0; padding: 0; margin: 0 -4px 0 0; border: 0; border-radius: 7px; background: none; box-shadow: none; color: var(--muted); place-items: center; cursor: pointer; }
.row-more:hover, .row-more:focus-visible { background: var(--line); color: var(--text); }
@media (hover: hover) and (pointer: fine) {
  .rooms li:hover .row-more, .rooms li:focus-within .row-more, .rooms li.menu-open .row-more { display: inline-grid; }
  .rooms li:hover .when, .rooms li:focus-within .when, .rooms li.menu-open .when { display: none; }
}
.rooms li.arch-row { padding: 0; margin-bottom: .15rem; }
.arch-row button { display: flex; align-items: center; gap: .7rem; width: 100%; min-height: 44px; padding: .3rem .6rem; border: 0; border-radius: 16px; background: none; box-shadow: none; color: var(--text); font-size: 14.5px; font-weight: 500; text-align: left; cursor: pointer; }
.arch-ico { display: grid; place-items: center; flex: none; width: 42px; height: 32px; color: var(--muted); }
.arch-n, .arch-go { color: var(--muted); font-size: 13px; flex: none; font-variant-numeric: tabular-nums; }
.arch-head { padding: 0 .75rem .35rem .6rem; gap: .2rem; }
.line { gap: .4rem; min-height: 22px; }
.title { font-weight: 600; }
.preview .draft { color: var(--danger); margin-right: .15rem; }
.title, .preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.preview, .when { color: var(--muted); font-size: 13px; }
.when { font-size: 12px; font-variant-numeric: tabular-nums; flex: none; }
.mute { color: var(--muted); flex: none; }
.at-me { color: var(--danger); margin-right: .25rem; }
.me { padding: .55rem .5rem; padding-bottom: calc(.55rem + env(safe-area-inset-bottom)); border-top: 1px solid var(--line); gap: .1rem; }
.who-btn { border: 0; background: none; padding: .3rem .45rem; text-align: left; gap: .6rem; min-width: 0; color: inherit; border-radius: 12px; font-weight: 400; }
.who-btn:hover { background: var(--side-hover); }
#who, #whoId { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.3; }
#whoId { color: var(--muted); font-size: 12px; }
#whoId.id { font-family: var(--mono); font-size: 11px; }
.gear { display: none; }
.dot { position: absolute; top: 1px; right: 0; font-size: 10.5px; line-height: 16px; min-width: 16px; padding: 0 4px; }
.placeholder { background: var(--surface); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .3rem; }
.placeholder .mark { color: var(--line-strong); filter: none; margin-bottom: .8rem; }
.placeholder p { margin: 0; }
.placeholder .lead { font-size: 17px; font-weight: 600; }
.toast {
  position: fixed; bottom: 1.4rem; left: 50%; transform: translateX(-50%); z-index: 30; max-width: 90vw; cursor: pointer;
  background: #1c2033; color: #fff; border-radius: 999px; padding: .5rem 1.1rem; font-size: 14px; box-shadow: var(--shadow-2);
  animation: toast-in .18s ease-out;
}
.toast.err { background: var(--danger); color: #fff; border-radius: 14px; }
@keyframes toast-in { from { opacity: 0; transform: translate(-50%, 8px); } }
@media (max-width: 720px), (max-height: 500px) and (pointer: coarse) {
  /* 横过来的 iPhone：左右让开刘海和圆角 */
  .shell { grid-template-columns: 1fr; padding: 0 env(safe-area-inset-right) 0 env(safe-area-inset-left); gap: 0; }
  .side { border-radius: 0; border: 0; }
  .shell.has-room .side { display: none; }
  .shell:not(.has-room) .placeholder { display: none; }
  .rooms li { padding: .65rem .6rem; }
  /* 左下角只留头像一行，点开是带文字的设置列表（SettingsMenu.vue） */
  .me > .icon-btn { display: none; }
  .me { padding-left: .6rem; padding-right: .6rem; }
  .who-btn { min-height: 52px; }
  .gear { display: grid; place-items: center; position: relative; flex: none; width: 36px; height: 36px; color: var(--muted); }
  .gear svg { width: 20px; height: 20px; }
  /* 提示放到顶上：底部是弹窗的按钮和输入框 */
  .toast { bottom: auto; top: calc(.7rem + env(safe-area-inset-top)); animation-name: toast-down; }
  /* 盖在顶栏上的那几秒，下面的按钮照样能点；报错要点一下才消失，所以它接住点击 */
  .toast:not(.err) { pointer-events: none; }
  html.demo .toast { top: calc(.7rem + 28px + env(safe-area-inset-top)); }
}
@keyframes toast-down { from { opacity: 0; transform: translate(-50%, -8px); } }
/* 手机上最小的字是 12px */
@media (max-width: 720px), (pointer: coarse) {
  #whoId.id { font-size: 12px; }
  .dot { font-size: 12px; line-height: 17px; min-width: 17px; }
}
</style>
