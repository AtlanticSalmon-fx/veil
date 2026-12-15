<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { jumpTo, room as roomEntry, roomTitle, search, ui } from "../session.js";
import { highlightParts, terms } from "../../src/client/search.js";
import * as searchIndex from "../../src/client/searchIndex.js";
import { Bot, EyeOff, Paperclip, Search, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";

const props = defineProps<{ room?: string }>();
const emit = defineEmits<{ close: [] }>();

const q = ref("");
/** "room": only the room this panel was opened from. */
const scope = ref<"room" | "all">(props.room ? "room" : "all");
const input = ref<HTMLInputElement>();
onMounted(() => input.value?.focus());
// Search covers the whole history on this device: the part not in memory
// through each room's search index (read once; built first if not there yet).
const reading = ref(false);
/** Bumped when an index has been read, so the results include it. */
const indexed = ref(0);
watch(
  scope,
  async (s) => {
    const list = (s === "room" && props.room ? [props.room] : [...ui.roomIds]).map((id) => roomEntry(id)?.client).filter((x) => x?.hasOlder && !searchIndex.isLoaded(x));
    if (!list.length) return;
    reading.value = true;
    await Promise.all(list.map((x) => searchIndex.load(x!).catch((e) => console.warn("search index", e))));
    reading.value = false;
    indexed.value++;
  },
  { immediate: true },
);

const roomName = computed(() => {
  const r = props.room ? roomEntry(props.room) : undefined;
  return r ? roomTitle(r) : "";
});
const words = computed(() => terms(q.value));
const result = computed(() => {
  void ui.tick; // new messages, disappearing ones
  void indexed.value;
  return search(q.value, scope.value === "room" ? props.room : undefined);
});

function when(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  if (now.toDateString() === d.toDateString()) return d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
  if (now.getFullYear() === d.getFullYear()) return d.toLocaleDateString(locale(), { month: "numeric", day: "numeric" });
  return d.toLocaleDateString(locale());
}

function open(roomId: string, id: string) {
  jumpTo(roomId, id);
  emit("close");
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')" @keydown.esc="emit('close')">
    <section id="searchPanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><Search :size="18" />{{ $t('搜索聊天记录') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <input id="searchInput" ref="input" v-model="q" type="search" :placeholder="$t('关键词，空格分开表示同时包含；也可以搜发送者')" autocomplete="off" />
      <div v-if="props.room" class="row scope small">
        <label class="row"><input v-model="scope" type="radio" value="room" name="scope" />{{ $t('只搜「{roomName}」', { roomName }) }}</label>
        <label class="row"><input v-model="scope" type="radio" value="all" name="scope" />{{ $t('所有群') }}</label>
      </div>
      <p class="muted small row note"><EyeOff :size="14" />{{ $t('只在这台设备上搜索已解密的记录，关键词不会发给服务器。已消失的消息搜不到。') }}</p>

      <ul id="searchResults" class="results">
        <li v-for="h in result.hits" :key="h.room + h.id" :data-room="h.room" :data-id="h.id" tabindex="0" @click="open(h.room, h.id)" @keydown.enter.prevent="open(h.room, h.id)">
          <div class="row meta small">
            <b v-if="scope === 'all' || !props.room" class="grow title">{{ h.title }}</b>
            <span class="muted" :class="{ grow: scope === 'room' && !!props.room }">{{ h.senderName }}</span>
            <span class="muted">{{ when(h.ts) }}</span>
          </div>
          <div class="snippet">
            <Paperclip v-if="h.kind === 'file'" :size="13" class="kind" />
            <Bot v-else-if="h.kind === 'ai'" :size="13" class="kind" />
            <template v-for="(p, i) in highlightParts(h.snippet, words)" :key="i"><mark v-if="p.hit">{{ p.text }}</mark><template v-else>{{ p.text }}</template></template>
          </div>
        </li>
      </ul>
      <p v-if="reading" id="searchReading" class="muted small">{{ $t('正在读取这台设备上更早的记录…') }}</p>
      <p v-else-if="words.length && !result.hits.length" id="searchEmpty" class="muted small">{{ $t('没有找到。只能搜到这台设备上有的记录：加入群之前的消息、没有同步到这台设备的历史记录搜不到。') }}</p>
      <p v-if="result.more" class="muted small">{{ $t('结果太多，只显示最新的 200 条。加个关键词缩小范围。') }}</p>
    </section>
  </div>
</template>

<style scoped>
.overlay { align-items: flex-start; padding-top: 8vh; }
.dialog { max-width: 560px; max-height: 84vh; overflow: hidden; }
.scope { gap: 1rem; }
.scope label { gap: .3rem; cursor: pointer; }
.note { gap: .35rem; align-items: flex-start; margin: 0; }
.note svg { margin-top: .2rem; flex: none; }
.results { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; min-height: 0; }
.results li { padding: .55rem .7rem; border-radius: 10px; cursor: pointer; }
.results li:hover { background: var(--side-hover); }
.results li:focus-visible { outline: none; box-shadow: var(--ring); }
.meta { gap: .6rem; }
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.snippet { word-break: break-word; }
.kind { color: var(--muted); margin-right: .25rem; }
mark { background: color-mix(in srgb, var(--flash) 30%, transparent); color: inherit; border-radius: 3px; padding: 0 1px; }
</style>
