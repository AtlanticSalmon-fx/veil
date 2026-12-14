<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { guard, login, recover, register, ssoLogin, ssoName, ssoWaitingText, ui } from "../session.js";
import { Building2, ChevronRight, KeyRound, MonitorSmartphone, Smartphone, UserPlus, UsersRound } from "@lucide/vue";
import { mountTurnstile } from "../turnstile.js";
import { notifyUi } from "../notify.js";
import IosInstallSteps from "./IosInstallSteps.vue";
import { inApp, CHANGE_SERVER_URL } from "../app.js";
import { APP_DOWNLOAD } from "../openInApp.js";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

const serverHost = location.host;

const displayName = ref("");
const username = ref("");
const recPhrase = ref("");
const joinCode = ref(ui.joinCode);
watch(() => ui.joinCode, (v) => v && (joinCode.value = v));
const busy = ref(false);

// Human check (only where the deployment uses Turnstile).
const tsBox = ref<HTMLElement | null>(null);
const tsToken = ref("");
let widget: { reset(): void; remove(): void } | undefined;
watch(
  [tsBox, () => ui.registration.turnstile],
  ([el, key]) => {
    if (!el || !key || widget) return;
    mountTurnstile(el, key, (t) => (tsToken.value = t)).then((w) => (widget = w), (e) => (ui.error = e.message));
  },
  { immediate: true },
);
onBeforeUnmount(() => widget?.remove());

const run = (fn: () => Promise<unknown>) =>
  guard(async () => {
    busy.value = true;
    try {
      await fn();
    } finally {
      busy.value = false;
    }
  })();

