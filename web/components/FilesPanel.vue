<script setup lang="ts">
// Everything shared in this room in one place: pictures, files, links.
// The list is built from messages this device has already decrypted
// (src/client/gallery.ts); pictures and files are fetched and decrypted
// here only when looked at or saved.
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { backCloses } from "../nav.js";
import { jumpTo, nameOf, room as roomEntry, ui } from "../session.js";
import { collectShared, type SharedFile } from "../../src/client/gallery.js";
import * as searchIndex from "../../src/client/searchIndex.js";
import { formatSize, safeMime } from "../../src/client/files.js";
import { ChevronLeft, ChevronRight, Download, EyeOff, FileText, FolderOpen, Link2, MessageSquareText, X } from "@lucide/vue";
import { cachedFile } from "../fileCache.js";
import SharedThumb from "./SharedThumb.vue";
import { $t, locale } from "../i18n/index.js";

const props = defineProps<{ room: string }>();
const emit = defineEmits<{ close: [] }>();

const c = computed(() => (void ui.tick, roomEntry(props.room)?.client));
/** Bumped when the room's search index (the older part of the history) has been read. */
const indexed = ref(0);
const shared = computed(() => (void ui.tick, void indexed.value, collectShared(c.value?.messages ?? [], c.value ? searchIndex.entries(c.value) : [])));
type Tab = "images" | "files" | "links";
const tab = ref<Tab>("images");
const TABS: { id: Tab; label: () => string }[] = [
  { id: "images", label: () => $t("图片") },
  { id: "files", label: () => $t("文件") },
  { id: "links", label: () => $t("链接") },
];
// Open on the first tab that has something, once the whole history is there.
onMounted(async () => {
  const cl = c.value;
  if (cl?.hasOlder && !searchIndex.isLoaded(cl)) {
    await searchIndex.load(cl).catch((e) => console.warn("search index", e));
    indexed.value++;
  }
  tab.value = TABS.find((t) => shared.value[t.id].length)?.id ?? "images";
});

const who = (u: string) => (u === ui.me?.name ? $t("你") : c.value ? nameOf(c.value, u) : u);
function when(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  if (now.toDateString() === d.toDateString()) return d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
  if (now.getFullYear() === d.getFullYear()) return d.toLocaleDateString(locale(), { month: "numeric", day: "numeric" });
  return d.toLocaleDateString(locale());
}
// A long history can share hundreds of files and thousands of links:
// drawing them all at once took most of the time the panel needed to open
// (scripts/search-bench.ts). A step at a time, more as the list scrolls.
const STEP = 60;
const limit = ref(STEP);
watch(tab, () => (limit.value = STEP));
const shownFiles = computed(() => shared.value.files.slice(0, limit.value));
const shownLinks = computed(() => shared.value.links.slice(0, limit.value));
const more = computed(() => shared.value[tab.value].length > limit.value);
const sentinel = ref<HTMLElement>();
let moreIo: IntersectionObserver | undefined;
watch(sentinel, (el) => {
  moreIo?.disconnect();
  if (!el) return;
  moreIo = new IntersectionObserver((es) => {
    if (es.some((e) => e.isIntersecting)) limit.value += STEP;
  }, { root: el.closest(".body"), rootMargin: "300px" });
  moreIo.observe(el);
});
onBeforeUnmount(() => moreIo?.disconnect());

/** Pictures by month, newest first (as many as are drawn). */
const months = computed(() => {
  const out: { label: string; items: SharedFile[] }[] = [];
  const now = new Date();
  for (const f of shared.value.images.slice(0, limit.value)) {
    const d = new Date(f.ts);
    const label = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() ? $t("本月") : d.toLocaleDateString(locale(), { year: "numeric", month: "long" });
    if (out[out.length - 1]?.label === label) out[out.length - 1].items.push(f);
    else out.push({ label, items: [f] });
  }
  return out;
});

const load = (f: SharedFile) =>
  cachedFile(f.file.id, () => c.value!.fetchFile(f.file).then((bytes) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: safeMime(f.file) }))));

const busy = ref("");
const error = ref("");
async function save(f: SharedFile) {
  if (busy.value) return;
  busy.value = f.id;
  error.value = "";
  try {
    const a = document.createElement("a");
    a.href = await load(f);
    a.download = f.file.name;
    a.click();
  } catch (e) {
    error.value = $t("{who}：{text}", { who: f.file.name, text: e instanceof Error ? e.message : String(e) });
  } finally {
    busy.value = "";
  }
}

function goto(id: string) {
  jumpTo(props.room, id);
  emit("close");
}

