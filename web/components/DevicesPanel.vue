<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { renderSVG } from "uqr";
import {
  approveDevice, approveRemoval, createDeviceLink, denyRemoval, declineHistoryTo, denyDevice, guard, listPasskeys, loadDevices, refreshLinks, removePasskey, requestHistoryAgain, revokeDevice, sendHistoryTo, ssoLinkAccount, ssoName, syncLive, toast, ui,
} from "../session.js";
import type { PasskeyInfo } from "../../src/client/account.js";
import type { DeviceLink } from "../../src/client/device.js";
import { REMOVAL_CONFIRM_DAYS } from "../../src/shared/identity.js";
import { Building2, FingerprintPattern as Fingerprint, History, MonitorSmartphone, Plus, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";

defineEmits<{ close: [] }>();

const busy = ref(false);
/** When approving a new device: also send it this device's chat history. */
const withHistory = ref(true);
const confirmRevoke = ref("");
const link = ref<{ id: string; url: string; expiresAt: number } | null>(null);
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | undefined;

// Single sign-on (where the deployment uses it): a linked account signs in
// through the identity provider and has no passkeys; one that is not linked
// yet can be, from a device that holds the identity key.
const linked = computed(() => !!ui.me?.sso?.linked);
const canLink = computed(() => !!ui.registration.sso && !linked.value);
const confirmLink = ref(false);
const linkSso = () => {
  if (!confirmLink.value) return void (confirmLink.value = true);
  run(() => ssoLinkAccount());
};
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

/** This account's passkeys: anyone who can use one can log in, so they are listed and can be removed. */
const keys = ref<PasskeyInfo[]>([]);
const confirmKey = ref("");
const loadKeys = () => listPasskeys().then((k) => (keys.value = k), () => {});
const dropKey = (id: string) => {
  if (confirmKey.value !== id) {
    confirmKey.value = id;
    return;
  }
  confirmKey.value = "";
  run(async () => {
    await removePasskey(id);
    await loadKeys();
    toast($t("已删除这个 passkey"));
  });
};
const keyKind = (k: PasskeyInfo) =>
  k.transports.includes("internal") ? $t("设备内置") : k.transports.includes("usb") || k.transports.includes("nfc") ? $t("安全密钥") : $t("passkey");

onMounted(() => {
  run(loadDevices);
  loadKeys();
  // The countdown. New devices are announced by the server (session/sync.ts);
  // only without that connection does this look for them itself.
  timer = setInterval(() => {
    now.value = Date.now();
    if (!syncLive()) refreshLinks().catch(() => {});
  }, 2000);
});
onUnmounted(() => timer && clearInterval(timer));

const fmt = (t: number | null) => (t ? new Date(t).toLocaleString(locale()) : "—");
// The server keeps "last opened" by day only, as UTC midnight.
const fmtDay = (t: number | null) => (t ? new Date(t).toLocaleDateString(locale(), { timeZone: "UTC" }) : "—");

const revoke = (id: string) => {
  if (confirmRevoke.value !== id) {
    confirmRevoke.value = id;
    return;
  }
  confirmRevoke.value = "";
  run(async () => {
    if (await revokeDevice(id)) toast($t("已移除这台设备"));
  });
};
// An account without passkeys: another device confirms a removal, if there is
// one that was opened lately (the server decides; this only picks the words).
const otherConfirms = computed(() => {
  const since = Date.now() - REMOVAL_CONFIRM_DAYS * 86400_000;
  return active.value.some((d) => d.id !== ui.devices.current && d.id !== confirmRevoke.value && (d.lastSeen ?? 0) >= since);
});
const toConfirm = computed(() => ui.removals.filter((r) => r.canConfirm));
const asked = computed(() => ui.removals.filter((r) => r.mine));
// The device list is further down: bring "waiting for another device" into view when it appears.
watch(() => asked.value.length, async (n, before) => {
  if (n <= before) return;
  await nextTick();
  document.querySelector("#devicesPanel .removal-waiting")?.scrollIntoView({ block: "nearest" });
});
const minutes = (t: number) => Math.max(1, Math.ceil((t - now.value) / 60_000));
const okRemoval = (r: (typeof ui.removals)[number]) => run(() => approveRemoval(r));
const noRemoval = (r: (typeof ui.removals)[number]) => run(() => denyRemoval(r));
const addDevice = () => run(async () => (link.value = await createDeviceLink()));
const copy = () => link.value && navigator.clipboard?.writeText(link.value.url).then(() => toast($t("链接已复制")));
const approve = (l: DeviceLink) =>
  run(async () => {
    await approveDevice(l, withHistory.value);
    if (link.value?.id === l.id) link.value = null;
    toast($t("已添加「{label}」。它会自动加入你所在的群，但看不到之前的消息。", { label: l.label ?? "" }));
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
    <section id="devicesPanel" class="dialog">
      <header class="row">
        <h3 class="grow">{{ $t('我的设备') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="$emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <p class="muted small">
        {{ $t('每台设备（每个浏览器）都有自己的密钥，单独加入你所在的群。新设备只能看到加入之后的消息：之前的消息只加密给了当时在群里的设备，换设备也解不开。') }}
      </p>

      <div v-for="l in waiting" :key="l.id" class="pending" :data-link="l.id">
        <b>{{ $t('新设备请求加入：{label}', { label: l.label ?? "" }) }}</b>
        <p v-if="!ui.devices.canApprove" class="small err">
          {{ $t('这台设备是由别的设备添加的，没有恢复密钥，不能批准新设备。请在输入过恢复密钥的设备上确认。') }}
        </p>
        <template v-else>
          <div class="small">{{ $t('安全码') }}</div>
          <div class="code" :class="{ pending: !l.code }" :data-code="l.code" :data-view="l.view">{{ l.code || '···· ····' }}</div>
          <p v-if="l.view === 'code'" class="small">{{ $t('请确认新设备上显示的安全码和这里一样，并在新设备上点「一致」。不一样就拒绝：可能有别人拿到了你的链接，或有人在中间做了手脚。') }}</p>
          <p v-else-if="l.view === 'waiting'" class="small muted">{{ $t('正在等新设备…') }}</p>
          <p v-else-if="l.view === 'elsewhere'" class="small muted">{{ $t('你的另一台设备正在确认这个请求。') }}</p>
          <p v-else-if="l.view === 'outdated'" class="small err">{{ $t('新设备上的页面是旧版本。请在新设备上刷新页面，重新请求。') }}</p>
          <p v-else-if="l.view === 'bad'" class="small err">{{ $t('新设备发来的数据对不上，可能有人在中间做了手脚。请拒绝。') }}</p>
        </template>
        <label class="small opt">
          <input v-model="withHistory" type="checkbox" class="with-history" />
          {{ $t('同时把这台设备上的聊天记录发给它（在你的设备之间加密传输，服务器看不到内容）') }}
        </label>
        <div class="row">
          <button class="primary approve" :disabled="busy || !ui.devices.canApprove || l.view !== 'code'" @click="approve(l)">{{ $t('安全码一致，添加') }}</button>
          <button class="danger deny" :disabled="busy" @click="deny(l)">{{ $t('拒绝') }}</button>
        </div>
      </div>

      <div v-for="r in toConfirm" :key="r.id" class="pending removal-request" :data-removal="r.id">
        <b>{{ $t('你的设备「{by}」请求移除设备「{target}」', { by: r.byLabel, target: r.targetLabel }) }}</b>
        <p class="small">
          {{ $t('如果是你本人刚在那台设备上点的移除，就同意。同意后，「{target}」会立刻退出登录，并从你所有的群里移出；如果它还联网，本机的密钥和聊天记录也会被清除。不能撤销。不是你本人操作的请拒绝。', { target: r.targetLabel }) }}
        </p>
        <div class="row">
          <button class="danger approve-removal" :disabled="busy" @click="okRemoval(r)">{{ $t('同意移除') }}</button>
          <button class="deny-removal" :disabled="busy" @click="noRemoval(r)">{{ $t('拒绝') }}</button>
        </div>
      </div>
      <div v-for="r in asked" :key="r.id" class="pending removal-waiting" :data-removal="r.id">
        <b>{{ $t('正在等你的另一台设备确认移除「{target}」', { target: r.targetLabel }) }}</b>
        <p class="small">
          {{ $t('请在你的另一台设备上打开 Veil，在弹出的请求里点「同意移除」。{n} 分钟内有效。', { n: minutes(r.expiresAt) }) }}
        </p>
        <button class="link small cancel-removal" :disabled="busy" @click="noRemoval(r)">{{ $t('取消') }}</button>
      </div>

      <div v-for="r in ui.historyRequests" :key="r.device" class="pending history-request" :data-device="r.device">
        <b class="row"><History :size="16" />{{ $t('你的新设备「{label}」想要聊天记录', { label: r.label }) }}</b>
        <p class="small">
          {{ $t('新设备看不到它加入之前的消息。可以把这台设备上的聊天记录（文字、附件的密钥、AI 回答）发给它：在这里用它的公钥加密，只有它能解开，服务器看不到内容。') }}
        </p>
        <div class="row">
          <button class="primary send-history" :disabled="busy" @click="sendHistory(r)">{{ $t('发送聊天记录') }}</button>
          <button class="decline-history" :disabled="busy" @click="declineHistory(r)">{{ $t('不发') }}</button>
        </div>
      </div>
      <p v-if="ui.historyWaiting" id="historyWaiting" class="small muted row"><History :size="14" />{{ $t('正在等你的其他设备发送之前的聊天记录（它们打开 Veil 时会看到请求）。') }}</p>
      <button v-else-if="active.length > 1" id="askHistory" class="link small" :disabled="busy" @click="askAgain">{{ $t('从我的其他设备获取之前的聊天记录') }}</button>

      <ul id="deviceList" class="list">
        <li v-for="d in active" :key="d.id" class="row" :data-device="d.id">
          <span class="icon"><MonitorSmartphone /></span>
          <span class="grow">
            <b>{{ d.label }}</b>
            <span v-if="d.id === ui.devices.current" class="badge">{{ $t('这台设备') }}</span>
            <div class="muted small">{{ $t('添加于 {added} · 最近打开 {seen}', { added: fmt(d.createdAt), seen: fmtDay(d.lastSeen) }) }}</div>
          </span>
          <button v-if="d.id !== ui.devices.current" class="link small danger revoke" :disabled="busy" @click="revoke(d.id)">
            {{ confirmRevoke === d.id ? $t('确认移除') : $t('移除') }}
          </button>
        </li>
      </ul>
      <p v-if="confirmRevoke && linked && otherConfirms" class="small warn">
        {{ $t('需要在你的另一台设备上确认：那台设备上会弹出请求，点「同意移除」后才生效。移除后，那台设备会立刻退出登录，并从你所有的群里移出；如果它还联网，本机的密钥和聊天记录也会被清除。不能撤销。') }}
      </p>
      <p v-else-if="confirmRevoke && linked" class="small warn">
        {{ $t('需要回{name}确认一次（可能要重新登录）：页面会离开一下再回来。移除后，那台设备会立刻退出登录，并从你所有的群里移出；如果它还联网，本机的密钥和聊天记录也会被清除。不能撤销。', { name: ssoName() }) }}
      </p>
      <p v-else-if="confirmRevoke" class="small warn">
        {{ $t('需要用 passkey（指纹、面容或 PIN）确认。移除后，那台设备会立刻退出登录，并从你所有的群里移出；如果它还联网，本机的密钥和聊天记录也会被清除。不能撤销。') }}
      </p>

      <div class="section">
        <button v-if="!link" id="addDevice" class="ico-btn" :disabled="busy" @click="addDevice"><Plus />{{ $t('添加新设备') }}</button>
        <div v-else id="linkBox">
          <template v-if="!linkUsed">
            <p class="small">{{ $t('用新设备扫这个二维码，或在新设备的浏览器里打开下面的链接（{left} 内有效，只能用一次）：', { left }) }}</p>
            <div class="qr" v-html="qr"></div>
            <div class="row"><input id="linkUrl" class="grow small" :value="link.url" readonly @focus="($event.target as HTMLInputElement).select()" /><button class="small" @click="copy">{{ $t('复制') }}</button></div>
          </template>
          <p v-else class="small muted">{{ $t('新设备已打开链接，请在上面核对安全码。') }}</p>
          <button class="link small" @click="link = null">{{ $t('取消') }}</button>
        </div>
        <p v-if="linked" class="muted small hint">
          {{ $t('新设备也可以直接用{name}登录，然后选「用已有设备确认」；或者在新设备上输入 24 个词的恢复密钥。', { name: ssoName() }) }}
        </p>
        <p v-else class="muted small hint">
          {{ $t('新设备也可以直接用 passkey 登录（如果你的 passkey 在设备间同步），然后选「用已有设备确认」；或者在新设备上输入 24 个词的恢复密钥。') }}
        </p>
      </div>

      <div v-if="linked" id="ssoAccount" class="small section sso">
        <p class="muted note"><Building2 :size="16" /><span>{{ $t('这个账号用{name}登录，没有 passkey。恢复密钥仍然要留着：新设备读消息靠它。', { name: ssoName() }) }}</span></p>
      </div>
      <div v-else-if="canLink" id="ssoAccount" class="small section sso">
        <p class="muted note"><Building2 :size="16" /><span>{{ $t('这个站点支持用{name}登录。关联之后，这个账号只用{name}登录：passkey 会被删除，也不能再只凭恢复密钥找回账号。', { name: ssoName() }) }}</span></p>
        <button v-if="ui.devices.canApprove" id="ssoLinkBtn" class="small" :disabled="busy" @click="linkSso">{{ confirmLink ? $t('确认关联（会离开页面去登录）') : $t('关联{name}', { name: ssoName() }) }}</button>
        <p v-else class="muted">{{ $t('要关联，请在注册时用的、或输入过恢复密钥的设备上操作。') }}</p>
      </div>

      <details v-if="!linked" id="passkeys" class="small" :open="keys.length > 1">
        <summary class="muted">{{ $t('登录用的 passkey（{n}）', { n: keys.length }) }}</summary>
        <p class="muted">{{ $t('有其中任何一个 passkey 的人都能登录你的账号。不认识的请删除；至少要留一个。') }}</p>
        <ul class="list">
          <li v-for="(k, i) in keys" :key="k.id" class="row" :data-passkey="k.id">
            <span class="icon"><Fingerprint /></span>
            <span class="grow">
              <b>{{ $t('passkey {n}', { n: i + 1 }) }}</b> <span class="muted">{{ keyKind(k) }}</span>
              <div class="muted">{{ $t('创建于 {when}', { when: fmt(k.createdAt) }) }}</div>
            </span>
            <button v-if="keys.length > 1" class="link small danger drop-passkey" :disabled="busy" @click="dropKey(k.id)">
              {{ confirmKey === k.id ? $t('确认删除') : $t('删除') }}
            </button>
          </li>
        </ul>
        <p v-if="confirmKey" class="warn">{{ $t('需要用 passkey（指纹、面容或 PIN）确认。删除后，这个 passkey 不能再登录；还没登记成设备的登录也会被退出。') }}</p>
      </details>

      <details v-if="revoked.length" class="small">
        <summary class="muted">{{ $t('已移除的设备（{n}）', { n: revoked.length }) }}</summary>
        <ul class="list">
          <li v-for="d in revoked" :key="d.id" class="muted">{{ $t('{label} · 移除于 {when}', { label: d.label, when: fmt(d.revokedAt) }) }}</li>
        </ul>
      </details>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 480px; }
.list { list-style: none; padding: 0; margin: .3rem 0; }
.list li { padding: .4rem 0; gap: .6rem; }
.icon { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 12px; background: var(--side-hover); color: var(--muted); font-size: 17px; }
.badge { margin-left: .4rem; }
.pending { border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); background: var(--accent-soft); border-radius: 12px; padding: .8rem .9rem; }
.pending p { margin: .3rem 0; }
.pending b.row { gap: .4rem; }
.opt { display: flex; gap: .4rem; align-items: flex-start; margin: .2rem 0 .4rem; cursor: pointer; }
.opt input { margin-top: .25rem; }
.code { font-size: 26px; line-height: 1.3; }
.code.pending { color: var(--muted); }
.section { border-top: 1px solid var(--line); padding-top: .7rem; margin-top: .3rem; }
.sso { margin: .7rem 0; }
.sso .note { display: flex; gap: .5rem; align-items: flex-start; margin: 0 0 .5rem; }
.sso .note svg { flex: none; margin-top: 2px; }
.qr { width: 216px; margin: .6rem auto; }
.qr :deep(svg) { width: 100%; height: auto; display: block; }
.hint { margin: .5rem 0 0; }
</style>
