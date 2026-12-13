<script setup lang="ts">
// What can be done with one chat in the list: pin it to the top, or put it
// away in the archive. A sheet from the bottom on a phone (the chat was
// held); a small menu where it was clicked on a computer.
import { computed, nextTick, onMounted, ref } from "vue";
import { Archive, ArchiveRestore, Pin, PinOff } from "@lucide/vue";
import { $t } from "../i18n/index.js";

const props = defineProps<{
  title: string;
  pinned: boolean;
  archived: boolean;
  /** Where to put the menu (a computer); none: a sheet from the bottom. */
  at?: { x: number; y: number };
}>();
const emit = defineEmits<{ pick: [key: "pin" | "archive"]; close: [] }>();
const menu = ref<HTMLElement>();
const pos = ref({ left: "0px", top: "0px" });
// The finger that opened the sheet is still down, or just lifted: a tap that
// lands on the backdrop in that moment is not a wish to close it.
let armed = false;
onMounted(async () => {
  setTimeout(() => (armed = true), 350);
  await nextTick();
  const el = menu.value;
  if (!el) return;
  if (props.at) {
    // Kept inside the window.
    const { width, height } = el.getBoundingClientRect();
    pos.value = { left: `${Math.max(8, Math.min(props.at.x, innerWidth - width - 8))}px`, top: `${Math.max(8, Math.min(props.at.y, innerHeight - height - 8))}px` };
  }
  el.querySelector<HTMLElement>("button")?.focus();
});
const dismiss = () => (armed || props.at) && emit("close");
const items = computed(() => [
  { key: "pin" as const, label: props.pinned ? $t("取消置顶") : $t("置顶@@聊天"), icon: props.pinned ? PinOff : Pin },
  { key: "archive" as const, label: props.archived ? $t("取消归档") : $t("归档"), icon: props.archived ? ArchiveRestore : Archive },
]);
/** Up and down move through the menu, like any menu. */
function move(e: KeyboardEvent, by: number) {
  const all = [...(menu.value?.querySelectorAll<HTMLElement>("[data-act]") ?? [])];
  const i = all.indexOf(e.target as HTMLElement);
  all[(i + by + all.length) % all.length]?.focus();
}
</script>

<template>
  <div v-if="at" class="shade" @click="emit('close')" @contextmenu.prevent="emit('close')" @keydown.esc="emit('close')">
    <ul id="roomMenu" ref="menu" class="menu" role="menu" :aria-label="title" :style="pos" @click.stop @keydown.down.prevent="move($event, 1)" @keydown.up.prevent="move($event, -1)">
      <li v-for="a in items" :key="a.key" role="none">
        <button type="button" class="item" role="menuitem" :data-act="a.key" @click="emit('pick', a.key)"><component :is="a.icon" />{{ a.label }}</button>
      </li>
    </ul>
  </div>
  <div v-else class="overlay" @click.self="dismiss" @keydown.esc="emit('close')">
    <section id="roomMenu" ref="menu" class="dialog" role="dialog" aria-labelledby="roomMenuAbout">
      <div id="roomMenuAbout" class="about"><b>{{ title }}</b></div>
      <ul class="list">
        <li v-for="a in items" :key="a.key">
          <button type="button" class="item" :data-act="a.key" @click="emit('pick', a.key)"><component :is="a.icon" />{{ a.label }}</button>
        </li>
      </ul>
      <button type="button" id="roomMenuCancel" class="cancel" @click="emit('close')">{{ $t('取消') }}</button>
    </section>
  </div>
</template>

<style scoped>
.shade { position: fixed; inset: 0; z-index: 20; }
.menu { position: fixed; list-style: none; margin: 0; padding: 5px; min-width: 176px; background: var(--sheet); border: 1px solid var(--glass-line); border-radius: 14px; box-shadow: var(--shadow-2); }
.menu .item { min-height: 36px; padding: 0 .7rem; border-radius: 9px; font-size: 14px; gap: .65rem; }
.menu .item svg { width: 17px; height: 17px; }
.menu .item:focus-visible { outline: none; background: var(--side-hover); }
.dialog { gap: .6rem; padding: .9rem .8rem 1rem; max-width: 380px; }
.about { padding: 0 .55rem; font-size: 13px; line-height: 1.5; white-space: nowrap; overflow: hidden; }
.about b { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.list { list-style: none; margin: 0; padding: 0; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 18px; overflow: hidden; }
.list li + li { border-top: 1px solid var(--line); }
.item { display: flex; align-items: center; gap: .8rem; width: 100%; min-height: 48px; padding: 0 1rem; border: 0; border-radius: 0; background: none; box-shadow: none; color: var(--text); font-size: 16px; font-weight: 400; text-align: left; cursor: pointer; }
.item:hover, .item:active { background: var(--side-hover); }
.item svg { width: 20px; height: 20px; flex: none; color: var(--muted); }
.cancel { min-height: 48px; border-radius: 18px; font-size: 16px; font-weight: 600; background: var(--raised); border: 1px solid var(--glass-line); box-shadow: none; }
</style>