// ---- picture viewer ----
/** Index into shared.images of the picture being looked at; -1: none. */
const viewing = ref(-1);
backCloses(() => viewing.value >= 0, () => (viewing.value = -1));
const viewUrl = ref("");
const current = computed(() => shared.value.images[viewing.value]);
async function view(i: number) {
  const f = shared.value.images[i];
  if (!f) return;
  viewing.value = i;
  viewUrl.value = "";
  error.value = "";
  try {
    const url = await load(f);
    if (shared.value.images[viewing.value]?.id === f.id) viewUrl.value = url;
  } catch (e) {
    error.value = $t("{who}：{text}", { who: f.file.name, text: e instanceof Error ? e.message : String(e) });
    viewing.value = -1;
  }
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.stopPropagation();
    if (viewing.value >= 0) viewing.value = -1;
    else emit("close");
  } else if (viewing.value >= 0 && e.key === "ArrowLeft") view(viewing.value - 1);
  else if (viewing.value >= 0 && e.key === "ArrowRight") view(viewing.value + 1);
}
onMounted(() => document.addEventListener("keydown", onKey));
onBeforeUnmount(() => document.removeEventListener("keydown", onKey));
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <section id="filesPanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><FolderOpen :size="18" />{{ $t('图片、文件和链接') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <div class="tabs" role="tablist">
        <button v-for="t in TABS" :key="t.id" type="button" role="tab" :data-tab="t.id" :aria-selected="tab === t.id" :class="{ on: tab === t.id }" @click="tab = t.id">
          {{ t.label() }}<span class="n">{{ shared[t.id].length }}</span>
        </button>
      </div>
      <p class="muted small row note"><EyeOff :size="14" />{{ $t('这里列的是这台设备上已解密的聊天记录里的内容，不向服务器查询；打开或保存时才在本机解密。已消失的消息、加入之前的消息不在这里。') }}</p>
      <p v-if="error" id="filesError" class="small err">{{ error }}</p>

      <div class="body">
        <template v-if="tab === 'images'">
          <template v-for="g in months" :key="g.label">
            <div class="month muted small">{{ g.label }}</div>
            <div class="grid">
              <button v-for="f in g.items" :key="f.id" type="button" class="cell" :data-id="f.id" :title="`${f.file.name} · ${who(f.sender)} · ${when(f.ts)}`" @click="view(shared.images.indexOf(f))">
                <SharedThumb :client="c!" :file="f.file" />
              </button>
            </div>
          </template>
          <p v-if="!shared.images.length" class="muted small empty">{{ $t('还没有图片。') }}</p>
        </template>

        <ul v-else-if="tab === 'files'" id="sharedFiles" class="list">
          <li v-for="f in shownFiles" :key="f.id" :data-id="f.id">
            <span class="ficon"><FileText /></span>
            <button type="button" class="info" :disabled="busy === f.id" :title="$t('保存到这台设备')" @click="save(f)">
              <span class="fname">{{ f.file.name }}</span>
              <span class="muted small">{{ formatSize(f.file.size) }} · {{ who(f.sender) }} · {{ when(f.ts) }}{{ busy === f.id ? $t(' · 解密中…') : "" }}</span>
            </button>
            <button type="button" class="icon-btn" :title="$t('保存到这台设备')" :disabled="busy === f.id" @click="save(f)"><Download /><span class="sr-only">{{ $t('保存') }}</span></button>
            <button type="button" class="icon-btn goto" :title="$t('跳到这条消息')" @click="goto(f.id)"><MessageSquareText /><span class="sr-only">{{ $t('跳到消息') }}</span></button>
          </li>
          <p v-if="!shared.files.length" class="muted small empty">{{ $t('还没有文件。') }}</p>
        </ul>

        <ul v-else id="sharedLinks" class="list">
          <li v-for="(l, i) in shownLinks" :key="l.id + i" :data-id="l.id">
            <span class="ficon"><Link2 /></span>
            <a class="info" :href="l.url" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" :title="l.url">
              <span class="fname">{{ l.host }}</span>
              <span class="url small">{{ l.url }}</span>
              <span class="muted small">{{ who(l.sender) }} · {{ when(l.ts) }}</span>
            </a>
            <button type="button" class="icon-btn goto" :title="$t('跳到这条消息')" @click="goto(l.id)"><MessageSquareText /><span class="sr-only">{{ $t('跳到消息') }}</span></button>
          </li>
          <p v-if="!shared.links.length" class="muted small empty">{{ $t('还没有链接。') }}</p>
        </ul>
        <div v-if="more" ref="sentinel" class="more-sentinel" aria-hidden="true"></div>
      </div>
    </section>

    <div v-if="viewing >= 0 && current" id="imageViewer" class="viewer" @click.self="viewing = -1">
      <div class="vbar row">
        <div class="grow vmeta">
          <b>{{ current.file.name }}</b>
          <span class="small">{{ who(current.sender) }} · {{ when(current.ts) }} · {{ formatSize(current.file.size) }}</span>
        </div>
        <button type="button" class="icon-btn" :title="$t('保存到这台设备')" @click="save(current)"><Download /><span class="sr-only">{{ $t('保存') }}</span></button>
        <button type="button" class="icon-btn goto" :title="$t('跳到这条消息')" @click="goto(current.id)"><MessageSquareText /><span class="sr-only">{{ $t('跳到消息') }}</span></button>
        <button type="button" class="icon-btn" :title="$t('关闭')" @click="viewing = -1"><X /><span class="sr-only">{{ $t('关闭图片') }}</span></button>
      </div>
      <button v-if="viewing > 0" type="button" class="nav prev" :title="$t('较新的一张')" @click="view(viewing - 1)"><ChevronLeft /></button>
      <img v-if="viewUrl" :src="viewUrl" :alt="current.file.name" @click.stop />
      <span v-else class="loading">{{ $t('解密中…') }}</span>
      <button v-if="viewing < shared.images.length - 1" type="button" class="nav next" :title="$t('较早的一张')" @click="view(viewing + 1)"><ChevronRight /></button>
    </div>
  </div>
