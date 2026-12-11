<script setup lang="ts">
// Interface language: follows the browser until the person picks one here.
import { Languages } from "@lucide/vue";
import { $t, langChoice, setLang, type Lang } from "../i18n/index.js";
import { inApp } from "../app.js";

// Each language is named in itself, whatever the interface is in.
const NAMES: [Lang, string][] = [
  ["zh", "中文"], // i18n-ignore
  ["en", "English"],
];
const change = (e: Event) => setLang((e.target as HTMLSelectElement).value as Lang | "");
</script>

<template>
  <label class="lang row">
    <Languages :size="15" /><span class="sr-only">{{ $t('语言') }}</span>
    <select id="langSelect" :value="langChoice" :title="$t('界面语言')" @change="change">
      <!-- In the app the page's language is the phone's. -->
      <option value="">{{ inApp ? $t('跟随系统') : $t('跟随浏览器') }}</option>
      <option v-for="[code, name] in NAMES" :key="code" :value="code">{{ name }}</option>
    </select>
  </label>
</template>

<style scoped>
.lang { display: inline-flex; gap: .35rem; color: var(--muted); }
select { font-size: 13px; padding: .2rem 1.6rem .2rem .5rem; min-height: 0; }
</style>
