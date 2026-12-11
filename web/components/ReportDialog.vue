<script setup lang="ts">
// Report someone to this deployment's admins (src/server/moderation.ts).
// Messages are end-to-end encrypted, so the admins see a message only if
// the reporter attaches its text here. Blocking them can go with it.
import { computed, ref } from "vue";
import { Flag, X } from "@lucide/vue";
import { guard, isBlocked, sendReport, setBlocked, toast, type ReportReason } from "../session.js";
import { $t } from "../i18n/index.js";

const props = defineProps<{
  /** The account reported, and what to call it. */
  user: string;
  name: string;
  /** The message the report started from, if any (text messages only can be attached). */
  message?: { text: string; ts: number };
}>();
const emit = defineEmits<{ close: [] }>();

const reasons = computed<{ key: ReportReason; label: string }[]>(() => [
  { key: "spam", label: $t("垃圾信息或广告") },
  { key: "harassment", label: $t("骚扰、威胁或辱骂") },
  { key: "illegal", label: $t("违法内容") },
  { key: "other", label: $t("其他") },
]);
const reason = ref<ReportReason | "">("");
const attach = ref(!!props.message?.text);
const note = ref("");
const block = ref(!isBlocked(props.user));
const busy = ref(false);

const submit = guard(async () => {
  if (!reason.value) return;
  busy.value = true;
  try {
    await sendReport(props.user, reason.value, note.value, attach.value && props.message?.text ? [{ text: props.message.text.slice(0, 2000), at: props.message.ts }] : []);
    if (block.value && !isBlocked(props.user)) await setBlocked(props.user, true);
    toast(block.value ? $t("已举报并屏蔽 {name}", { name: props.name }) : $t("已举报 {name}，管理员会看到", { name: props.name }));
    emit("close");
  } finally {
    busy.value = false;
  }
});
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <section id="reportDialog" class="dialog">
      <header class="row">
        <h3 class="grow row"><Flag :size="18" />{{ $t('举报 {name}', { name }) }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>
      <p class="muted small">{{ $t('举报会发给本站管理员（部署这个 Veil 的人），对方不会知道是你。消息是端到端加密的，管理员看不到聊天内容，只能看到你在这里选择附上的文字。') }}</p>
      <div class="field" role="radiogroup" aria-labelledby="reportReasonLabel">
        <div id="reportReasonLabel" class="muted small">{{ $t('原因') }}</div>
        <label v-for="r in reasons" :key="r.key" class="row opt">
          <input v-model="reason" type="radio" name="reportReason" :value="r.key" :data-reason="r.key" />{{ r.label }}
        </label>
      </div>
      <div v-if="message?.text" class="field">
        <label class="row opt">
          <input id="reportAttach" v-model="attach" type="checkbox" />
          <span>{{ $t('附上这条消息的文字') }}</span>
        </label>
        <blockquote class="quote small">{{ message.text }}</blockquote>
        <p class="muted small">{{ $t('文字从你的设备上复制过去。服务器无法核实它是不是对方真的发过的，管理员会看到这一点。') }}</p>
      </div>
      <div class="field">
        <textarea id="reportNote" v-model="note" rows="3" maxlength="1000" :placeholder="$t('补充说明（可选）')" :aria-label="$t('补充说明（可选）')"></textarea>
      </div>
      <div class="field">
        <label class="row opt">
          <input id="reportBlock" v-model="block" type="checkbox" :disabled="isBlocked(user)" />
          <span>{{ isBlocked(user) ? $t('你已经屏蔽了 TA') : $t('同时屏蔽 TA：不再显示 TA 的消息，TA 也不能再私聊你') }}</span>
        </label>
      </div>
      <div class="row actions">
        <span class="grow"></span>
        <button type="button" :disabled="busy" @click="emit('close')">{{ $t('取消') }}</button>
        <button id="reportSubmit" type="button" class="danger" :disabled="busy || !reason" @click="submit">{{ $t('提交举报') }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
.opt { display: flex; gap: .5rem; padding: .3rem 0; cursor: pointer; align-items: flex-start; }
.opt input { margin-top: .2rem; }
.quote { margin: .3rem 0 0; padding: .45rem .7rem; border-left: 3px solid var(--line); background: var(--panel); border-radius: 8px; white-space: pre-wrap; word-break: break-word; max-height: 8rem; overflow-y: auto; }
textarea { width: 100%; resize: vertical; }
.actions { gap: .5rem; margin-top: .6rem; }
</style>
