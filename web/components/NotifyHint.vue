<script setup lang="ts">
// One line at the top of the room list about notifications, when something
// needs doing. At most one shows, and each can be put away:
//   - install: iPhone or iPad in a browser tab, which gets no push there
//     (the line opens the steps in the notifications panel)
//   - lost: push was on here, but the browser lost it and making it again
//     did not work (a tap turns it back on)
//   - enable: the installed app (home screen, desktop) without notifications
//     yet, once the first-run guide is out of the way (a tap turns them on:
//     on an iPhone the permission prompt needs that tap)
//   - blocked: the installed app was refused notifications (the line opens
//     the panel, which says where to allow them)
import { computed, ref } from "vue";
import { enableNotifications, iosNeedsInstall, notifyUi } from "../notify.js";
import { inApp } from "../app.js";
import { guard, toast } from "../session.js";
import { Bell, BellOff, BellRing, ChevronRight, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";

const props = defineProps<{ guide?: boolean }>();
const emit = defineEmits<{ open: [] }>();

type Kind = "install" | "lost" | "enable" | "blocked";
const keyOf = (k: Kind) => (k === "install" ? "veil:iosInstallHint" : `veil:notifyHint:${k}`);
function stored(k: Kind) {
  try {
    return localStorage.getItem(keyOf(k)) === "off";
  } catch {
    return false;
  }
}
const hidden = ref<Record<Kind, boolean>>({ install: stored("install"), lost: false, enable: stored("enable"), blocked: stored("blocked") });

const kind = computed<Kind | null>(() => {
  if (iosNeedsInstall.value) return "install";
  if (!notifyUi.ready || inApp || notifyUi.push || !notifyUi.supported) return null;
  if (notifyUi.wanted && notifyUi.permission === "granted" && notifyUi.pushSupported) return "lost";
  if (!notifyUi.installed) return null;
  if (notifyUi.permission === "denied") return "blocked";
  if (notifyUi.permission === "default" && !props.guide) return "enable";
  return null;
});
const shown = computed(() => (kind.value && !hidden.value[kind.value] ? kind.value : null));

function hide() {
  const k = shown.value;
  if (!k) return;
  hidden.value[k] = true;
  // A lost subscription is worth saying again next time.
  if (k === "lost") return;
  try {
    localStorage.setItem(keyOf(k), "off");
  } catch {
    /* private mode: hidden until reload */
  }
}

const turnOn = guard(async () => {
  const how = await enableNotifications();
  toast(how === "push" ? $t("通知已打开：关掉页面也能收到") : $t("通知已打开：页面开着时才会提醒"));
});
const go = () => (shown.value === "lost" || shown.value === "enable" ? turnOn() : emit("open"));

const text = computed(() =>
  shown.value === "install"
    ? $t("添加到主屏幕才能收到通知")
    : shown.value === "lost"
      ? $t("通知断开了，点这里重新打开")
      : shown.value === "enable"
        ? $t("打开通知，有新消息时提醒你")
        : $t("通知被关掉了，看怎么重新打开"),
);
</script>

<template>
  <!-- One line: the whole line acts. -->
  <div v-if="shown" :id="shown === 'install' ? 'iosInstallHint' : 'notifyHint'" class="hint row" :data-kind="shown">
    <button :id="shown === 'install' ? 'iosInstallHow' : 'notifyHintGo'" type="button" class="grow row how" :title="shown === 'install' ? $t('看怎么添加') : undefined" :disabled="notifyUi.busy" @click="go">
      <BellRing v-if="shown === 'install' || shown === 'lost'" :size="16" />
      <BellOff v-else-if="shown === 'blocked'" :size="16" />
      <Bell v-else :size="16" />
      <span class="grow">{{ text }}</span>
      <ChevronRight class="chev" :size="16" />
    </button>
    <button class="icon-btn" :title="$t('不再提示')" @click="hide"><X :size="16" /><span class="sr-only">{{ $t('不再提示') }}</span></button>
  </div>
</template>

<style scoped>
.hint { margin: .3rem .6rem; border-radius: 12px; background: var(--accent-soft); gap: 0; padding-right: .15rem; }
.how {
  min-width: 0; min-height: 40px; gap: .5rem; padding: 0 .3rem 0 .75rem; border: 0; background: none; box-shadow: none;
  color: var(--accent); font-weight: 500; font-size: 13.5px; text-align: left;
}
.how span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.how svg { flex: none; }
.chev { opacity: .7; }
.hint .icon-btn { color: var(--muted); }
</style>
