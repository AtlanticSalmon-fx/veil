<script setup lang="ts">
// Export chat history (session/export.ts): this chat or all of them, with
// or without attachments, as a ZIP saved by the browser. Decrypted on this
// device; the server takes no part beyond handing out attachments as
// ciphertext, as it does when they are opened in the chat.
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { FileDown, X } from "@lucide/vue";
import { exportChats, exportSize, guard, room, roomTitle, toast, ui, type ExportProgress, type ExportSize } from "../session.js";
import { formatSize } from "../../src/client/files.js";
import { $t } from "../i18n/index.js";

/** The chat it was opened from (none: from the profile, all chats). */
const props = defineProps<{ roomId?: string }>();
const emit = defineEmits<{ close: [] }>();

const scope = ref<"room" | "all">(props.roomId ? "room" : "all");
const withFiles = ref(false);
const ids = computed(() => (scope.value === "room" && props.roomId ? [props.roomId] : [...ui.roomIds]));
const title = computed(() => (void ui.tick, props.roomId ? roomTitle(room(props.roomId)!) : ""));

const size = ref<ExportSize | null>(null);
let counting = 0;
watch(
  ids,
  async (list) => {
    const n = ++counting;
    size.value = null;
    try {
      const s = await exportSize(list);
      if (n === counting) size.value = s;
    } catch (e) {
      console.warn("export size", e);
    }
  },
  { immediate: true },
);

const busy = ref(false);
const progress = ref<ExportProgress | null>(null);
let abort: AbortController | null = null;

const start = guard(async () => {
  if (busy.value) return;
  busy.value = true;
  abort = new AbortController();
  try {
    const r = await exportChats(ids.value, { files: withFiles.value, signal: abort.signal, onProgress: (p) => (progress.value = p) });
    toast(r.failed ? $t("已导出 {name}（{size}）。{n} 个附件没能下载，记录里注明了。", { name: r.name, size: formatSize(r.size), n: r.failed }) : $t("已导出 {name}（{size}）", { name: r.name, size: formatSize(r.size) }));
    emit("close");
  } catch (e) {
    if ((e as Error)?.name !== "AbortError") throw e;
  } finally {
    busy.value = false;
    progress.value = null;
    abort = null;
  }
});

function cancel() {
  if (abort) abort.abort();
  else emit("close");
}
onBeforeUnmount(() => abort?.abort());
</script>

<template>
  <div class="overlay" @click.self="!busy && emit('close')">
    <section id="exportDialog" class="dialog" role="dialog" aria-labelledby="exportTitle">
      <header class="row">
        <h3 id="exportTitle" class="grow row"><FileDown :size="18" />{{ $t('导出聊天记录') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" :disabled="busy" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>

      <div class="field" role="radiogroup" aria-labelledby="exportScopeLbl">
        <div id="exportScopeLbl" class="muted small">{{ $t('导出哪些聊天') }}</div>
        <label v-if="roomId" class="row opt">
          <input id="exportScopeRoom" v-model="scope" type="radio" value="room" :disabled="busy" />
          <span class="grow">{{ $t('这个聊天：{name}', { name: title }) }}</span>
        </label>
        <label class="row opt">
          <input id="exportScopeAll" v-model="scope" type="radio" value="all" :disabled="busy" />
          <span class="grow">{{ $t('全部聊天（{n} 个）', { n: ui.roomIds.length }) }}</span>
        </label>
      </div>

      <div class="field">
        <label class="row opt">
          <input id="exportFiles" v-model="withFiles" type="checkbox" :disabled="busy || (!!size && !size.files)" />
          <span class="grow">
            {{ $t('包含图片、语音和文件') }}
            <span id="exportFilesSize" class="muted small">{{ !size ? $t('统计中…') : size.files ? $t('{n} 个，{size}', { n: size.files, size: formatSize(size.bytes) }) : $t('没有附件') }}</span>
          </span>
        </label>
        <p class="muted small">{{ $t('不选时，记录里只写附件的名字和大小。附件要从服务器下载密文再在本机解密，多的话会花一些时间。') }}</p>
      </div>

      <div id="exportAbout" class="muted small about">
        <p>{{ $t('导出的是一个 ZIP 压缩包：messages.html 用浏览器打开就能看，messages.json 方便导入别的工具。') }}</p>
        <p>{{ $t('聊天记录在这台设备上解密后打包，不经过服务器。只包含这台设备上有的消息。') }}</p>
        <p v-if="size?.leftOut" id="exportLeftOut">{{ $t('定时消失的消息不导出（{n} 条）。', { n: size.leftOut }) }}</p>
        <p class="warn-text">{{ $t('导出的文件没有加密，谁拿到都能看。请像保管聊天本身一样保管它。') }}</p>
      </div>

      <div v-if="busy" id="exportProgress" class="progress" role="status">
        <template v-if="progress && progress.files">
          <div class="bar"><i :style="{ width: (progress.done / progress.files) * 100 + '%' }"></i></div>
          <span class="muted small">{{ $t('正在下载附件 {done}/{n}', { done: progress.done, n: progress.files }) }}</span>
        </template>
        <span v-else class="muted small">{{ $t('正在打包…') }}</span>
      </div>

      <div class="row actions">
        <span class="grow"></span>
        <button id="exportCancel" type="button" @click="cancel">{{ $t('取消') }}</button>
        <button id="exportStart" type="button" class="primary" :disabled="busy || !size || !ids.length" @click="start">{{ $t('导出') }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
.opt { display: flex; gap: .5rem; padding: .3rem 0; cursor: pointer; align-items: flex-start; }
.opt input { margin-top: .25rem; flex: none; }
.opt .grow { overflow-wrap: anywhere; }
.opt .small { display: block; }
.about p { margin: .35rem 0; }
.warn-text { color: var(--text); }
.progress { display: flex; flex-direction: column; gap: .35rem; margin-top: .4rem; }
.bar { height: 6px; border-radius: 999px; background: var(--line); overflow: hidden; }
.bar i { display: block; height: 100%; background: var(--fill); transition: width .2s; }
.actions { gap: .5rem; margin-top: .6rem; }
</style>
