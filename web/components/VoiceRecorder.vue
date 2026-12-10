<script setup lang="ts">
// The composer while a voice message is being recorded: a live level meter,
// the time, and two buttons: throw it away, or send it.
import { onBeforeUnmount, onMounted, ref } from "vue";
import { Recorder, micError, type Recording } from "../voice.js";
import { formatDuration, VOICE_MAX_MS } from "../../src/client/files.js";
import { ArrowUp, Trash2 } from "@lucide/vue";
import { $t } from "../i18n/index.js";

const emit = defineEmits<{ send: [rec: Recording]; cancel: [error?: string] }>();
const BARS = 48;
const levels = ref<number[]>(Array(BARS).fill(0));
const ms = ref(0);
const ready = ref(false);
const limit = ref(false);
let rec: Recorder | undefined;
let gone = false;

onMounted(async () => {
  try {
    const r = await Recorder.start(
      (v) => {
        levels.value = [...levels.value.slice(1), v];
        ms.value = r.ms;
      },
      () => (limit.value = true),
    );
    if (gone) return r.cancel(); // closed while the permission prompt was up
    rec = r;
    ready.value = true;
  } catch (e) {
    if (!gone) emit("cancel", micError(e));
  }
});
onBeforeUnmount(() => {
  gone = true;
  rec?.cancel();
});

async function send() {
  if (!rec) return;
  const r = rec;
  rec = undefined;
  const out = await r.finish();
  if (out.dur < 500 || !out.data.byteLength) return emit("cancel", $t("录音太短，没有发送"));
  emit("send", out);
}
function cancel() {
  rec?.cancel();
  rec = undefined;
  emit("cancel");
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") cancel();
  else if (e.key === "Enter") (e.preventDefault(), send());
}
onMounted(() => document.addEventListener("keydown", onKey));
onBeforeUnmount(() => document.removeEventListener("keydown", onKey));
</script>

<template>
  <div id="recorder" class="box rec">
    <button type="button" id="recCancel" class="icon-btn" :title="$t('取消，不发送（Esc）')" @click="cancel"><Trash2 /><span class="sr-only">{{ $t('取消录音') }}</span></button>
    <span class="dot" :class="{ live: ready && !limit }"></span>
    <span id="recTime" class="time">{{ formatDuration(ms) }}</span>
    <span class="meter grow" aria-hidden="true">
      <i v-for="(v, i) in levels" :key="i" :style="{ height: Math.max(8, v * 100) + '%' }"></i>
    </span>
    <span class="muted small hint">{{ !ready ? $t('等待麦克风…') : limit ? $t('已到 {n} 分钟上限', { n: VOICE_MAX_MS / 60000 }) : $t('录音中') }}</span>
    <button type="button" id="recSend" class="primary send" :title="$t('发送语音（Enter）')" :disabled="!ready" @click="send"><ArrowUp /><span class="sr-only">{{ $t('发送语音') }}</span></button>
  </div>
</template>

<style scoped>
.box.rec { display: flex; align-items: center; gap: .55rem; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: var(--faint); flex: none; }
.dot.live { background: var(--danger); animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .dot.live { animation: none; } }
.time { font-variant-numeric: tabular-nums; font-weight: 600; min-width: 2.6em; }
.meter { display: flex; align-items: center; gap: 2px; height: 28px; overflow: hidden; }
.meter i { flex: 1; min-width: 2px; border-radius: 2px; background: var(--accent); opacity: .75; }
.hint { white-space: nowrap; }
.rec .icon-btn { border-radius: 50%; }
.send { width: 36px; height: 36px; min-height: 0; padding: 0; border-radius: 50%; display: inline-grid; place-items: center; flex: none; }
.send svg { width: 19px; height: 19px; stroke-width: 2.25; }
@media (max-width: 520px) { .hint { display: none; } }
</style>
