<script setup lang="ts">
// First-run guide: four short steps in the sidebar. It never blocks the app,
// can be skipped at any step, and does not come back once finished or skipped.
import { computed, ref } from "vue";
import { guard, toast } from "../session.js";
import { enableNotifications, install, notifyUi } from "../notify.js";
import { finishGuide } from "../onboarding.js";
import { Bell, Check, Download, KeyRound, UserPlus, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";

const emit = defineEmits<{ open: [panel: "notify" | "profile"] }>();

const i = ref(0);
const notifyOn = computed(() => notifyUi.push || (notifyUi.permission === "granted" && !notifyUi.pushSupported));
/** Turning notifications on right here works; otherwise the panel explains what to do. */
const canTurnOn = computed(() => notifyUi.supported && notifyUi.permission !== "denied" && !(notifyUi.ios && !notifyUi.installed && !notifyUi.pushSupported));

const doInstall = guard(async () => {
  if (notifyUi.canInstall) await install();
  else emit("open", "notify");
});
const doNotify = guard(async () => {
  if (!canTurnOn.value) return emit("open", "notify");
  const how = await enableNotifications();
  toast(how === "push" ? $t("通知已打开：关掉页面也能收到") : $t("通知已打开：页面开着时才会提醒"));
});

const steps = computed(() => [
  {
    id: "install", icon: Download, title: $t("装到桌面"),
    text: $t("像普通应用一样从桌面或主屏幕打开，手机上收通知也更可靠。"),
    done: notifyUi.installed, doneText: $t("已经装好了"), action: notifyUi.canInstall ? $t("安装 Veil") : $t("看看怎么装"), run: doInstall,
  },
  {
    id: "notify", icon: Bell, title: $t("打开通知"),
    text: $t("有新消息时提醒你。通知里默认不显示消息内容，推送服务也看不到。"),
    done: notifyOn.value, doneText: $t("通知已打开"), action: $t("打开通知"), run: doNotify,
  },
  {
    id: "backup", icon: KeyRound, title: $t("收好恢复密钥"),
    text: $t("那张抄着 24 个词的纸是找回账号的唯一办法。不要拍照、不要存在手机里，也不要发给任何人或贴进聊天。"),
    done: false, doneText: "", action: "", run: async () => {},
  },
  {
    id: "invite", icon: UserPlus, title: $t("邀请朋友"),
    text: $t("把你的邀请链接或二维码发给朋友；或者点右上角的加号新建一个群，再把人拉进来。"),
    done: false, doneText: "", action: $t("我的邀请链接"), run: async () => emit("open", "profile"),
  },
]);
const step = computed(() => steps.value[i.value]);
const last = computed(() => i.value === steps.value.length - 1);
const next = () => (last.value ? finishGuide() : i.value++);
</script>

<template>
  <section id="guide" class="guide" :data-step="step.id">
    <header class="row">
      <b class="grow">{{ $t('开始使用 Veil') }}</b>
      <span id="guideCount" class="muted small">{{ i + 1 }} / {{ steps.length }}</span>
      <button id="guideSkip" class="link small" :title="$t('跳过引导，以后不再显示')" @click="finishGuide">{{ $t('跳过') }}</button>
    </header>
    <div class="body">
      <span class="mark"><component :is="step.icon" :size="18" /></span>
      <div class="grow">
        <div class="title">{{ step.title }}</div>
        <p class="muted small">{{ step.text }}</p>
        <div v-if="step.done" class="done small"><Check :size="14" />{{ step.doneText }}</div>
        <button v-else-if="step.action" id="guideAction" class="small" @click="step.run">{{ step.action }}</button>
      </div>
    </div>
    <footer class="row">
      <span class="dots grow"><i v-for="(s, n) in steps" :key="s.id" :class="{ on: n === i }"></i></span>
      <button v-if="i > 0" id="guidePrev" class="link small" @click="i--">{{ $t('上一步') }}</button>
      <button id="guideNext" class="primary small" @click="next">{{ last ? $t('完成') : $t('下一步') }}</button>
    </footer>
  </section>
</template>

<style scoped>
.guide { margin: .15rem .6rem .5rem; padding: .7rem .8rem; border: 1px solid var(--line); border-radius: 16px; background: var(--raised); flex: none; }
header { gap: .4rem; }
.body { display: flex; gap: .7rem; margin: .6rem 0 .7rem; }
.mark { flex: none; width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center; background: var(--accent-soft); color: var(--accent); }
.title { font-weight: 600; }
.body p { margin: .15rem 0 .5rem; }
.done { display: flex; align-items: center; gap: .3rem; color: var(--accent); font-weight: 500; }
.dots { display: flex; gap: 5px; }
.dots i { width: 6px; height: 6px; border-radius: 50%; background: var(--line-strong); }
.dots i.on { background: var(--fill); }
</style>
