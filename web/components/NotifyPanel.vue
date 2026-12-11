<script setup lang="ts">
import { computed } from "vue";
import { guard, toast } from "../session.js";
import { disableNotifications, enableNotifications, install, iosNeedsInstall, notifyUi, setPreview } from "../notify.js";
import IosInstallSteps from "./IosInstallSteps.vue";
import { Bell, BellOff, BellRing, Download, EyeOff, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";

defineEmits<{ close: [] }>();

const on = computed(() => notifyUi.push || (notifyUi.permission === "granted" && !notifyUi.pushSupported));

const turnOn = guard(async () => {
  const how = await enableNotifications();
  toast(how === "push" ? $t("通知已打开：关掉页面也能收到") : $t("通知已打开：这个浏览器不支持推送，页面开着时才会提醒"));
});
const turnOff = guard(async () => {
  await disableNotifications();
  toast($t("这台设备的通知已关闭"));
});
const togglePreview = guard(async () => setPreview(!notifyUi.preview));
const doInstall = guard(install);
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="notifyPanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><Bell :size="18" />{{ $t('通知与安装') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="$emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>

      <div v-if="iosNeedsInstall" id="iosInstall" class="ios">
        <b class="row"><BellRing :size="16" />{{ $t('添加到主屏幕才能收到通知') }}</b>
        <p class="muted small">{{ $t('iPhone 和 iPad 只给主屏幕上的应用推送通知。在浏览器里打开时收不到，按下面几步添加：') }}</p>
        <IosInstallSteps then-notify />
      </div>

      <div class="field">
        <div class="row">
          <div class="grow">
            <b>{{ $t('新消息通知') }}</b>
            <div id="notifyState" class="muted small">
              <template v-if="iosNeedsInstall">{{ $t('要先添加到主屏幕（见上方）') }}</template>
              <template v-else-if="!notifyUi.supported">{{ $t('这个浏览器不支持通知') }}</template>
              <template v-else-if="notifyUi.permission === 'denied' && notifyUi.ios && notifyUi.installed">{{ $t('通知被关掉了：到 iPhone 的「设置 → 通知 → Veil」里打开「允许通知」，再回到这里') }}</template>
              <template v-else-if="notifyUi.permission === 'denied'">{{ $t('通知权限被拒绝了，请在浏览器的网站设置里允许') }}</template>
              <template v-else-if="notifyUi.wanted && !notifyUi.push && notifyUi.pushSupported && notifyUi.permission === 'granted'">{{ $t('通知断开了（系统收回了推送订阅），点「打开」重新连上') }}</template>
              <template v-else-if="notifyUi.push">{{ $t('已打开（推送）：关掉页面也能收到') }}</template>
              <template v-else-if="on">{{ $t('已打开：页面开着、在后台时提醒') }}</template>
              <template v-else>{{ $t('未打开') }}</template>
            </div>
          </div>
          <button v-if="!notifyUi.push" id="notifyOn" class="primary ico-btn" :disabled="notifyUi.busy || !notifyUi.supported || iosNeedsInstall" @click="turnOn">
            <Bell :size="15" />{{ $t('打开@@通知') }}
          </button>
          <button v-else id="notifyOff" class="ico-btn" :disabled="notifyUi.busy" @click="turnOff"><BellOff :size="15" />{{ $t('关闭@@通知') }}</button>
        </div>
        <p class="muted small row note">
          <EyeOff :size="14" />{{ $t('推送里只有一个加密的群编号，推送服务（Google、Apple 等）和 Veil 服务器都看不到消息内容和群名；通知文字在你的设备上生成。') }}
        </p>
        <label class="row check">
          <input id="notifyPreview" type="checkbox" :checked="notifyUi.preview" @change="togglePreview" />
          <span class="grow">{{ $t('通知里显示发送者和消息内容') }}</span>
        </label>
        <p class="muted small">{{ $t('默认关闭：锁屏上别人也能看到。关闭时只显示群名和新消息条数。') }}</p>
        <p class="muted small">{{ $t('单个群可以在群里点铃铛图标设为免打扰。') }}</p>
      </div>

      <div v-if="!iosNeedsInstall" class="field">
        <b>{{ $t('装到手机桌面') }}</b>
        <p v-if="notifyUi.installed" id="installState" class="muted small">{{ $t('已经是安装的应用了。') }}</p>
        <template v-else-if="notifyUi.canInstall">
          <p class="muted small">{{ $t('像普通应用一样从桌面打开，没有浏览器地址栏。') }}</p>
          <button id="installBtn" class="primary ico-btn" @click="doInstall"><Download :size="15" />{{ $t('安装 Veil') }}</button>
        </template>
        <p v-else class="muted small">{{ $t('在浏览器菜单里选「安装应用」或「添加到主屏幕」。') }}</p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
.note { gap: .35rem; align-items: flex-start; }
.note svg { margin-top: .2rem; flex: none; }
.check { margin-top: .6rem; cursor: pointer; }
.ios { margin-top: .6rem; padding: .75rem .85rem .85rem; border-radius: 14px; background: var(--accent-soft); border: 1px solid var(--line); }
.ios > b { gap: .4rem; }
.ios > b svg { color: var(--accent); }
.ios p { margin: .3rem 0 0; }
.field > button { margin-top: .5rem; }
</style>
