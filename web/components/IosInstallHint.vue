<script setup lang="ts">
// iPhone and iPad only deliver Web Push to apps on the home screen. Shown in
// the room list while Veil runs in a browser tab there; can be put away (the
// same steps stay in the notifications panel).
import { ref } from "vue";
import { iosNeedsInstall } from "../notify.js";
import { BellRing, ChevronRight, X } from "@lucide/vue";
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
  <!-- One line: the whole line opens the steps (in the notifications panel). -->
  <div v-if="iosNeedsInstall && !hidden" id="iosInstallHint" class="hint row">
    <button id="iosInstallHow" type="button" class="grow row how" :title="$t('看怎么添加')" @click="$emit('open')">
      <BellRing :size="16" />
      <span class="grow">{{ $t('添加到主屏幕才能收到通知') }}</span>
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
