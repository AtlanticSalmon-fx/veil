<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { renderSVG } from "uqr";
import {
  approveDevice, createDeviceLink, declineHistoryTo, denyDevice, guard, loadDevices, refreshLinks, requestHistoryAgain, revokeDevice, sendHistoryTo, toast, ui,
} from "../session.js";
import type { DeviceLink } from "../../src/client/device.js";
import { History, MonitorSmartphone } from "@lucide/vue";

defineEmits<{ close: [] }>();

const busy = ref(false);
/** When approving a new device: also send it this device's chat history. */
const withHistory = ref(true);
const confirmRevoke = ref("");
const link = ref<{ id: string; url: string; expiresAt: number } | null>(null);
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | undefined;

const active = computed(() => ui.devices.list.filter((d) => !d.revokedAt));
const revoked = computed(() => ui.devices.list.filter((d) => d.revokedAt));
/** Devices that have shown up and wait for a yes / no. */
const waiting = computed(() => ui.pendingLinks.filter((l) => l.status === "claimed"));
const qr = computed(() => (link.value ? renderSVG(link.value.url, { border: 2 }) : ""));
const left = computed(() => {
  if (!link.value) return "";
  const s = Math.max(0, Math.round((link.value.expiresAt - now.value) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
});
const linkUsed = computed(() => !!link.value && !ui.pendingLinks.some((l) => l.id === link.value!.id && l.status === "open"));

function run(fn: () => Promise<unknown>) {
  return guard(async () => {
    busy.value = true;
    try {
      await fn();
    } finally {
      busy.value = false;
    }
  })();
}

onMounted(() => {
  run(loadDevices);
  // While this is open, look for new devices often.
  timer = setInterval(() => {
    now.value = Date.now();
    refreshLinks().catch(() => {});
  }, 2000);
});
onUnmounted(() => timer && clearInterval(timer));

const fmt = (t: number | null) => (t ? new Date(t).toLocaleString() : "—");

const revoke = (id: string) => {
  if (confirmRevoke.value !== id) {
    confirmRevoke.value = id;
    return;
  }
  confirmRevoke.value = "";
  run(async () => {
    await revokeDevice(id);
    toast("已移除这台设备");
  });
};
const addDevice = () => run(async () => (link.value = await createDeviceLink()));
const copy = () => link.value && navigator.clipboard?.writeText(link.value.url).then(() => toast("链接已复制"));
const approve = (l: DeviceLink) =>
  run(async () => {
    await approveDevice(l, withHistory.value);
    if (link.value?.id === l.id) link.value = null;
    toast(`已添加「${l.label}」。它会自动加入你所在的群，但看不到之前的消息。`);
  });
const sendHistory = (r: { device: string; label: string; pub: string }) => run(() => sendHistoryTo(r));
const declineHistory = (r: { device: string }) => run(() => declineHistoryTo(r));
const askAgain = () => run(requestHistoryAgain);
const deny = (l: DeviceLink) =>
  run(async () => {
    await denyDevice(l);
    if (link.value?.id === l.id) link.value = null;
  });
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="devicesPanel" class="card dialog">
      <header class="row">
        <h3 class="grow">我的设备</h3>
        <button class="link" @click="$emit('close')">关闭</button>
      </header>
      <p class="muted small">
        每台设备（每个浏览器）都有自己的密钥，单独加入你所在的群。新设备只能看到加入之后的消息：之前的消息只加密给了当时在群里的设备，换设备也解不开。
      </p>

      <div v-for="l in waiting" :key="l.id" class="pending" :data-link="l.id">
        <b>新设备请求加入：{{ l.label }}</b>
        <div class="small">安全码</div>
        <div class="code" :data-code="l.code">{{ l.code }}</div>
        <p class="small">请确认新设备上显示的安全码和这里一样。不一样就拒绝：可能有别人拿到了你的链接。</p>
        <p v-if="!ui.devices.canApprove" class="small err">
          这台设备是由别的设备添加的，没有恢复密钥，不能批准新设备。请在输入过恢复密钥的设备上确认。
        </p>
        <label class="small opt">
          <input v-model="withHistory" type="checkbox" class="with-history" />
          同时把这台设备上的聊天记录发给它（在你的设备之间加密传输，服务器看不到内容）
        </label>
        <div class="row">
          <button class="primary approve" :disabled="busy || !ui.devices.canApprove" @click="approve(l)">安全码一致，添加</button>
          <button class="danger deny" :disabled="busy" @click="deny(l)">拒绝</button>
        </div>
      </div>

      <div v-for="r in ui.historyRequests" :key="r.device" class="pending history-request" :data-device="r.device">
        <b class="row"><History :size="16" />你的新设备「{{ r.label }}」想要聊天记录</b>
        <p class="small">
          新设备看不到它加入之前的消息。可以把这台设备上的聊天记录（文字、附件的密钥、AI 回答）发给它：
          在这里用它的公钥加密，只有它能解开，服务器看不到内容。
        </p>
        <div class="row">
          <button class="primary send-history" :disabled="busy" @click="sendHistory(r)">发送聊天记录</button>
          <button class="decline-history" :disabled="busy" @click="declineHistory(r)">不发</button>
        </div>
      </div>
      <p v-if="ui.historyWaiting" id="historyWaiting" class="small muted row"><History :size="14" />正在等你的其他设备发送之前的聊天记录（它们打开 Veil 时会看到请求）。</p>
      <button v-else-if="active.length > 1" id="askHistory" class="link small" :disabled="busy" @click="askAgain">从我的其他设备获取之前的聊天记录</button>

      <ul id="deviceList" class="list">
        <li v-for="d in active" :key="d.id" class="row" :data-device="d.id">
          <span class="icon"><MonitorSmartphone /></span>
          <span class="grow">
            <b>{{ d.label }}</b>
            <span v-if="d.id === ui.devices.current" class="badge">这台设备</span>
            <div class="muted small">添加于 {{ fmt(d.createdAt) }} · 最近打开 {{ fmt(d.lastSeen) }}</div>
          </span>
          <button v-if="d.id !== ui.devices.current" class="link small danger revoke" :disabled="busy" @click="revoke(d.id)">
            {{ confirmRevoke === d.id ? "确认移除" : "移除" }}
          </button>
        </li>
      </ul>
      <p v-if="confirmRevoke" class="small warn">
        需要用 passkey（指纹、面容或 PIN）确认。移除后，那台设备会立刻退出登录，并从你所有的群里移出；如果它还联网，本机的密钥和聊天记录也会被清除。不能撤销。
      </p>

      <div class="section">
        <button v-if="!link" id="addDevice" :disabled="busy" @click="addDevice">＋ 添加新设备</button>
        <div v-else id="linkBox">
          <template v-if="!linkUsed">
            <p class="small">用新设备扫这个二维码，或在新设备的浏览器里打开下面的链接（{{ left }} 内有效，只能用一次）：</p>
            <div class="qr" v-html="qr"></div>
            <div class="row"><input id="linkUrl" class="grow small" :value="link.url" readonly @focus="($event.target as HTMLInputElement).select()" /><button class="small" @click="copy">复制</button></div>
          </template>
          <p v-else class="small muted">新设备已打开链接，请在上面核对安全码。</p>
          <button class="link small" @click="link = null">取消</button>
        </div>
        <p class="muted small hint">
          新设备也可以直接用 passkey 登录（如果你的 passkey 在设备间同步），然后选「用已有设备确认」；或者在新设备上输入 24 个词的恢复密钥。
        </p>
      </div>

      <details v-if="revoked.length" class="small">
        <summary class="muted">已移除的设备（{{ revoked.length }}）</summary>
        <ul class="list">
          <li v-for="d in revoked" :key="d.id" class="muted">{{ d.label }} · 移除于 {{ fmt(d.revokedAt) }}</li>
        </ul>
      </details>
    </section>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); display: flex; align-items: center; justify-content: center; z-index: 20; padding: 1rem; }
