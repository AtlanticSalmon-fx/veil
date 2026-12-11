<script setup lang="ts">
// Pinned messages, under the room's header: the newest on one line, the
// whole list on a click. The list is the same for every member (it travels
// inside MLS); a pin shows this device's copy of the message when it has
// one, else the copy that came with the pin.
import { plainOf } from "../../src/shared/markdown.js";
import { computed, ref } from "vue";
import { guard, nameOf, room, ui } from "../session.js";
import type { Saved } from "../../src/client/saved.js";
import FileBubble from "./FileBubble.vue";
import { ChevronDown, Paperclip, Pin, PinOff } from "@lucide/vue";
import { $t } from "../i18n/index.js";

const props = defineProps<{ id: string; canUnpin: boolean }>();
const emit = defineEmits<{ open: [id: string] }>();
const c = computed(() => (void ui.tick, room(props.id)?.client));
const pins = computed(() => (void ui.tick, [...(c.value?.pins ?? [])].reverse()));
const open = ref(false);

const who = (u: string, fallback?: string) => (u === ui.me?.name ? $t("你") : c.value && c.value.displayName(u) !== u ? nameOf(c.value, u) : fallback ?? u);
/** This device's copy of the message, if it has one (also one further back than read so far). */
const local = (p: Saved) => c.value?.peek(p.id);
const textOf = (p: Saved) => local(p)?.text ?? p.text;
/**
 * Who wrote it. The copy that came with the pin says so, but whoever pinned
 * it wrote that copy: trust it only as far as this device's own message
 * (whose sender comes from MLS) agrees, and mark copies it cannot check.
 */
const authorOf = (p: Saved) => {
  const m = local(p);
  if (m) return m.kind === "ai" ? "AI" : who(m.sender);
  return $t("{who}（未核实）", { who: p.kind === "ai" ? "AI" : who(p.sender, p.name) });
};
const kindOf = (p: Saved) => local(p)?.kind ?? p.kind;
/** One piece of plain text: a pin shows a few lines, without formatting. */
const plain = (p: Saved) => (kindOf(p) === "file" ? textOf(p) : plainOf(textOf(p)));
const line = (p: Saved) => $t("{who}：{text}", { who: authorOf(p), text: (kindOf(p) === "file" ? $t("[附件] {text}", { text: textOf(p) }) : plain(p)).replace(/\s+/g, " ") });
const unpin = guard(async (p: Saved) => {
  await c.value!.pin(p.id, false);
});
function go(p: Saved) {
  open.value = false;
  emit("open", p.id);
}
</script>

<template>
  <div v-if="pins.length" id="pinBar" class="pins" :class="{ open }">
    <button type="button" class="bar" :title="open ? $t('收起') : $t('展开全部置顶')" @click="open = !open">
      <Pin :size="14" class="ico" />
      <span class="grow one">{{ open ? $t('置顶') : line(pins[0]) }}</span>
      <span class="n">{{ $t('{n} 条', { n: pins.length }) }}</span>
      <ChevronDown :size="15" class="chev" />
    </button>
    <ul v-if="open" id="pinList" class="list">
      <li v-for="p in pins" :key="p.id" :data-id="p.id">
        <div class="body" :class="{ link: !!local(p) }" :title="local(p) ? $t('跳到原消息') : $t('原消息不在这台设备上（早于你加入）')" @click="local(p) && go(p)" :tabindex="local(p) ? 0 : undefined" @keydown.enter.prevent="local(p) && go(p)">
          <div class="meta"><b>{{ authorOf(p) }}</b><span class="muted">{{ $t('{who} 置顶', { who: who(p.by) }) }}</span></div>
          <FileBubble v-if="p.kind === 'file' && p.file && c" :client="c" :file="p.file" @click.stop />
          <div v-else class="text"><Paperclip v-if="p.kind === 'file'" :size="13" />{{ plain(p) }}</div>
        </div>
        <button v-if="canUnpin" type="button" class="icon-btn" :title="$t('取消置顶')" @click="unpin(p)"><PinOff /><span class="sr-only">{{ $t('取消置顶') }}</span></button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.pins { position: relative; border-bottom: 1px solid var(--line); background: var(--head); z-index: 2; }
.bar { display: flex; align-items: center; gap: .45rem; width: 100%; min-height: 0; padding: .38rem .9rem .38rem 1.15rem; border: 0; border-radius: 0; background: none; box-shadow: none; color: var(--text); font-size: 13px; font-weight: 400; text-align: left; cursor: pointer; }
.bar:hover { background: var(--side-hover); }
.ico { color: var(--accent); flex: none; }
.one { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.n { color: var(--muted); font-size: 12px; flex: none; font-variant-numeric: tabular-nums; }
.chev { color: var(--muted); flex: none; transition: transform .15s; }
.open .chev { transform: rotate(180deg); }
.list { list-style: none; margin: 0; padding: .2rem .5rem .5rem; max-height: min(50vh, 420px); overflow-y: auto; position: absolute; left: 0; right: 0; top: 100%; background: var(--sheet); border-bottom: 1px solid var(--line); box-shadow: var(--shadow-2); border-radius: 0 0 16px 16px; }
.list li { display: flex; align-items: flex-start; gap: .3rem; padding: .45rem .3rem .45rem .65rem; border-radius: 12px; }
.list li:hover { background: var(--side-hover); }
.body { flex: 1; min-width: 0; }
.body.link { cursor: pointer; }
.meta { display: flex; gap: .5rem; align-items: baseline; font-size: 12.5px; }
.meta b { font-weight: 600; }
.meta .muted { font-size: 11.5px; }
.text { font-size: 13.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.text svg { vertical-align: -2px; margin-right: .25rem; color: var(--muted); }
.list .icon-btn { width: 30px; height: 30px; min-height: 0; flex: none; color: var(--muted); }
.list .icon-btn svg { width: 16px; height: 16px; }
@media (pointer: coarse) {
  .bar { min-height: 44px; }
  .list .icon-btn { width: 40px; height: 40px; }
}
@media (max-width: 720px), (pointer: coarse) { .meta .muted { font-size: 12px; } }
</style>
