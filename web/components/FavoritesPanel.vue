<script setup lang="ts">
// My favourites: copies of messages, kept in a room that holds only my own
// devices (see session.ts). Nobody else, and not the server, can read them.
import { computed } from "vue";
import { dropFavorite, favorites, favoritesState, guard, jumpTo, restartFavorites, room, roomTitle, ui } from "../session.js";
import type { Saved } from "../../src/client/saved.js";
import FileBubble from "./FileBubble.vue";
import MessageText from "./MessageText.vue";
import { LockKeyhole, Paperclip, Star, StarOff, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";
import T from "../i18n/T.vue";

const emit = defineEmits<{ close: [] }>();
const list = computed(favorites);
const state = computed(favoritesState);

const from = (f: Saved) => (f.room ? room(f.room) : undefined);
/** Still in that group on this device: files can be fetched, and the message found. */
const live = (f: Saved) => {
  const r = from(f);
  return r && r.info && !r.client.removed ? r : undefined;
};
const here = (f: Saved) => !!from(f)?.client.has(f.id);
const title = (f: Saved) => (from(f) ? roomTitle(from(f)!) : f.roomName || $t("已不在的群"));
function who(f: Saved) {
  if (f.kind === "ai") return "AI";
  if (f.sender === ui.me?.name) return $t("我");
  const c = from(f)?.client;
  const n = c?.displayName(f.sender);
  return n && n !== f.sender ? n : f.name ?? f.sender;
}
const when = (ts: number) => {
  const d = new Date(ts);
  return d.toLocaleString(locale(), { ...(new Date().getFullYear() === d.getFullYear() ? {} : { year: "numeric" }), month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
};
function open(f: Saved) {
  if (!f.room || !here(f)) return;
  jumpTo(f.room, f.id);
  emit("close");
}
const drop = guard(dropFavorite);
const restart = guard(async () => {
  await restartFavorites();
});
</script>

<template>
  <div class="overlay" @click.self="emit('close')" @keydown.esc="emit('close')">
    <section id="favoritesPanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><Star :size="18" />{{ $t('收藏') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <p class="muted small row note"><LockKeyhole :size="14" />{{ $t('只加密给你自己的设备，别人和服务器都看不到。') }}</p>

      <div v-if="state === 'waiting'" id="favWaiting" class="wait small">
        <p>{{ $t('这台设备还没同步到你的收藏。你的另一台设备打开 Veil 后会自动同步过来。') }}</p>
        <p class="muted"><T msg="其他设备都不在了？{s1}（原来的收藏无法找回）"><template #s1><a href="#" id="favRestart" @click.prevent="restart">{{ $t('从空的收藏重新开始') }}</a></template></T></p>
      </div>
      <ul v-else id="favList" class="favs">
        <li v-for="f in list" :key="(f.room ?? '') + f.id" :data-id="f.id">
          <div class="row meta small">
            <b>{{ who(f) }}</b>
            <span class="muted grow title">{{ title(f) }} · {{ when(f.ts) }}</span>
            <button type="button" class="icon-btn" :title="$t('取消收藏')" @click="drop(f)"><StarOff /><span class="sr-only">{{ $t('取消收藏') }}</span></button>
          </div>
          <template v-if="f.kind === 'file' && f.file">
            <FileBubble v-if="live(f)" :client="live(f)!.client" :file="f.file" />
            <div v-else class="text muted"><Paperclip :size="13" />{{ $t('{name}（你已不在这个群里，文件下载不了）', { name: f.file.name }) }}</div>
          </template>
          <div v-else class="text" :class="{ link: here(f) }" :title="here(f) ? $t('跳到原消息') : undefined" :tabindex="here(f) ? 0 : undefined" @click="open(f)" @keydown.enter.prevent="open(f)"><MessageText :text="f.text" /></div>
        </li>
      </ul>
      <p v-if="state !== 'waiting' && !list.length" id="favEmpty" class="muted small">{{ $t('还没有收藏。把鼠标移到一条消息上（手机上点一下消息），点星标就收藏了。') }}</p>
    </section>
  </div>
</template>

<style scoped>
.overlay { align-items: flex-start; padding-top: 8vh; }
.dialog { max-width: 560px; max-height: 84vh; overflow: hidden; }
.note { gap: .35rem; margin: 0; }
.wait p { margin: .3rem 0; line-height: 1.6; }
.favs { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; min-height: 0; }
.favs li { padding: .5rem .3rem .65rem .7rem; border-radius: 12px; }
.favs li + li { border-top: 1px solid var(--line); border-radius: 0; }
.meta { gap: .5rem; }
.meta b { font-weight: 600; white-space: nowrap; }
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta .icon-btn { width: 30px; height: 30px; min-height: 0; flex: none; color: var(--muted); }
.meta .icon-btn svg { width: 16px; height: 16px; }
.text { white-space: pre-wrap; word-break: break-word; line-height: 1.55; max-height: 14rem; overflow-y: auto; padding-right: .4rem; }
.text.link { cursor: pointer; }
.text svg { vertical-align: -2px; margin-right: .25rem; }
</style>