// Phones: the keyboard comes up over the lower half of the page. Once it is up,
// bring "create account" into view too, not just the box being typed in (M14).
const regBtn = ref<HTMLElement | null>(null);
function keepButtonInView() {
  const vv = window.visualViewport;
  if (!vv || !matchMedia("(pointer: coarse)").matches) return;
  const show = () => {
    vv.removeEventListener("resize", show);
    regBtn.value?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  vv.addEventListener("resize", show);
  setTimeout(() => vv.removeEventListener("resize", show), 1500);
}

const doLogin = () => run(login);
// Single sign-on (where the deployment uses it): "required" leaves passkeys only to accounts from before.
const sso = computed(() => ui.registration.sso ?? null);
const ssoOnly = computed(() => sso.value?.mode === "required");
const doSso = () => run(ssoLogin);
const doRegister = () =>
  run(async () => {
    try {
      await register(username.value.trim().toLowerCase(), displayName.value, joinCode.value, tsToken.value);
    } catch (e) {
      widget?.reset(); // each token works once
      throw e;
    }
  });
const doRecover = () =>
  run(async () => {
    await recover(recPhrase.value);
    recPhrase.value = "";
  });
// An Android phone's browser: there is an app (GitHub Releases), with notifications and fingerprint unlock.
const androidBrowser = !inApp && /\bAndroid\b/.test(navigator.userAgent);
</script>

<template>
  <section id="authView">
    <div v-if="ui.groupLink" id="groupLinkNotice" class="card small note">
      <UsersRound :size="16" />
      <span v-if="ui.groupLink.ok === false">{{ $t('这个群邀请链接已经失效了（过期、用完或被撤销）。请向邀请你的人再要一个。') }}</span>
      <span v-else><T msg="你被邀请加入群聊{s1}。创建账号（或登录）后会直接进群，不用再做别的。"><template #s1><b v-if="ui.groupLink.name">{{ $t('「{name}」', { name: ui.groupLink.name }) }}</b></template></T></span>
    </div>
    <div v-if="ui.invite" id="inviteNotice" class="card small note">
      <UserPlus :size="16" />
      <span><T msg="你打开了一个邀请链接（ID {s1}）。登录或注册之后，可以把对方加进你管理的群。"><template #s1><code>{{ ui.invite }}</code></template></T></span>
    </div>
    <!-- iOS keeps a home-screen app's data apart from Safari's: an account made here in
         Safari would have to be set up again (as a new device) after installing. -->
    <div v-if="notifyUi.ios && !notifyUi.installed && !inApp" id="iosInstallFirst" class="card small">
      <details class="fold">
        <summary class="note">
          <Smartphone :size="16" />
          <b class="grow">{{ $t('在 iPhone 或 iPad 上，建议先把 Veil 添加到主屏幕，再从主屏幕打开来登录或创建账号。') }}</b>
          <ChevronRight class="chev" :size="14" />
        </summary>
        <p class="muted">{{ $t('主屏幕上的 Veil 和浏览器里的不共用登录和聊天记录，只有主屏幕上的能收到通知，数据也不会因为一周没打开被系统清掉。') }}</p>
        <IosInstallSteps />
      </details>
    </div>
    <div class="card">
      <h3>{{ $t('登录') }}</h3>
      <template v-if="sso">
        <button id="ssoLogin" class="primary block" :disabled="busy" @click="doSso"><Building2 />{{ $t('用{name}登录', { name: ssoName() }) }}</button>
        <p v-if="ui.ssoWaiting" id="ssoWaiting" class="small sso-note" role="status">{{ ssoWaitingText() }}</p>
        <p class="muted small sso-note">{{ $t('第一次用也点这里：登录后会为你创建 Veil 账号。{name}只用来确认你是谁，读消息的密钥只在你的设备上。', { name: ssoName() }) }}</p>
      </template>
      <button v-if="!ssoOnly" id="login" class="block" :class="{ primary: !sso }" :disabled="busy" @click="doLogin"><KeyRound />{{ $t('用 passkey 登录') }}</button>
    </div>
    <details v-if="ssoOnly" id="ssoOlder" class="card fold">
      <summary><ChevronRight class="chev" :size="16" />{{ $t('还没关联{name}的老账号', { name: ssoName() }) }}</summary>
      <p class="muted small">{{ $t('这个站点现在要求用{name}登录。之前用 passkey 注册的账号：先照旧登录，再按提示关联{name}，之后就用它登录。', { name: ssoName() }) }}</p>
      <button id="login" class="block" :disabled="busy" @click="doLogin"><KeyRound />{{ $t('用 passkey 登录') }}</button>
    </details>
    <div v-if="!ssoOnly" class="card">
      <h3>{{ sso ? $t('没有{name}？用 passkey 创建账号', { name: ssoName() }) : $t('第一次用？创建账号') }}</h3>
      <form @submit.prevent="doRegister">
        <div v-if="ui.registration.needInvite && !(ui.groupLink && ui.groupLink.ok !== false)" id="joinBox">
          <input id="joinCode" v-model="joinCode" class="wide" :placeholder="$t('邀请码或邀请链接')" autocomplete="off" />
          <p class="muted small">{{ $t('这个 Veil 只允许受邀请的人注册。请向已经在用的人要一个邀请链接（「个人资料」里可以生成）。') }}</p>
        </div>
        <input id="regDisplayName" v-model="displayName" @focus="keepButtonInView" class="wide" :placeholder="$t('显示名（可选，只有群成员看得到）')" maxlength="40" autocomplete="off" />
        <details id="usernameBox" class="small fold">
          <summary class="muted"><ChevronRight class="chev" :size="14" />{{ $t('改用自己起的用户名') }}</summary>
          <input id="regName" v-model="username" class="wide" :placeholder="$t('用户名（小写字母、数字、- _，3 到 32 位）')" autocomplete="username" />
          <p class="muted">{{ $t('用户名好记，但别人也能猜到、试出来；随机 ID 不会暴露你是谁。留空就用随机 ID。') }}</p>
        </details>
        <div v-if="ui.registration.turnstile" id="turnstileBox" ref="tsBox" class="turnstile"></div>
        <button id="register" ref="regBtn" class="block" :disabled="busy || (ui.registration.needInvite && !joinCode.trim()) || (!!ui.registration.turnstile && !tsToken)">{{ $t('创建账号') }}</button>
      </form>
      <details id="registerMore" class="small fold">
        <summary class="muted"><ChevronRight class="chev" :size="14" />{{ $t('了解更多') }}</summary>
        <p class="muted">{{ $t('不需要用户名：系统会给你一个随机 ID，别人用它（或你的邀请链接）把你加进群。显示名只在群里加密传递，服务器看不到。') }}</p>
        <p class="muted">{{ $t('会在你的设备上创建一个 passkey（指纹、面容或 PIN），并生成 24 个词的恢复密钥。') }}</p>
      </details>
    </div>
    <p class="small muted note aside">
      <MonitorSmartphone :size="16" />
      <span>{{ $t('已经在别的设备上用 Veil？在那台设备上点左下角的设备图标，再点「添加新设备」，用这台设备扫二维码或打开链接，就能把这里添加为你的新设备。') }}</span>
    </p>
    <details class="card fold">
      <summary><ChevronRight class="chev" :size="16" />{{ $t('passkey 丢了？用恢复密钥找回') }}</summary>
      <p class="muted small">{{ $t('只要 24 个词，不需要记住 ID：恢复密钥本身就能找到你的账号。') }}</p>
      <p v-if="sso" class="muted small">{{ $t('已经关联{name}的账号不能这样找回，请用{name}登录。', { name: ssoName() }) }}</p>
      <textarea id="recPhrase" v-model="recPhrase" rows="3" :placeholder="$t('24 个词，用空格隔开')"></textarea>
      <div class="row" style="margin-top: .6rem">
        <button id="recover" :disabled="busy || !recPhrase.trim()" @click="doRecover">{{ $t('找回并绑定新 passkey') }}</button>
      </div>
    </details>
    <p v-if="androidBrowser" id="androidApp" class="small muted aside">
      {{ $t('安卓手机也可以用 App：') }}<a :href="APP_DOWNLOAD">{{ $t('下载安卓 App') }}</a>
    </p>
    <p v-if="inApp" id="appServer" class="small muted aside">
      {{ $t('当前服务器：{serverHost}。', { serverHost }) }}<a id="changeServer" :href="CHANGE_SERVER_URL">{{ $t('更换服务器') }}</a>
    </p>
  </section>
</template>

<style scoped>
.wide { width: 100%; min-height: 42px; }
.turnstile { min-height: 65px; display: flex; justify-content: center; }
form > * + * { margin-top: .6rem; }
form .fold { margin: .6rem 0; }
.fold > summary { list-style: none; display: flex; align-items: center; gap: .3rem; font-weight: 500; }
.fold > summary::-webkit-details-marker { display: none; }
.fold .chev { transition: transform .15s; color: var(--muted); }
.fold[open] .chev { transform: rotate(90deg); }
.fold[open] > summary { margin-bottom: .6rem; }
.sso-note { margin: .6rem 0 0; }
.sso-note + button { margin-top: .8rem; }
#registerMore { margin-top: .7rem; }
#registerMore p { margin: 0 0 .5rem; }
#iosInstallFirst summary { align-items: flex-start; cursor: pointer; }
#iosInstallFirst summary .chev { margin-top: 3px; }
#iosInstallFirst p { margin: 0 0 .6rem; }
.note { display: flex; gap: .55rem; align-items: flex-start; }
.note svg { flex: none; margin-top: 2px; color: var(--muted); }
.aside { margin: 1.1rem .3rem; }
</style>
