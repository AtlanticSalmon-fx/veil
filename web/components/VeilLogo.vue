<script setup lang="ts">
defineProps<{ size?: number }>();
</script>

<!-- 两层薄纱叠成的 V：底是当前文字颜色，换主题色不用改这里 -->
<template>
  <svg class="veil-logo" :width="size ?? 32" :height="size ?? 32" viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="9" fill="currentColor" />
    <path d="M7.6 9h5l5.8 14h-5z" fill="#fff" />
    <path d="M24.4 9h-5l-5.8 14h5z" fill="#fff" fill-opacity=".55" />
  </svg>
</template>
