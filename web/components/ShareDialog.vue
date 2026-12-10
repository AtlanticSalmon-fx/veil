<script setup lang="ts">
// Something was shared into the Android app from another app (pictures, files,
// text): pick the group to send it to. It is encrypted here and sent like any
// attachment (appFeatures.ts).
import { computed, ref } from "vue";
import { appUi, finishShare, readShared } from "../appFeatures.js";
import { dmPeer, roomAvatar, roomTitle, select, showError, sortedRooms, toast, type RoomEntry } from "../session.js";
import { listJoin, $t } from "../i18n/index.js";
import Avatar from "./Avatar.vue";
import { File, Share2, X } from "@lucide/vue";

const share = computed(() => appUi.share!);
const text = ref(share.value.text);
const busy = ref("");
const filter = ref("");
const list = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return sortedRooms().filter((r) => r.info && r.client.state && !r.client.removed && (!q || roomTitle(r).toLowerCase().includes(q)));
});
const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

async function send(r: RoomEntry) {
  if (busy.value) return;
  busy.value = r.id;
  const c = r.client;
  try {
    c.resume();
    const t = text.value.trim();
    if (t) await c.sendText(t);
    for (const f of share.value.files) await c.sendFile(await readShared(f), f.name, f.type);
    await finishShare();
    select(r.id);
    toast($t("已发送到「{name}」", { name: roomTitle(r) }));
  } catch (e) {
    showError(e);
  } finally {
    busy.value = "";
  }
}
const cancel = () => !busy.value && finishShare();
</script>

<template>
  <div class="overlay" @click.self="cancel" @keydown.esc="cancel">
    <section id="shareDialog" class="dialog" role="dialog" :aria-label="$t('发送到…')">
      <header class="row">
        <h3 class="grow row"><Share2 :size="18" />{{ $t('发送到…') }}</h3>
        <button class="icon-btn" :title="$t('取消')" :disabled="!!busy" @click="cancel"><X /><span class="sr-only">{{ $t('取消') }}</span></button>
      </header>
      <ul v-if="share.files.length" id="shareFiles" class="files">
        <li v-for="f in share.files" :key="f.i" class="row"><File :size="15" /><span class="grow name">{{ f.name }}</span><span class="muted small">{{ size(f.size) }}</span></li>
      </ul>
      <p v-if="share.skipped.length" id="shareSkipped" class="muted small">
        {{ $t('{names} 没法发送（超过 {max} MB、读不出来，或一次超过 10 个）', { names: listJoin(share.skipped), max: share.maxMb }) }}
      </p>
      <textarea v-if="share.text || !share.files.length" id="shareText" v-model="text" rows="3" :placeholder="$t('一起发送的文字（可以不填）')"></textarea>
      <input v-if="list.length > 6" id="shareFilter" v-model="filter" type="search" :placeholder="$t('搜索群')" />
      <ul id="shareRooms" class="rooms">
        <li v-for="r in list" :key="r.id">
          <button type="button" class="room row" :data-room="r.id" :disabled="!!busy" @click="send(r)">
            <Avatar v-if="dmPeer(r)" :id="dmPeer(r)" :name="roomTitle(r)" :img="roomAvatar(r)" :size="36" />
            <Avatar v-else :id="r.id" :name="roomTitle(r)" :img="roomAvatar(r)" :size="36" square />
            <span class="grow title">{{ roomTitle(r) }}</span>
            <span v-if="busy === r.id" class="muted small">{{ $t('正在发送…') }}</span>
          </button>
        </li>
        <li v-if="!list.length" class="muted small empty">{{ $t('还没有群') }}</li>
      </ul>
      <p class="muted small">{{ $t('在这台设备上加密后发送，服务器只看到密文。') }}</p>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; gap: .6rem; }
.files { list-style: none; margin: 0; padding: .4rem .6rem; border: 1px solid var(--line); border-radius: 12px; max-height: 9rem; overflow: auto; }
.files li { gap: .45rem; min-height: 28px; }
.files .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
textarea { width: 100%; resize: vertical; }
.rooms { list-style: none; margin: 0; padding: 0; max-height: 50vh; overflow: auto; border: 1px solid var(--line); border-radius: 14px; }
.rooms li + li { border-top: 1px solid var(--line); }
.room { width: 100%; gap: .7rem; min-height: 52px; padding: 0 .8rem; border: 0; border-radius: 0; background: none; box-shadow: none; text-align: left; color: var(--text); font-weight: 400; }
.room:hover, .room:active { background: var(--side-hover); }
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { padding: .8rem; }
</style>
