<script setup lang="ts">
// Webhooks of a group, in the members panel (docs/webhooks.md): programs
// outside the group that may post notifications into it. Everyone sees the
// list; the owner and admins add and delete. A new webhook's configuration
// string is shown once, here, and kept nowhere.
import { computed, ref } from "vue";
import { Copy, Plus, Trash2, Webhook } from "@lucide/vue";
import { guard, nameOf, room, toast, ui } from "../session.js";
import { HOOKS_MAX, HOOK_NAME_MAX } from "../../src/shared/hook.js";
import SettingSection from "./SettingSection.vue";
import { $t, locale } from "../i18n/index.js";

const props = defineProps<{ id: string; open: boolean; active: boolean }>();
defineEmits<{ toggle: [] }>();
const c = computed(() => (void ui.tick, room(props.id)?.client));
const hooks = computed(() => (void ui.tick, c.value?.hookList ?? []));
const canManage = computed(() => (void ui.tick, !!c.value?.canManage && props.active));
const busy = ref(false);
const adding = ref(false);
const name = ref("");
const forServer = ref(false);
/** The webhook just added: its configuration string exists only here. */
const fresh = ref<{ name: string; config: string } | null>(null);
const confirmDel = ref("");

const run = (fn: () => Promise<unknown>) =>
  guard(async () => {
    busy.value = true;
    try {
      await fn();
    } finally {
      busy.value = false;
    }
  })();
const add = () =>
  run(async () => {
    const n = name.value.trim();
    if (!n) return;
    const config = await c.value!.addHook(n, { server: forServer.value });
    fresh.value = { name: n, config };
    name.value = "";
    forServer.value = false;
    adding.value = false;
  });
const copy = guard(async () => {
  await navigator.clipboard.writeText(fresh.value!.config);
  toast($t("已复制配置串"));
});
const del = (id: string) => {
  if (confirmDel.value !== id) return void (confirmDel.value = id);
  confirmDel.value = "";
  run(async () => {
    await c.value!.removeHook(id);
    toast($t("已删除，这个 Webhook 不能再往群里发通知"));
  });
};
const who = (u: string) => (c.value ? (u === c.value.name ? $t("你") : nameOf(c.value, u)) : u);
const day = (ts: number) => new Date(ts).toLocaleDateString(locale(), { month: "numeric", day: "numeric" });
const docs = computed(() => `https://github.com/AtlanticSalmon-fx/veil/blob/main/docs/webhooks${locale().startsWith("zh") ? ".zh-CN" : ""}.md`);
</script>

<template>
  <SettingSection id="hooksSection" :icon="Webhook" title="Webhook" :open="open" @toggle="$emit('toggle')">
    <template #value><span id="hooksCount" class="badge">{{ hooks.length ? $t('{n} 个', { n: hooks.length }) : $t('没有') }}</span></template>
    <p class="muted">
      {{ $t('让群外的程序（CI、监控、脚本）往群里发通知。通知在发送的那一方加密，服务器看不到内容；程序只能发，读不到聊天。') }}
      <a :href="docs" target="_blank" rel="noopener noreferrer">{{ $t('怎么发送') }}</a>
    </p>
    <ul v-if="hooks.length" id="hookList" class="hooks">
      <li v-for="h in hooks" :key="h.id" class="row" :data-hook="h.id">
        <span class="grow">
          <b class="hook-name">{{ h.name }}</b><span v-if="h.srv" class="badge srv">{{ $t('本站服务器发出') }}</span>
          <div class="muted by">{{ $t('{who} 添加于 {day}', { who: who(h.by), day: day(h.ts) }) }}</div>
        </span>
        <button v-if="canManage" class="link small danger del" :disabled="busy" @click="del(h.id)">{{ confirmDel === h.id ? $t('确认删除') : $t('删除') }}</button>
      </li>
    </ul>
    <div v-if="fresh" id="freshHook" class="fresh">
      <b>{{ $t('「{name}」的配置串', { name: fresh.name }) }}</b>
      <code id="hookConfig">{{ fresh.config }}</code>
      <div class="row">
        <button id="copyHookConfig" class="small ico-btn" @click="copy"><Copy :size="14" />{{ $t('复制') }}</button>
        <button id="closeHookConfig" class="small" @click="fresh = null">{{ $t('我已保存') }}</button>
      </div>
      <p class="muted">{{ $t('只显示这一次。把它当密码保管，存进发送方的密钥设置（比如 GitHub 的 secret）：拿到它的人可以用这个名字往群里发通知。泄露了就删除这个 Webhook 再添加一个。') }}</p>
    </div>
    <template v-if="canManage">
      <form v-if="adding" id="hookForm" class="add" @submit.prevent="add">
        <div class="row">
          <input id="hookName" v-model="name" class="grow" :maxlength="HOOK_NAME_MAX" :placeholder="$t('名字，比如 CI')" :aria-label="$t('Webhook 的名字')" autocomplete="off" />
          <button id="hookAdd" class="primary" :disabled="busy || !name.trim()">{{ $t('添加') }}</button>
        </div>
        <label v-if="ui.me?.admin" class="row check"><input id="hookServer" v-model="forServer" type="checkbox" /><span>{{ $t('用于本站服务器的报警（它的通知会标明由服务器发出）') }}</span></label>
      </form>
      <button v-else-if="hooks.length < HOOKS_MAX" id="hookNew" class="small ico-btn" :disabled="busy" @click="adding = true"><Plus :size="14" />{{ $t('添加 Webhook') }}</button>
      <p v-else class="muted">{{ $t('一个群最多 {n} 个 Webhook', { n: HOOKS_MAX }) }}</p>
    </template>
    <p v-else-if="!hooks.length" class="muted">{{ $t('群主和管理员可以添加。') }}</p>
  </SettingSection>
</template>

<style scoped>
.hooks { list-style: none; padding: 0; margin: .2rem 0 .6rem; }
.hooks li { padding: .3rem 0; gap: .5rem; align-items: flex-start; }
.hook-name { font-weight: 600; overflow-wrap: anywhere; }
.by { font-size: 12px; }
.srv { margin-left: .4rem; }
.fresh { margin: .2rem 0 .7rem; padding: .8rem; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
.fresh code { display: block; word-break: break-all; background: var(--side-hover); border-radius: 10px; padding: .45rem .65rem; margin: .5rem 0; font-size: 12px; max-height: 7.5em; overflow-y: auto; user-select: all; }
.fresh .row { gap: .45rem; }
.fresh p { margin: .6rem 0 0; }
.add .row { gap: .45rem; }
.check { margin-top: .5rem; gap: .45rem; align-items: flex-start; font-size: 13px; }
.check input { margin-top: 3px; flex: none; }
a { color: var(--accent); }
</style>
