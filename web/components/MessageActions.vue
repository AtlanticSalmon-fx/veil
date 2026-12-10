<script setup lang="ts">
// What can be done with one message, as a sheet from the bottom of a phone:
// a row of reactions, then the actions with their names. The chat and the
// thread panel each say which actions apply.
import { onMounted, ref, type Component } from "vue";
import { SmilePlus } from "@lucide/vue";
import { $t } from "../i18n/index.js";

export type Action = { key: string; label: string; icon: Component; danger?: boolean; on?: boolean };

defineProps<{
  /** Who wrote the message and how it starts, to show which one this is about. */
  who: string;
  preview: string;
  actions: Action[];
  /** Reactions on offer (none: the row is left out) and the ones I already gave. */
  emojis?: string[];
  mine?: string[];
}>();
const emit = defineEmits<{ pick: [key: string]; react: [emoji: string]; close: [] }>();
/** The first few reactions show; the button at the end of the row shows the rest. */
const QUICK = 6;
const allEmojis = ref(false);
// The finger that opened the sheet is still down, or just lifted: a tap that
// lands on the backdrop in that moment is not a wish to close it.
let armed = false;
onMounted(() => setTimeout(() => (armed = true), 350));
const dismiss = () => armed && emit("close");
</script>

<template>
  <div class="overlay" @click.self="dismiss" @keydown.esc="emit('close')">
    <section id="messageActions" class="dialog" role="dialog" aria-labelledby="actionsAbout">
      <div id="actionsAbout" class="about"><b>{{ who }}</b><span>{{ preview }}</span></div>
      <div v-if="emojis?.length" class="emojis" :class="{ all: allEmojis }">
        <button v-for="e in allEmojis ? emojis : emojis.slice(0, QUICK)" :key="e" type="button" class="pick" :class="{ on: mine?.includes(e) }" :data-emoji="e" @click="emit('react', e)">{{ e }}</button>
        <button v-if="!allEmojis && emojis.length > QUICK" type="button" id="moreEmojis" class="pick more" :title="$t('更多表情')" @click="allEmojis = true"><SmilePlus /><span class="sr-only">{{ $t('更多表情') }}</span></button>
      </div>
      <ul class="list">
        <li v-for="a in actions" :key="a.key">
          <button type="button" class="item" :class="{ danger: a.danger, on: a.on }" :data-act="a.key" @click="emit('pick', a.key)"><component :is="a.icon" />{{ a.label }}</button>
        </li>
      </ul>
      <button type="button" id="actionsCancel" class="cancel" @click="emit('close')">{{ $t('取消') }}</button>
    </section>
  </div>
</template>

<style scoped>
.dialog { gap: .6rem; padding: .9rem .8rem 1rem; max-width: 380px; }
.about { display: flex; gap: .5rem; padding: 0 .55rem; font-size: 13px; line-height: 1.5; color: var(--muted); white-space: nowrap; overflow: hidden; }
.about b { flex: none; font-weight: 600; color: var(--text); max-width: 45%; overflow: hidden; text-overflow: ellipsis; }
.about span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.emojis { display: flex; justify-content: space-between; gap: 2px; padding: 4px; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 18px; }
.emojis.all { display: grid; grid-template-columns: repeat(auto-fill, minmax(44px, 1fr)); justify-items: center; }
.pick { width: 44px; height: 44px; min-height: 0; padding: 0; border: 0; background: none; border-radius: 12px; font-size: 24px; line-height: 1; cursor: pointer; box-shadow: none; display: inline-grid; place-items: center; }
.pick:hover { background: var(--side-hover); }
.pick.on { background: var(--accent-soft); }
.pick.more { color: var(--muted); }
.pick.more svg { width: 22px; height: 22px; }
.list { list-style: none; margin: 0; padding: 0; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 18px; overflow: hidden; }
.list li + li { border-top: 1px solid var(--line); }
.item { display: flex; align-items: center; gap: .8rem; width: 100%; min-height: 48px; padding: 0 1rem; border: 0; border-radius: 0; background: none; box-shadow: none; color: var(--text); font-size: 16px; font-weight: 400; text-align: left; cursor: pointer; }
.item:hover, .item:active { background: var(--side-hover); }
.item svg { width: 20px; height: 20px; flex: none; color: var(--muted); }
.item.on svg { color: var(--accent); }
.item.danger, .item.danger svg { color: var(--danger); }
.cancel { min-height: 48px; border-radius: 18px; font-size: 16px; font-weight: 600; background: var(--raised); border: 1px solid var(--glass-line); box-shadow: none; }
</style>