.dialog { width: 100%; max-width: 480px; max-height: 90vh; overflow-y: auto; margin: 0; display: flex; flex-direction: column; gap: .4rem; }
.dialog h3 { margin: 0; }
.list { list-style: none; padding: 0; margin: .3rem 0; }
.list li { padding: .4rem 0; gap: .6rem; }
.icon { font-size: 20px; display: flex; color: var(--muted); }
.badge { margin-left: .4rem; }
.pending { border: 1px solid var(--accent); background: var(--accent-soft); border-radius: 8px; padding: .7rem .8rem; }
.pending p { margin: .3rem 0; }
.pending b.row { gap: .4rem; }
.opt { display: flex; gap: .4rem; align-items: flex-start; margin: .2rem 0 .4rem; cursor: pointer; }
.opt input { margin-top: .25rem; }
.code { font: 600 26px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .08em; }
.section { border-top: 1px solid var(--line); padding-top: .7rem; margin-top: .3rem; }
.qr { width: 200px; margin: .4rem auto; background: #fff; }
.qr :deep(svg) { width: 100%; height: auto; display: block; }
.hint { margin: .5rem 0 0; }
.warn { background: #fff4e5; color: #6b3d00; border: 1px solid #f5c27a; border-radius: 8px; padding: .5rem .7rem; margin: .2rem 0; }
@media (prefers-color-scheme: dark) { .warn { background: #3a2a10; color: #ffd9a0; border-color: #7a5418; } }
</style>
