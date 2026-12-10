<script setup lang="ts">
// A voice message in the timeline: a play button, a small waveform that
// fills as it plays, and the length. Nothing is downloaded until play is
// pressed; then the ciphertext is fetched and decrypted in this browser.
import { computed, onBeforeUnmount, ref } from "vue";
import type { FileRef, VeilClient } from "../../src/client/veil.js";
import { formatDuration, safeMime, waveBars } from "../../src/client/files.js";
import { Pause, Play } from "@lucide/vue";
import { cachedFile } from "../fileCache.js";
import { claimPlayback, releasePlayback } from "../voice.js";
import { $t } from "../i18n/index.js";

const props = defineProps<{ client: VeilClient; file: FileRef }>();
// Longer messages get a longer waveform: 16 bars for a second, 40 from about 25 s.
const bars = computed(() => waveBars(props.file.voice!, Math.max(16, Math.min(40, Math.round(15 + props.file.voice!.dur / 1000)))));
const dur = computed(() => props.file.voice!.dur);

const busy = ref(false);
const playing = ref(false);
const error = ref("");
/** 0..1 */
const progress = ref(0);
let audio: HTMLAudioElement | undefined;
let raf = 0;

function tick() {
  if (!audio) return;
  // A recording's own duration is often unknown (Infinity) until it has played through.
  const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : dur.value / 1000;
  progress.value = total ? Math.min(1, audio.currentTime / total) : 0;
  if (playing.value) raf = requestAnimationFrame(tick);
}
function stop() {
  audio?.pause();
}

async function toggle() {
  if (busy.value) return;
  if (playing.value) return stop();
  error.value = "";
  try {
    if (!audio) {
      busy.value = true;
      const url = await cachedFile(props.file.id, () =>
        props.client.fetchFile(props.file).then((bytes) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: safeMime(props.file) }))),
      );
      const el = new Audio(url);
      el.onplay = () => {
        playing.value = true;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(tick);
      };
      el.onpause = () => {
        playing.value = false;
        releasePlayback(stop);
      };
      el.onended = () => {
        progress.value = 0;
        el.currentTime = 0;
      };
      audio = el;
    }
    claimPlayback(stop); // one voice message at a time
    await audio.play();
  } catch (e) {
    audio = undefined;
    const msg = e instanceof Error ? e.message : String(e);
    error.value = e instanceof DOMException && (e.name === "NotSupportedError" || e.name === "NotAllowedError") ? $t("这台设备播放不了这条语音（录音格式不支持）") : msg;
  } finally {
    busy.value = false;
  }
}

/** Tap the waveform to jump. */
function seek(e: MouseEvent) {
  if (!audio) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : dur.value / 1000;
  audio.currentTime = f * total;
  progress.value = f;
}

onBeforeUnmount(() => {
  cancelAnimationFrame(raf);
  audio?.pause();
  releasePlayback(stop);
});
</script>

<template>
  <div class="voice" :class="{ playing }" :data-file="file.id">
    <div class="line">
      <button type="button" class="play" :disabled="busy" :title="playing ? $t('暂停') : $t('播放语音')" @click.stop="toggle">
        <Pause v-if="playing" /><Play v-else /><span class="sr-only">{{ playing ? $t('暂停') : $t('播放语音') }}</span>
      </button>
      <span class="wave" aria-hidden="true" @click.stop="seek">
        <i v-for="(h, i) in bars" :key="i" :class="{ done: progress > 0 && i / bars.length < progress }" :style="{ height: Math.max(12, h * 100) + '%' }"></i>
      </span>
      <span class="dur">{{ busy ? $t('解密中…') : formatDuration(playing || progress ? progress * dur : dur) }}</span>
    </div>
    <div v-if="error" class="small err">{{ error }}</div>
  </div>
</template>

<style scoped>
.voice { max-width: 320px; }
.line { display: flex; align-items: center; gap: .55rem; }
.play {
  flex: none; width: 34px; height: 34px; min-height: 0; padding: 0; margin: 0; border: 0; border-radius: 50%;
  display: grid; place-items: center; cursor: pointer; box-shadow: none; color: inherit;
  background: color-mix(in srgb, currentColor 14%, transparent);
}
.play:hover:not(:disabled) { background: color-mix(in srgb, currentColor 22%, transparent); }
.play svg { width: 16px; height: 16px; fill: currentColor; }
.wave { display: flex; align-items: center; gap: 2px; height: 26px; cursor: pointer; flex: none; }
.wave i { width: 2.5px; flex: none; border-radius: 2px; background: currentColor; opacity: .32; }
.wave i.done { opacity: .95; }
.dur { font-size: 12.5px; font-variant-numeric: tabular-nums; opacity: .8; white-space: nowrap; }
.err { margin-top: .2rem; }
/* 触屏：播放键 40px，再往外多 2px 的点击范围 */
@media (pointer: coarse) {
  .play { width: 40px; height: 40px; position: relative; }
  .play::before { content: ""; position: absolute; inset: -2px; }
  .play svg { width: 18px; height: 18px; }
}
</style>
