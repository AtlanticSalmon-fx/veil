<script setup lang="ts">
import { computed, ref } from "vue";
import { guard, nameOf, room, toast, ui } from "../session.js";
import { NOTICE_MAX } from "../../src/client/veil.js";
import { Megaphone, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";

// The group's announcement: everyone reads it here; the owner and admins
// write it. It travels as an encrypted message like any other.
const props = defineProps<{ id: string }>();
const emit = defineEmits<{ close: [] }>();
const c = computed(() => (void ui.tick, room(props.id)?.client));
const notice = computed(() => (void ui.tick, c.value?.notice?.text ? c.value.notice : null));
const canEdit = computed(() => (void ui.tick, !!c.value?.canManage && !!c.value.state && !c.value.removed && c.value.connected));
const editing = ref(!notice.value);
const draft = ref(notice.value?.text ?? "");
const busy = ref(false);
const when = (ts: number) => new Date(ts).toLocaleString(locale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const left = computed(() => NOTICE_MAX - [...draft.value.trim()].length);

const run = (text: string, done: string) =>
  guard(async () => {
    busy.value = true;
    try {
      await c.value!.setNotice(text);
      toast(done);
      emit("close");
    } finally {
      busy.value = false;
    }
  })();
const publish = () => run(draft.value, $t("群公告已发布"));
const takeDown = () => run("", $t("群公告已撤下"));
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section v-if="c" id="noticeDialog" class="dialog">
      <header class="row">
        <h3 class="grow row"><Megaphone :size="18" />{{ $t('群公告') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="$emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <template v-if="editing && canEdit">
        <textarea id="noticeText" v-model="draft" rows="7" :placeholder="$t('写给群里每个人的话，比如规则、安排、常用链接')" autofocus></textarea>
        <p class="muted small">{{ $t('发布后显示在聊天顶部，并提醒所有成员。内容和消息一样端到端加密，服务器看不到。') }}<span v-if="left < 200" :class="{ over: left < 0 }">{{ $t('还可以写 {left} 字', { left }) }}</span></p>
        <div class="row actions">
          <span class="grow"></span>
          <button v-if="notice" :disabled="busy" @click="editing = false">{{ $t('取消') }}</button>
          <button id="noticePublish" class="primary" :disabled="busy || !draft.trim() || left < 0 || draft.trim() === notice?.text" @click="publish">{{ $t('发布') }}</button>
        </div>
      </template>
      <template v-else-if="notice">
        <div id="noticeBody" class="body">{{ notice.text }}</div>
        <p class="muted small">{{ $t('{who} 发布于 {when}', { who: notice.by === ui.me?.name ? $t('你') : nameOf(c, notice.by), when: when(notice.ts) }) }}</p>
        <div v-if="canEdit" class="row actions">
          <button id="noticeRemove" class="danger" :disabled="busy" @click="takeDown">{{ $t('撤下') }}</button>
          <span class="grow"></span>
          <button id="noticeEdit" :disabled="busy" @click="editing = true">{{ $t('修改') }}</button>
        </div>
      </template>
      <p v-else class="muted">{{ $t('这个群没有公告。') }}</p>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 480px; }
textarea { width: 100%; margin-top: .6rem; resize: vertical; line-height: 1.55; }
.body { margin: .7rem 0 .5rem; white-space: pre-wrap; word-break: break-word; line-height: 1.6; max-height: 50dvh; overflow-y: auto; }
.dialog p { margin: .4rem 0 0; }
.over { color: var(--danger); }
</style>
