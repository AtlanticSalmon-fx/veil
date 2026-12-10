<script setup lang="ts">
// One setting in a side panel. On a phone it folds to a single row (icon, name,
// current value) and opens in place when tapped, so the whole list fits on a
// screen or two instead of two and a half (docs/mobile-audit.md, M13). On a
// computer it is always open, as before.
import type { Component } from "vue";
import { ChevronRight } from "@lucide/vue";
import { phone } from "../layout.js";

defineProps<{ icon: Component; title: string; open: boolean }>();
defineEmits<{ toggle: [] }>();
</script>

<template>
  <div class="section small setting" :class="{ open: open || !phone }">
    <button v-if="phone" type="button" class="row sec-head" :aria-expanded="open" @click="$emit('toggle')">
      <component :is="icon" :size="16" class="sec-ico" />
      <b class="grow">{{ title }}</b>
      <slot name="value" />
      <ChevronRight class="chev" :size="16" />
    </button>
    <div v-else class="row sec-head">
      <component :is="icon" :size="16" class="sec-ico" />
      <b class="grow">{{ title }}</b>
      <slot name="value" />
    </div>
    <div v-show="open || !phone" class="sec-body">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.sec-head { gap: .45rem; }
button.sec-head {
  width: 100%; min-height: 48px; margin: -.45rem 0; padding: 0; border: 0; border-radius: 0; background: none; box-shadow: none;
  color: inherit; font: inherit; text-align: left; font-weight: 400;
}
.sec-head b { font-size: 14px; }
.sec-ico { color: var(--muted); flex: none; }
.chev { color: var(--faint); flex: none; transition: transform .15s; }
.open .chev { transform: rotate(90deg); }
.sec-head :deep(.value) { color: var(--muted); max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.open > button.sec-head { margin-bottom: 0; }
.sec-body { padding-top: .1rem; }
</style>
