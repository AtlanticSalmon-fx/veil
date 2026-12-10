<script setup lang="ts">
// One attachment in the timeline. Images (png/jpeg/gif/webp/avif up to
// AUTO_MB) are downloaded and decrypted as soon as they are shown; anything
// else waits for a click and is saved as an opaque download.
import { computed, onMounted, ref } from "vue";
import type { FileRef, VeilClient } from "../../src/client/veil.js";
import { formatSize, isInlineImage, safeMime } from "../../src/client/files.js";
import { FileText, Image as ImageIcon } from "@lucide/vue";
import { cachedFile } from "../fileCache.js";
import { $t } from "../i18n/index.js";


const props = defineProps<{ client: VeilClient; file: FileRef }>();
const AUTO_MB = 10;

// Decrypted files, kept for this page's lifetime so scrolling back is instant.
const url = ref("");
const busy = ref(false);
const error = ref("");
const image = computed(() => isInlineImage(props.file));

function load(): Promise<string> {
  return cachedFile(props.file.id, () =>
    props.client.fetchFile(props.file).then((bytes) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: safeMime(props.file) }))),
  );
}

async function show() {
  busy.value = true;
  error.value = "";
  try {
    url.value = await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function download() {
  await show();
  if (!url.value) return;
  const a = document.createElement("a");
  a.href = url.value;
  a.download = props.file.name;
  a.click();
}

onMounted(() => {
  if (image.value && props.file.size <= AUTO_MB * 1024 * 1024) show();
});
</script>


<template>
  <div class="file" :data-file="file.id">
    <a v-if="image && url" :href="url" :download="file.name" class="img-link" :title="$t('点击保存')">
      <img :src="url" :alt="file.name" class="img" />
    </a>
    <button v-else class="card" type="button" :disabled="busy" @click="image ? show() : download()">
      <span class="icon"><ImageIcon v-if="image" /><FileText v-else /></span>
      <span class="meta">
        <span class="fname">{{ file.name }}</span>
        <span class="small sub">
          {{ formatSize(file.size) }} ·
          {{ busy ? $t('解密中…') : image ? $t('点击查看') : $t('点击下载') }}
        </span>
      </span>
    </button>
    <div v-if="error" class="small err">{{ error }}</div>
  </div>
</template>

<style scoped>
.file { max-width: 320px; }
.img-link { display: block; }
.img { display: block; max-width: 100%; max-height: 320px; border-radius: 13px; }
.card { box-shadow: none; margin: 0; min-height: 0; border-radius: 0; white-space: normal; display: flex; gap: .6rem; align-items: center; text-align: left; background: transparent; border: 0; padding: 0; color: inherit; cursor: pointer; font: inherit; }
.icon { display: grid; place-items: center; width: 40px; height: 40px; border-radius: 10px; background: color-mix(in srgb, currentColor 12%, transparent); font-size: 19px; flex: none; }
.meta { display: flex; flex-direction: column; min-width: 0; }
.fname { font-weight: 600; word-break: break-all; }
.sub { opacity: .72; }
/* Not .muted: its grey is unreadable on the blue bubble of one's own files. */
.err { margin-top: .2rem; }
</style>
