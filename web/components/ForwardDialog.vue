<script setup lang="ts">
// Forward one message to other chats (session/forward.ts): pick up to
// FORWARD_MAX of them, find them by name. Each gets it as a new message of
// mine, encrypted for that chat, marked with who first wrote it.
import { computed, onMounted, ref } from "vue";
import { Check, Forward, Search, X } from "@lucide/vue";
import Avatar from "./Avatar.vue";
import type { ChatMessage } from "../../src/client/veil.js";
import { shorten } from "../../src/shared/chat.js";
import { previewText } from "../../src/client/messages.js";
import { FORWARD_MAX, dmPeer, forwardMessage, forwardedFrom, guard, roomAvatar, roomTitle, sortedRooms, toast, ui } from "../session.js";
import { $t } from "../i18n/index.js";

const props = defineProps<{ roomId: string; m: ChatMessage }>();
const emit = defineEmits<{ close: [] }>();

const q = ref("");
const picked = ref<string[]>([]);
const busy = ref(false);
const search = ref<HTMLInputElement>();
/** Chats I can send in: still a member, and this device is in the group. */
const targets = computed(() => {
  void ui.tick;
  const k = q.value.trim().toLowerCase();
  return sortedRooms().filter((r) => !r.client.removed && r.info && r.client.state && (!k || roomTitle(r).toLowerCase().includes(k)));
});
const from = computed(() => forwardedFrom(props.roomId, props.m));
const preview = computed(() => shorten(previewText(props.m), 120));

function toggle(id: string) {
  const i = picked.value.indexOf(id);
  if (i >= 0) picked.value.splice(i, 1);
  else if (picked.value.length < FORWARD_MAX) picked.value.push(id);
  else toast($t("一次最多转发到 {n} 个聊天", { n: FORWARD_MAX }));
}

const send = guard(async () => {
  if (!picked.value.length) return;
  busy.value = true;
  try {
    const done = await forwardMessage(props.roomId, props.m, picked.value);
    toast(done.length === 1 ? $t("已转发") : $t("已转发到 {n} 个聊天", { n: done.length }));
    emit("close");
  } finally {
    busy.value = false;
  }
});
onMounted(() => {
  // A phone's keyboard would cover the list: the search box waits for a tap there.
  if (!window.matchMedia("(pointer: coarse)").matches) search.value?.focus();
});
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <section id="forwardDialog" class="dialog" role="dialog" aria-labelledby="forwardTitle">
      <header class="row">
        <h3 id="forwardTitle" class="grow row"><Forward :size="18" />{{ $t('转发到') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <div class="what small"><b>{{ from.from }}</b><span>{{ preview }}</span></div>
      <label class="search row">
        <Search :size="16" />
        <input id="forwardSearch" ref="search" v-model="q" class="grow" type="search" :placeholder="$t('搜索群和私聊')" :aria-label="$t('搜索群和私聊')" />
      </label>
      <ul id="forwardList" class="list" role="listbox" aria-multiselectable="true">
        <li v-for="r in targets" :key="r.id" role="option" :aria-selected="picked.includes(r.id)" :data-room="r.id" :class="{ on: picked.includes(r.id) }" @click="toggle(r.id)">
          <Avatar v-if="dmPeer(r)" :id="dmPeer(r)" :name="roomTitle(r)" :img="roomAvatar(r)" :size="34" />
          <Avatar v-else :id="r.id" :name="roomTitle(r)" :img="roomAvatar(r)" :size="34" square />
          <span class="grow name">{{ roomTitle(r) }}</span>
          <span v-if="r.id === roomId" class="muted small">{{ $t('当前聊天') }}</span>
          <span class="tick"><Check v-if="picked.includes(r.id)" :size="14" /></span>
        </li>
        <li v-if="!targets.length" class="empty muted small">{{ q ? $t('没有找到') : $t('还没有可以转发的聊天') }}</li>
      </ul>
      <p class="muted small note">{{ $t('转发的消息会注明原作者，在每个聊天里重新加密发送。附件会在这台设备上解密后重新加密上传。') }}</p>
      <div class="row actions">
        <span class="grow"></span>
        <button type="button" :disabled="busy" @click="emit('close')">{{ $t('取消') }}</button>
        <button id="forwardSend" type="button" class="primary" :disabled="busy || !picked.length" @click="send">{{ picked.length > 1 ? $t('发送（{n}）', { n: picked.length }) : $t('发送') }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
.what { display: flex; gap: .5rem; padding: .45rem .7rem; background: var(--panel); border: 1px solid var(--glass-line); border-radius: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; }
.what b { flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; color: var(--text); font-weight: 600; }
.what span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.search { gap: .45rem; margin-top: .6rem; padding: 0 .7rem; border: 1px solid var(--line); border-radius: 12px; background: var(--raised); color: var(--muted); }
.search input { border: 0 !important; background: none; box-shadow: none !important; padding-left: 0; padding-right: 0; }
.list { list-style: none; margin: .5rem 0 0; padding: 0; max-height: min(46vh, 360px); overflow-y: auto; }
.list li { display: flex; align-items: center; gap: .6rem; padding: .4rem .5rem; border-radius: 12px; cursor: pointer; min-height: 46px; }
.list li:hover { background: var(--side-hover); }
.list li.on { background: var(--accent-soft); }
.list li.empty { cursor: default; justify-content: center; }
.list li.empty:hover { background: none; }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tick { flex: none; display: inline-grid; place-items: center; width: 20px; height: 20px; border: 1.5px solid var(--line-strong); border-radius: 50%; color: var(--on-accent); }
.on .tick { background: var(--fill); border-color: var(--fill); }
.note { margin: .6rem 0 0; }
.actions { gap: .5rem; margin-top: .6rem; }
</style>
