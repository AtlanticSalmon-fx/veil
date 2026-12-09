<script setup lang="ts">
import { computed, ref, watchEffect } from "vue";
import { createRoom, guard, lastText, logout, nameOf, roomTitle, select, sortedRooms, systemText, ui, unread, type RoomEntry } from "../session.js";
import RoomView from "./RoomView.vue";
import AiSettings from "./AiSettings.vue";
import DevicesPanel from "./DevicesPanel.vue";
import ProfilePanel from "./ProfilePanel.vue";
import NotifyPanel from "./NotifyPanel.vue";
import SearchPanel from "./SearchPanel.vue";
import { notifyUi, setBadge } from "../notify.js";
import InviteDialog from "./InviteDialog.vue";
import VeilLogo from "./VeilLogo.vue";
import { Bell, BellOff, Bot, MonitorSmartphone, Plus, Search, UserRound } from "@lucide/vue";

const showAi = ref(false);
const showDevices = ref(false);
const showProfile = ref(false);
const showNotify = ref(false);
const showSearch = ref(false);
const notifyOn = computed(() => notifyUi.push || (notifyUi.permission === "granted" && !notifyUi.pushSupported));
/** "Sender: text" for the room list. */
function preview(r: RoomEntry) {
  const m = lastText(r)!;
  if (m.kind === "system") return systemText(r.client, m.text);
  const who = m.sender === ui.me?.name ? "我" : nameOf(r.client, m.sender);
  return `${who}：${m.kind === "file" ? "[附件] " : m.kind === "ai" ? "[AI] " : ""}${m.text}`;
}
const waitingDevices = computed(() => ui.pendingLinks.filter((l) => l.status === "claimed").length);

const creating = ref(false);
const newName = ref("");
const busy = ref(false);
const list = computed(sortedRooms);
// Unread count on the installed app's icon.
watchEffect(() => setBadge(list.value.reduce((n, r) => n + unread(r), 0)));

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
</script>

<template>
  <div class="shell" :class="{ 'has-room': !!ui.activeId }">
    <aside class="side">
      <header class="me row">
        <VeilLogo class="logo" :size="30" />
        <button id="profileBtn" class="grow who-btn" title="个人资料：显示名、我的 ID、邀请链接" @click="showProfile = true">
          <div id="who"><b>{{ ui.displayName || ui.me?.name }}</b></div>
          <div class="muted small" id="whoId">{{ ui.displayName ? ui.me?.name : "端到端加密" }}</div>
        </button>
        <button class="link ico-btn" title="个人资料：显示名、我的 ID、邀请链接" @click="showProfile = true"><UserRound /></button>
        <button id="devicesBtn" class="link ico-btn" title="我的设备：添加新设备、移除旧设备" @click="showDevices = true">
          <MonitorSmartphone /><span v-if="waitingDevices" class="unread">{{ waitingDevices }}</span>
        </button>
        <button id="notifyBtn" class="link ico-btn" title="通知与安装到桌面" @click="showNotify = true">
          <Bell v-if="notifyOn" /><BellOff v-else />
        </button>
        <button id="aiSettingsBtn" class="link ico-btn" title="设置 @AI 用的模型和 API Key" @click="showAi = true"><Bot />AI</button>
        <button id="logout" class="link" @click="out">退出</button>
      </header>
      <div class="new">
        <div v-if="!creating" class="row">
          <button id="newRoom" class="primary grow" @click="creating = true"><Plus /> 新建群</button>
          <button id="searchAll" class="ico-btn" title="搜索所有群的聊天记录（只在本机搜索）" @click="showSearch = true"><Search />搜索</button>
        </div>
        <form v-else class="row" @submit.prevent="create">
          <input id="newRoomName" v-model="newName" class="grow" placeholder="群名（只有成员能看到）" maxlength="100" autofocus />
          <button id="createRoom" class="primary" :disabled="busy || !newName.trim()">建</button>
          <button type="button" class="link" @click="creating = false">取消</button>
        </form>
      </div>
      <ul id="rooms" class="rooms">
        <li
          v-for="r in list"
          :key="r.id"
          :data-room="r.id"
          :class="{ active: r.id === ui.activeId, gone: r.client.removed || !r.info }"
          @click="select(r.id)"
        >
          <div class="row">
            <b class="grow title">{{ roomTitle(r) }}</b>
            <BellOff v-if="notifyUi.muted.includes(r.id)" class="muted" :size="13" title="免打扰" />
            <span v-if="unread(r)" class="unread">{{ unread(r) }}</span>
          </div>
          <div class="muted small preview">
            <template v-if="r.client.removed || !r.info">已不在这个群里</template>
            <template v-else-if="!r.client.state">等待把这台设备加进群…</template>
            <template v-else-if="lastText(r)">{{ preview(r) }}</template>
            <template v-else>还没有消息</template>
          </div>
        </li>
        <li v-if="!list.length" class="empty muted small">还没有群。新建一个，或者等别人邀请你。</li>
      </ul>
    </aside>
    <RoomView v-if="ui.activeId" :key="ui.activeId" :id="ui.activeId" />
    <section v-else class="placeholder muted">
      <p>选一个群开始聊天</p>
      <p class="small">消息在你的浏览器里加密，服务器只转发密文。</p>
    </section>
    <AiSettings v-if="showAi" @close="showAi = false" />
    <DevicesPanel v-if="showDevices" @close="showDevices = false" />
    <ProfilePanel v-if="showProfile" @close="showProfile = false" />
    <NotifyPanel v-if="showNotify" @close="showNotify = false" />
    <SearchPanel v-if="showSearch" @close="showSearch = false" />
    <InviteDialog v-if="ui.invite" />
    <div v-if="ui.toast" class="toast">{{ ui.toast }}</div>
    <div v-if="ui.error" id="authError" class="toast err" @click="ui.error = ''">{{ ui.error }}</div>
  </div>
</template>

<style scoped>
.shell { display: grid; grid-template-columns: 320px 1fr; height: 100%; }
.side { border-right: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; min-height: 0; }
.me { padding: .8rem 1rem; border-bottom: 1px solid var(--line); }
.me { gap: .5rem; }
.me .grow { min-width: 0; }
.who-btn { border: 0; background: none; padding: 0; text-align: left; cursor: pointer; }
#who, .me .small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.me button { white-space: nowrap; padding-left: .25rem; padding-right: .25rem; }
.new { padding: .7rem 1rem; }
.rooms { list-style: none; margin: 0; padding: 0 .5rem .5rem; overflow-y: auto; flex: 1; }
.rooms li { padding: .55rem .7rem; border-radius: 8px; cursor: pointer; }
.rooms li:hover { background: var(--bg); }
.rooms li.active { background: var(--accent-soft); }
.rooms li.gone .title { color: var(--muted); text-decoration: line-through; }
.rooms li.empty { cursor: default; background: none; }
.title, .preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.unread { background: var(--accent); color: #fff; border-radius: 999px; font-size: 12px; padding: 0 .45rem; }
.placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; }
.placeholder p { margin: .2rem; }
.toast { position: fixed; bottom: 1.2rem; left: 50%; transform: translateX(-50%); background: var(--panel); border: 1px solid var(--line);
  box-shadow: 0 4px 16px rgba(0,0,0,.12); border-radius: 8px; padding: .5rem 1rem; max-width: 90vw; cursor: pointer; z-index: 10; }
@media (max-width: 720px) {
  .shell { grid-template-columns: 1fr; }
  .shell.has-room .side { display: none; }
  .shell:not(.has-room) .placeholder { display: none; }
}
</style>
