<script setup lang="ts">
// A webhook's notification inside its bubble (docs/webhooks.md). Whoever
// writes notifications is outside the group, so nothing here is fetched: no
// images, no link preview, and the text is shown as it is (no formatting, no
// @). The link opens only on a click, without a referrer.
import { computed, ref } from "vue";
import { CircleCheck, CircleX, ExternalLink, Info } from "@lucide/vue";
import { hookBody, type ChatMessage, type VeilClient } from "../../src/client/veil.js";
import { ui } from "../session.js";
import { time } from "../room/format.js";
import { $t } from "../i18n/index.js";

const props = defineProps<{ client: VeilClient; m: ChatMessage }>();
const h = computed(() => props.m.hook!);
const body = computed(() => hookBody(props.m));
/** More than this is folded until asked for: build logs can be long. */
const LONG = 600;
const long = computed(() => body.value.length > LONG || body.value.split("\n").length > 12);
const open = ref(false);
/** The link without its scheme, cut in the middle of a long path. */
const linkText = computed(() => {
  const s = (h.value.url ?? "").replace(/^https?:\/\//i, "").replace(/\/$/, "");
  return s.length > 64 ? `${s.slice(0, 40)}…${s.slice(-20)}` : s;
});
/** The sender's own clock, when it disagrees with the arrival time by ten minutes or more. */
const sentAt = computed(() => (h.value.sent && Math.abs(h.value.sent - props.m.ts) >= 10 * 60_000 ? time(h.value.sent) : ""));
const gone = computed(() => (void ui.tick, props.client.hooks.get(h.value.id)?.gone !== undefined));
</script>

<template>
  <div class="hook-card" :class="h.level ?? 'info'">
    <div v-if="h.title" class="title">
      <CircleCheck v-if="h.level === 'ok'" class="lvl" :size="16" :aria-label="$t('成功')" />
      <CircleX v-else-if="h.level === 'fail'" class="lvl" :size="16" :aria-label="$t('失败')" />
      <Info v-else class="lvl" :size="16" aria-hidden="true" />
      <b>{{ h.title }}</b>
    </div>
    <div v-if="body" class="body" :class="{ fold: long && !open }">{{ body }}</div>
    <button v-if="long" type="button" class="link small more" @click.stop="open = !open">{{ open ? $t('收起') : $t('展开全部') }}</button>
    <a v-if="h.url" class="url" :href="h.url" target="_blank" rel="noopener noreferrer nofollow" :title="h.url" @click.stop><ExternalLink :size="13" /><span>{{ linkText }}</span></a>
    <div v-if="sentAt" class="meta">{{ $t('发送方标的时间：{time}', { time: sentAt }) }}</div>
    <div v-if="gone" class="meta">{{ $t('这个 Webhook 已删除') }}</div>
  </div>
</template>

<style scoped>
.hook-card { min-width: min(220px, 60vw); }
.title { display: flex; gap: .4rem; align-items: flex-start; line-height: 1.4; }
.title b { font-weight: 600; overflow-wrap: anywhere; }
.lvl { flex: none; margin-top: 3px; color: var(--muted); }
.ok .lvl { color: var(--ok); }
.fail .lvl { color: var(--danger); }
.body { margin-top: .3rem; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13.5px; line-height: 1.5; color: var(--text); }
.body.fold { max-height: calc(1.5em * 12); overflow: hidden; }
.more { display: block; margin-top: .2rem; padding: 0; }
.url { display: inline-flex; align-items: center; gap: .3rem; margin-top: .45rem; max-width: 100%; font-size: 12.5px; color: var(--accent); text-decoration: none; }
.url span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.url:hover span { text-decoration: underline; }
.url svg { flex: none; }
.meta { margin-top: .35rem; font-size: 12px; color: var(--muted); }
</style>
