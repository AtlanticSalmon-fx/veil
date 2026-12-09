<script setup lang="ts">
// One picture in the shared-files grid. Decrypted when it scrolls into view
// (pictures already seen in the chat come straight from the page's cache).
import { onBeforeUnmount, onMounted, ref } from "vue";
import type { FileRef, VeilClient } from "../../src/client/veil.js";
import { safeMime } from "../../src/client/files.js";
import { ImageOff } from "@lucide/vue";
import { cachedFile } from "../fileCache.js";

const props = defineProps<{ client: VeilClient; file: FileRef }>();
const url = ref("");
const failed = ref("");
const el = ref<HTMLElement>();
let io: IntersectionObserver | undefined;

async function load() {
  try {
    url.value = await cachedFile(props.file.id, () =>
      props.client.fetchFile(props.file).then((bytes) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: safeMime(props.file) }))),
    );
  } catch (e) {
    failed.value = e instanceof Error ? e.message : String(e);
  }
}
onMounted(() => {
  io = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    io?.disconnect();
    load();
  }, { rootMargin: "200px" });
  if (el.value) io.observe(el.value);
});
onBeforeUnmount(() => io?.disconnect());
</script>

<template>
  <span ref="el" class="thumb" :class="{ failed }" :title="failed || file.name">
    <img v-if="url" :src="url" :alt="file.name" loading="lazy" />
    <ImageOff v-else-if="failed" :size="20" />
  </span>
</template>

<style scoped>
.thumb { display: grid; place-items: center; width: 100%; height: 100%; background: var(--side-hover); color: var(--faint); }
img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
