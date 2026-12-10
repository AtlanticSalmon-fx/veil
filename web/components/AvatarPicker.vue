<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from "vue";
import { ImageUp, Minus, Plus, X } from "@lucide/vue";
import Avatar from "./Avatar.vue";
import { guard } from "../session.js";
import { MAX_ZOOM, cropRect, drawCrop, loadPicture, renderAvatar, type Crop, type Picture } from "../avatarImage.js";
import type { AvatarRef } from "../../src/shared/avatar.js";
import { $t } from "../i18n/index.js";

// 头像一栏：当前头像 + 换 / 去掉。选了图片后弹出裁剪框（拖动、缩放），
// 确定后在浏览器里裁成方形、缩小、重新编码，再交给 save 去加密上传。
const props = defineProps<{
  id: string;
  name: string;
  img?: AvatarRef | null;
  /** 群头像：圆角方形。 */
  square?: boolean;
  /** 能不能改（群头像只有群主和管理员能改）。 */
  editable?: boolean;
  /** 元素 id 的前缀（页面上同时可能有「我的头像」和「群头像」）。 */
  prefix: string;
  save: (picture: { bytes: Uint8Array; mime: string } | null) => Promise<unknown>;
}>();

const VIEW = 264;
const fileInput = ref<HTMLInputElement>();
const canvas = ref<HTMLCanvasElement>();
const pic = ref<Picture | null>(null);
const crop = ref<Crop>({ cx: 0, cy: 0, zoom: 1 });
const busy = ref(false);

const pick = () => fileInput.value?.click();
const chosen = guard(async (e: Event) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const p = await loadPicture(file);
  crop.value = { cx: p.width / 2, cy: p.height / 2, zoom: 1 };
  pic.value = p;
  await nextTick();
  draw();
});

function draw() {
  const c = canvas.value;
  if (!c || !pic.value) return;
  const px = Math.round(VIEW * Math.min(window.devicePixelRatio || 1, 2));
  if (c.width !== px) c.width = c.height = px;
  drawCrop(c, pic.value, crop.value);
}
watch(crop, draw, { deep: true });

/** Keep the centre where the picture actually is after clamping, so dragging back responds at once. */
function settle() {
  if (!pic.value) return;
  const r = cropRect(pic.value, crop.value);
  crop.value.cx = r.x + r.side / 2;
  crop.value.cy = r.y + r.side / 2;
}
function zoomTo(z: number) {
  crop.value.zoom = Math.min(Math.max(z, 1), MAX_ZOOM);
  settle();
}

// Drag to move; two fingers to zoom.
const pointers = new Map<number, { x: number; y: number }>();
let pinch = 0;
function down(e: PointerEvent) {
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  pinch = 0;
}
function move(e: PointerEvent) {
  const was = pointers.get(e.pointerId);
  if (!was || !pic.value) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size >= 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinch) zoomTo(crop.value.zoom * (d / pinch));
    pinch = d;
    return;
  }
  const perPx = cropRect(pic.value, crop.value).side / VIEW;
  crop.value.cx -= (e.clientX - was.x) * perPx;
  crop.value.cy -= (e.clientY - was.y) * perPx;
  settle();
}
function up(e: PointerEvent) {
  pointers.delete(e.pointerId);
  pinch = 0;
}
const wheel = (e: WheelEvent) => zoomTo(crop.value.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));

function close() {
  const p = pic.value;
  pic.value = null;
  pointers.clear();
  if (p && "close" in p) p.close();
}
onBeforeUnmount(close);

const confirm = guard(async () => {
  if (!pic.value || busy.value) return;
  busy.value = true;
  try {
    await props.save(await renderAvatar(pic.value, crop.value));
    close();
  } finally {
    busy.value = false;
  }
});
const remove = guard(async () => {
  busy.value = true;
  try {
    await props.save(null);
  } finally {
    busy.value = false;
  }
});
</script>

<template>
  <div class="picker row">
    <Avatar :id="id" :name="name" :img="img" :size="60" :square="square" />
    <div v-if="editable" class="grow btns row">
      <button :id="`${prefix}Pick`" type="button" class="small ico-btn" :disabled="busy" @click="pick"><ImageUp :size="15" />{{ img ? $t('换一张') : $t('上传头像') }}</button>
      <button v-if="img" :id="`${prefix}Remove`" type="button" class="link small" :disabled="busy" @click="remove">{{ $t('去掉') }}</button>
      <input :id="`${prefix}File`" ref="fileInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/heic,image/*" hidden @change="chosen" />
    </div>
    <slot />
  </div>

  <Teleport to="body">
    <div v-if="pic" class="overlay crop-overlay" @click.self="close">
      <section :id="`${prefix}Editor`" class="dialog crop">
        <header class="row">
          <h3 class="grow">{{ $t('调整头像') }}</h3>
          <button class="icon-btn" :title="$t('取消')" :disabled="busy" @click="close"><X /><span class="sr-only">{{ $t('取消') }}</span></button>
        </header>
        <div
          class="stage"
          :class="{ square }"
          :style="{ width: VIEW + 'px', height: VIEW + 'px' }"
          @pointerdown="down"
          @pointermove="move"
          @pointerup="up"
          @pointercancel="up"
          @wheel.prevent="wheel"
        >
          <canvas ref="canvas" :style="{ width: VIEW + 'px', height: VIEW + 'px' }"></canvas>
          <div class="mask"></div>
        </div>
        <div class="zoom row">
          <button type="button" class="icon-btn" :title="$t('缩小')" @click="zoomTo(crop.zoom / 1.25)"><Minus /></button>
          <input :id="`${prefix}Zoom`" class="grow" type="range" min="1" :max="MAX_ZOOM" step="0.01" :value="crop.zoom" :aria-label="$t('缩放')" @input="zoomTo(Number(($event.target as HTMLInputElement).value))" />
          <button type="button" class="icon-btn" :title="$t('放大')" @click="zoomTo(crop.zoom * 1.25)"><Plus /></button>
        </div>
        <p class="muted small">{{ $t('拖动图片选位置。图片在这台设备上裁剪、缩小后加密，服务器看不到内容；原图里的拍摄地点等信息不会带上。') }}</p>
        <div class="row actions">
          <span class="grow"></span>
          <button type="button" :disabled="busy" @click="close">{{ $t('取消') }}</button>
          <button :id="`${prefix}Save`" type="button" class="primary" :disabled="busy" @click="confirm">{{ busy ? $t('正在保存…') : $t('用这张') }}</button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.picker { gap: .9rem; align-items: center; }
.btns { gap: .4rem; flex-wrap: wrap; }
.ico-btn { display: inline-flex; align-items: center; gap: .35rem; }
.crop-overlay { z-index: 60; }
.dialog.crop { max-width: 340px; }
.stage {
  position: relative; margin: .8rem auto .6rem; overflow: hidden; border-radius: 18px;
  touch-action: none; cursor: grab; user-select: none; background: var(--line);
}
.stage:active { cursor: grabbing; }
.stage canvas { display: block; }
/* 圈外压暗：看得到会被裁掉的部分 */
.mask { position: absolute; inset: 0; border-radius: 50%; box-shadow: 0 0 0 200px rgba(10, 12, 24, .55); pointer-events: none; outline: 1.5px solid rgba(255, 255, 255, .85); outline-offset: -1.5px; }
.stage.square .mask { border-radius: 30%; }
.zoom { gap: .3rem; }
.zoom input { accent-color: var(--fill); min-width: 0; padding: 0; border: none; background: none; box-shadow: none; min-height: 0; }
</style>
