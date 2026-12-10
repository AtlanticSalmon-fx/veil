<script setup lang="ts">
// iPhone and iPad only deliver Web Push to apps on the home screen. Shown in
// the room list while Veil runs in a browser tab there; can be put away (the
// same steps stay in the notifications panel).
import { ref } from "vue";
import { iosNeedsInstall } from "../notify.js";
import { BellRing, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";

defineEmits<{ open: [] }>();

const KEY = "veil:iosInstallHint";
const read = () => {
  try {
    return localStorage.getItem(KEY) === "off";
  } catch {
    return false;
  }
};
const hidden = ref(read());
function hide() {
  hidden.value = true;
  try {
    localStorage.setItem(KEY, "off");
  } catch {
    /* private mode: hidden until reload */
  }
}
</script>

<template>
  <div v-if="iosNeedsInstall && !hidden" id="iosInstallHint" class="hint">
    <div class="row head">
      <BellRing :size="16" />
      <b class="grow">{{ $t('添加到主屏幕才能收到通知') }}</b>
      <button class="icon-btn" :title="$t('不再提示')" @click="hide"><X :size="16" /><span class="sr-only">{{ $t('不再提示') }}</span></button>
    </div>
    <div class="muted small">{{ $t('在 iPhone 和 iPad 上，Veil 要从主屏幕打开才能推送新消息。') }}</div>
    <button id="iosInstallHow" class="primary small" @click="$emit('open')">{{ $t('看怎么添加') }}</button>
  </div>
</template>

<style scoped>
.hint { margin: .4rem .6rem; border: 1px solid var(--line); border-radius: 12px; padding: .6rem .7rem; background: var(--accent-soft); }
.head { gap: .4rem; }
.head > svg { color: var(--accent); flex: none; }
.head .icon-btn { margin: -.3rem -.35rem -.3rem 0; }
.hint > button { margin-top: .5rem; }
</style>