</template>

<style scoped>
.overlay { align-items: flex-start; padding-top: 8vh; }
.dialog { max-width: 600px; max-height: 84vh; overflow: hidden; }
.tabs { display: flex; gap: 2px; padding: 3px; border-radius: 12px; background: var(--side-hover); }
.tabs button { flex: 1; min-height: 0; margin: 0; padding: .35rem .5rem; border: 0; border-radius: 9px; background: none; box-shadow: none; color: var(--muted); font-weight: 500; cursor: pointer; }
.tabs button.on { background: var(--raised); color: var(--text); box-shadow: var(--shadow-1); }
.more-sentinel { height: 1px; }
.tabs .n { margin-left: .35rem; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.note { gap: .35rem; align-items: flex-start; margin: 0; }
.note svg { margin-top: .2rem; flex: none; }
.body { overflow-y: auto; flex: 1; min-height: 120px; }
.month { margin: .5rem 0 .35rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 4px; }
.cell { aspect-ratio: 1; min-height: 0; margin: 0; padding: 0; border: 0; border-radius: 10px; overflow: hidden; cursor: pointer; background: none; box-shadow: none; }
.cell:hover { filter: brightness(.94); }
.cell:focus-visible { box-shadow: var(--ring); }
.list { list-style: none; margin: 0; padding: 0; }
.list li { display: flex; align-items: center; gap: .6rem; padding: .45rem .35rem .45rem .5rem; border-radius: 12px; }
.list li:hover { background: var(--side-hover); }
.ficon { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 10px; background: var(--accent-soft); color: var(--accent); flex: none; }
.ficon svg { width: 18px; height: 18px; }
.info { flex: 1; min-width: 0; display: flex; flex-direction: column; text-align: left; min-height: 0; margin: 0; padding: 0; border: 0; background: none; box-shadow: none; color: inherit; font: inherit; cursor: pointer; text-decoration: none; white-space: normal; }
.fname { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.url { color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list .icon-btn { flex: none; }
.empty { text-align: center; padding: 2rem 0; margin: 0; }

.viewer { position: fixed; inset: 0; z-index: 60; background: rgba(12, 14, 24, .88); display: grid; place-items: center; padding: 64px 56px 24px; }
.viewer img { max-width: 100%; max-height: calc(100vh - 100px); border-radius: 10px; object-fit: contain; }
.vbar { position: absolute; top: 0; left: 0; right: 0; padding: .6rem .8rem; padding-top: calc(.6rem + env(safe-area-inset-top)); color: #fff; gap: .25rem; }
.vmeta { display: flex; flex-direction: column; min-width: 0; }
.vmeta b, .vmeta span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vmeta span { opacity: .7; }
.viewer .icon-btn, .nav { color: #fff; }
.viewer .icon-btn:hover, .nav:hover { background: rgba(255, 255, 255, .14); }
.nav { position: absolute; top: 50%; transform: translateY(-50%); width: 40px; height: 40px; min-height: 0; margin: 0; padding: 0; border: 0; border-radius: 50%; display: grid; place-items: center; background: rgba(255, 255, 255, .08); box-shadow: none; cursor: pointer; }
.prev { left: 10px; }
.next { right: 10px; }
.loading { color: #fff; opacity: .7; }
@media (max-width: 720px), (max-height: 500px) and (pointer: coarse) {
  .overlay { padding-top: 0; }
  .viewer { padding: 60px 8px 16px; }
  .grid { grid-template-columns: repeat(3, 1fr); }
}
</style>
