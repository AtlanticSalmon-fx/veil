<script setup lang="ts">
import { computed } from "vue";

// 头像：名字的第一个字，底色由 ID 算出（同一个人、同一个群在哪都是同一个颜色）。
// 群是圆角方形，人是圆形。
const props = defineProps<{ id: string; name: string; size?: number; square?: boolean }>();
const HUES = [162, 205, 258, 328, 22, 48, 96, 228];
const hue = computed(() => {
  let h = 0;
  for (const ch of props.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return HUES[h % HUES.length];
});
const letter = computed(() => [...props.name.trim()][0]?.toUpperCase() ?? "?");
</script>

<template>
  <span class="avatar" :class="{ square }" :style="{ '--h': hue, '--sz': (size ?? 36) + 'px' }" aria-hidden="true"><slot>{{ letter }}</slot></span>
</template>

<style scoped>
.avatar {
  width: var(--sz); height: var(--sz); flex: none; display: inline-grid; place-items: center;
  border-radius: 50%; font-weight: 600; font-size: calc(var(--sz) * .42); line-height: 1;
  background: hsl(var(--h) var(--av-s) var(--av-l)); color: hsl(var(--h) 38% var(--av-tl));
  user-select: none;
}
.avatar.square { border-radius: 30%; }
</style>
