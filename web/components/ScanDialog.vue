<script setup lang="ts">
// Scan a Veil QR code with this device's camera: a group invite (join the
// group), someone's personal invite, or a safety number. Frames stay in the
// page (qrscan.ts).
import { onBeforeUnmount, onMounted, ref } from "vue";
import { openScanned, showError, ui } from "../session.js";
import { ScanLine, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";

const video = ref<HTMLVideoElement>();
const note = ref("");
let stop: (() => void) | undefined;
const close = () => (ui.scanning = false);

function onCode(text: string) {
  if (!openScanned(text)) {
    note.value = $t("这不是 Veil 的二维码");
    return;
  }
  close();
}
onMounted(async () => {
  try {
    stop = await (await import("../qrscan.js")).startScan(video.value!, onCode);
  } catch (e) {
    close();
    showError(e instanceof Error ? e.message.replace(/可以改为逐个对比数字。|，或者改为逐个对比数字/, "") : e);
  }
});
onBeforeUnmount(() => stop?.());
</script>

<template>
  <div class="overlay" @click.self="close">
    <section id="scanDialog" class="dialog">
      <header class="row">
        <h3 class="grow row"><ScanLine :size="18" />{{ $t('扫一扫') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="close"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <div class="cam">
        <video ref="video"></video>
        <ScanLine class="aim" :size="150" :stroke-width="1" />
      </div>
      <p class="muted small">{{ note || $t('对准群邀请二维码就能进群；也可以扫别人的个人邀请码或安全码。画面只在这台设备上识别，不会上传。') }}</p>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 380px; }
.cam { position: relative; aspect-ratio: 1; border-radius: 16px; overflow: hidden; background: #000; margin: .4rem 0 .7rem; }
.cam video { width: 100%; height: 100%; object-fit: cover; display: block; }
.aim { position: absolute; inset: 0; margin: auto; color: rgba(255, 255, 255, .8); }
p { margin: 0; }
</style>
