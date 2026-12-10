<script setup lang="ts">
// Stands in for the chat screen while its code is still on the way (the first
// sign-in on a slow network): the same frame, grey rows where the groups go.
import VeilLogo from "./VeilLogo.vue";
</script>

<template>
  <div id="chatSkeleton" class="skel-shell" aria-busy="true">
    <aside class="skel-side glass">
      <header class="skel-top">
        <VeilLogo :size="28" />
        <b class="skel-word">Veil</b>
      </header>
      <ul class="skel-rows">
        <li v-for="i in 5" :key="i">
          <span class="skel-avatar" />
          <span class="skel-lines"><span class="skel-bar" :style="{ width: `${46 + ((i * 17) % 30)}%` }" /><span class="skel-bar thin" :style="{ width: `${62 + ((i * 11) % 26)}%` }" /></span>
        </li>
      </ul>
    </aside>
    <section class="skel-main glass" />
  </div>
</template>

<style scoped>
.skel-shell { display: grid; grid-template-columns: 332px 1fr; height: var(--app-h, 100%); padding: var(--gap); gap: var(--gap); }
.skel-side { display: flex; flex-direction: column; min-height: 0; }
.skel-top { display: flex; align-items: center; gap: .55rem; padding: .85rem .75rem .6rem 1rem; padding-top: calc(.85rem + env(safe-area-inset-top)); }
.skel-word { font-size: 19px; font-weight: 650; letter-spacing: -.02em; }
.skel-rows { list-style: none; margin: 0; padding: .15rem .5rem; }
.skel-rows li { display: flex; gap: .7rem; align-items: center; padding: .65rem .6rem; }
.skel-avatar { width: 42px; height: 42px; border-radius: 12px; background: var(--line); flex: none; }
.skel-lines { display: flex; flex-direction: column; gap: .5rem; flex: 1; }
.skel-bar { display: block; height: 12px; border-radius: 6px; background: var(--line); }
.skel-bar.thin { height: 10px; }
.skel-rows { animation: skel-pulse 1.4s ease-in-out infinite alternate; }
@keyframes skel-pulse { from { opacity: 1; } to { opacity: .45; } }
@media (prefers-reduced-motion: reduce) { .skel-rows { animation: none; } }
@media (max-width: 720px), (max-height: 500px) and (pointer: coarse) {
  .skel-shell { grid-template-columns: 1fr; padding: 0 env(safe-area-inset-right) 0 env(safe-area-inset-left); gap: 0; }
  .skel-side { border-radius: 0; border: 0; }
  .skel-main { display: none; }
}
</style>
