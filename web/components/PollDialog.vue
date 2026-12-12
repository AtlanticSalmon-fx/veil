<script setup lang="ts">
// Start a poll in this room (shared/poll.ts): a question, 2 to 10 options,
// one choice or several. Votes are not anonymous: every message in the
// group says who sent it, and so does a vote.
import { computed, nextTick, ref } from "vue";
import { Plus, Vote, X } from "@lucide/vue";
import { guard, room } from "../session.js";
import { POLL_OPTS_MAX, POLL_OPT_MAX, POLL_Q_MAX } from "../../src/shared/poll.js";
import { $t } from "../i18n/index.js";

const props = defineProps<{ roomId: string }>();
const emit = defineEmits<{ close: []; sent: [] }>();

const q = ref("");
const opts = ref(["", ""]);
const multi = ref(false);
const busy = ref(false);
const list = ref<HTMLElement>();
const filled = computed(() => opts.value.map((o) => o.trim()).filter(Boolean));
const dup = computed(() => new Set(filled.value).size !== filled.value.length);
const ready = computed(() => !!q.value.trim() && filled.value.length >= 2 && !dup.value);

async function addOpt() {
  if (opts.value.length >= POLL_OPTS_MAX) return;
  opts.value.push("");
  await nextTick();
  list.value?.querySelector<HTMLInputElement>("li:last-child input")?.focus();
}
function dropOpt(i: number) {
  opts.value.splice(i, 1);
}
/** Enter in the last option adds one more (on a phone too: the keyboard's "next"). */
function onOptKey(e: KeyboardEvent, i: number) {
  if (e.key !== "Enter" || e.isComposing) return;
  e.preventDefault();
  if (i === opts.value.length - 1) void addOpt();
  else list.value?.querySelectorAll<HTMLInputElement>("input")[i + 1]?.focus();
}

const send = guard(async () => {
  const c = room(props.roomId)?.client;
  if (!c || !ready.value) return;
  busy.value = true;
  try {
    await c.sendPoll({ q: q.value.trim(), opts: filled.value, ...(multi.value ? { multi: true } : {}) });
    emit("sent");
    emit("close");
  } finally {
    busy.value = false;
  }
});
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <section id="pollDialog" class="dialog" role="dialog" aria-labelledby="pollTitle">
      <header class="row">
        <h3 id="pollTitle" class="grow row"><Vote :size="18" />{{ $t('发起投票') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <div class="field">
        <textarea id="pollQ" v-model="q" rows="2" :maxlength="POLL_Q_MAX" :placeholder="$t('问题')" :aria-label="$t('问题')"></textarea>
      </div>
      <div class="field">
        <div class="muted small">{{ $t('选项') }}</div>
        <ul ref="list" class="opts">
          <li v-for="(o, i) in opts" :key="i" class="row">
            <input v-model="opts[i]" class="grow poll-opt" type="text" :maxlength="POLL_OPT_MAX" :placeholder="$t('选项 {n}', { n: i + 1 })" :aria-label="$t('选项 {n}', { n: i + 1 })" enterkeyhint="next" @keydown="onOptKey($event, i)" />
            <button v-if="opts.length > 2" type="button" class="icon-btn" :title="$t('删掉这个选项')" @click="dropOpt(i)"><X /><span class="sr-only">{{ $t('删掉这个选项') }}</span></button>
          </li>
        </ul>
        <button v-if="opts.length < POLL_OPTS_MAX" id="pollAddOpt" type="button" class="link add" @click="addOpt"><Plus :size="15" />{{ $t('添加选项') }}</button>
        <p v-if="dup" class="err small">{{ $t('有两个选项一样') }}</p>
      </div>
      <div class="field">
        <label class="row opt">
          <input id="pollMulti" v-model="multi" type="checkbox" />
          <span>{{ $t('可以选多项') }}</span>
        </label>
        <p class="muted small">{{ $t('投票不匿名：群里的人能看到谁选了什么。旧版本的 Veil 只能看到问题和选项，不能投票。') }}</p>
      </div>
      <div class="row actions">
        <span class="grow"></span>
        <button type="button" :disabled="busy" @click="emit('close')">{{ $t('取消') }}</button>
        <button id="pollSend" type="button" class="primary" :disabled="busy || !ready" @click="send">{{ $t('发起@@投票') }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
textarea { width: 100%; resize: vertical; }
.opts { list-style: none; margin: .4rem 0 0; padding: 0; display: flex; flex-direction: column; gap: .4rem; }
.opts li { gap: .25rem; }
.opts .icon-btn { flex: none; }
.add { display: inline-flex; align-items: center; gap: .3rem; margin-top: .5rem; }
.opt { display: flex; gap: .5rem; padding: .3rem 0; cursor: pointer; align-items: flex-start; }
.opt input { margin-top: .2rem; }
.err { color: var(--danger); }
.actions { gap: .5rem; margin-top: .6rem; }
</style>
