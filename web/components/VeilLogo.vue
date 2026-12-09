<script setup lang="ts">
defineProps<{ size?: number }>();
</script>

<!-- 两层薄纱叠成的 V：底是当前文字颜色，换主题色不用改这里 -->
<template>
  <svg class="veil-logo" :width="size ?? 32" :height="size ?? 32" viewBox="0 0 32 32" aria-hidden="true">
    <defs>
      <linearGradient id="veil-grad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" class="g1" /><stop offset=".55" class="g2" /><stop offset="1" class="g3" />
      </linearGradient>
    </defs>
    <rect class="tile" width="32" height="32" rx="9" />
    <path class="v1" d="M7.6 9h5l5.8 14h-5z" />
    <path class="v2" d="M24.4 9h-5l-5.8 14h5z" />
  </svg>
</template>

<style>
.veil-logo .tile { fill: var(--logo-fill, currentColor); }
.veil-logo .v1 { fill: var(--logo-v, #fff); }
.veil-logo .v2 { fill: var(--logo-v, #fff); fill-opacity: .55; }
.veil-logo .g1 { stop-color: var(--g1, currentColor); }
.veil-logo .g2 { stop-color: var(--g2, currentColor); }
.veil-logo .g3 { stop-color: var(--g3, currentColor); }
</style>
