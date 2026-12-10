<script setup lang="ts">
// A Veil link opened in an Android browser: offer to open it in the app (openInApp.ts).
import { ref } from "vue";
import { appIntentUrl, offerApp } from "../openInApp.js";
import { Smartphone, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";

const show = ref(offerApp && sessionStorage.getItem("veil:noAppOffer") !== "1");
function dismiss() {
  sessionStorage.setItem("veil:noAppOffer", "1");
  show.value = false;
}
</script>

<template>
  <div v-if="show" id="openInApp" class="open-in-app glass row" role="region" :aria-label="$t('在 Veil App 里打开')">
    <Smartphone :size="18" />
    <span class="grow small">{{ $t('装了 Veil 安卓 App？可以在 App 里打开这个链接。') }}</span>
    <a id="openInAppBtn" class="primary btn" :href="appIntentUrl()">{{ $t('在 App 里打开') }}</a>
    <button type="button" class="icon-btn" :title="$t('关闭')" @click="dismiss"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
  </div>
</template>

<style scoped>
.open-in-app { position: fixed; left: .6rem; right: .6rem; bottom: calc(.6rem + env(safe-area-inset-bottom)); z-index: 50; gap: .6rem; padding: .55rem .6rem .55rem .9rem; border-radius: 16px; max-width: 520px; margin: 0 auto; }
.btn { display: inline-flex; align-items: center; min-height: 36px; padding: 0 .9rem; border-radius: 10px; text-decoration: none; white-space: nowrap; font-weight: 600; background: var(--fill); color: var(--on-accent); }
</style>
