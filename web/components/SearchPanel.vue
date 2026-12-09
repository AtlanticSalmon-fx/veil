<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { jumpTo, room, roomTitle, search, ui } from "../session.js";
import { highlightParts, terms } from "../../src/client/search.js";
import { Bot, EyeOff, Paperclip, Search } from "@lucide/vue";

const props = defineProps<{ room?: string }>();
const emit = defineEmits<{ close: [] }>();

const q = ref("");
/** "room": only the room this panel was opened from. */
const scope = ref<"room" | "all">(props.room ? "room" : "all");
const input = ref<HTMLInputElement>();
onMounted(() => input.value?.focus());

const roomName = computed(() => {
  const r = props.room ? room(props.room) : undefined;
  return r ? roomTitle(r) : "";
});
const words = computed(() => terms(q.value));
const result = computed(() => {
  void ui.tick; // new messages, disappearing ones
  return search(q.value, scope.value === "room" ? props.room : undefined);
});

function when(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  if (now.toDateString() === d.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (now.getFullYear() === d.getFullYear()) return d.toLocaleDateString([], { month: "numeric", day: "numeric" });
  return d.toLocaleDateString();
}

function open(roomId: string, id: string) {
  jumpTo(roomId, id);
  emit("close");
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')" @keydown.esc="emit('close')">
    <section id="searchPanel" class="card dialog">
      <header class="row">
        <h3 class="grow row"><Search :size="18" />搜索聊天记录</h3>
        <button class="link" @click="emit('close')">关闭</button>
      </header>
      <input id="searchInput" ref="input" v-model="q" type="search" placeholder="关键词，空格分开表示同时包含；也可以搜发送者" autocomplete="off" />
      <div v-if="props.room" class="row scope small">
        <label class="row"><input v-model="scope" type="radio" value="room" name="scope" />只搜「{{ roomName }}」</label>
        <label class="row"><input v-model="scope" type="radio" value="all" name="scope" />所有群</label>
      </div>
      <p class="muted small row note"><EyeOff :size="14" />只在这台设备上搜索已解密的记录，关键词不会发给服务器。已消失的消息搜不到。</p>

      <ul id="searchResults" class="results">
        <li v-for="h in result.hits" :key="h.room + h.id" :data-room="h.room" :data-id="h.id" @click="open(h.room, h.id)">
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
      <p v-if="words.length && !result.hits.length" id="searchEmpty" class="muted small">没有找到。只能搜到这台设备上有的记录：加入群之前的消息、没有同步到这台设备的历史记录搜不到。</p>
      <p v-if="result.more" class="muted small">结果太多，只显示最新的 200 条。加个关键词缩小范围。</p>
    </section>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); display: flex; align-items: flex-start; justify-content: center; z-index: 20; padding: 8vh 1rem 1rem; }
.dialog { width: 100%; max-width: 560px; max-height: 84vh; margin: 0; display: flex; flex-direction: column; gap: .5rem; }
.dialog h3 { margin: 0; gap: .4rem; }
.scope { gap: 1rem; }
.scope label { gap: .3rem; cursor: pointer; }
.note { gap: .35rem; align-items: flex-start; margin: 0; }
.note svg { margin-top: .2rem; flex: none; }
.results { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; min-height: 0; }
.results li { padding: .5rem .6rem; border-radius: 8px; cursor: pointer; border-top: 1px solid var(--line); }
.results li:first-child { border-top: none; }
.results li:hover { background: var(--bg); }
.meta { gap: .6rem; }
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.snippet { word-break: break-word; }
.kind { color: var(--muted); margin-right: .25rem; }
mark { background: var(--accent-soft); color: var(--accent); border-radius: 3px; padding: 0 1px; }
</style>
