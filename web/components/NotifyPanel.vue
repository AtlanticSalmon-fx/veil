<script setup lang="ts">
import { computed } from "vue";
import { guard, toast } from "../session.js";
import { disableNotifications, enableNotifications, install, notifyUi, setPreview } from "../notify.js";
import { Bell, BellOff, Download, EyeOff, Share, SquarePlus } from "@lucide/vue";

defineEmits<{ close: [] }>();

const on = computed(() => notifyUi.push || (notifyUi.permission === "granted" && !notifyUi.pushSupported));
/** iOS only does Web Push for apps added to the home screen. */
const iosNeedsInstall = computed(() => notifyUi.ios && !notifyUi.installed && !notifyUi.pushSupported);

const turnOn = guard(async () => {
  const how = await enableNotifications();
  toast(how === "push" ? "通知已打开：关掉页面也能收到" : "通知已打开：这个浏览器不支持推送，页面开着时才会提醒");
});
const turnOff = guard(async () => {
  await disableNotifications();
  toast("这台设备的通知已关闭");
});
const togglePreview = guard(async () => setPreview(!notifyUi.preview));
const doInstall = guard(install);
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="notifyPanel" class="card dialog">
      <header class="row">
        <h3 class="grow row"><Bell :size="18" />通知与安装</h3>
        <button class="link" @click="$emit('close')">关闭</button>
      </header>

      <div class="field">
        <div class="row">
          <div class="grow">
            <b>新消息通知</b>
            <div id="notifyState" class="muted small">
              <template v-if="!notifyUi.supported">这个浏览器不支持通知</template>
              <template v-else-if="notifyUi.permission === 'denied'">通知权限被拒绝了，请在浏览器的网站设置里允许</template>
              <template v-else-if="notifyUi.push">已打开（推送）：关掉页面也能收到</template>
              <template v-else-if="on">已打开：页面开着、在后台时提醒</template>
              <template v-else>未打开</template>
            </div>
          </div>
          <button v-if="!notifyUi.push" id="notifyOn" class="primary ico-btn" :disabled="notifyUi.busy || !notifyUi.supported || iosNeedsInstall" @click="turnOn">
            <Bell :size="15" />打开
          </button>
          <button v-else id="notifyOff" class="ico-btn" :disabled="notifyUi.busy" @click="turnOff"><BellOff :size="15" />关闭</button>
        </div>
        <p v-if="iosNeedsInstall" class="muted small">iPhone 和 iPad 要先把 Veil 添加到主屏幕（见下方），从主屏幕打开后才能打开通知。</p>
        <p class="muted small row note">
          <EyeOff :size="14" />推送里只有一个加密的群编号，推送服务（Google、Apple 等）和 Veil 服务器都看不到消息内容和群名；通知文字在你的设备上生成。
        </p>
        <label class="row check">
          <input id="notifyPreview" type="checkbox" :checked="notifyUi.preview" @change="togglePreview" />
          <span class="grow">通知里显示发送者和消息内容</span>
        </label>
        <p class="muted small">默认关闭：锁屏上别人也能看到。关闭时只显示群名和新消息条数。</p>
        <p class="muted small">单个群可以在群里点铃铛图标设为免打扰。</p>
      </div>

      <div class="field">
        <b>装到手机桌面</b>
        <p v-if="notifyUi.installed" id="installState" class="muted small">已经是安装的应用了。</p>
        <template v-else-if="notifyUi.canInstall">
          <p class="muted small">像普通应用一样从桌面打开，没有浏览器地址栏。</p>
          <button id="installBtn" class="primary ico-btn" @click="doInstall"><Download :size="15" />安装 Veil</button>
        </template>
        <ol v-else-if="notifyUi.ios" class="muted small steps">
          <li>用 Safari 打开这个页面</li>
          <li>点底部的分享按钮 <Share :size="13" /></li>
          <li>选「添加到主屏幕」<SquarePlus :size="13" /></li>
        </ol>
        <p v-else class="muted small">在浏览器菜单里选「安装应用」或「添加到主屏幕」。</p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); display: flex; align-items: center; justify-content: center; z-index: 20; padding: 1rem; }
.dialog { width: 100%; max-width: 440px; max-height: 90vh; overflow-y: auto; margin: 0; display: flex; flex-direction: column; gap: .6rem; }
.dialog h3 { margin: 0; gap: .4rem; }
.field { border-top: 1px solid var(--line); padding-top: .6rem; }
.field p { margin: .35rem 0 0; }
.note { gap: .35rem; align-items: flex-start; }
.note svg { margin-top: .2rem; flex: none; }
.check { margin-top: .6rem; cursor: pointer; }
.steps { margin: .35rem 0 0; padding-left: 1.2rem; }
.field > button { margin-top: .5rem; }
</style>
